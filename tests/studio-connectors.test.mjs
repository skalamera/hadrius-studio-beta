// The Studio page's Connectors pill and modal (extension/studio-connectors.js) in a real Chromium with the REAL unpacked
// extension. The /connectors routes are answered by the REAL tools/connectors.mjs running in this process with fakes:
// a TEMP .env, fake checks, a recording execFile (Terminal is never opened) and a fake fetch (no Google, Pylon or
// ElevenLabs). Every other http://127.0.0.1:8787 request gets a tiny synthetic bridge; anything Playwright cannot route
// goes to a catch-all proxy answering 503, so nothing reaches the live bridge.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createConnectors, terminalArgv } from '../tools/connectors.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(ROOT, 'extension');
const SHOTS = path.join(process.env.HOME, '.hermes/cache/scratch');
const GOOD_PYLON = 'pylon_api_GOODTOKEN_1234567890abcdef';
const BAD_PYLON = 'pylon_api_BADTOKEN_0000000000000000';
const GOOD_EL = 'sk_0123456789abcdef0123456789abcdef0123456789abcdef';
const NEW_REFRESH = '1//NEW-refresh-token-0123456789';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function world({ all = true, bridgeUp = true } = {}) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'studio-conn-'));
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath, '# temp test .env\nSTUDIO_USER=test\n', { mode: 0o600 });
  const profileDir = path.join(dir, 'profile');
  fs.mkdirSync(profileDir);
  const env = { GOOGLE_CLIENT_ID: 'cid.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'gsecret-value-123' };
  const w = { dir, envPath, env, bridgeUp, requests: [], spawned: [], fetched: [], origins: [],
    claude: { loggedIn: all, checkedAt: Date.now(), detail: all ? null : "Claude isn't connected on this Mac." },
    codebase: { connected: true, checkedAt: Date.now() } };
  if (all) Object.assign(env, { GOOGLE_REFRESH_TOKEN: NEW_REFRESH, PYLON_API_TOKEN: GOOD_PYLON, ELEVENLABS_API_KEY: GOOD_EL });
  else env.ELEVENLABS_API_KEY = GOOD_EL;
  const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  w.connectors = createConnectors({
    repoRoot: '/Users/test/hadrius-studio', envPath, profileDir, port: 8787, env, getEnv: (k) => String(env[k] || '').trim(),
    checks: {
      claude: async () => ({ ...w.claude, checkedAt: Date.now() }),
      codebase: async () => ({ ...w.codebase, checkedAt: Date.now() }),
      drive: async () => ({ connected: env.GOOGLE_REFRESH_TOKEN === NEW_REFRESH, checkedAt: Date.now(), detail: env.GOOGLE_REFRESH_TOKEN ? 'Google Drive token refresh failed: invalid_grant' : null }),
      pylon: async () => (env.PYLON_API_TOKEN ? { connected: env.PYLON_API_TOKEN === GOOD_PYLON, checkedAt: Date.now(), detail: 'Pylon API returned HTTP 401' } : { connected: false, checkedAt: Date.now(), detail: 'PYLON_API_TOKEN is not set in .env' }),
    },
    codebaseMissingHint: 'missing', execFile: (cmd, args, opts, cb) => { w.spawned.push([cmd, args]); setImmediate(() => cb(null)); },
    fetchImpl: async (url, init = {}) => {
      const u = String(url); w.fetched.push(u);
      if (u.startsWith('https://api.usepylon.com/')) return init.headers.Authorization === `Bearer ${GOOD_PYLON}` ? json(200, {}) : json(401, {});
      if (u === 'https://api.elevenlabs.io/v1/user/subscription') return init.headers['xi-api-key'] === GOOD_EL ? json(200, { character_limit: 100000, character_count: 2500 }) : json(401, {});
      if (u === 'https://oauth2.googleapis.com/token') return json(200, { refresh_token: NEW_REFRESH, access_token: 'ya29.x' });
      throw new Error(`unexpected fetch ${u}`);
    },
  });
  const server = http.createServer((req, res) => { res.setHeader('Access-Control-Allow-Origin', '*'); w.connectors.handle(req, res, new URL(req.url, 'http://x')); });
  w.ready = new Promise((r) => server.listen(0, '127.0.0.1', r));
  // Forward one request to the real module, with the browser's own Origin and Content-Type.
  w.forward = async (method, u, headers, body) => {
    await w.ready;
    return new Promise((resolve, reject) => {
      const h = { host: '127.0.0.1:8787' };
      for (const k of ['origin', 'content-type']) if (headers[k]) h[k] = headers[k];
      if (body != null) h['content-length'] = Buffer.byteLength(body);
      const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: u.pathname + u.search, headers: h }, (res) => {
        const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      r.on('error', reject); if (body != null) r.write(body); r.end();
    });
  };
  w.close = () => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return w;
}

async function launch(t, w) {
  const escaped = [];
  const proxy = http.createServer((req, res) => { escaped.push(`${req.method} ${req.url}`); res.writeHead(503, { 'Access-Control-Allow-Origin': '*' }); res.end('{"ok":false}'); });
  proxy.on('connect', (req, sock) => { sock.on('error', () => {}); sock.end('HTTP/1.1 403 Forbidden\r\n\r\n'); });
  proxy.on('connection', (sock) => sock.on('error', () => {}));
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'studio-conn-prof-'));
  const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: true, viewport: { width: 1440, height: 900 },
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, `--proxy-server=http://127.0.0.1:${proxy.address().port}`, '--proxy-bypass-list=<-loopback>', '--disable-background-networking', '--disable-component-update'] });
  t.after(async () => { await ctx.close(); proxy.close(); fs.rmSync(dir, { recursive: true, force: true }); w.close(); });
  const errors = [], opened = [];
  await ctx.route('**/*', async (route) => {
    const req = route.request(), u = req.url();
    if (/^(chrome-extension|data|blob):|^about:blank/.test(u)) return route.continue();
    if (u.startsWith('https://accounts.google.com/')) { opened.push(u); return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Google (fake)</title>' }); }
    if (!u.startsWith('http://127.0.0.1:8787/')) return route.abort();
    const url = new URL(u);
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,DELETE' };
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    w.requests.push({ method: req.method(), path: url.pathname + url.search, body: req.postData() || null });
    if (url.pathname === '/health') return w.bridgeUp ? route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: '{"ok":true,"product":"hadrius-studio-beta","loggedIn":true}' }) : route.fulfill({ status: 503, headers: cors, body: '' });
    if (!w.bridgeUp) return route.fulfill({ status: 503, headers: cors, body: '' });
    if (url.pathname === '/connectors' || url.pathname.startsWith('/connectors/')) {
      const headers = await req.allHeaders();
      w.origins.push({ method: req.method(), path: url.pathname, origin: headers.origin || null });
      const r = await w.forward(req.method(), url, headers, req.postData());
      const out = { ...cors }; for (const k of ['content-type', 'access-control-allow-origin']) if (r.headers[k]) out[k] = r.headers[k];
      if (!r.headers['access-control-allow-origin']) delete out['Access-Control-Allow-Origin'];
      return route.fulfill({ status: r.status, headers: out, body: r.body });
    }
    if (url.pathname === '/motion') return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: '{"ok":true,"enabled":true,"items":[]}' });
    if (url.pathname === '/version') return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: '{"ok":true,"version":"0.1.0+9.abcdef0"}' });
    if (url.pathname === '/pylon/articles') return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: '{"ok":true,"modules":{}}' });
    if (url.pathname === '/motion/open') return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: '{"ok":true,"enabled":true,"items":[],"job":{"status":"idle"}}' });
    return route.fulfill({ status: 404, headers: cors, contentType: 'application/json', body: '{"ok":false,"code":"not_found","error":"not found"}' });
  });
  ctx.on('page', (p) => p.on('pageerror', (e) => errors.push(e.message)));
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const id = sw.url().split('/')[2];
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`chrome-extension://${id}/studio.html#create`);
  return { ctx, page, errors, escaped, opened, id };
}
const until = (page, fn, arg, timeout = 20000) => page.waitForFunction(fn, arg, { timeout });
const pill = async (page) => { await sleep(400); return page.evaluate(() => { const b = document.querySelector('#svConnBtn'); const d = b.querySelector('.sv-conn-dot'); const cs = getComputedStyle(d); return { state: b.dataset.state, title: b.title, bg: cs.backgroundColor, glow: cs.boxShadow }; }); };
async function headerShot(page, name) {
  await page.screenshot({ path: path.join(SHOTS, name), clip: { x: 0, y: 0, width: 1440, height: 120 } }).catch(() => {});
}
const noSecretInDom = (page, secrets) => page.evaluate((list) => {
  const html = document.documentElement.outerHTML;
  const values = [...document.querySelectorAll('input,textarea')].map((e) => e.value).join('\n');
  return list.filter((s) => html.includes(s) || values.includes(s) || document.body.innerText.includes(s));
}, secrets);

test('green: every connection connected', async (t) => {
  const w = world({ all: true }), env = await launch(t, w);
  await until(env.page, () => document.querySelector('#svConnBtn')?.dataset.state === 'all');
  const p = await pill(env.page);
  assert.equal(p.title, 'All 7 connected');
  assert.equal(p.bg, 'rgb(60, 162, 120)'); assert.match(p.glow, /rgba\(60, 162, 120, 0\.55\)/);
  // The pill sits right after the Bridge indicator, on the same row.
  const geo = await env.page.evaluate(() => { const a = document.querySelector('#svBridge').getBoundingClientRect(), b = document.querySelector('#svConnBtn').getBoundingClientRect(); return { gap: b.left - a.right, dy: Math.abs((a.top + a.height / 2) - (b.top + b.height / 2)), right: b.right, txt: document.querySelector('#svBridge').textContent }; });
  assert.equal(geo.txt, 'Bridge connected');
  assert.ok(geo.gap > 4 && geo.gap < 24, `gap ${geo.gap}`); assert.ok(geo.dy < 3); assert.ok(geo.right <= 1440 - 12);
  await headerShot(env.page, 'connectors-header-green.png');
  // Chrome sends no Origin on the extension page's GETs (hence POST for anything that changes state or starts OAuth).
  assert.ok(w.origins.length && w.origins.every((o) => o.origin === null && o.method === 'GET'), JSON.stringify(w.origins.slice(0, 3)));
  assert.deepEqual(w.requests.filter((r) => r.method !== 'GET'), []);
  assert.deepEqual(env.errors, []);
});

test('red: bridge down (and the Retry/Copy fix in the modal)', async (t) => {
  const w = world({ all: true, bridgeUp: false }), env = await launch(t, w);
  await until(env.page, () => document.querySelector('#svConnBtn')?.dataset.state === 'none');
  const p = await pill(env.page);
  assert.equal(p.title, '0 of 7 connected: the bridge is not answering');
  assert.equal(p.bg, 'rgb(192, 57, 43)'); assert.match(p.glow, /rgba\(192, 57, 43, 0\.5\)/);
  await headerShot(env.page, 'connectors-header-red.png');
  await env.page.click('#svConnBtn');
  await until(env.page, () => document.querySelector('.cx-row[data-id=bridge] .cx-fix code'));
  const rows = await env.page.evaluate(() => [...document.querySelectorAll('.cx-row')].map((r) => [r.dataset.id, r.dataset.status, !!r.querySelector('[data-cx=connect]')]));
  assert.deepEqual(rows, [['bridge', 'disconnected', false], ...['claude', 'codebase', 'drive', 'pylon', 'elevenlabs', 'signin'].map((id) => [id, 'unknown', false])]);
  assert.equal(await env.page.textContent('.cx-row[data-id=bridge] .cx-fix code'), 'launchctl kickstart -k gui/$(id -u)/com.kbstudio.aibridge');
  await sleep(300);
  await env.page.screenshot({ path: path.join(SHOTS, 'connectors-modal-bridge-down.png') }).catch(() => {});
  // Retry once the bridge is back: everything turns green.
  w.bridgeUp = true;
  await env.page.click('.cx-row[data-id=bridge] [data-cx=retry]');
  await until(env.page, () => document.querySelector('#svConnBtn').dataset.state === 'all' && document.querySelectorAll('.cx-chip[data-status=connected]').length === 7);
  assert.ok(w.requests.some((r) => r.path === '/connectors?fresh=1'));
  assert.deepEqual(env.errors, []);
});

test('yellow: some connected; modal a11y, Terminal connect + 3 s re-check, Drive OAuth, Pylon paste-token, no secret in the DOM', async (t) => {
  const w = world({ all: false }), env = await launch(t, w);
  await until(env.page, () => document.querySelector('#svConnBtn')?.dataset.state === 'some');
  let p = await pill(env.page);
  assert.equal(p.title, '4 of 7 connected: Claude, Drive and Pylon need attention');
  assert.equal(p.bg, 'rgb(224, 161, 6)'); assert.match(p.glow, /rgba\(224, 161, 6, 0\.55\)/);
  await headerShot(env.page, 'connectors-header-yellow.png');

  // ---- open: dialog semantics, focus inside, focus trap, Escape returns focus to the pill
  await env.page.focus('#svConnBtn');
  await env.page.keyboard.press('Enter');
  await until(env.page, () => !document.querySelector('#svConn').hidden && document.querySelectorAll('.cx-row').length === 7 && document.querySelector('.cx-row[data-id=claude]').dataset.status === 'disconnected');
  assert.deepEqual(await env.page.evaluate(() => { const d = document.querySelector('#svConn [role=dialog]'); return [d.getAttribute('aria-modal'), document.querySelector(`#${d.getAttribute('aria-labelledby')}`).textContent, document.activeElement.id, document.querySelector('#svConnBtn').getAttribute('aria-expanded')]; }), ['true', 'Connectors', 'svConnClose', 'true']);
  for (let i = 0; i < 25; i++) {
    await env.page.keyboard.press(i % 3 ? 'Tab' : 'Shift+Tab');
    assert.ok(await env.page.evaluate(() => document.querySelector('#svConn .cx-modal').contains(document.activeElement)), `focus left the dialog at step ${i}`);
  }
  const rows = await env.page.evaluate(() => [...document.querySelectorAll('.cx-row')].map((r) => ({ id: r.dataset.id, status: r.dataset.status, icon: r.querySelector('.cx-icon').getAttribute('src'), action: r.querySelector('[data-cx=connect]')?.textContent || null, purpose: !!r.querySelector('.cx-purpose') })));
  assert.deepEqual(rows.map((r) => [r.id, r.status, r.action]), [['bridge', 'connected', null], ['claude', 'disconnected', 'Connect'], ['codebase', 'connected', 'Reconnect'], ['drive', 'disconnected', 'Connect'], ['pylon', 'disconnected', 'Connect'], ['elevenlabs', 'connected', 'Replace key'], ['signin', 'connected', 'Reconnect']]);
  assert.deepEqual(rows.map((r) => r.icon), ['icons/status/bridge-connected.svg', 'icons/status/claude-disconnected.svg', 'icons/status/codebase-connected.svg', 'icons/status/drive-disconnected.svg', 'icons/status/pylon-disconnected.svg', 'icons/elevenlabs.png', 'icons/favicon.png']);
  assert.ok(rows.every((r) => r.purpose));
  assert.match(await env.page.textContent('.cx-row[data-id=elevenlabs] .cx-detail'), /97,500 of 100,000 characters left this month/);
  assert.match(await env.page.textContent('.cx-row[data-id=signin] .cx-detail'), /not that it is still valid/);
  await env.page.evaluate(() => { document.querySelector('#svConnList').scrollTop = 0; document.querySelector('#svConnClose').focus(); });
  await sleep(300);
  await env.page.screenshot({ path: path.join(SHOTS, 'connectors-modal-mixed.png') }).catch(() => {});
  await env.page.keyboard.press('Escape');
  await until(env.page, () => document.querySelector('#svConn').hidden);
  assert.equal(await env.page.evaluate(() => [document.activeElement.id, document.querySelector('#svConnBtn').getAttribute('aria-expanded')].join()), 'svConnBtn,false');

  // ---- Claude: Connect opens Terminal through the bridge (fixed argv), then re-checks every 3 s with fresh=claude
  await env.page.click('#svConnBtn');
  await until(env.page, () => document.querySelector('.cx-row[data-id=claude] [data-cx=connect]'));
  const t0 = Date.now();
  await env.page.click('.cx-row[data-id=claude] [data-cx=connect]');
  await until(env.page, () => /Finish signing in in the Terminal window/.test(document.querySelector('.cx-row[data-id=claude] .cx-note')?.textContent || ''));
  assert.deepEqual(w.spawned, [terminalArgv('claude auth login')]);
  assert.equal(w.requests.filter((r) => r.path === '/connectors/claude/connect' && r.method === 'POST').length, 1);
  await sleep(6800);
  const polls = w.requests.filter((r) => r.path === '/connectors?fresh=claude').length;
  assert.ok(polls >= 2 && polls <= 3, `3 s re-checks: ${polls} in ~7 s`);
  assert.match(await env.page.textContent('.cx-row[data-id=claude] .cx-top'), /Checking every 3 s/);
  w.claude = { loggedIn: true };
  await until(env.page, () => document.querySelector('.cx-row[data-id=claude]').dataset.status === 'connected' && /Claude is connected/.test(document.querySelector('.cx-row[data-id=claude] .cx-note')?.textContent || ''), null, 8000);
  const after = w.requests.filter((r) => r.path === '/connectors?fresh=claude').length;
  await sleep(3500);
  assert.equal(w.requests.filter((r) => r.path === '/connectors?fresh=claude').length, after, 'fast polling stops once connected');
  assert.ok(Date.now() - t0 < 30000);

  // ---- Drive: Connect gets the OAuth URL from the bridge and opens it in a new tab; the callback saves the token
  await env.page.click('.cx-row[data-id=drive] [data-cx=connect]');
  await until(env.page, () => /tab that opened/.test(document.querySelector('.cx-row[data-id=drive] .cx-note')?.textContent || ''));
  for (let i = 0; i < 40 && !env.opened.length; i++) await sleep(100);
  assert.equal(env.opened.length, 1);
  const auth = new URL(env.opened[0]);
  assert.equal(auth.searchParams.get('redirect_uri'), 'http://127.0.0.1:8787/connectors/drive/callback');
  assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
  // Google redirects back: the callback page (real module) says connected, the temp .env has the token, the modal turns Drive green.
  const cb = await env.ctx.newPage();
  await cb.goto(`http://127.0.0.1:8787/connectors/drive/callback?code=GOODCODE&state=${auth.searchParams.get('state')}`);
  assert.match(await cb.textContent('body'), /Google Drive is connected\. You can close this tab\./);
  await cb.close();
  assert.match(fs.readFileSync(w.envPath, 'utf8'), /^# temp test \.env\nSTUDIO_USER=test\nGOOGLE_REFRESH_TOKEN=1\/\/NEW-refresh-token-0123456789\n$/);
  await until(env.page, () => document.querySelector('.cx-row[data-id=drive]').dataset.status === 'connected', null, 10000);

  // ---- Pylon: paste a wrong token -> refused, nothing saved; the right one -> saved, connected, gone from the DOM
  await env.page.click('.cx-row[data-id=pylon] [data-cx=connect]');
  await until(env.page, () => document.activeElement?.matches('[data-cx-form=pylon] input[type=password]'));
  assert.equal(await env.page.getAttribute('[data-cx-form=pylon] input', 'placeholder'), 'Paste your Pylon API token');
  await env.page.screenshot({ path: path.join(SHOTS, 'connectors-modal-pylon-form.png') }).catch(() => {});
  await env.page.keyboard.type(BAD_PYLON);
  await env.page.keyboard.press('Enter');
  await until(env.page, () => /Pylon did not accept this token \(HTTP 401\)\. Nothing was saved\./.test(document.querySelector('.cx-row[data-id=pylon] .cx-note')?.textContent || ''));
  assert.ok(!fs.readFileSync(w.envPath, 'utf8').includes('PYLON_API_TOKEN'));
  await env.page.fill('[data-cx-form=pylon] input', GOOD_PYLON);
  await env.page.click('[data-cx-form=pylon] button[type=submit]');
  await until(env.page, () => document.querySelector('.cx-row[data-id=pylon]').dataset.status === 'connected' && !document.querySelector('[data-cx-form=pylon]'));
  assert.match(await env.page.textContent('.cx-row[data-id=pylon] .cx-note'), /Saved\. Pylon is connected\./);
  assert.match(fs.readFileSync(w.envPath, 'utf8'), new RegExp(`\\nPYLON_API_TOKEN=${GOOD_PYLON}\\n$`));
  assert.equal(fs.statSync(w.envPath).mode & 0o777, 0o600);
  const posted = w.requests.filter((r) => r.path === '/connectors/pylon');
  assert.equal(posted.length, 2); assert.deepEqual(JSON.parse(posted[1].body), { token: GOOD_PYLON });

  // ---- ElevenLabs: Replace key -> paste -> saved
  await env.page.click('.cx-row[data-id=elevenlabs] [data-cx=connect]');
  await env.page.fill('[data-cx-form=elevenlabs] input', GOOD_EL);
  await env.page.click('[data-cx-form=elevenlabs] button[type=submit]');
  await until(env.page, () => /Saved\. ElevenLabs is connected\./.test(document.querySelector('.cx-row[data-id=elevenlabs] .cx-note')?.textContent || ''));

  // Everything is connected now: green, and no secret anywhere in the page.
  await until(env.page, () => document.querySelector('#svConnBtn').dataset.state === 'all');
  p = await pill(env.page);
  assert.equal(p.title, 'All 7 connected');
  assert.deepEqual(await noSecretInDom(env.page, [GOOD_PYLON, BAD_PYLON, GOOD_EL, NEW_REFRESH, 'gsecret-value-123']), []);
  // Check again re-reads everything fresh.
  await env.page.click('#svConnCheck');
  await until(env.page, () => !document.querySelector('#svConnCheck').disabled);
  assert.ok(w.requests.some((r) => r.path === '/connectors?fresh=1'));
  // Close with the ✕: focus back on the pill, no secret left in the (now emptied) modal either.
  await env.page.click('#svConnClose');
  assert.equal(await env.page.evaluate(() => document.activeElement.id), 'svConnBtn');
  assert.deepEqual(await noSecretInDom(env.page, [GOOD_PYLON, BAD_PYLON, GOOD_EL, NEW_REFRESH]), []);
  // Every POST (Terminal, OAuth start, keys) carried the extension's own Origin: the module's guard accepted them.
  const posts = w.origins.filter((o) => o.method === 'POST');
  assert.deepEqual([...new Set(posts.map((o) => o.path))].sort(), ['/connectors/claude/connect', '/connectors/drive/start', '/connectors/elevenlabs', '/connectors/pylon']);
  assert.ok(posts.every((o) => o.origin === `chrome-extension://${env.id}`));
  assert.deepEqual(w.fetched.filter((u) => !/^https:\/\/(api\.usepylon\.com|api\.elevenlabs\.io|oauth2\.googleapis\.com)\//.test(u)), []);
  assert.deepEqual(env.errors, []);
});

test('the pill polls every 60 s with one request in flight', async (t) => {
  const w = world({ all: true }), env = await launch(t, w);
  await until(env.page, () => document.querySelector('#svConnBtn')?.dataset.state === 'all');
  const src = fs.readFileSync(path.join(EXT, 'studio-connectors.js'), 'utf8');
  assert.match(src, /SLOW_MS = 60000/); assert.match(src, /FAST_MS = 3000, FAST_FOR_MS = 3 \* 60 \* 1000/);
  // Many refreshes at once share one request.
  const before = w.requests.filter((r) => r.path === '/connectors').length;
  await env.page.evaluate(() => Promise.all([1, 2, 3, 4, 5].map(() => window.studioConnectors.refresh())));
  assert.equal(w.requests.filter((r) => r.path === '/connectors').length - before, 1);
  assert.deepEqual(env.errors, []);
});
