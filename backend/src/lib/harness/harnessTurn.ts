/**
 * Every host-managed agent turn, with or without tools, runs here through `startTurn`
 * from `@qduc/agent-core` (see openaiProxy.js). Streaming requests get SSE
 * (`handleTurnStreamingHarness`); `stream: false` gets one JSON reply
 * (`handleTurnJsonHarness`). Both drive the same turn and the same persistence.
 *
 * Event-to-persistence mapping lives in `TurnEventSink`, the wire format in
 * turnOutputs.ts; this file only builds the turn and drives it.
 * See docs/agent-harness-event-mapping.md.
 */
import { randomUUID } from 'node:crypto';
import { startTurn } from '@qduc/agent-core';
import type { InteractionRequest, ReasoningEffort, TurnDeps, TurnId, TurnSpec } from '@qduc/agent-core';
import { createProvider } from '../providers/index.js';
import { setupStreamingHeaders } from '../streamUtils.js';
import { buildConversationMessagesWithResumeAsync } from '../toolOrchestrationUtils.js';
import { getUserMaxToolIterations } from '../../db/users.js';
import { logger } from '../../logger.js';
import { chatMessagesToItems } from './chatMessages.ts';
import type { ChatMessage } from './chatMessages.ts';
import { createModel, createModelRegistry } from './models.ts';
import type { ChatForgeProvider, ChatForgeRuntimeConfig, UpstreamFailureInfo } from './providerModel.ts';
import { createToolRegistry } from './tools.ts';
import type { ChatForgeToolContext } from './tools.ts';
import { TurnEventSink } from './turnEventSink.ts';
import type { SinkPersistence } from './turnEventSink.ts';
import { JsonTurnOutput, SseTurnOutput } from './turnOutputs.ts';
import type { JsonResponse, SseResponse, TurnOutput } from './turnOutputs.ts';
import { createCommitReader } from './wireCommit.ts';
import { WireTurnOutput } from './wireTurnOutput.ts';
import { REASONING_EFFORTS as REASONING_EFFORT_VALUES, normalizeReasoningEffort } from '../reasoningEffort.js';

const DEFAULT_MAX_ITERATIONS = 10;
const REASONING_EFFORTS = new Set<ReasoningEffort>(REASONING_EFFORT_VALUES as readonly ReasoningEffort[]);

type HarnessConfig = ChatForgeRuntimeConfig & {
  readonly defaultModel?: string;
  readonly parallelTools?: { readonly enabled?: boolean; readonly concurrency?: number; readonly maxConcurrency?: number };
};

type RequestBody = {
  readonly model?: string;
  readonly tools?: ReadonlyArray<{ readonly function?: { readonly name?: string } }>;
  readonly tool_choice?: unknown;
  readonly reasoning_effort?: string;
  readonly verbosity?: unknown;
  /** False when the user turned streaming off, or the model can't stream. */
  readonly provider_stream?: boolean;
  readonly [key: string]: unknown;
};

type IncomingBody = {
  readonly id?: string;
  readonly provider_id?: string;
  readonly enable_parallel_tool_calls?: boolean;
  readonly parallel_tool_concurrency?: number;
  readonly [key: string]: unknown;
};

type TurnArgs<Res> = {
  readonly body: RequestBody;
  readonly bodyIn: IncomingBody;
  readonly config: HarnessConfig;
  readonly res: Res;
  readonly req: { header(name: string): string | undefined };
  readonly persistence?: (SinkPersistence & { readonly conversationId?: string | null }) | null;
  readonly provider?: ChatForgeProvider | null;
  readonly userId?: string | null;
  readonly abortContext?: { readonly signal?: AbortSignal | null; readonly cancelState?: { readonly cancelled?: boolean } } | null;
};

export type HarnessTurnStreamingArgs = TurnArgs<SseResponse & { setHeader?(name: string, value: string): unknown }>;
export type HarnessTurnJsonArgs = TurnArgs<JsonResponse>;

/** Same parallel settings the legacy loop reads; 1 means sequential. */
function maxParallelToolCalls(bodyIn: IncomingBody, config: HarnessConfig): number {
  const enabled = bodyIn.enable_parallel_tool_calls === true || Boolean(config.parallelTools?.enabled);
  if (!enabled) return 1;
  const requested = Number(bodyIn.parallel_tool_concurrency ?? config.parallelTools?.concurrency ?? 3);
  const cap = Number(config.parallelTools?.maxConcurrency ?? 5);
  const concurrency = Math.min(requested, cap);
  return Number.isFinite(concurrency) && concurrency >= 1 ? Math.floor(concurrency) : 1;
}

/** Whether the request enables any tools. A turn without them is a plain chat and offers the model none. */
function requestsTools(body: RequestBody): boolean {
  return Array.isArray(body.tools) && body.tools.length > 0;
}

/** Tool names the request enabled: none for a plain chat; unnamed specs offer every registered tool, as the legacy fallback does. */
function enabledToolNames(body: RequestBody): string[] | undefined {
  if (!requestsTools(body)) return [];
  const names = enabledToolNamesOf(body);
  return names.length > 0 ? names : undefined;
}

function enabledToolNamesOf(body: RequestBody): string[] {
  return (body.tools ?? []).map((tool) => tool.function?.name).filter((name): name is string => Boolean(name));
}

function reasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = normalizeReasoningEffort(value);
  return typeof normalized === 'string' && REASONING_EFFORTS.has(normalized as ReasoningEffort)
    ? (normalized as ReasoningEffort)
    : undefined;
}

/** Request fields the legacy loop forwarded that have no `TurnSpec` field. */
function providerOptions(body: RequestBody): Record<string, unknown> {
  const options: Record<string, unknown> = {};
  if (body.tool_choice !== undefined) options.tool_choice = body.tool_choice;
  if (body.verbosity !== undefined) options.verbosity = body.verbosity;
  // Keep presets intact until the provider adapter applies its own merge policy.
  if (body.custom_request_params !== undefined) options.custom_request_params = body.custom_request_params;
  // An effort outside the portable set (a provider-specific value) still reaches the provider.
  if (body.reasoning_effort && !reasoningEffort(body.reasoning_effort)) options.reasoning_effort = body.reasoning_effort;
  return options;
}

/** Streaming reply: SSE chunks as the turn runs. */
export async function handleTurnStreamingHarness(args: HarnessTurnStreamingArgs): Promise<void> {
  setupStreamingHeaders(args.res);
  // A plain chat stops paying for a reply nobody reads when the client disconnects. A turn with
  // tools keeps running so its tool results still land (the policy each path has always had).
  return runTurn(args, (model, completionId) => new SseTurnOutput(args.res, model, completionId), {
    cancelOnDisconnect: !requestsTools(args.body),
  });
}

/**
 * `stream: false`: one JSON reply once the turn ends. A request without tools keeps the
 * plain chat error contract (`upstream_error`); one with tools reports `tool_orchestration_error`.
 */
export async function handleTurnJsonHarness(args: HarnessTurnJsonArgs): Promise<void> {
  const plainChat = !requestsTools(args.body);
  return runTurn(
    args,
    (model, completionId, upstreamFailure) =>
      new JsonTurnOutput(args.res, model, completionId, plainChat ? upstreamFailure : undefined),
    {},
  );
}

/**
 * Streaming reply as `agent-wire` v2 envelopes (opt-in via the `x-agent-wire: 2` header). Needs a
 * saved conversation: the wire session is the conversation id and cursors are saved message seqs.
 * Disconnect policy matches the SSE path.
 */
export async function handleTurnWireHarness(args: HarnessTurnStreamingArgs): Promise<void> {
  const { persistence, userId } = args;
  const conversationId = persistence?.persist ? persistence.conversationId : null;
  const assistantSeq = (persistence as { assistantSeq?: number | null } | null | undefined)?.assistantSeq;
  if (!persistence || !conversationId || !userId || typeof assistantSeq !== 'number') {
    (args.res as unknown as { status(code: number): { json(body: unknown): unknown } })
      .status(400)
      .json({ error: 'wire_requires_persistence', message: 'agent-wire output needs a saved conversation' });
    return;
  }
  // Before setupStreamingHeaders: it flushes the headers.
  args.res.setHeader?.('x-agent-wire', '2');
  setupStreamingHeaders(args.res);
  return runTurn(
    args,
    (_model, _completionId, _failure, turnId) =>
      new WireTurnOutput({
        res: args.res,
        sessionId: conversationId,
        turnId,
        assistantSeq,
        readCommit: createCommitReader(conversationId, userId),
        persistence,
        messageId: () => (persistence as { assistantMessageId?: string | null }).assistantMessageId ?? null,
      }),
    { cancelOnDisconnect: !requestsTools(args.body) },
  );
}

async function runTurn<Res>(
  { body, bodyIn, config, req, res, persistence = null, provider = null, userId = null, abortContext = null }: TurnArgs<Res>,
  createOutput: (
    model: string,
    completionId: string,
    upstreamFailure: () => UpstreamFailureInfo | null,
    turnId: TurnId,
  ) => TurnOutput,
  { cancelOnDisconnect = false }: { readonly cancelOnDisconnect?: boolean } = {},
): Promise<void> {
  const signal = abortContext?.signal ?? null;
  const providerId = bodyIn?.provider_id || req.header('x-provider-id') || undefined;
  const modelId = body.model || config.defaultModel || '';
  const completionId = bodyIn?.id || `chatcmpl-${Date.now()}`;

  const turnId = randomUUID() as TurnId;

  // Set once the model exists; the reply reads what the provider said when a turn fails.
  let upstreamFailure: () => UpstreamFailureInfo | null = () => null;

  const sink = new TurnEventSink({
    output: createOutput(modelId, completionId, () => upstreamFailure(), turnId),
    persistence,
    model: modelId,
    completionId,
    providerId: providerId ?? null,
    userId,
  });

  let spec: TurnSpec;
  let deps: TurnDeps<ChatForgeToolContext>;
  try {
    const providerInstance = (provider ?? (await createProvider(config, { providerId }))) as ChatForgeProvider;
    // The turn holds the full history. On the Responses API its first request
    // continues from the previous turn's stored response when that is safe
    // (`resumeFrom`), and later tool rounds chain within the turn (`continuity` below).
    // Its JSDoc says Object/string; null persistence and user id are handled at runtime.
    const buildArgs = { body, bodyIn, persistence, userId } as Parameters<typeof buildConversationMessagesWithResumeAsync>[0];
    const built = (await buildConversationMessagesWithResumeAsync(buildArgs)) as {
      messages: ChatMessage[];
      resumeFrom: string | null;
    };
    const { instructions, items } = chatMessagesToItems(built.messages);

    const model = createModel({
      provider: providerInstance,
      model: modelId,
      config,
      userId,
      stream: body.provider_stream !== false,
      resumeFrom: built.resumeFrom,
      onRetry: (info) => sink.transportRetry(info),
      bareProviderErrors: !requestsTools(body),
    });
    upstreamFailure = () => model.upstreamFailureInfo;
    const toolContext: ChatForgeToolContext = { userId };
    const tools = createToolRegistry(enabledToolNames(body));
    const maxIterations = userId ? getUserMaxToolIterations(userId) : DEFAULT_MAX_ITERATIONS;
    const reasoning = reasoningEffort(body.reasoning_effort);

    spec = {
      turnId,
      affinity: { conversationKey: persistence?.conversationId || turnId },
      history: [],
      newItems: items,
      instructions,
      model: model.ref,
      tools: tools.available(toolContext).map((tool) => tool.spec),
      ...(reasoning ? { reasoning } : {}),
      providerOptions: providerOptions(body),
      // Legacy MAX_ITERATIONS counts model requests; tool calls were never capped.
      limits: { maxModelCalls: maxIterations, maxToolCalls: Number.MAX_SAFE_INTEGER },
    };
    deps = {
      models: createModelRegistry([model]),
      tools,
      toolContext,
      // No `recovery`: HTTP retries happen in ChatForge's transport (createOpenAIRequest),
      // and the model wrapper re-asks reasoning-only responses itself.
      maxParallelToolCalls: maxParallelToolCalls(bodyIn, config),
      // Chain tool rounds within this turn on the Responses API. Only there: other
      // models still report a response id, but chaining them would drop history.
      ...(model.capabilities.continuity
        ? { continuity: { binding: { origin: turnId, endpoint: `${model.ref.provider}/${model.ref.model}` } } }
        : {}),
    };
  } catch (error) {
    // Setup failed before a turn existed: report it the way a failed turn ends.
    logger.error({ msg: '[harness turn] setup error', err: error });
    const message = error instanceof Error ? error.message : String(error);
    sink.handle({ type: 'turn_ended', result: { kind: 'failed', error: { kind: 'provider', message, retryable: false } } });
    return;
  }

  sink.begin();
  const handle = startTurn(spec, deps);
  logger.info({
    msg: 'harness:turn_started',
    turnId: spec.turnId,
    conversationId: persistence?.conversationId ?? null,
    toolCount: spec.tools.length,
    provider: spec.model.provider,
    model: spec.model.model,
  });
  const onAbort = () => handle.cancel();
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  const response = res as { on?: (event: 'close', listener: () => void) => unknown; off?: (event: 'close', listener: () => void) => unknown; writableEnded?: boolean };
  const onDisconnect = () => {
    if (sink.isEnded || response.writableEnded) return;
    if (!abortContext?.cancelState?.cancelled) sink.markDisconnected();
    handle.cancel();
  };
  if (cancelOnDisconnect) response.on?.('close', onDisconnect);

  try {
    for await (const { event, token } of handle.events) {
      sink.handle(event);
      handle.accept(token);
      if (event.type === 'turn_ended') {
        logger.info({ msg: 'harness:turn_ended', turnId: spec.turnId, result: event.result.kind });
      }
      // ChatForge tools never ask; refuse rather than leave the turn waiting forever.
      if (event.type === 'interaction_required') denyInteraction(handle, event.request);
    }
  } catch (error) {
    logger.error({ msg: '[harness turn] error', err: error });
    const message = error instanceof Error ? error.message : String(error);
    sink.handle({ type: 'turn_ended', result: { kind: 'failed', error: { kind: 'provider', message, retryable: false } } });
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (cancelOnDisconnect) response.off?.('close', onDisconnect);
    // The turn ended without a turn_ended event reaching the sink; close the reply cleanly.
    sink.abandon();
  }
}

function denyInteraction(handle: ReturnType<typeof startTurn>, request: InteractionRequest): void {
  logger.warn({ msg: '[harness turn] unexpected interaction request', toolName: request.toolName, kind: request.kind });
  handle.answer(request.requestId, { kind: 'deny', reason: 'ChatForge does not support tool approvals' });
}
