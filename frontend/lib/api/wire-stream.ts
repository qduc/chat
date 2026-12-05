/**
 * Browser consumer for ChatForge's opt-in agent-wire v2 reply (`x-agent-wire: 2`).
 *
 * It validates every envelope with the shared parser, pinned to the conversation's session, and
 * turns them into the same `onToken` / `onEvent` calls the SSE reader makes, so the existing
 * chat state is fed unchanged. It fails closed: a malformed or wrong-session envelope, an accepted
 * change it cannot map, or a stream that ends before the turn was accepted throws. It never falls
 * back to the legacy format. The accepted/live rules are in docs/agent-harness-event-mapping.md.
 */
import { parseAgentEventEnvelopeV2 } from '@qduc/agent-wire';
import type {
  AgentAcceptedEnvelopeV2,
  AgentEventEnvelopeV2,
  AgentLiveEnvelopeV2,
} from '@qduc/agent-wire';
import { APIError } from '../streaming';
import { MessageEventAccumulator } from '../eventAccumulator';
import type { ConversationMeta, MessageEvent } from '../types';

export const WIRE_HEADER = 'x-agent-wire';
export const WIRE_VERSION = '2';
export const WIRE_CONVERSATION_EVENT = 'chatforge-conversation';
const WIRE_STORAGE_KEY = 'chatforge.wire';

/** Wire output is opt-in: `?wire=1` in the page URL, or localStorage `chatforge.wire = "1"`. */
export function isWireEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (new URLSearchParams(window.location?.search ?? '').get('wire') === '1') return true;
    return window.localStorage?.getItem(WIRE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

/** The wire reply broke its contract. Not retried, not answered from the legacy format. */
export class WireProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WireProtocolError';
  }
}

export type WireTurnResult = {
  content: string;
  conversation?: ConversationMeta;
  message_events?: MessageEvent[];
  status?: 'error';
  finish_reason?: string;
};

type Handlers = {
  onToken?: (token: string) => void;
  onEvent?: (event: any) => void;
  /** The conversation the request is for, when it already exists. A reply for any other session is refused. */
  expectedSessionId?: string | null;
};

type AcceptedChange = AgentAcceptedEnvelopeV2['changes'][number];
type MessageBody = {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  text: string;
  executionId?: string;
  isError?: boolean;
};

/** Applies one turn's frames to the chat callbacks. Pure of I/O, so it can be tested frame by frame. */
export class WireTurnConsumer {
  private sessionId: string | null;
  private lastSeq = 0;
  private content = '';
  private conversation: ConversationMeta | undefined;
  private status: 'error' | undefined;
  private liveError: string | null = null;
  private accepted = false;
  private readonly toolNames = new Map<string, string>();
  private toolCallCount = 0;
  /** Text shown from live `text_delta`; the accepted message supersedes it. */
  private streamed = '';
  private streamedMessageId: string | null = null;
  /** Tool calls already shown live, by call id. */
  private readonly liveCalls = new Set<string>();
  private readonly accumulator = new MessageEventAccumulator();

  constructor(private readonly handlers: Handlers = {}) {
    this.sessionId = handlers.expectedSessionId ?? null;
  }

  /** One SSE frame: its event name (if any) and parsed `data`. */
  frame(eventName: string | undefined, data: unknown): void {
    if (eventName === WIRE_CONVERSATION_EVENT) return this.conversationFrame(data);
    if (eventName) return; // another named event: not part of the wire
    if (!this.sessionId)
      throw new WireProtocolError('wire envelope before the conversation was announced');
    let envelope: AgentEventEnvelopeV2;
    try {
      envelope = parseAgentEventEnvelopeV2(data, this.sessionId);
    } catch {
      throw new WireProtocolError('rejected a malformed or wrong-session wire envelope');
    }
    if (envelope.kind === 'accepted') this.acceptedEnvelope(envelope);
    else this.liveEnvelope(envelope);
  }

  /** The stream closed: the turn must have been accepted, or the caller learns it was not. */
  finish(): WireTurnResult {
    if (!this.accepted) {
      if (this.liveError) throw new APIError(500, this.liveError);
      throw new WireProtocolError(
        'the stream ended before the turn was accepted; reload to see what was saved'
      );
    }
    return {
      content: this.content,
      conversation: this.conversation,
      message_events: this.accumulator.getEvents(),
      ...(this.status ? { status: this.status } : {}),
      finish_reason: this.status === 'error' ? 'error' : 'stop',
    };
  }

  private conversationFrame(data: unknown): void {
    const meta = (data as { _conversation?: ConversationMeta & Record<string, unknown> } | null)
      ?._conversation;
    if (!meta || typeof meta.id !== 'string')
      throw new WireProtocolError('malformed conversation event');
    if (this.sessionId && this.sessionId !== meta.id)
      throw new WireProtocolError('reply is for a different conversation');
    this.sessionId = meta.id;
    this.conversation = meta;
    this.handlers.onEvent?.({ type: 'conversation', value: meta });
  }

  private acceptedEnvelope(envelope: AgentAcceptedEnvelopeV2): void {
    // A boundary already committed is ignored whole, never change by change.
    if (envelope.seq <= this.lastSeq) return;
    // Resolve every change before applying any: a boundary applies completely or not at all.
    const effects = envelope.changes.map((change) => this.effectOf(change));
    for (const effect of effects) effect();
    this.lastSeq = envelope.seq;
  }

  private effectOf(change: AcceptedChange): () => void {
    switch (change.type) {
      case 'tool_called': {
        const { tool } = change.payload as {
          tool: { executionId: string; callId?: string; toolName: string; input: unknown };
        };
        const id = tool.callId ?? tool.executionId;
        return () => {
          this.toolNames.set(id, tool.toolName);
          // Already shown live: the accepted call confirms it, it is not a second call.
          if (this.liveCalls.has(id)) return;
          this.showToolCall(
            id,
            tool.toolName,
            typeof tool.input === 'string' ? tool.input : JSON.stringify(tool.input)
          );
        };
      }
      case 'message': {
        const message = (change.payload as { message: MessageBody }).message;
        if (message.role === 'user') return () => {}; // already on screen; its id arrives with the conversation event
        if (message.role === 'tool') {
          return () => {
            const id = message.executionId ?? '';
            const name = this.toolNames.get(id);
            this.handlers.onEvent?.({
              type: 'tool_output',
              value: { tool_call_id: id, ...(name ? { name } : {}), output: message.text },
            });
          };
        }
        // The accepted text supersedes what streamed. Work out what is still to show before applying anything.
        if (this.streamedMessageId && this.streamedMessageId !== message.id) {
          throw new WireProtocolError('accepted message is not the one that was streamed');
        }
        if (!message.text.startsWith(this.streamed)) {
          throw new WireProtocolError('accepted text diverges from the streamed text');
        }
        const rest = message.text.slice(this.streamed.length);
        return () => {
          this.accepted = true;
          if (message.isError) this.status = 'error';
          this.showText(rest);
        };
      }
      default:
        // A real accepted fact this client cannot show must not pass as an empty boundary.
        throw new WireProtocolError(`unsupported accepted change: ${change.type}`);
    }
  }

  private liveEnvelope(envelope: AgentLiveEnvelopeV2): void {
    for (const change of envelope.changes) {
      const payload = change.payload as Record<string, unknown>;
      switch (change.type) {
        case 'text_delta': {
          const messageId = typeof payload.messageId === 'string' ? payload.messageId : null;
          if (messageId) this.streamedMessageId = messageId;
          const delta = String(payload.delta ?? '');
          this.streamed += delta;
          this.showText(delta);
          break;
        }
        case 'tool_call_streaming_delta': {
          // A complete call, shown where it happened in the text. The accepted tool_called confirms it.
          const id = typeof payload.callId === 'string' ? payload.callId : null;
          if (id && typeof payload.toolName === 'string' && !this.liveCalls.has(id)) {
            this.liveCalls.add(id);
            this.showToolCall(
              id,
              payload.toolName,
              typeof payload.arguments === 'string' ? payload.arguments : ''
            );
          }
          break;
        }
        case 'reasoning_delta':
          this.handlers.onEvent?.({ type: 'reasoning', value: payload.delta });
          this.addMessageEvent('reasoning', { text: String(payload.delta ?? '') });
          break;
        case 'retry': {
          const { turnId: _turnId, ...retry } = payload;
          this.handlers.onEvent?.({ type: 'retry_status', value: retry });
          break;
        }
        case 'error':
          this.liveError =
            (payload.error as { message?: string } | undefined)?.message ?? 'The turn failed';
          break;
        default:
          // tool_progress, turn_failed: nothing the UI shows today.
          break;
      }
    }
  }

  private showText(text: string): void {
    if (!text) return;
    this.content += text;
    this.handlers.onToken?.(text);
    this.addMessageEvent('content', { text });
  }

  private showToolCall(id: string, name: string, args: string): void {
    const call = {
      id,
      type: 'function',
      function: { name, arguments: args },
      index: this.toolCallCount,
    };
    this.toolCallCount += 1;
    this.toolNames.set(id, name);
    this.handlers.onEvent?.({ type: 'tool_call', value: call });
    this.addMessageEvent('tool_call', { tool_call_id: id, tool_call_index: call.index });
  }

  private addMessageEvent(type: MessageEvent['type'], payload: MessageEvent['payload']): void {
    this.accumulator.addEvent(type, payload);
    this.handlers.onEvent?.({ type: 'message_event', value: { seq: 0, type, payload } });
  }
}

/** Reads SSE text into `(event, data)` frames. Keeps partial frames between chunks. */
export class WireFrameParser {
  private buffer = '';

  parse(chunk: string): Array<{ event?: string; data: unknown }> {
    this.buffer += chunk;
    const frames: Array<{ event?: string; data: unknown }> = [];
    let end: number;
    while ((end = this.buffer.indexOf('\n\n')) !== -1) {
      const block = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 2);
      let event: string | undefined;
      const dataLines: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
      if (dataLines.length === 0) continue;
      try {
        frames.push({ ...(event ? { event } : {}), data: JSON.parse(dataLines.join('\n')) });
      } catch {
        throw new WireProtocolError('malformed wire frame');
      }
    }
    return frames;
  }
}

/** Reads a whole wire reply into the same result shape `handleStreamingResponse` returns. */
export async function handleWireStreamingResponse(
  response: Response,
  handlers: Handlers = {}
): Promise<WireTurnResult> {
  const consumer = new WireTurnConsumer(handlers);
  const parser = new WireFrameParser();
  const decoder = new TextDecoder('utf-8');
  const body = response.body;
  if (!body || typeof body.getReader !== 'function') {
    for (const frame of parser.parse(await response.text()))
      consumer.frame(frame.event, frame.data);
    return consumer.finish();
  }
  const reader = body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      for (const frame of parser.parse(decoder.decode(value, { stream: true }))) {
        consumer.frame(frame.event, frame.data);
      }
    }
  } finally {
    reader.releaseLock?.();
  }
  return consumer.finish();
}
