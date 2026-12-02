// Studio dark mode (extension/studio-theme.js + studio-dark.css) in a real Chromium with the REAL unpacked extension and a
// synthetic bridge (every http://127.0.0.1:8787 request is answered here; anything else is aborted or goes to a 503
// catch-all proxy, so nothing reaches a live bridge). Covers: the header toggle (top right, aria-pressed, title),
// localStorage persistence across a reload, following prefers-color-scheme until the user chooses, the embedded side
// panel views following the theme (on load and on toggle), the Motion preview iframe left alone, WCAG contrast of every
// visible text in every view, no horizontal overflow, and the real side panel pixel-identical to HEAD.
// Screenshots: ~/.hermes/cache/scratch/dark-*.png.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { generate, currentBlock, contrast } from './studio-dark-gen.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(ROOT, 'extension');
const SHOTS = path.join(os.homedir(), '.hermes/cache/scratch');
const A = 'el:AAAAAAAAAAAAAAAAAAAA', B = 'el:BBBBBBBBBBBBBBBBBBBB';
const DRAFT = 'd0123456789ab';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAJCAIAAAC0SDtlAAAAEklEQVR4nGNgGAWjYBSMAggAAAQQAAGFP6pVAAAAAElFTkSuQmCC', 'base64');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = (page, fn, arg, timeout = 20000) => page.waitForFunction(fn, arg, { timeout });

const project = (id) => ({ ok: true, id, revision: 0, version: '0000000000000001', video: { kind: 'draft', title: 'Demo', steps: 3 },
  spec: { version: 2, name: 'Demo', language: 'en', captions: 'narration', voice: A, scenes: [
    { id: 'title', type: 'title', title: 'Demo', kicker: 'Marketing', dur: 3.4 },
    ...['Open People.', 'Click Add member.', 'Save the member.'].map((t, i) => ({ id: `s0${i + 1}`, type: 'step', image: `img${i + 1}`, narration: t, caption: t, audioText: t, audio: `take-${i}`, audioDur: 1, dur: 4, target: null, zoom: null, overlays: [] }))] },
  costs: { version: 1, provider: 'elevenlabs', characters: 12, entries: [] }, history: { canUndo: false, count: 0 },
  review: { busy: null, error: null, pending: [], uncertain: [], drawn: [] }, render: null, job: { status: 'idle' }, save: null });
const PLAN = {
  title: 'Add a team member', module: 'Marketing', start_route: '/people', start_route_evidence: { verified: true, file: 'src/routes.tsx', startLine: 40, endLine: 41, quote: "path: '/people'" },
  summary: 'An admin adds a new team member from People.', prerequisites: ['Signed in to Hadrius Academy as an admin'],
  steps: [
    { id: 'p01', instruction: 'Open People', label: 'People', action: 'click', route: '/people', narration: 'Start on the People page.', caption: 'Open People', evidence: { verified: true, file: 'src/pages/People.tsx', startLine: 12, endLine: 30, quote: '<Button>Add member</Button>' } },
    { id: 'p02', instruction: 'Click Add member', label: 'Add member', action: 'click', route: '/people', narration: 'Click Add member to open the form.', caption: 'Add member', evidence: { verified: true, file: 'src/pages/People.tsx', startLine: 31, endLine: 44, quote: 'onClick={openAdd}' } },
    { id: 'p03', instruction: 'Fill in the name and save', label: 'Save', action: 'type', route: '/people/new', narration: 'Type the name, then save.', caption: 'Save the member', evidence: { verified: true, file: 'src/pages/AddMember.tsx', startLine: 5, endLine: 22, quote: 'handleSave' } },
  ],
  completion: 'The new member appears in the list.', grounding: { source: 'codebase' },
};
const CONNECTORS = [
  { id: 'bridge', name: 'Studio bridge', status: 'connected', purpose: 'Runs Studio on this Mac.', detail: 'Answering on port 8787.' },
  { id: 'claude', name: 'Claude', status: 'connected', purpose: 'Plans and edits videos.', detail: 'Signed in.' },
  { id: 'codebase', name: 'Hadrius codebase', status: 'connected', purpose: 'Checks plans against the source.', detail: 'Found on this Mac.' },
  { id: 'drive', name: 'Google Drive', status: 'disconnected', purpose: 'Publishes videos.', detail: 'Google Drive token refresh failed: invalid_grant' },
  { id: 'pylon', name: 'Pylon', status: 'unknown', purpose: 'Publishes articles.', detail: 'Pylon could not be reached.' },
  { id: 'elevenlabs', name: 'ElevenLabs', status: 'connected', purpose: 'Voices narration.', detail: '97,500 of 100,000 characters left this month.' },
  { id: 'signin', name: 'Hadrius Academy sign-in', status: 'connected', purpose: 'Records in Hadrius Academy.', detail: 'Signed in.' },
].map((c) => ({ ...c, checkedAt: new Date().toISOString() }));

function fakeBridge() {
  const s = { enabled: true, requests: [], chat: null, project: project(DRAFT) };
  const iso = () => new Date().toISOString();
  s.answer = (method, url, body) => {
    s.requests.push({ method, path: url.pathname + url.search, body });
    const p0 = url.pathname;
    if (p0 === '/health') return { body: { ok: true, product: 'hadrius-studio-beta' } };
    if (p0 === '/connectors') return { body: { ok: true, checkedAt: iso(), overall: 'some', connected: 5, total: CONNECTORS.length, connectors: CONNECTORS } };
    if (p0 === '/voices') return { body: { ok: true, voices: [{ value: A, label: 'Elena', available: true }, { value: B, label: 'Josh', available: true }], default: A, elevenLabsCredits: { remaining: 5000 } } };
    if (p0 === '/resolve-module') return { body: { ok: true, module: 'Marketing', modules: ['Marketing', 'Testing Program'] } };
    if (p0 === '/pylon/articles') return { body: { ok: true, modules: { Marketing: { articles: [{ title: 'Saved video', linkedScript: 'Saved', url: 'https://example.invalid/1', isPublished: true }, { title: 'No script', url: 'https://example.invalid/2', isPublished: false }] } } } };
    if (p0 === '/drift/jobs') return { body: { ok: true, jobs: [] } };
    if (p0 === '/version') return { body: { ok: true, version: '0.1.0+7.abcdef0', upToDate: false, commitsBehind: 2 } };
    if (p0 === '/render/status') return { body: { ok: true, phase: 'idle' } };
    if (['/workflows', '/academy-lessons', '/drift', '/decks', '/decks/library', '/status/tools'].includes(p0)) return { body: { ok: true, modules: [], scripts: {}, decks: [] } };
    if (!p0.startsWith('/motion')) return { status: 503, body: { ok: false, error: 'offline' } };
    if (p0 === '/motion') return { body: { ok: true, enabled: s.enabled, items: [] } };
    if (!s.enabled) return { body: { ok: true, enabled: false } };
    if (p0 === '/motion/open') return { body: { ok: true, enabled: true, items: [{ id: 'Saved', title: 'Saved', module: 'Marketing', reviewable: true }, { id: 'Stray', title: 'Stray video', module: '', reviewable: true }], job: { status: 'idle' } } };
    const parts = p0.split('/').slice(2);
    if (parts[0] === 'chat') {
      if (parts.length === 1 && method === 'GET') return { body: { ok: true, enabled: true, more: false, chats: s.chat ? [{ id: s.chat.id, kind: 'create', title: PLAN.title, state: s.chat.state, revision: 1, updatedAt: iso(), createdAt: iso(), projectId: null, sceneId: null, messages: 2 }] : [] } };
      if (parts.length === 1 && method === 'POST') {
        const at = iso();
        s.chat = { id: 'c000000000001', state: 'awaiting_approval', messages: [{ role: 'user', text: body.message, at },
          { role: 'assistant', kind: 'plan', text: 'Here is the plan. Check the steps and narration, choose the settings, then approve it to start the capture in Hadrius Academy.', at }] };
        return { status: 202, body: { ok: true, id: s.chat.id, revision: 1, state: 'awaiting_approval' } };
      }
      const c = s.chat;
      if (!c) return { status: 404, body: { ok: false, code: 'not_found', error: 'There is no conversation with that id on this Mac.' } };
      return { body: { ok: true, id: c.id, kind: 'create', revision: 1, state: c.state, messages: c.messages, plan: PLAN, planVersion: 'pv1abcdef', settings: null, approval: null,
        progress: { phase: 'Waiting for your approval', steps: PLAN.steps.map((x) => ({ id: x.id, instruction: x.instruction, status: 'pending' })) },
        events: [{ seq: 1, at: iso(), kind: 'phase', stepId: null, message: 'Waiting for your approval', status: null }], eventsTruncated: false, lastSeq: 1, projectId: null, sceneId: null,
        projectRevision: null, projectVersion: null, result: null, error: null, modelEvidence: [], cancelRequested: false, model: { name: 'claude-opus-5-5', effort: 'high' }, createdAt: iso(), updatedAt: iso() } };
    }
    if (parts[1] === 'slides' && parts[3] === 'chat') return { status: 409, body: { ok: false, error: 'not in this test' } };
    const [id, action] = parts;
    if (action === 'preview') return { type: 'text/html', body: '<!doctype html><html><body style="margin:0;background:#fff"><h1 style="font:600 40px sans-serif;color:#13251f;margin:40px">Preview fixture</h1></body></html>' };
    if (action === 'img') return { type: 'image/png', raw: PNG };
    if (id !== DRAFT) return { status: 404, body: { ok: false, error: 'not found' } };
    if (method === 'GET' && !action) return { body: s.project };
    return { status: 409, body: { ok: false, error: `unexpected ${method} ${p0}` } };
  };
  return s;
}

async function launch(t, bridge, { ext = EXT, colorScheme = 'light' } = {}) {
  const escaped = [];
  const proxy = http.createServer((req, res) => { escaped.push(`${req.method} ${req.url}`); res.writeHead(503, { 'Access-Control-Allow-Origin': '*' }); res.end('{"ok":false}'); });
  proxy.on('connect', (req, sock) => { sock.on('error', () => {}); sock.end('HTTP/1.1 403 Forbidden\r\n\r\n'); });
  proxy.on('connection', (sock) => sock.on('error', () => {}));
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'studio-theme-'));
  const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: true, viewport: { width: 1440, height: 900 }, colorScheme,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, `--proxy-server=http://127.0.0.1:${proxy.address().port}`, '--proxy-bypass-list=<-loopback>', '--disable-background-networking', '--disable-component-update'] });
  t.after(async () => { await ctx.close(); proxy.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const errors = [];
  await ctx.route('**/*', async (route) => {
    const req = route.request(), u = req.url();
    if (/^(chrome-extension|data|blob):|^about:blank/.test(u)) return route.continue();
    if (!u.startsWith('http://127.0.0.1:8787/')) return route.abort();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,DELETE' } });
    const a = bridge.answer(req.method(), new URL(u), req.postData() ? JSON.parse(req.postData()) : undefined);
    return route.fulfill({ status: a.status || 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: a.type || 'application/json', body: a.raw || (a.type ? a.body : JSON.stringify(a.body)) });
  });
  ctx.on('page', (p) => { p.on('pageerror', (e) => errors.push(e.message)); p.on('dialog', (d) => d.accept()); });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const id = sw.url().split('/')[2];
  const page = async (file, width = 1440, height = 900) => { const p = await ctx.newPage(); p.on('pageerror', (e) => errors.push(e.message)); await p.setViewportSize({ width, height }); await p.goto(`chrome-extension://${id}/${file}`); return p; };
  return { ctx, sw, id, page, errors, escaped };
}

// ---------------------------------------------------------------- WCAG sweep: every visible text in a document
// Each element with its own text (or a form field with a value) is checked against the background it actually sits on
// (ancestors' backgrounds blended down to `base`). Disabled/faded controls are exempt (WCAG 1.4.3), as are gradients and
// the Motion preview. Large text (24px, or 18.66px bold) needs 3:1, the rest 4.5:1.
function sweepIn(base) {
  const parse = (c) => { const m = /rgba?\(([^)]+)\)/.exec(c || ''); if (!m) return null; const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number); return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1]; };
  const over = (top, bot) => [0, 1, 2].map((i) => top[i] * top[3] + bot[i] * (1 - top[3])).concat(1);
  const lum = (c) => { const [r, g, b] = c.slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const bgOf = (el) => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.backgroundImage !== 'none' && !/^url\(/.test(cs.backgroundImage)) return null;
      const c = parse(cs.backgroundColor);
      if (c && c[3] > 0) { layers.push(c); if (c[3] >= 1) break; }
    }
    let out = parse(base);
    for (const l of layers.reverse()) out = over(l, out);
    return out;
  };
  const faded = (el) => { for (let e = el; e; e = e.parentElement) { if (Number(getComputedStyle(e).opacity) < 1 || e.disabled || e.closest?.('[aria-disabled=true]')) return true; } return false; };
  const fails = [], seen = [];
  for (const el of document.querySelectorAll('body *')) {
    if (['SCRIPT', 'STYLE', 'IFRAME', 'VIDEO', 'IMG', 'SVG', 'OPTION'].includes(el.tagName.toUpperCase()) || el.closest('.rv-stage, svg')) continue;
    const field = /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && el.type !== 'range' && el.type !== 'checkbox' && el.type !== 'radio' && (el.value || el.tagName === 'SELECT');
    const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    if (!own && !field) continue;
    if (!el.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
    if (faded(el)) continue;
    const cs = getComputedStyle(el), bg = bgOf(el);
    if (!bg) continue;
    let fg = parse(cs.color); fg = over(fg, bg);
    const size = parseFloat(cs.fontSize), bold = Number(cs.fontWeight) >= 700;
    // icon glyphs (●, ✕, ‹) are graphics: 3:1 (WCAG 1.4.11)
    const glyph = !field && !/[\p{L}\p{N}]/u.test(el.textContent);
    const need = glyph || size >= 24 || (size >= 18.66 && bold) ? 3 : 4.5;
    const k = ratio(fg, bg);
    const name = `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${el.className && typeof el.className === 'string' ? `.${el.className.trim().split(/\s+/).join('.')}` : ''}`;
    seen.push(k);
    if (k < need) fails.push(`${name} "${(el.value || el.textContent).trim().slice(0, 30)}" ${k.toFixed(2)} < ${need} (${cs.color} on rgb(${bg.slice(0, 3).map(Math.round)}))`);
  }
  return { fails, checked: seen.length, min: seen.length ? Math.min(...seen) : null };
}
async function sweep(page, label) {
  const out = await page.evaluate(sweepIn, 'rgb(20, 19, 24)');
  for (const f of page.frames()) {
    if (f === page.mainFrame() || !f.url().startsWith('chrome-extension://')) continue;
    const r = await f.evaluate(sweepIn, 'rgb(20, 19, 24)').catch(() => null);
    if (r) { out.fails.push(...r.fails.map((x) => `[${new URL(f.url()).search}] ${x}`)); out.checked += r.checked; out.min = Math.min(out.min ?? 99, r.min ?? 99); }
  }
  assert.deepEqual(out.fails, [], `${label}: text under WCAG AA`);
  assert.ok(out.checked > 5, `${label}: only ${out.checked} texts checked`);
  return out;
}
async function shot(page, name) {
  await sleep(350);
  const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  assert.ok(over <= 0, `${name}: horizontal overflow ${over}`);
  await page.screenshot({ path: path.join(SHOTS, `dark-${name}.png`) });
}
const theme = (page) => page.evaluate(() => document.documentElement.dataset.theme);
const frameTheme = (page, embed) => page.evaluate((e) => document.querySelector(`.sv-frame-host[data-embed=${e}] iframe`)?.contentDocument?.documentElement.dataset.theme ?? null, embed);

test('the generated part of studio-dark.css is current (node tests/studio-dark-gen.mjs --write)', () => {
  assert.equal(currentBlock(), generate());
});

test('palette contrast: key pairs meet WCAG AA', () => {
  const css = fs.readFileSync(path.join(EXT, 'studio-dark.css'), 'utf8');
  const v = Object.fromEntries([...css.matchAll(/--([a-z0-9-]+):(#[0-9a-f]{6})/g)].map((m) => [m[1], m[2]]));
  const pairs = [
    ['ink on panel', v.ink, v.panel, 4.5], ['ink on page', v.ink, v.soft, 4.5], ['muted on panel', v.muted, v.panel, 4.5], ['muted on page', v.muted, v.soft, 4.5],
    ['muted on raised', v.muted, v['dk-raised'], 4.5], ['purple on panel', v.purple, v.panel, 4.5], ['purple on page', v.purple, v.soft, 4.5], ['purple2 on purple-soft', v.purple2, v['purple-soft'], 4.5],
    ['white on fill', '#ffffff', v['dk-fill'], 4.5], ['white on fill hover', '#ffffff', v['dk-fill2'], 4.5], ['red on panel', v.red, v.panel, 4.5], ['blue on panel', v.blue, v.panel, 4.5],
    ['line vs panel (UI)', v['dk-line-strong'], v.panel, 1.3], ['ink on input', v.ink, v['dk-input'], 4.5],
  ];
  const report = pairs.map(([n, a, b, need]) => { const k = contrast(a, b); assert.ok(k >= need, `${n}: ${a} on ${b} = ${k.toFixed(2)} < ${need}`); return `${n} ${k.toFixed(2)}`; });
  console.log(`contrast: ${report.join(', ')}`);
});

test('toggle: far right of the header, follows the OS until chosen, persists across a reload, themes the embeds, leaves the Motion preview', async (t) => {
  const bridge = fakeBridge(), env = await launch(t, bridge, { colorScheme: 'light' });
  const studio = await env.page('studio.html#create');
  await until(studio, () => !document.querySelector('#svCreate').hidden && window.studioChat && window.studioTheme);
  // the head script runs before the body is parsed, so the first paint already has the theme
  assert.deepEqual(await studio.evaluate(() => { const s = document.querySelector('head script[src="studio-theme.js"]'); return [!!s, s?.defer, s?.async, [...document.head.querySelectorAll('link[rel=stylesheet]')].at(-1).getAttribute('href')]; }), [true, false, false, 'studio-dark.css']);
  // follows the OS: light, then dark, nothing stored
  assert.equal(await theme(studio), 'light');
  await studio.emulateMedia({ colorScheme: 'dark' });
  await until(studio, () => document.documentElement.dataset.theme === 'dark');
  await studio.emulateMedia({ colorScheme: 'light' });
  await until(studio, () => document.documentElement.dataset.theme === 'light');
  assert.equal(await studio.evaluate(() => localStorage.getItem('studioTheme')), null);
  // the button: last in the header, at its right edge, vertically inside it
  const b = await studio.evaluate(() => { const h = document.querySelector('.sv-head'), x = document.querySelector('#svTheme'), r = x.getBoundingClientRect(), hr = h.getBoundingClientRect(), c = document.querySelector('#svConnBtn').getBoundingClientRect();
    return { last: h.lastElementChild === x, right: innerWidth - r.right, top: r.top >= hr.top && r.bottom <= hr.bottom, afterConn: r.left >= c.right, pressed: x.getAttribute('aria-pressed'), title: x.title, label: x.getAttribute('aria-label'), w: r.width }; });
  assert.deepEqual(b, { last: true, right: 20, top: true, afterConn: true, pressed: 'false', title: 'Dark mode', label: 'Dark mode', w: 32 });
  await studio.locator('.sv-head').screenshot({ path: path.join(SHOTS, 'dark-header-light.png') });
  // keyboard: Tab reaches it, Space toggles
  await studio.focus('#svTheme'); await studio.keyboard.press('Space');
  assert.equal(await theme(studio), 'dark');
  assert.deepEqual(await studio.evaluate(() => [document.querySelector('#svTheme').getAttribute('aria-pressed'), document.querySelector('#svTheme').title, localStorage.getItem('studioTheme'), getComputedStyle(document.body).backgroundColor]), ['true', 'Light mode', 'dark', 'rgb(20, 19, 24)']);
  await studio.locator('.sv-head').screenshot({ path: path.join(SHOTS, 'dark-header.png') });
  // the choice beats the OS and survives a reload
  await studio.reload();
  await until(studio, () => window.studioTheme && !document.querySelector('#svCreate').hidden);
  assert.equal(await theme(studio), 'dark');
  await studio.emulateMedia({ colorScheme: 'light' }); await sleep(200);
  assert.equal(await theme(studio), 'dark');
  // the embeds: themed on load, and at once on toggle
  await studio.click('.sv-tab[data-sv=library]');
  await until(studio, () => document.querySelector('.sv-frame-host[data-embed=library] iframe')?.contentDocument?.querySelector('.pylon-article-item'));
  assert.equal(await frameTheme(studio, 'library'), 'dark');
  const embedBg = () => studio.evaluate(() => { const d = document.querySelector('.sv-frame-host[data-embed=library] iframe').contentDocument; return getComputedStyle(d.querySelector('.module')).backgroundColor; });
  assert.equal(await embedBg(), 'rgb(31, 30, 37)');
  await studio.click('#svTheme');
  assert.deepEqual([await theme(studio), await frameTheme(studio, 'library'), await embedBg()], ['light', 'light', 'rgb(255, 255, 255)']);
  await studio.click('#svTheme');
  assert.deepEqual([await theme(studio), await frameTheme(studio, 'library'), await embedBg()], ['dark', 'dark', 'rgb(31, 30, 37)']);
  // another Studio tab follows through the storage event
  const other = await env.page('studio.html#updates');
  await until(other, () => document.documentElement.dataset.theme === 'dark');
  await studio.click('#svTheme');
  await until(other, () => document.documentElement.dataset.theme === 'light');
  await studio.click('#svTheme');
  await other.close();
  // the Motion preview: the bridge's own page, never themed; its frame keeps its white background
  await studio.evaluate((id) => { location.hash = `editor=${id}`; }, DRAFT);
  await until(studio, () => document.querySelectorAll('#svStrip .rv-thumb').length === 3 && document.querySelector('.rv-stage iframe')?.src);
  const preview = () => studio.frames().find((f) => f.url().includes('/preview'));
  await until(studio, () => true); for (let i = 0; i < 50 && !preview(); i++) await sleep(100);
  const look = async () => [await preview().evaluate(() => [document.documentElement.getAttribute('data-theme'), getComputedStyle(document.body).backgroundColor, document.styleSheets.length]),
    await studio.evaluate(() => getComputedStyle(document.querySelector('.rv-stage iframe')).backgroundColor)];
  const before = await look();
  assert.deepEqual(before, [[null, 'rgb(255, 255, 255)', 0], 'rgb(255, 255, 255)']);
  await studio.click('#svTheme');
  assert.deepEqual(await look(), before);
  await studio.click('#svTheme');
  assert.deepEqual(await look(), before);
  assert.deepEqual(env.errors, []);
});

test('dark at 1440x900: Create (plan + chat), Editor, Library, Slides, Updates, Connectors; every text passes WCAG AA, no overflow', async (t) => {
  const bridge = fakeBridge(), env = await launch(t, bridge, { colorScheme: 'dark' });
  const studio = await env.page('studio.html#create');
  await until(studio, () => !document.querySelector('#svCreate').hidden && window.studioChat);
  assert.equal(await theme(studio), 'dark', 'follows the OS when nothing is stored');
  const results = {};
  await shot(studio, 'create-empty');
  results['create-empty'] = await sweep(studio, 'create-empty');
  await studio.fill('#ccText', 'How an admin adds a team member');
  await studio.press('#ccText', 'Enter');
  await until(studio, () => !document.querySelector('#ccPlan').hidden && document.querySelector('#ccVoice')?.options.length === 2);
  await studio.click('.cc-plan .cc-src summary >> nth=0');
  await shot(studio, 'create');
  results.create = await sweep(studio, 'create');
  // past chats drawer
  const past = studio.locator('.cc-past-btn');
  if (await past.count()) { await past.click(); await until(studio, () => document.querySelector('.cc-history') && !document.querySelector('.cc-history').hidden); await shot(studio, 'past-chats'); results['past-chats'] = await sweep(studio, 'past-chats'); await past.click(); }
  // Editor
  await studio.evaluate((id) => { location.hash = `editor=${id}`; }, DRAFT);
  await until(studio, () => document.querySelectorAll('#svStrip .rv-thumb').length === 3 && !document.querySelector('[data-rv=describeText]').disabled);
  await studio.click('#svStrip .rv-thumb:nth-child(2)');
  await sleep(1200);
  // the slide chat's outcomes (studio-chat.js's classes): an applied change, a refusal, a warning
  await studio.evaluate(() => {
    const log = document.querySelector('#scLog');
    log.insertAdjacentHTML('beforeend', '<div class="cc-msg cc-user"><span class="cc-slide-tag">Slide 2</span>Zoom in on the button</div>'
      + '<div class="cc-msg cc-ok"><p>The slide was changed.</p><p class="cc-hint">Changed: highlight, zoom. Undo is in the top bar.</p></div>'
      + '<div class="cc-msg cc-err"><p>This slide was not changed: Claude could not find that button on this screenshot.</p></div>'
      + '<div class="cc-msg cc-warn"><p>The voice delay was capped at 2 seconds.</p></div>');
  });
  await shot(studio, 'editor');
  results.editor = await sweep(studio, 'editor');
  // the box-drawing modal
  await studio.click('.rv-s-right [data-rv=box]');
  await until(studio, () => document.querySelector('[data-rv=boxModal]') && !document.querySelector('[data-rv=boxModal]').hidden);
  await shot(studio, 'box-modal');
  results['box-modal'] = await sweep(studio, 'box-modal');
  await studio.click('[data-rv=boxCancel]');
  // the voice picker (edit.js's markup; it only opens on a saved video, so it is painted here) and a toast
  await studio.evaluate(() => {
    document.querySelector('#edVoiceTitle').textContent = 'Use another voice';
    document.querySelector('#edVoiceWhy').textContent = 'Every line is voiced again in the voice you pick. Lines already in that voice cost nothing.';
    document.querySelector('#edVoiceList').innerHTML = '<label class="ed-voice on"><input type="radio" name="p" checked><span class="ed-voice-name">Elena</span><span class="ed-voice-cost">no characters</span></label>'
      + '<label class="ed-voice"><input type="radio" name="p"><span class="ed-voice-name">Josh</span><span class="ed-voice-cost">120 characters</span></label>';
    document.querySelector('#edVoiceCost').textContent = 'Voicing 3 lines in Josh\'s voice uses 120 ElevenLabs characters.';
    const e = document.querySelector('#edVoiceError'); e.hidden = false; e.textContent = 'An earlier ElevenLabs charge could not be confirmed.';
    document.querySelector('#edVoiceGo').disabled = false;
    document.querySelector('#edVoice').hidden = false;
    toast('Saved on this Mac as Demo.');
  });
  await shot(studio, 'voice-modal');
  results['voice-modal'] = await sweep(studio, 'voice-modal');
  await studio.evaluate(() => { document.querySelector('#edVoice').hidden = true; });
  // Library, Slides, Updates
  await studio.click('.sv-tab[data-sv=library]');
  await until(studio, () => document.querySelector('.sv-frame-host[data-embed=library] iframe')?.contentDocument?.querySelector('.video-kind.motion'));
  await studio.frameLocator('.sv-frame-host[data-embed=library] iframe').locator('.module-head', { hasText: 'Marketing' }).click();
  await shot(studio, 'library');
  results.library = await sweep(studio, 'library');
  await studio.click('.sv-tab[data-sv=slides]');
  await until(studio, () => { const d = document.querySelector('.sv-frame-host[data-embed=slides] iframe')?.contentDocument; return d?.querySelector('#createView') && !d.querySelector('#createView').hidden; });
  await sleep(800);
  await shot(studio, 'slides');
  results.slides = await sweep(studio, 'slides');
  await studio.click('.sv-tab[data-sv=updates]');
  await until(studio, () => /2 commits behind/.test(document.querySelector('.sv-frame-host[data-embed=updates] iframe')?.contentDocument?.querySelector('#studioVersionState')?.textContent || ''));
  await shot(studio, 'updates');
  results.updates = await sweep(studio, 'updates');
  // Connectors
  await until(studio, () => ['all', 'some', 'none'].includes(document.querySelector('#svConnBtn').dataset.state));
  await studio.click('#svConnBtn');
  await until(studio, () => !document.querySelector('#svConn').hidden && document.querySelectorAll('#svConnList .cx-row').length >= 5);
  await shot(studio, 'connectors');
  results.connectors = await sweep(studio, 'connectors');
  console.log(Object.entries(results).map(([k, r]) => `${k}: ${r.checked} texts, min ${r.min.toFixed(2)}`).join('; '));
  assert.deepEqual(env.errors, []);
});

// ---------------------------------------------------------------- the real side panel: pixel-identical to HEAD
async function panelShot(t, ext, enabled) {
  const bridge = fakeBridge(); bridge.enabled = enabled;
  const env = await launch(t, bridge, { ext, colorScheme: 'dark' });
  const p0 = await env.page('popup.html', 300, 220);
  await p0.evaluate(() => localStorage.setItem('studioTheme', 'dark'));
  await p0.close();
  const panel = await env.page('sidepanel.html', 360, 800);
  if (enabled) await until(panel, () => document.body.classList.contains('studio-minimal'));
  await sleep(2500);
  await panel.evaluate(() => document.fonts.ready);
  await panel.evaluate(() => document.activeElement?.blur()); await sleep(400);
  const attr = await panel.evaluate(() => document.documentElement.getAttribute('data-theme'));
  const png = await panel.screenshot({ animations: 'disabled', caret: 'hide' });
  return { attr, png };
}
// pixel difference of two PNGs (decoded in a plain browser): [pixels that differ, largest channel delta]
async function pixelDiff(a, b) {
  const br = await chromium.launch();
  try {
    const p = await br.newPage();
    return await p.evaluate(async ([x, y]) => {
      const load = async (s) => { const i = new Image(); i.src = `data:image/png;base64,${s}`; await i.decode(); const c = document.createElement('canvas'); c.width = i.width; c.height = i.height; const g = c.getContext('2d'); g.drawImage(i, 0, 0); return g.getImageData(0, 0, c.width, c.height); };
      const [A, B] = [await load(x), await load(y)];
      if (A.width !== B.width || A.height !== B.height) return [Infinity, Infinity];
      let n = 0, max = 0;
      for (let i = 0; i < A.data.length; i += 4) { const d = Math.max(...[0, 1, 2, 3].map((k) => Math.abs(A.data[i + k] - B.data[i + k]))); if (d) { n++; max = Math.max(max, d); } }
      return [n, max];
    }, [a.toString('base64'), b.toString('base64')]);
  } finally { await br.close(); }
}
test('the real side panel (no ?studio=) is pixel-identical to HEAD, with the OS and the stored choice both dark', async (t) => {
  const head = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'studio-head-ext-'));
  t.after(() => fs.rmSync(head, { recursive: true, force: true }));
  const tar = execFileSync('git', ['archive', 'HEAD', 'extension'], { cwd: ROOT, maxBuffer: 1 << 28 });
  execFileSync('tar', ['-x', '-C', head], { input: tar });
  const headExt = path.join(head, 'extension');
  const report = [];
  for (const enabled of [false, true]) {
    const tag = enabled ? 'on' : 'off';
    const a = await panelShot(t, headExt, enabled), a2 = await panelShot(t, headExt, enabled), b = await panelShot(t, EXT, enabled);
    assert.equal(b.attr, null, 'the real panel never gets data-theme');
    fs.writeFileSync(path.join(SHOTS, `dark-panel-${tag}-head.png`), a.png);
    fs.writeFileSync(path.join(SHOTS, `dark-panel-${tag}-new.png`), b.png);
    // Chromium's rasteriser can shift a rounded corner's anti-aliasing by a few levels between two runs of the SAME
    // build; that run-to-run noise (HEAD vs HEAD) is the only difference allowed, and it must stay tiny.
    const noise = await pixelDiff(a.png, a2.png), diff = await pixelDiff(a.png, b.png);
    report.push(`flag ${tag}: HEAD vs new ${diff[0]} px (max delta ${diff[1]}), HEAD vs HEAD ${noise[0]} px (max delta ${noise[1]})`);
    assert.ok(diff[0] <= Math.max(noise[0], 0) + 4 && diff[1] <= 8, `side panel (flag ${tag}) differs from HEAD: ${report.at(-1)}`);
  }
  console.log(report.join('; '));
});
