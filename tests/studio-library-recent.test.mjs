// The Studio Library's "Recent videos" section and Created / Updated columns, in a real Chromium with the REAL unpacked
// extension and a synthetic bridge (no network; every http://127.0.0.1:8787 request is answered here, anything else is
// aborted or refused by a catch-all proxy). Rows, order, badges, state, who, Open for a draft vs a saved video, the
// search filter, the empty state, column alignment and no overflow, light + dark screenshots at 1440x900:
// ~/.hermes/cache/scratch/library-recent-*.png
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(ROOT, 'extension');
const SHOTS = path.join(process.env.HOME, '.hermes/cache/scratch');
const A = 'el:AAAAAAAAAAAAAAAAAAAA';
const DRAFT = 'd0123456789ab';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAJCAIAAAC0SDtlAAAAEklEQVR4nGNgGAWjYBSMAggAAAQQAAGFP6pVAAAAAElFTkSuQmCC', 'base64');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NOW = Date.now(), MIN = 60e3, HOUR = 3600e3, DAY = 864e5;
const at = (ms) => new Date(ms).toISOString();

const project = (id, mode) => ({ ok: true, id, revision: 0, version: '0000000000000001', video: { kind: mode === 'draft' ? 'draft' : 'motion', title: id, steps: 2 },
  spec: { version: 2, name: id, language: 'en', captions: 'narration', voice: A, scenes: [
    { id: 'title', type: 'title', title: id.replace(/-/g, ' '), kicker: 'Marketing', dur: 3.4 },
    ...['One.', 'Two.'].map((t, i) => ({ id: `s0${i + 1}`, type: 'step', image: `img${i + 1}`, narration: t, caption: t, audioText: t, audio: `take-${i}`, audioDur: 1, dur: 4, target: null, overlays: [] }))] },
  costs: { version: 1, provider: 'elevenlabs', characters: 8, entries: [] }, history: { canUndo: false, count: 0 },
  review: { busy: null, error: null, pending: [], uncertain: [], drawn: [] }, render: null, job: { status: 'idle' }, save: null });

const RECENT = [
  { id: DRAFT, kind: 'draft', engine: 'motion', title: 'Fresh draft', module: 'Marketing', recordedAt: at(NOW - 5 * MIN), createdAt: at(NOW - 5 * MIN), updatedAt: at(NOW - 5 * MIN),
    recordedBy: 'stephen', recordedByThisMac: true, createdBy: 'stephen', updatedBy: null, published: false, open: { editor: DRAFT }, lastActivity: 'recorded', lastActivityAt: at(NOW - 5 * MIN), lastActivityBy: 'stephen' },
  { id: 'Saved', kind: 'saved', engine: 'motion', title: 'Saved video', module: 'Marketing', recordedAt: at(NOW - 20 * DAY), createdAt: at(NOW - 20 * DAY), updatedAt: at(NOW - HOUR),
    recordedBy: null, recordedByThisMac: false, createdBy: null, updatedBy: 'ben', published: null, open: { editor: 'Saved' }, lastActivity: 'edited', lastActivityAt: at(NOW - HOUR), lastActivityBy: 'ben' },
  { id: 'Classic-One', kind: 'classic', engine: 'classic', title: 'Classic one', module: 'Testing program', recordedAt: at(NOW - 3 * DAY), createdAt: at(NOW - 9 * DAY), updatedAt: at(NOW - 3 * DAY),
    recordedBy: 'stephen', recordedByThisMac: true, createdBy: null, updatedBy: null, published: null, open: { editor: 'Classic-One' }, lastActivity: 'recorded', lastActivityAt: at(NOW - 3 * DAY), lastActivityBy: 'stephen' },
  { id: 'Uploaded', kind: 'saved', engine: 'motion', title: 'Uploaded video', module: 'Marketing', recordedAt: at(NOW - 30 * DAY), createdAt: at(NOW - 30 * DAY), updatedAt: at(NOW - 30 * DAY),
    recordedBy: null, recordedByThisMac: false, createdBy: null, updatedBy: null, published: true, open: { editor: 'Uploaded' }, lastActivity: 'published', lastActivityAt: at(NOW - 30 * DAY), lastActivityBy: null },
];
const TIMES = {
  Saved: { kind: 'saved', createdAt: at(NOW - 20 * DAY), updatedAt: at(NOW - HOUR), recordedAt: at(NOW - 20 * DAY), createdBy: null, updatedBy: 'ben', recordedBy: null, recordedByThisMac: false },
  'Only-Motion': { kind: 'saved', createdAt: at(Date.UTC(2026, 9, 2, 15)), updatedAt: at(Date.UTC(2026, 10, 3, 15)), recordedAt: null, createdBy: null, updatedBy: null, recordedBy: null, recordedByThisMac: false },
  'Classic-One': { kind: 'classic', createdAt: at(NOW - 9 * DAY), updatedAt: at(NOW - 3 * DAY), recordedAt: at(NOW - 3 * DAY), createdBy: null, updatedBy: null, recordedBy: 'stephen', recordedByThisMac: true },
};
const ARTICLES = { Marketing: { articles: [
  { title: 'Saved video', linkedScript: 'Saved', url: 'https://example.invalid/1', isPublished: true, createdAt: at(NOW - 15 * DAY), editedAt: at(NOW - 10 * DAY) },
  { title: 'Classic one', linkedScript: 'Classic-One', url: 'https://example.invalid/2', isPublished: false, createdAt: at(Date.UTC(2026, 8, 1, 15)), editedAt: at(Date.UTC(2026, 8, 20, 15)),
    libraryUpdatedAt: at(NOW - 2 * DAY), libraryUpdatedBy: 'gina@hadrius.com' },
  { title: 'No script at all', url: 'https://example.invalid/3', isPublished: false },
  { title: 'Uploaded video', linkedScript: 'Uploaded', url: 'https://example.invalid/4', isPublished: false },
] } };

function fakeBridge() {
  const s = { requests: [], recent: structuredClone(RECENT), projects: { Saved: project('Saved'), [DRAFT]: project(DRAFT, 'draft') } };
  s.answer = (method, url, body) => {
    s.requests.push({ method, path: url.pathname + url.search, body });
    const p0 = url.pathname;
    if (p0 === '/health') return { body: { ok: true, product: 'hadrius-studio-beta' } };
    if (p0 === '/voices') return { body: { ok: true, voices: [{ value: A, label: 'Elena', available: true }], default: A, elevenLabsCredits: { remaining: 5000 } } };
    if (p0 === '/pylon/articles') return { body: { ok: true, modules: structuredClone(ARTICLES) } };
    if (p0 === '/version') return { body: { ok: true, version: '0.1.0+7.abcdef0', upToDate: true } };
    if (p0 === '/render/status') return { body: { ok: true, phase: 'idle' } };
    if (p0 === '/workflows') return { body: { ok: true, modules: [] } };
    if (['/academy-lessons', '/drift', '/drift/jobs', '/decks', '/decks/library', '/status/tools'].includes(p0)) return { body: { ok: true, modules: [], scripts: {}, decks: [], jobs: [] } };
    if (!p0.startsWith('/motion')) return { status: 503, body: { ok: false, error: 'offline' } };
    if (p0 === '/motion') return { body: { ok: true, enabled: true, items: [] } };
    if (p0 === '/motion/recent') return { body: { ok: true, enabled: true, me: 'stephen', items: s.recent.slice(0, Number(url.searchParams.get('limit') || 5)) } };
    if (p0 === '/motion/times') return { body: { ok: true, enabled: true, me: 'stephen', items: TIMES } };
    if (p0 === '/motion/open') {
      const name = method === 'POST' ? body.name : url.searchParams.get('name');
      if (!name) return { body: { ok: true, enabled: true, items: [{ id: 'Saved', title: 'Saved', module: 'Marketing', reviewable: true }, { id: 'Only-Motion', title: 'Only Motion', module: 'Marketing', reviewable: true }], job: { status: 'idle' } } };
      return method === 'GET' ? { body: { ok: true, enabled: true, name, outcome: 'ready', id: name, sentence: 'The Motion project of this video is on this Mac.' } } : { body: { ok: true, outcome: 'opened', id: name, sentence: 'ok' } };
    }
    const [, , id, action] = p0.split('/');
    if (action === 'preview') return { type: 'text/html', body: '<!doctype html><title>preview</title>' };
    if (action === 'img') return { type: 'image/png', raw: PNG };
    const p = s.projects[decodeURIComponent(id)];
    if (!p) return { status: 404, body: { ok: false, error: 'not found' } };
    if (action === 'revoice-all') return { body: { ok: true, enabled: true, id, revision: 0, version: p.version, current: { voice: A, label: 'Elena' }, lock: null, sentence: '', suggested: A, lines: 2, creditsLeft: 5000, uncertain: [], blocked: null, voices: [{ value: A, label: 'Elena', characters: 0, quote: 'q' }], job: { status: 'idle' } } };
    if (method === 'GET' && !action) return { body: p };
    return { status: 409, body: { ok: false, error: `unexpected ${method} ${p0}` } };
  };
  return s;
}

async function launch(t, bridge) {
  const escaped = [];
  const proxy = http.createServer((req, res) => { escaped.push(`${req.method} ${req.url}`); res.writeHead(503, { 'Access-Control-Allow-Origin': '*' }); res.end('{"ok":false}'); });
  proxy.on('connect', (req, sock) => { sock.on('error', () => {}); sock.end('HTTP/1.1 403 Forbidden\r\n\r\n'); });
  proxy.on('connection', (sock) => sock.on('error', () => {}));
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'studio-recent-'));
  const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: true, viewport: { width: 1440, height: 900 },
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, `--proxy-server=http://127.0.0.1:${proxy.address().port}`, '--proxy-bypass-list=<-loopback>', '--disable-background-networking', '--disable-component-update'] });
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
  const page = async (file, width = 1440, height = 900) => { const p = await ctx.newPage(); await p.setViewportSize({ width, height }); await p.goto(`chrome-extension://${id}/${file}`); return p; };
  return { ctx, page, errors, escaped, muts: () => bridge.requests.filter((r) => r.method !== 'GET') };
}
const until = (page, fn, arg, timeout = 20000) => page.waitForFunction(fn, arg, { timeout });
const LIB = '.sv-frame-host[data-embed=library] iframe';
async function openLibrary(env) {
  const studio = await env.page('studio.html#editor');
  await until(studio, () => window.studioEdit?.enabled);
  await studio.click('.sv-tab[data-sv=library]');
  // the articles and the Motion lists arrive separately: wait for the list built from all of them
  await until(studio, (sel) => { const d = document.querySelector(sel)?.contentDocument; return d?.querySelector('#studioRecent .recent-item') && d.querySelectorAll('#pylonModules .pylon-article-item').length === 5; }, LIB);
  return studio;
}
const recentRows = (studio) => studio.evaluate((sel) => { const cellText = (c) => [...c.children].map((x) => x.textContent).join(' '); return [...document.querySelector(sel).contentDocument.querySelectorAll('#studioRecent .recent-item')].map((r) => ({
  id: r.dataset.id, title: r.querySelector('.recent-title').textContent, kind: r.querySelector('.video-kind').textContent, state: r.querySelector('.recent-state').textContent,
  meta: r.querySelector('.recent-meta').textContent.replace(/\s+/g, ' ').trim(), whenTitle: r.querySelector('.recent-when').title,
  created: cellText(r.querySelector('.lib-time.created')), updated: cellText(r.querySelector('.lib-time.updated')) })); }, LIB);

test('Recent videos: top of the Library, newest activity first, badges, state, who; Created / Updated columns line up on every row', async (t) => {
  const bridge = fakeBridge(), env = await launch(t, bridge);
  const studio = await openLibrary(env);
  const frame = studio.frameLocator(LIB);
  // the section sits above the module groups, below the summary line
  const order = await studio.evaluate((sel) => { const d = document.querySelector(sel).contentDocument, r = d.querySelector('#studioRecent');
    return [r.previousElementSibling?.id, r.nextElementSibling?.id, r.querySelector('h2').textContent, r.querySelector('.recent-sub').textContent]; }, LIB);
  assert.deepEqual(order, ['pylonSyncStatus', 'pylonModules', 'Recent videos', 'Recorded or edited most recently on this Mac']);
  const rows = await recentRows(studio);
  assert.deepEqual(rows.map((r) => [r.id, r.title, r.kind, r.state]), [
    [DRAFT, 'Fresh draft', 'Motion', 'Draft — not saved'],
    ['Saved', 'Saved video', 'Motion', 'Published'],                // published unknown to the route; the Pylon article is published
    ['Classic-One', 'Classic one', 'Classic', 'Pylon draft'],        // its article is a Pylon draft
    ['Uploaded', 'Uploaded video', 'Motion', 'Pylon draft'],         // published by Studio, but its Pylon article is still a draft
  ]);
  assert.match(await studio.evaluate((sel) => document.querySelector(sel).contentDocument.querySelector('#studioRecent [data-id=Uploaded] .recent-state').title, LIB), /still a draft\. Publish the article in Pylon/);
  assert.match(rows[0].meta, /^Marketing · Recorded by stephen · (5 minutes ago|Yesterday)$/);
  assert.match(rows[0].whenTitle, /^Recorded .+ by stephen \(this Mac's user\)$/);
  assert.match(rows[1].meta, /^Marketing · Edited by ben · (1 hour ago|Yesterday)$/);
  assert.match(rows[2].meta, /^Testing program · Recorded by stephen · [A-Z][a-z]{2} \d{1,2}, \d{4}$/);
  // the last change was a publish (new or in place): "Published", not "Edited"
  assert.match(rows[3].meta, /^Marketing · Published · [A-Z][a-z]{2} \d{1,2}, \d{4}$/);
  assert.match(rows[3].whenTitle, /^Published /);
  assert.match(rows[0].created, /^(5 minutes ago|Yesterday) stephen$/);
  assert.match(rows[1].updated, /^(1 hour ago|Yesterday) ben$/);
  assert.equal(rows[1].created.split(' ').length, 3, 'a date, no person (nobody known)');
  // the module list: header + two columns on every row; classic times combine the script, the library and the article
  const mod = await studio.evaluate((sel) => { const d = document.querySelector(sel).contentDocument, cellText = (c) => [...c.children].map((x) => x.textContent).join(' ');
    return [...d.querySelectorAll('#pylonModules .pylon-article-item')].map((it) => [it.querySelector('.pylon-article-title').textContent.trim(),
      cellText(it.querySelector('.lib-time.created')), cellText(it.querySelector('.lib-time.updated')), it.querySelector('.lib-time.updated').title]); }, LIB);
  const byTitle = Object.fromEntries(mod.map(([title, ...rest]) => [title, rest]));
  assert.deepEqual(Object.keys(byTitle).sort(), ['Classic one', 'No script at all', 'Only Motion', 'Saved video', 'Uploaded video']);
  assert.match(byTitle['Classic one'][0], /^Sep 1, 2026$/);                 // the article's created_at is older than the script's
  assert.match(byTitle['Classic one'][1], /^[A-Z][a-z]{2} \d{1,2}, \d{4} gina$/);   // the shared library save (2 days ago) beats the local save (3), by gina
  assert.match(byTitle['Classic one'][2], /^Updated .+ by gina@hadrius\.com$/);
  assert.deepEqual(byTitle['No script at all'].slice(0, 2), ['—', '—']);   // nothing known: never guessed
  assert.deepEqual(byTitle['Only Motion'].slice(0, 2), ['Oct 2, 2026', 'Nov 3, 2026']);
  assert.match(byTitle['Saved video'][1], /^(1 hour ago|Yesterday) ben$/);    // Motion: the project's own times, not the article's
  // a table: every Created / Updated cell (and header) starts at the same x, recent rows included
  const xs = await studio.evaluate((sel) => { const d = document.querySelector(sel).contentDocument;
    const x = (q) => [...new Set([...d.querySelectorAll(q)].filter((e) => e.getClientRects().length).map((e) => Math.round(e.getBoundingClientRect().left)))];
    return { created: x('.lib-time.created'), updated: x('.lib-time.updated'), cells: d.querySelectorAll('.lib-time').length }; }, LIB);
  assert.equal(xs.created.length, 1, JSON.stringify(xs)); assert.equal(xs.updated.length, 1, JSON.stringify(xs));
  // no horizontal overflow at 1440 and at the narrower Studio widths (Created goes first)
  for (const [w, h] of [[1440, 900], [1280, 800], [1024, 768], [820, 700]]) {
    await studio.setViewportSize({ width: w, height: h }); await sleep(250);
    const g = await studio.evaluate((sel) => { const f = document.querySelector(sel), d = f.contentDocument;
      const over = [...d.querySelectorAll('#studioRecent .recent-item, #pylonModules .pylon-article-item')].filter((r) => r.scrollWidth > r.clientWidth + 1).length;
      return { page: document.documentElement.scrollWidth - innerWidth, frame: d.documentElement.scrollWidth - d.documentElement.clientWidth, over, width: d.documentElement.clientWidth,
        created: [...d.querySelectorAll('.lib-time.created')].some((e) => e.getClientRects().length) }; }, LIB);
    // the Studio page's own chrome needs ~980px (unchanged here); the Library frame and its rows never overflow
    assert.ok((w < 1024 || g.page <= 0) && g.frame <= 0 && g.over === 0, `${w}: ${JSON.stringify(g)}`);
    if (g.width <= 820) assert.equal(g.created, false, `${w}: the Created column is hidden first`);
  }
  await studio.setViewportSize({ width: 1440, height: 900 }); await sleep(300);
  await frame.locator('.module-head', { hasText: 'Marketing' }).click();
  await sleep(200);
  await studio.screenshot({ path: path.join(SHOTS, 'library-recent-light-1440.png') });
  await studio.click('#svTheme');
  await until(studio, (sel) => document.querySelector(sel).contentDocument.documentElement.dataset.theme === 'dark', LIB);
  await sleep(300);
  await studio.screenshot({ path: path.join(SHOTS, 'library-recent-dark-1440.png') });
  await studio.click('#svTheme');
  assert.deepEqual(env.muts(), [], 'the Library only reads');
  assert.ok(env.escaped.filter((x) => x.includes('127.0.0.1:8787')).every((x) => x.startsWith('GET ')));
  assert.deepEqual(env.errors, []);
});

test('Open: a draft opens in the Editor as a finished recording does; a saved video takes the ✎ Edit path', async (t) => {
  const bridge = fakeBridge(), env = await launch(t, bridge);
  const studio = await openLibrary(env);
  await studio.evaluate(() => { window.__draftReady = 0; const orig = window.studioDraftReady; window.studioDraftReady = (...a) => { window.__draftReady++; return orig(...a); }; });
  const frame = studio.frameLocator(LIB);
  await frame.locator(`#studioRecent .recent-item[data-id="${DRAFT}"] .recent-open`).click();
  await until(studio, (id) => window.studioCurrentReview?.()?.id === id && document.querySelectorAll('#svStrip .rv-thumb').length === 2 && !document.querySelector('#svEditor').hidden, DRAFT);
  assert.equal(await studio.evaluate(() => [location.hash, document.querySelector('#edOpen').dataset.mode, window.__draftReady].join()), `#editor=${DRAFT},draft,0`);
  await studio.click('.sv-tab[data-sv=library]');
  await until(studio, (sel) => document.querySelector(sel)?.contentDocument?.querySelector('#studioRecent .recent-item[data-id="Saved"]'), LIB);
  await frame.locator('#studioRecent .recent-item[data-id="Saved"] .recent-open').click();
  await until(studio, () => window.studioEdit?.review?.id === 'Saved' && !document.querySelector('#svEditor').hidden);
  assert.equal(await studio.evaluate(() => [window.studioEdit.review.mode, document.querySelector('#edOpen').dataset.mode].join()), 'saved,edit');
  assert.ok(bridge.requests.some((r) => r.method === 'GET' && r.path === '/motion/open?name=Saved'), 'the same /motion/open look as ✎ Edit');
  assert.deepEqual(env.errors, []);
});

test('search filters Recent videos too; nothing matching hides the section; an empty list says so', async (t) => {
  const bridge = fakeBridge(), env = await launch(t, bridge);
  const studio = await openLibrary(env);
  const ids = () => studio.evaluate((sel) => { const d = document.querySelector(sel).contentDocument, r = d.querySelector('#studioRecent');
    return r ? [...r.querySelectorAll('.recent-item')].map((x) => x.dataset.id) : null; }, LIB);
  await studio.fill('#edSearch', 'classic');
  await until(studio, (sel) => document.querySelector(sel).contentDocument.querySelectorAll('#studioRecent .recent-item').length === 1, LIB);
  assert.deepEqual(await ids(), ['Classic-One']);
  await studio.fill('#edSearch', 'no script');
  await until(studio, (sel) => !document.querySelector(sel).contentDocument.querySelector('#studioRecent'), LIB);
  assert.equal(await ids(), null);
  await studio.fill('#edSearch', '');
  await until(studio, (sel) => document.querySelector(sel).contentDocument.querySelectorAll('#studioRecent .recent-item').length === 4, LIB);
  bridge.recent = [];
  await studio.evaluate((sel) => document.querySelector(sel).contentWindow.studioLibraryRefresh(), LIB);
  await until(studio, (sel) => document.querySelector(sel).contentDocument.querySelector('#studioRecent .recent-empty'), LIB);
  assert.equal(await studio.evaluate((sel) => document.querySelector(sel).contentDocument.querySelector('#studioRecent .recent-empty').textContent, LIB), 'Nothing recorded on this Mac yet.');
  await studio.screenshot({ path: path.join(SHOTS, 'library-recent-empty-1440.png') });
  assert.deepEqual(env.errors, []);
});
