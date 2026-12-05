/**
 * Opt-in `agent-wire` v2 reply for a turn (request header `x-agent-wire: 2`), produced from the
 * same turn, sink and persistence as the SSE and JSON replies. See
 * docs/agent-harness-event-mapping.md ("agent-wire v2 pilot") for the mapping and the rules below.
 *
 * - **Accepted** envelope: only after ChatForge's database holds the rows it describes. The
 *   cursor (`seq`) is the conversation's highest committed message seq, read back from those
 *   rows, never counted here. Two boundaries per turn: the user message when the turn
 *   starts, and one atomic batch at the final commit (tool calls, tool results, assistant message).
 * - **Live** envelope: progress with no cursor (reasoning, tool progress, retries, errors).
 *   Never saved as history; a reload shows only what an accepted envelope carried.
 * - Answer text streams as live `text_delta` (agent-wire 0.2.4): ChatForge does not journal deltas, so
 *   it cannot accept them. The accepted assistant message supersedes the streamed text and is what a
 *   reload shows. Tool calls go out live too, with their arguments, so a consumer can show text and
 *   calls in the order they happened.
 * - ChatForge's own conversation metadata travels as a separate SSE event named
 *   `chatforge-conversation`, outside the wire vocabulary.
 */
import { parseAgentEventEnvelopeV2 } from '@qduc/agent-wire';
import type { AgentEventEnvelopeV2 } from '@qduc/agent-wire';
import type { TurnResult } from '@qduc/agent-core';
import { logger } from '../../logger.js';
import { getConversationMetadata } from '../responseUtils.js';
import { writeAndFlush } from '../streamUtils.js';
import type { Commit, CommitReader, CommittedMessage } from './wireCommit.ts';
import { toIsoTimestamp } from './wireCommit.ts';
import type { SseResponse, ToolOutputEvent, TurnOutput } from './turnOutputs.ts';

export const WIRE_VERSION_HEADER = 'x-agent-wire';
export const WIRE_CONVERSATION_EVENT = 'chatforge-conversation';

export type WireTurnOutputOptions = {
  readonly res: SseResponse;
  /** The wire session: the conversation id. */
  readonly sessionId: string;
  readonly turnId: string;
  /** Seq of this turn's assistant row; the user message is the row just before it. */
  readonly assistantSeq: number;
  readonly readCommit: CommitReader;
  /** ChatForge's persistence, for the conversation metadata event. */
  readonly persistence?: unknown;
  /** The id the assistant message will be accepted as; named on live text so a consumer can tie them. */
  readonly messageId?: () => string | null;
};

type Change = AgentEventEnvelopeV2['changes'][number];

export class WireTurnOutput implements TurnOutput {
  private readonly res: SseResponse;
  private readonly sessionId: string;
  private readonly turnId: string;
  private readonly assistantSeq: number;
  private readonly readCommit: CommitReader;
  private readonly persistence: unknown;
  private readonly messageId: () => string | null;
  private lastAcceptedSeq = 0;
  private ended = false;

  constructor(options: WireTurnOutputOptions) {
    this.res = options.res;
    this.sessionId = options.sessionId;
    this.turnId = options.turnId;
    this.assistantSeq = options.assistantSeq;
    this.readCommit = options.readCommit;
    this.persistence = options.persistence;
    this.messageId = options.messageId ?? (() => null);
  }

  get writableEnded(): boolean {
    return this.res.writableEnded;
  }

  /** The turn started: announce the conversation, then the user message that is already saved. */
  begin(): void {
    this.conversationMetadata();
    const commit = this.readCommit(this.assistantSeq - 1);
    const user = commit?.messages.find((m) => m.role === 'user' && m.seq === this.assistantSeq - 1);
    if (!commit || !user) return;
    this.accepted(user.seq, toIsoTimestamp(user.updatedAt), [this.messageChange(user)]);
  }

  chunk(delta: Record<string, unknown>): void {
    if (typeof delta.content === 'string') this.text(delta.content);
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      this.live([{ type: 'reasoning_delta', payload: { turnId: this.turnId, delta: delta.reasoning_content } }]);
    }
    if (Array.isArray(delta.tool_calls)) {
      const calls = delta.tool_calls as Array<{
        id?: string;
        index?: number;
        function?: { name?: string; arguments?: string };
      }>;
      this.live(
        calls.map((call) => ({
          type: 'tool_call_streaming_delta' as const,
          payload: { turnId: this.turnId, callId: call.id ?? null, callIndex: call.index ?? 0,
            toolName: call.function?.name ?? null,
            arguments: call.function?.arguments ?? '',
          },
        })),
      );
    }
  }

  notice(text: string): void {
    // Loop-cap and error text are appended to the saved message, so they stream like any other text.
    this.text(text);
  }

  private text(delta: string): void {
    if (!delta) return;
    const messageId = this.messageId();
    this.live([
      { type: 'text_delta', payload: { turnId: this.turnId, delta, ...(messageId ? { messageId } : {}) } },
    ]);
  }

  toolOutput(output: ToolOutputEvent): void {
    this.live([
      {
        type: 'tool_progress',
        payload: { turnId: this.turnId, callId: output.tool_call_id, toolName: output.name ?? null, progress: 'finished' },
      },
    ]);
  }

  event(event: { readonly type: string; readonly value: unknown }): void {
    if (event.type !== 'retry_status') return; // content_withdrawn never fires without engine recovery
    this.live([{ type: 'retry', payload: { turnId: this.turnId, ...(event.value as Record<string, unknown>) } }]);
  }

  responseCompleted(): void {
    // Usage and model reach the client through the saved message on reload; no wire v2 change carries them yet.
  }

  end(result: TurnResult): void {
    if (this.res.writableEnded) return;
    if (result.kind === 'failed') {
      this.live([
        { type: 'error', payload: { error: { kind: result.error.kind, message: result.error.message, retryable: Boolean(result.error.retryable) } } },
        { type: 'turn_failed', payload: { turnId: this.turnId, outcome: 'failed', reason: result.error.message } },
      ]);
    }
    if (result.kind !== 'cancelled') this.commit();
    this.finish();
  }

  abandon(): void {
    if (this.res.writableEnded) return;
    this.finish();
  }

  /** The final accepted boundary: what recordAssistantFinal / markError just wrote. */
  private commit(): void {
    const commit = this.readCommit(this.assistantSeq);
    if (!commit) return;
    this.accepted(commit.headSeq, commit.occurredAt, this.turnChanges(commit));
  }

  private turnChanges(commit: Commit): Change[] {
    const changes: Change[] = commit.toolCalls.map((call) => ({
      type: 'tool_called' as const,
      payload: {
        tool: {
          executionId: call.callId,
          callId: call.callId,
          turnId: this.turnId,
          toolName: call.toolName,
          input: parseArguments(call.arguments),
          status: 'called' as const,
        },
      },
    }));
    for (const message of commit.messages) changes.push(this.messageChange(message));
    return changes;
  }

  private messageChange(message: CommittedMessage): Change {
    const isError = message.status === 'error';
    return {
      type: 'message',
      payload: {
        message: {
          id: message.id,
          role: message.role,
          content: [{ type: 'text', text: message.text }],
          text: message.text,
          ...(message.role === 'user' ? {} : { turnId: this.turnId }),
          ...(message.callId ? { executionId: message.callId } : {}),
          ...(isError ? { isError: true } : {}),
        },
      },
    };
  }

  private accepted(seq: number, occurredAt: string, changes: Change[]): void {
    if (seq <= this.lastAcceptedSeq) return; // cursors only move forward
    const envelope = { schemaVersion: 2, kind: 'accepted', sessionId: this.sessionId, seq, occurredAt, changes };
    if (!this.validated(envelope)) return;
    this.lastAcceptedSeq = seq;
    writeAndFlush(this.res, `id: ${seq}\ndata: ${JSON.stringify(envelope)}\n\n`);
  }

  private live(changes: Change[]): void {
    if (this.res.writableEnded || changes.length === 0) return;
    const envelope = { schemaVersion: 2, kind: 'live', sessionId: this.sessionId, changes };
    if (!this.validated(envelope)) return;
    writeAndFlush(this.res, `data: ${JSON.stringify(envelope)}\n\n`);
  }

  /** Producer self-check: never put an envelope on the wire that the shared parser would reject. */
  private validated(envelope: unknown): boolean {
    try {
      parseAgentEventEnvelopeV2(envelope, this.sessionId);
      return true;
    } catch (error) {
      logger.error({ msg: 'wire:envelope_rejected', sessionId: this.sessionId, turnId: this.turnId, err: error });
      return false;
    }
  }

  private conversationMetadata(): void {
    const meta = getConversationMetadata(this.persistence);
    if (!meta) return;
    writeAndFlush(this.res, `event: ${WIRE_CONVERSATION_EVENT}\ndata: ${JSON.stringify(meta)}\n\n`);
  }

  private finish(): void {
    if (this.ended) return;
    this.ended = true;
    this.conversationMetadata();
    this.res.end();
  }
}

function parseArguments(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}
