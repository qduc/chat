// agent-wire v2 output of a turn (`x-agent-wire: 2`) over the real /v1/chat/completions route,
// against a scripted upstream. The wire reply and the SSE reply are two outputs of the same turn
// and the same persistence; these tests pin what "accepted" means in ChatForge.
import assert from 'node:assert/strict';
import request from 'supertest';
import { parseAgentEventEnvelopeV2 } from '@qduc/agent-wire';
import { createChatProxyTestContext } from '../../test_utils/chatProxyTestUtils.js';
import { getDb, getMessagesPage } from '../../src/db/index.js';

const { makeApp, upstream } = createChatProxyTestContext();
const mockUser = { id: 'wire-user', email: 'wire@example.com' };

const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
const toolCallChunks = (callId) => [
  sse({ id: 'c1', model: 'gpt-3.5-turbo', choices: [{ delta: { reasoning_content: 'Let me look.' } }] }),
  sse({ id: 'c1', choices: [{ delta: { tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: 'journal', arguments: '{"mode":"read"}' } }] } }] }),
  sse({ id: 'c1', choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
  'data: [DONE]\n\n',
];
const textChunks = (text) => [
  sse({ id: 'c2', model: 'gpt-3.5-turbo', choices: [{ delta: { content: text } }] }),
  sse({ id: 'c2', choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }),
  'data: [DONE]\n\n',
];

function scriptUpstream(script) {
  let n = 0;
  upstream.setChatErrorResponder((req, res) => {
    if (!Array.isArray(req.body?.tools) || req.body.tools.length === 0) {
      return res.json({ id: 'title', choices: [{ message: { role: 'assistant', content: 'Title' }, finish_reason: 'stop' }] });
    }
    const next = script[Math.min(n++, script.length - 1)];
    if (typeof next === 'function') return next(req, res);
    res.setHeader('Content-Type', 'text/event-stream');
    for (const chunk of next) res.write(chunk);
    res.end();
  });
}

/** SSE frames of a reply: `{ id, event, data }` with data parsed. */
function frames(text) {
  return text
    .split('\n\n')
    .filter(Boolean)
    .map((block) => {
      const out = {};
      for (const line of block.split('\n')) {
        if (line.startsWith('id: ')) out.id = line.slice(4);
        else if (line.startsWith('event: ')) out.event = line.slice(7);
        else if (line.startsWith('data: ')) out.raw = line.slice(6);
      }
      out.data = out.raw === '[DONE]' ? '[DONE]' : JSON.parse(out.raw);
      return out;
    });
}

async function wireTurn({ script, headers = { 'x-agent-wire': '2' }, body = {} }) {
  scriptUpstream(script);
  const app = makeApp({ mockUser });
  const res = await request(app)
    .post('/v1/chat/completions')
    .set(headers)
    .send({ messages: [{ role: 'user', content: 'Look in my journal' }], stream: true, tools: ['journal'], ...body });
  return res;
}

const conversationOf = (res) => frames(res.text).find((f) => f.event === 'chatforge-conversation')?.data._conversation;
const rows = (conversationId) =>
  getDb().prepare('SELECT id, client_message_id, seq, role, status, content FROM messages WHERE conversation_id = ? ORDER BY seq').all(conversationId);

describe('agent-wire v2 turn output', () => {
  test('a streamed tool turn is user boundary, live progress, then one atomic accepted batch', async () => {
    const res = await wireTurn({ script: [toolCallChunks('call_w1'), textChunks('Your journal is empty.')] });
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-agent-wire'], '2');

    const all = frames(res.text);
    const meta = conversationOf(res);
    assert.ok(meta?.id, 'conversation metadata travels outside the wire vocabulary');
    const envelopes = all.filter((f) => !f.event).map((f) => parseAgentEventEnvelopeV2(f.data, meta.id));
    assert.equal(all.some((f) => f.data?.choices), false, 'no chat.completion chunks in a wire reply');
    assert.equal(all.some((f) => f.data === '[DONE]'), false);

    const accepted = envelopes.filter((e) => e.kind === 'accepted');
    const live = envelopes.filter((e) => e.kind === 'live');
    assert.equal(accepted.length, 2);
    assert.deepEqual(accepted[0].changes.map((c) => [c.type, c.payload.message.role]), [['message', 'user']]);
    assert.deepEqual(
      accepted[1].changes.map((c) => c.type + (c.payload.message ? `:${c.payload.message.role}` : '')),
      ['tool_called', 'message:assistant', 'message:tool'],
    );
    assert.ok(accepted[0].seq < accepted[1].seq, 'cursors only move forward');

    // The cursors are the saved rows' seq, not counted by the wire output.
    const saved = rows(meta.id);
    assert.equal(accepted[0].seq, saved.find((r) => r.role === 'user').seq);
    assert.equal(accepted[1].seq, Math.max(...saved.map((r) => r.seq)));
    // `id:` is the cursor of an accepted frame; live frames have none.
    assert.deepEqual(all.filter((f) => f.id).map((f) => Number(f.id)), accepted.map((e) => e.seq));

    const call = accepted[1].changes[0].payload.tool;
    assert.equal(call.callId, 'call_w1');
    assert.deepEqual(call.input, { mode: 'read' });
    const assistant = accepted[1].changes.find((c) => c.payload.message?.role === 'assistant').payload.message;
    assert.equal(assistant.text, 'Your journal is empty.');
    assert.equal(assistant.id, saved.find((r) => r.role === 'assistant').client_message_id);

    // Live progress carries no cursor and names the reasoning.
    assert.ok(live.length > 0);
    assert.ok(live.some((e) => e.changes.some((c) => c.type === 'reasoning_delta' && c.payload.delta === 'Let me look.')));
    assert.ok(live.every((e) => !('seq' in e) && !('occurredAt' in e)));

    // The answer streams as live text, tied to the message that is then accepted, and equals it.
    const liveChanges = live.flatMap((e) => e.changes);
    const text = liveChanges.filter((c) => c.type === 'text_delta');
    assert.ok(text.length > 0);
    assert.equal(text.map((c) => c.payload.delta).join(''), assistant.text);
    assert.ok(text.every((c) => c.payload.messageId === assistant.id));
    // A call goes out live with its arguments, before the text that follows the tool round.
    const callIndex = liveChanges.findIndex((c) => c.type === 'tool_call_streaming_delta');
    assert.equal(liveChanges[callIndex].payload.arguments, '{"mode":"read"}');
    assert.ok(callIndex < liveChanges.findIndex((c) => c.type === 'text_delta'));
    // None of it is an accepted fact.
    assert.equal(accepted.some((e) => e.changes.some((c) => c.type === 'text_delta')), false);
  });

  test('live progress is not saved as history, and accepted results are saved once', async () => {
    const res = await wireTurn({ script: [toolCallChunks('call_w2'), textChunks('Done.')] });
    const meta = conversationOf(res);
    const saved = rows(meta.id);
    assert.deepEqual([...saved.map((r) => r.role)], ['user', 'assistant', 'tool']);
    assert.equal(saved.some((r) => r.content.includes('Let me look.')), false, 'raw reasoning stays live-only');
    const page = getMessagesPage({ conversationId: meta.id });
    assert.equal(page.messages.filter((m) => m.role === 'assistant').length, 1);

    const accepted = frames(res.text).filter((f) => !f.event && f.data.kind === 'accepted').map((f) => f.data);
    const ids = accepted.flatMap((e) => e.changes.filter((c) => c.type === 'message').map((c) => c.payload.message.id));
    assert.equal(new Set(ids).size, ids.length, 'a message is accepted once');
    assert.deepEqual([...ids].sort(), [...saved.map((r) => r.client_message_id || String(r.id))].sort());
  });

  test('the SSE and wire replies of the same script save the same conversation', async () => {
    const script = [toolCallChunks('call_same'), textChunks('Same.')];
    const wire = await wireTurn({ script });
    const plain = await wireTurn({ script, headers: {} });
    const shape = (id) => rows(id).map((r) => [r.role, r.status, r.content]);
    assert.deepEqual(shape(conversationOf(wire).id), shape(frames(plain.text).find((f) => f.data?._conversation).data._conversation.id));
  });

  test('a failed turn is a live error and turn_failed, and an accepted error message; never an accepted error', async () => {
    const fail = (_req, res) => res.status(400).json({ error: { message: 'bad request from upstream' } });
    const res = await wireTurn({ script: [fail] });
    const meta = conversationOf(res);
    const envelopes = frames(res.text).filter((f) => !f.event).map((f) => parseAgentEventEnvelopeV2(f.data, meta.id));
    const live = envelopes.filter((e) => e.kind === 'live').flatMap((e) => e.changes.map((c) => c.type));
    // The error notice is saved text, so it streams like text; then the failure itself.
    assert.deepEqual([...live], ['text_delta', 'error', 'turn_failed']);
    const accepted = envelopes.filter((e) => e.kind === 'accepted');
    assert.equal(accepted.at(-1).changes.some((c) => c.type === 'error'), false);
    const assistant = accepted.at(-1).changes.find((c) => c.payload.message?.role === 'assistant').payload.message;
    assert.equal(assistant.isError, true);
    assert.equal(rows(meta.id).find((r) => r.role === 'assistant').status, 'error');
  });

  test('an unknown wire version is refused before anything is saved', async () => {
    scriptUpstream([textChunks('never')]);
    const before = getDb().prepare('SELECT COUNT(*) AS n FROM messages').get().n;
    const res = await request(makeApp({ mockUser }))
      .post('/v1/chat/completions')
      .set({ 'x-agent-wire': '9' })
      .send({ messages: [{ role: 'user', content: 'hi' }], stream: true });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'unsupported_wire_version');
    assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM messages').get().n, before);
  });
});
