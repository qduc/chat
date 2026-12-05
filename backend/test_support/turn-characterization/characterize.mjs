// Characterization: drives the real backend over HTTP and records normalized behaviour
// (SSE kinds, JSON bodies, persisted messages, upstream request counts) per scenario.
// usage: node characterize.mjs <label> [scenario-filter]   (see README.md)
import fs from 'node:fs';
const BASE = process.env.BASE || 'http://127.0.0.1:4101/api';
const label = process.argv[2] || 'baseline'; const filter = process.argv[3] || '';
const DIR = process.env.CHAR_DIR || '/tmp/char';
const OUT = `${DIR}/out/${label}`; fs.mkdirSync(OUT, { recursive: true });
const jfetch = async (method, path, body, token, headers = {}) => {
  const r = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { status: r.status, body: j, text: t };
};
const email = `char-${label}-${Date.now()}@x.io`;
const reg = await jfetch('POST', '/v1/auth/register', { email, password: 'password123', displayName: 'c' });
const token = reg.body.tokens.accessToken;
const prov = await jfetch('POST', '/v1/providers', { name: 'fake-' + label, provider_type: 'openai', base_url: 'http://127.0.0.1:9912/v1', api_key: 'x', is_default: true }, token);
const providerId = prov.body.id;
const norm = (v) => JSON.parse(JSON.stringify(v, (k, x) => {
  if (typeof x === 'string') return x.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>').replace(/chatcmpl-\d+/g, 'chatcmpl-<n>').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<ts>').replace(/req_\w+/g, 'req_<n>');
  if (['created', 'created_at', 'updated_at', 'timestamp', 'seq', 'duration_ms', 'latency_ms', 'retryAfterMs', 'id'].includes(k) && typeof x === 'number') return '<n>';
  return x;
}));
const provLog = () => fs.existsSync(`${DIR}/provider.log`) ? fs.readFileSync(`${DIR}/provider.log`, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
async function readSse(res, { abortAfterMs, onEvent } = {}) {
  const events = []; const dec = new TextDecoder(); let buf = ''; const t0 = Date.now();
  const reader = res.body.getReader(); let pending = null;
  outer: while (true) {
    if (abortAfterMs && Date.now() - t0 > abortAfterMs) break;
    pending = pending || reader.read();
    const r = await Promise.race([pending, new Promise((res2) => setTimeout(() => res2({ idle: true }), 100))]);
    if (r.idle) continue; pending = null;
    if (r.done) break; buf += dec.decode(r.value, { stream: true });
    let i; while ((i = buf.indexOf('\n\n')) >= 0) { const frame = buf.slice(0, i); buf = buf.slice(i + 2);
      const d = frame.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
      if (!d) continue; if (d === '[DONE]') events.push('[DONE]'); else { try { events.push(JSON.parse(d)); } catch { events.push({ unparsed: d }); } }
      onEvent?.(events[events.length - 1]);
    }
  }
  try { await reader.cancel(); } catch {}
  return events;
}
const summarize = (events) => {
  // Collapse streaming deltas to what a client would show, keep the rest verbatim in order.
  let content = ''; let reasoning = ''; const kinds = [];
  for (const e of events) {
    if (e === '[DONE]') { kinds.push('[DONE]'); continue; }
    if (e._conversation) { kinds.push('_conversation'); continue; }
    if (e.type) { kinds.push(e.type); continue; }
    const c = e.choices?.[0]; if (!c) { kinds.push('usage/other'); continue; }
    if (c.delta?.content) { content += c.delta.content; if (kinds[kinds.length - 1] !== 'content') kinds.push('content'); }
    if (c.delta?.reasoning_content) reasoning += c.delta.reasoning_content;
    if (c.delta?.tool_calls) kinds.push('tool_calls');
    if (c.delta?.tool_output) kinds.push('tool_output');
    if (c.finish_reason) kinds.push('finish:' + c.finish_reason);
  }
  return { content, reasoning, kinds };
};
async function send({ conversationId, text, stream = true, tools, clientRequestId, abortAfterMs, stopAfterMs }) {
  const body = { model: 'fake-model', provider_id: providerId, messages: [{ role: 'user', content: text }], stream, ...(conversationId ? { conversation_id: conversationId } : {}), ...(tools ? { tools } : {}), ...(clientRequestId ? { client_request_id: clientRequestId } : {}) };
  const r = await fetch(BASE + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, ...(clientRequestId ? { 'x-client-request-id': clientRequestId } : {}) }, body: JSON.stringify(body) });
  if (!stream) { const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { status: r.status, json: j, conversationId: j?._conversation?.id || conversationId }; }
  let convId = conversationId; let stopRes; let stopP;
  if (stopAfterMs) setTimeout(() => { stopP = jfetch('POST', '/v1/chat/completions/stop', { request_id: clientRequestId }, token).then((x) => (stopRes = x)); }, stopAfterMs);
  const events = await readSse(r, { abortAfterMs, onEvent: (e) => { if (e?._conversation?.id) convId = e._conversation.id; } });
  if (stopP) await stopP;
  return { status: r.status, events, conversationId: convId, stopRes };
}
const history = async (id) => { const r = await jfetch('GET', `/v1/conversations/${id}`, null, token); const ms = r.body?.messages || []; return ms.map((m) => ({ role: m.role, status: m.status, content: typeof m.content === 'string' ? m.content : m.content, tool_calls: m.tool_calls?.map((t) => t.function?.name), finish: m.finish_reason })); };
const J = ['journal'];
const scenarios = {};
for (const path of ['plain', 'tool']) {
  const tools = path === 'tool' ? J : undefined; const m = (mode) => (path === 'tool' && mode === 'normal' ? '[tool]' : `[${mode}]`);
  for (const stream of [true, false]) {
    const s = stream ? 'sse' : 'json';
    scenarios[`${path}_normal_${s}`] = async () => { const a = await send({ text: `hi ${m('normal')}`, stream, tools }); return { a, hist: await history(a.conversationId) }; };
    scenarios[`${path}_fail500_${s}`] = async () => { const a = await send({ text: `hi [fail500]`, stream, tools }); return { a, hist: await history(a.conversationId) }; };
    scenarios[`${path}_fail400_${s}`] = async () => { const a = await send({ text: `hi [fail400]`, stream, tools }); return { a, hist: await history(a.conversationId) }; };
  }
  scenarios[`${path}_cut_sse`] = async () => { const a = await send({ text: `hi [cut]`, tools }); return { a, hist: await history(a.conversationId) }; };
  scenarios[`${path}_continue_sse`] = async () => { const a = await send({ text: `first ${m('normal')}`, tools }); const b = await send({ conversationId: a.conversationId, text: `second ${m('normal')}`, tools }); return { a, b, hist: await history(a.conversationId) }; };
  scenarios[`${path}_cancel_then_followup`] = async () => {
    const a = await send({ text: `hi [slow]`, tools, clientRequestId: `req_${path}_cancel`, stopAfterMs: 700 });
    await new Promise((r) => setTimeout(r, 800));
    const b = await send({ conversationId: a.conversationId, text: `after cancel ${m('normal')}`, tools });
    return { a, b, hist: await history(a.conversationId) };
  };
}
const results = {};
for (const [name, fn] of Object.entries(scenarios)) {
  if (filter && !name.includes(filter)) continue;
  const before = provLog().length; const t0 = Date.now();
  let res; try { res = await fn(); } catch (e) { res = { error: String(e) }; }
  await new Promise((r) => setTimeout(r, 600));
  const pl = provLog().slice(before).filter((e) => e.ev === 'request' && e.mode !== 'title').map((e) => ({ mode: e.mode, stream: e.stream, nTools: e.nTools, nMsgs: e.nMsgs, lastRole: e.lastRole, prev: e.prev }));
  const out = { providerRequests: pl };
  for (const k of ['a', 'b']) if (res[k]) out[k] = { status: res[k].status, ...(res[k].events ? { sse: summarize(res[k].events), rawEventCount: res[k].events.length } : { json: res[k].json }), stopRes: res[k].stopRes?.body };
  out.history = res.hist; if (res.error) out.error = res.error;
  results[name] = norm(out);
  fs.writeFileSync(`${OUT}/${name}.json`, JSON.stringify(results[name], null, 2));
  console.log(name.padEnd(28), `${((Date.now() - t0) / 1000).toFixed(1)}s`, 'upstream reqs:', pl.length, 'hist:', (res.hist || []).map((h) => `${h.role}:${h.status}`).join(','));
}
