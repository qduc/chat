// Scripted OpenAI-compatible provider. Behaviour is chosen by a [mode] marker in the latest user message.
import http from 'node:http';
import fs from 'node:fs';
const PORT = Number(process.env.PORT || 9912);
const LOG = process.env.LOG || `${process.env.CHAR_DIR || '/tmp/char'}/provider.log`;
const log = (o) => fs.appendFileSync(LOG, JSON.stringify({ t: Date.now(), ...o }) + '\n');
const sse = (res, o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
const chunk = (delta, finish = null) => ({ id: 'cmpl-fake', object: 'chat.completion.chunk', created: 1, model: 'fake-model', choices: [{ index: 0, delta, finish_reason: finish }] });
const usage = { id: 'cmpl-fake', object: 'chat.completion.chunk', created: 1, model: 'fake-model', choices: [], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } };
let seq = 0;
http.createServer((req, res) => {
  if (req.method === 'GET') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-model', object: 'model', owned_by: 'fake' }] })); }
  let raw = ''; req.on('data', (d) => (raw += d));
  req.on('end', async () => {
    const id = ++seq; let body = {}; try { body = JSON.parse(raw); } catch {}
    const msgs = body.messages || []; const last = msgs[msgs.length - 1] || {};
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
    const text = typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content || '');
    const isTitle = /^Create a short title for:/.test(text);
    const mode = isTitle ? 'title' : (text.match(/\[(\w+)\]/) || [])[1] || 'normal';
    log({ id, ev: 'request', mode, stream: !!body.stream, nTools: (body.tools || []).length, nMsgs: msgs.length, lastRole: last.role, prev: body.previous_response_id || null });
    let closed = false; res.on('close', () => { closed = true; log({ id, ev: 'closed', mode }); });
    if (mode === 'fail500') { res.statusCode = 500; res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ error: { message: 'scripted upstream failure', type: 'server_error' } })); }
    if (mode === 'fail400') { res.statusCode = 400; res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ error: { message: 'scripted bad request', type: 'invalid_request_error' } })); }
    const wantsTool = (body.tools || []).some((t) => t.function?.name === 'journal') && last.role !== 'tool' && (mode === 'tool' || mode === 'toolslow');
    if (!body.stream) {
      res.setHeader('content-type', 'application/json');
      const message = wantsTool
        ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'journal', arguments: JSON.stringify({ mode: 'write', name: 'fake-model', content: 'char-entry' }) } }] }
        : { role: 'assistant', content: last.role === 'tool' ? 'TOOL_DONE' : 'PLAIN_REPLY one two three' };
      return res.end(JSON.stringify({ id: 'cmpl-fake', object: 'chat.completion', created: 1, model: 'fake-model', choices: [{ index: 0, message, finish_reason: wantsTool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    sse(res, chunk({ role: 'assistant', content: '' }));
    if (wantsTool) {
      sse(res, chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'journal', arguments: JSON.stringify({ mode: 'write', name: 'fake-model', content: 'char-entry' }) } }] }));
      sse(res, chunk({}, 'tool_calls')); sse(res, usage); res.write('data: [DONE]\n\n'); return res.end();
    }
    const slowWords = Array.from({ length: 80 }, (_, i) => `w${i}`);
    const words = mode === 'toolslow' && last.role === 'tool' ? slowWords : mode === 'slow' ? Array.from({ length: 80 }, (_, i) => `w${i}`) : mode === 'cut' ? ['CUT_A', 'CUT_B', 'CUT_C'] : last.role === 'tool' ? ['TOOL_DONE'] : ['PLAIN_REPLY', 'one', 'two', 'three'];
    for (const w of words) { if (closed) return; sse(res, chunk({ content: w + ' ' })); await new Promise((r) => setTimeout(r, mode === 'slow' || mode === 'toolslow' ? 200 : 10)); }
    if (mode === 'cut') { await new Promise((r) => setTimeout(r, 50)); log({ id, ev: 'destroy' }); return res.destroy(); }
    sse(res, chunk({}, 'stop')); sse(res, usage); res.write('data: [DONE]\n\n'); res.end();
  });
}).listen(PORT, '127.0.0.1', () => console.log('fake provider', PORT));
