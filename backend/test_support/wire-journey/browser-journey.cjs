/* global console, process, fetch, localStorage */
const { chromium } = require('/home/qduc/chat/backend/node_modules/playwright');
const fs = require('fs');
const WIRE = process.env.WIRE === '1';
const TAG = WIRE ? 'wire' : 'legacy';
const BASE = 'http://127.0.0.1:4101';
const OUT = '/tmp/char/out/p3'; fs.mkdirSync(OUT, { recursive: true }); fs.mkdirSync('/tmp/char/shots', { recursive: true });
const shot = (p, n) => p.screenshot({ path: `/tmp/char/shots/p3-${TAG}-${n}.png` });
const step = (s) => console.log('STEP', s);
const api = async (m, path, body, t) => { const r = await fetch(BASE + '/api' + path, { method: m, headers: { 'content-type': 'application/json', ...(t ? { authorization: 'Bearer ' + t } : {}) }, body: body ? JSON.stringify(body) : undefined }); return r.json(); };
(async () => {
  const email = `p3${TAG}${Date.now()}@x.io`, password = 'password123';
  const reg = await api('POST', '/v1/auth/register', { email, password, displayName: 'P3' });
  const token = reg.tokens.accessToken;
  await api('POST', '/v1/providers', { name: 'fake-ui', provider_type: 'openai', base_url: 'http://127.0.0.1:9912/v1', api_key: 'x', is_default: true }, token);
  const b = await chromium.launch({ executablePath: process.env.HOME + '/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome', args: ['--no-sandbox'] });
  const p = await b.newPage({ viewport: { width: 1280, height: 800 } });
  if (WIRE) await p.addInitScript(() => localStorage.setItem('chatforge.wire', '1'));
  const reqs = []; const bodies = [];
  p.on('request', (r) => { if (r.url().endsWith('/v1/chat/completions')) reqs.push({ wireHeader: r.headers()['x-agent-wire'] || null }); });
  p.on('response', async (r) => { if (r.url().endsWith('/v1/chat/completions')) { try { bodies.push({ status: r.status(), ct: r.headers()['content-type'], wire: r.headers()['x-agent-wire'] || null, text: await r.text() }); } catch (e) { bodies.push({ err: String(e) }); } } });
  const consoleErrors = []; p.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 200)); });
  await p.goto(BASE + '/'); await p.waitForTimeout(2500);
  step(`[${TAG}] sign in through the UI`);
  await p.getByPlaceholder('Enter your email').fill(email); await p.getByPlaceholder('Enter your password').fill(password);
  await p.getByRole('button', { name: 'Sign in' }).click(); await p.waitForTimeout(3500);
  await p.getByRole('combobox', { name: 'Model' }).click(); await p.getByText('fake-model').first().click();
  const box = p.getByPlaceholder('Type your message...');
  const send = async (t) => { await box.fill(t); await box.press('Enter'); };
  const count = async (s) => (await p.locator('body').innerText()).split(s).length - 1;
  step('1. tool chat');
  await p.getByRole('button', { name: 'Tools' }).click(); await p.getByText('journal', { exact: true }).first().click(); await p.keyboard.press('Escape'); await p.waitForTimeout(300);
  await send('please journal this [tool]'); await p.getByText('TOOL_DONE').first().waitFor({ timeout: 20000 }); await p.waitForTimeout(1500); await shot(p, '1-tool');
  console.log('live view: TOOL_DONE occurrences =', await count('TOOL_DONE'));
  step('2. plain message in a new chat');
  await p.getByRole('button', { name: 'New chat' }).click().catch(async () => p.locator('button[aria-label*="New" i]').first().click()); await p.waitForTimeout(800);
  await p.getByRole('button', { name: /^Tools/ }).click(); await p.getByRole('button', { name: 'Clear', exact: true }).click(); await p.keyboard.press('Escape'); await p.waitForTimeout(300);
  await send('hello there [normal]'); await p.getByText('PLAIN_REPLY').first().waitFor({ timeout: 20000 }); await p.waitForTimeout(1500); await shot(p, '2-plain');
  step('3. reload and reopen');
  await p.reload(); await p.waitForTimeout(3500);
  const convs = await api('GET', '/v1/conversations', null, token); const list = convs.items || convs.conversations || convs;
  for (const c of list) { const full = await api('GET', `/v1/conversations/${c.id}`, null, token); console.log(' conv', c.id.slice(0, 8), JSON.stringify((full.messages || []).map((m) => `${m.role}:${m.status}:${String(m.content).slice(0, 24)}:tc=${(m.tool_calls || []).length}`))); }
  const side = await p.locator('aside, nav').first().innerText().catch(() => ''); console.log('SIDEBAR>', side.replace(/\n+/g, ' | ').slice(0, 200));
  await p.getByText('PLAIN_REPLY one two three').nth(1).click(); await p.waitForTimeout(1800); await shot(p, '3-reopened-tool');
  console.log('reopened tool chat: TOOL_DONE occurrences =', await count('TOOL_DONE'), ' journal mentions =', await count('journal'));
  console.log('page console errors:', JSON.stringify(consoleErrors));
  console.log('chat/completions requests:', reqs.length, JSON.stringify(reqs));
  bodies.forEach((x, i) => {
    fs.writeFileSync(`${OUT}/${TAG}-${i}.sse`, x.text || '');
    const kinds = {}; let accepted = [], chunks = 0, named = [];
    for (const block of (x.text || '').split('\n\n').filter(Boolean)) {
      const ev = (block.match(/^event: (.*)$/m) || [])[1]; const idl = (block.match(/^id: (.*)$/m) || [])[1]; const dl = (block.match(/^data: (.*)$/m) || [])[1];
      if (ev) { named.push(ev); continue; } let d; try { d = JSON.parse(dl); } catch { continue; }
      if (d.schemaVersion === 2) { kinds[d.kind] = (kinds[d.kind] || 0) + 1; if (d.kind === 'accepted') accepted.push({ id: idl, seq: d.seq, changes: d.changes.map((c) => c.type + (c.payload.message ? ':' + c.payload.message.role : '')) }); else (kinds.liveTypes ||= []).push(...d.changes.map((c) => c.type)); }
      else if (d.choices) chunks++;
    }
    console.log(`resp[${i}] status=${x.status} ct=${x.ct} x-agent-wire=${x.wire} envelopes=${JSON.stringify(kinds)} chat.completion chunks=${chunks} named=${JSON.stringify(named)} accepted=${JSON.stringify(accepted)}`);
  });
  await b.close();
})().catch((e) => { console.error(e); process.exit(1); });
