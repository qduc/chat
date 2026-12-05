const BASE = 'http://127.0.0.1:4101/api';
const j = async (m, path, body, t) => (await fetch(BASE + path, { method: m, headers: { 'content-type': 'application/json', ...(t ? { authorization: 'Bearer ' + t } : {}) }, body: body ? JSON.stringify(body) : undefined })).json();
const reg = await j('POST', '/v1/auth/register', { email: `d${Date.now()}@x.io`, password: 'password123', displayName: 'D' });
const token = reg.tokens.accessToken;
await j('POST', '/v1/providers', { name: 'fake', provider_type: 'openai', base_url: 'http://127.0.0.1:9912/v1', api_key: 'x', is_default: true }, token);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function turn({ text, tools, abortAfterMs }) {
  const ac = new AbortController();
  const res = await fetch(BASE + '/v1/chat/completions', { method: 'POST', signal: ac.signal, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, 'x-agent-wire': '2' }, body: JSON.stringify({ model: 'fake-model', stream: true, messages: [{ role: 'user', content: text }], ...(tools ? { tools } : {}) }) });
  const dec = new TextDecoder(); let buf = ''; const seen = [];
  const t0 = Date.now(); setTimeout(() => ac.abort(), abortAfterMs);
  try { for await (const c of res.body) buf += dec.decode(c, { stream: true }); } catch { /* aborted */ }
  let convId = null;
  for (const block of buf.split('\n\n').filter(Boolean)) {
    const ev = (block.match(/^event: (.*)$/m) || [])[1]; const dl = (block.match(/^data: (.*)$/m) || [])[1]; if (!dl) continue; const d = JSON.parse(dl);
    if (ev) { convId = d._conversation?.id ?? convId; continue; }
    seen.push(d.kind + ':' + d.changes.map((c) => c.type + (c.payload.message ? '/' + c.payload.message.role : '')).join('+'));
  }
  return { convId, seen, ms: Date.now() - t0 };
}
const conv = async (id) => (await j('GET', `/v1/conversations/${id}`, null, token)).messages.map((m) => `${m.role}:${m.status}:${String(m.content).slice(0, 12)}…${String(m.content).slice(-4)}:len=${String(m.content).length}`);
const closed = async (mode) => (await (await import('node:fs')).promises.readFile('/tmp/char/provider.log', 'utf8')).split('\n').filter(Boolean).map(JSON.parse).filter((e) => e.ev === 'closed' && e.mode === mode).length;

console.log('--- A: wire TOOL turn, client disconnects after 3.0s (reply takes ~16s)');
const a = await turn({ text: 'go [toolslow]', tools: ['journal'], abortAfterMs: 3000 });
console.log('frames before disconnect:', JSON.stringify(a.seen));
console.log('immediately after disconnect:', JSON.stringify(await conv(a.convId)));
const closedBeforeA = await closed('toolslow');
await sleep(17000);
console.log('17s later (reload):         ', JSON.stringify(await conv(a.convId)));
console.log('provider saw upstream close during tool turn?', (await closed('toolslow')) - closedBeforeA, '(0 = kept running to the end; the final close after completion is counted once)');

console.log('--- B: wire PLAIN turn, client disconnects after 2.0s (reply takes ~16s)');
const b = await turn({ text: 'go [slow]', abortAfterMs: 2000 });
console.log('frames before disconnect:', JSON.stringify(b.seen));
await sleep(1500);
console.log('1.5s after disconnect:', JSON.stringify(await conv(b.convId)));
await sleep(3000);
console.log('later:               ', JSON.stringify(await conv(b.convId)), ' upstream closed events for slow:', await closed('slow'));
