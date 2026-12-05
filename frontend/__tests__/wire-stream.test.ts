import {
  handleWireStreamingResponse,
  WireFrameParser,
  WireProtocolError,
  WireTurnConsumer,
} from '../lib/api/wire-stream';

const SESSION = 'conv-1';
const meta = { _conversation: { id: SESSION, title: 'T', model: 'm', created_at: 'now' } };
const accepted = (seq: number, changes: unknown[], sessionId = SESSION) => ({
  schemaVersion: 2,
  kind: 'accepted',
  sessionId,
  seq,
  occurredAt: '2026-01-01T00:00:00.000Z',
  changes,
});
const live = (changes: unknown[], sessionId = SESSION) => ({
  schemaVersion: 2,
  kind: 'live',
  sessionId,
  changes,
});
const message = (id: string, role: string, text: string, extra: Record<string, unknown> = {}) => ({
  type: 'message',
  payload: { message: { id, role, content: [{ type: 'text', text }], text, ...extra } },
});
const toolCalled = (callId: string) => ({
  type: 'tool_called',
  payload: {
    tool: {
      executionId: callId,
      callId,
      turnId: 't1',
      toolName: 'journal',
      input: { mode: 'read' },
      status: 'called',
    },
  },
});

function harness() {
  const events: any[] = [];
  const tokens: string[] = [];
  const consumer = new WireTurnConsumer({
    onEvent: (e) => events.push(e),
    onToken: (t) => tokens.push(t),
  });
  return { consumer, events, tokens };
}

describe('wire v2 consumer', () => {
  test('feeds the existing chat callbacks from accepted and live envelopes', () => {
    const { consumer, events, tokens } = harness();
    consumer.frame('chatforge-conversation', meta);
    consumer.frame(undefined, accepted(1, [message('u1', 'user', 'hi')]));
    consumer.frame(
      undefined,
      live([{ type: 'reasoning_delta', payload: { turnId: 't1', delta: 'thinking' } }])
    );
    consumer.frame(
      undefined,
      accepted(4, [
        toolCalled('call_1'),
        message('a1', 'assistant', 'Done.', { turnId: 't1' }),
        message('tool-3', 'tool', '{"ok":true}', { turnId: 't1', executionId: 'call_1' }),
      ])
    );
    const result = consumer.finish();

    expect(tokens).toEqual(['Done.']);
    expect(result.content).toBe('Done.');
    expect(result.conversation?.id).toBe(SESSION);
    expect(events.find((e) => e.type === 'reasoning')?.value).toBe('thinking');
    expect(events.find((e) => e.type === 'tool_call')?.value).toMatchObject({
      id: 'call_1',
      function: { name: 'journal', arguments: '{"mode":"read"}' },
    });
    expect(events.find((e) => e.type === 'tool_output')?.value).toEqual({
      tool_call_id: 'call_1',
      name: 'journal',
      output: '{"ok":true}',
    });
  });

  test('live progress never counts as the accepted result', () => {
    const { consumer } = harness();
    consumer.frame('chatforge-conversation', meta);
    consumer.frame(
      undefined,
      live([{ type: 'reasoning_delta', payload: { turnId: 't1', delta: 'x' } }])
    );
    expect(() => consumer.finish()).toThrow(WireProtocolError);
  });

  test('a boundary already committed is ignored whole: no duplicated text or tool calls', () => {
    const { consumer, events, tokens } = harness();
    consumer.frame('chatforge-conversation', meta);
    const batch = accepted(4, [toolCalled('call_1'), message('a1', 'assistant', 'Once.')]);
    consumer.frame(undefined, batch);
    consumer.frame(undefined, batch);
    consumer.frame(undefined, accepted(3, [message('a0', 'assistant', 'older')]));
    expect(tokens).toEqual(['Once.']);
    expect(events.filter((e) => e.type === 'tool_call')).toHaveLength(1);
  });

  test('rejects a malformed envelope', () => {
    const { consumer } = harness();
    consumer.frame('chatforge-conversation', meta);
    expect(() =>
      consumer.frame(undefined, { schemaVersion: 2, kind: 'live', sessionId: SESSION, changes: [] })
    ).toThrow(WireProtocolError);
    expect(() => consumer.frame(undefined, { schemaVersion: 1, kind: 'accepted' })).toThrow(
      WireProtocolError
    );
    expect(() => consumer.frame(undefined, live([{ type: 'text_delta', payload: {} }]))).toThrow(
      WireProtocolError
    );
  });

  test('rejects an envelope for another session, before and after the conversation is announced', () => {
    const { consumer, tokens } = harness();
    expect(() => consumer.frame(undefined, accepted(1, [message('u1', 'user', 'hi')]))).toThrow(
      WireProtocolError
    );
    consumer.frame('chatforge-conversation', meta);
    expect(() =>
      consumer.frame(undefined, accepted(5, [message('a1', 'assistant', 'leak')], 'other-conv'))
    ).toThrow(WireProtocolError);
    expect(tokens).toEqual([]);
  });

  test('refuses a reply for a conversation other than the one requested', () => {
    const consumer = new WireTurnConsumer({ expectedSessionId: 'something-else' });
    expect(() => consumer.frame('chatforge-conversation', meta)).toThrow(WireProtocolError);
  });

  test('an accepted change it cannot show fails the boundary without applying any of it', () => {
    const { consumer, tokens, events } = harness();
    consumer.frame('chatforge-conversation', meta);
    const batch = accepted(2, [
      message('a1', 'assistant', 'partial'),
      { type: 'cost', payload: {} },
    ]);
    expect(() => consumer.frame(undefined, batch)).toThrow(WireProtocolError);
    expect(tokens).toEqual([]);
    expect(events.some((e) => e.type === 'tool_call')).toBe(false);
  });

  test('an accepted error message settles the reply as an error', () => {
    const { consumer } = harness();
    consumer.frame('chatforge-conversation', meta);
    consumer.frame(
      undefined,
      live([{ type: 'error', payload: { error: { kind: 'provider', message: 'boom' } } }])
    );
    consumer.frame(
      undefined,
      accepted(2, [message('a1', 'assistant', '[Error: boom]', { isError: true })])
    );
    expect(consumer.finish()).toMatchObject({
      status: 'error',
      finish_reason: 'error',
      content: '[Error: boom]',
    });
  });

  test('a live error with nothing accepted throws the upstream message', () => {
    const { consumer } = harness();
    consumer.frame('chatforge-conversation', meta);
    consumer.frame(
      undefined,
      live([{ type: 'error', payload: { error: { kind: 'provider', message: 'boom' } } }])
    );
    expect(() => consumer.finish()).toThrow('boom');
  });
});

describe('live answer text', () => {
  const text = (delta: string, extra: Record<string, unknown> = {}) =>
    live([{ type: 'text_delta', payload: { turnId: 't1', delta, ...extra } }]);
  const liveCall = (callId: string) =>
    live([
      {
        type: 'tool_call_streaming_delta',
        payload: {
          turnId: 't1',
          callId,
          callIndex: 0,
          toolName: 'journal',
          arguments: '{"mode":"read"}',
        },
      },
    ]);

  test('streams text as it arrives, and the accepted message adds nothing when it agrees', () => {
    const { consumer, tokens, events } = harness();
    consumer.frame('chatforge-conversation', meta);
    consumer.frame(undefined, text('Hel', { messageId: 'a1' }));
    consumer.frame(undefined, text('lo', { messageId: 'a1' }));
    expect(tokens).toEqual(['Hel', 'lo']);
    consumer.frame(undefined, accepted(2, [message('a1', 'assistant', 'Hello')]));
    const result = consumer.finish();
    expect(tokens).toEqual(['Hel', 'lo']);
    expect(result.content).toBe('Hello');
    expect(
      events.filter((e) => e.type === 'message_event' && e.value.type === 'content')
    ).toHaveLength(2);
  });

  test('the accepted message supplies only the tail the stream missed', () => {
    const { consumer, tokens } = harness();
    consumer.frame('chatforge-conversation', meta);
    consumer.frame(undefined, text('Hel'));
    consumer.frame(undefined, accepted(2, [message('a1', 'assistant', 'Hello')]));
    expect(tokens).toEqual(['Hel', 'lo']);
    expect(consumer.finish().content).toBe('Hello');
  });

  test('accepted text that contradicts the stream fails the boundary and shows nothing more', () => {
    const { consumer, tokens } = harness();
    consumer.frame('chatforge-conversation', meta);
    consumer.frame(undefined, text('Hello'));
    expect(() =>
      consumer.frame(undefined, accepted(2, [message('a1', 'assistant', 'Goodbye')]))
    ).toThrow(WireProtocolError);
    expect(tokens).toEqual(['Hello']);
  });

  test('streamed text for one message cannot be accepted as another', () => {
    const { consumer } = harness();
    consumer.frame('chatforge-conversation', meta);
    consumer.frame(undefined, text('Hi', { messageId: 'a1' }));
    expect(() =>
      consumer.frame(undefined, accepted(2, [message('other', 'assistant', 'Hi')]))
    ).toThrow(WireProtocolError);
  });

  test('a live tool call shows where it happened, and the accepted call is not a second one', () => {
    const { consumer, events, tokens } = harness();
    consumer.frame('chatforge-conversation', meta);
    consumer.frame(undefined, text('Let me look. '));
    consumer.frame(undefined, liveCall('call_1'));
    consumer.frame(undefined, text('Done.'));
    consumer.frame(
      undefined,
      accepted(4, [
        toolCalled('call_1'),
        message('a1', 'assistant', 'Let me look. Done.'),
        message('tool-3', 'tool', 'ok', { executionId: 'call_1' }),
      ])
    );
    consumer.finish();
    const order = events.filter((e) => e.type === 'message_event').map((e) => e.value.type);
    expect(order).toEqual(['content', 'tool_call', 'content']);
    expect(events.filter((e) => e.type === 'tool_call')).toHaveLength(1);
    expect(events.find((e) => e.type === 'tool_call')?.value.function.arguments).toBe(
      '{"mode":"read"}'
    );
    expect(events.find((e) => e.type === 'tool_output')?.value).toMatchObject({
      tool_call_id: 'call_1',
      name: 'journal',
    });
    expect(tokens.join('')).toBe('Let me look. Done.');
  });

  test('a reply with no live text still shows the accepted text (producer without live text)', () => {
    const { consumer, tokens } = harness();
    consumer.frame('chatforge-conversation', meta);
    consumer.frame(undefined, accepted(2, [message('a1', 'assistant', 'All at once')]));
    expect(tokens).toEqual(['All at once']);
  });
});

describe('wire frame parser and stream reader', () => {
  const sse = (event: string | undefined, data: unknown, id?: number) =>
    `${id !== undefined ? `id: ${id}\n` : ''}${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`;

  test('reassembles frames split across chunks', () => {
    const parser = new WireFrameParser();
    const text =
      sse('chatforge-conversation', meta) +
      sse(undefined, live([{ type: 'reasoning_delta', payload: { turnId: 't', delta: 'a' } }]));
    const cut = Math.floor(text.length / 2);
    const frames = [...parser.parse(text.slice(0, cut)), ...parser.parse(text.slice(cut))];
    expect(frames.map((f) => f.event)).toEqual(['chatforge-conversation', undefined]);
  });

  test('reads a streamed reply end to end', async () => {
    const body = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        for (const part of [
          sse('chatforge-conversation', meta),
          sse(undefined, accepted(1, [message('u1', 'user', 'hi')]), 1),
          sse(undefined, accepted(3, [message('a1', 'assistant', 'Hello')]), 3),
        ])
          controller.enqueue(enc.encode(part));
        controller.close();
      },
    });
    const tokens: string[] = [];
    const result = await handleWireStreamingResponse(new Response(body), {
      onToken: (t) => tokens.push(t),
    });
    expect(tokens).toEqual(['Hello']);
    expect(result.finish_reason).toBe('stop');
  });

  test('a cut stream is an error, not a silent empty reply', async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sse('chatforge-conversation', meta)));
        controller.close();
      },
    });
    await expect(handleWireStreamingResponse(new Response(body))).rejects.toThrow(
      WireProtocolError
    );
  });
});
