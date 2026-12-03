// Studio page split (KBS_STUDIO_V2=1) in a real Chromium with the REAL unpacked extension loaded: the icon popup, the
// minimal side panel, the Studio page (studio.html) and its Editor/Library/Slides/Updates/New video, with real chrome.*
// APIs and the real background worker. No bridge, no network: every http://127.0.0.1:8787 request (pages and the service
// worker) is answered by a synthetic bridge in this file; anything Playwright cannot route (the worker's first flag check,
// the headless side panel) goes to a catch-all proxy that answers 503, so nothing reaches a live bridge. The full run
// against the real in-process Motion services over copied real videos is the Studio probe (see the report).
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
const A = 'el:AAAAAAAAAAAAAAAAAAAA', B = 'el:BBBBBBBBBBBBBBBBBBBB';
const DRAFT = 'd0123456789ab';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAJCAIAAAC0SDtlAAAAEklEQVR4nGNgGAWjYBSMAggAAAQQAAGFP6pVAAAAAElFTkSuQmCC', 'base64');
const HADRIUS = 'http://localhost:47124';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const project = (id, mode) => ({ ok: true, id, revision: 0, version: '0000000000000001', video: { kind: mode === 'draft' ? 'draft' : 'motion', title: id, steps: 3 },
  spec: { version: 2, name: id === DRAFT ? 'Demo' : id, language: 'en', captions: 'narration', voice: A, scenes: [
    { id: 'title', type: 'title', title: id === DRAFT ? 'Demo' : id.replace(/-/g, ' '), kicker: 'Marketing', dur: 3.4 },
    ...['One.', 'Two.', 'Three.'].map((t, i) => ({ id: `s0${i + 1}`, type: 'step', image: `img${i + 1}`, narration: t, caption: t, audioText: t, audio: `take-${i}`, audioDur: 1, dur: 4, target: null, overlays: [] }))] },
  costs: { version: 1, provider: 'elevenlabs', characters: 12, entries: [] }, history: { canUndo: false, count: 0 },
  review: { busy: null, error: null, pending: [], uncertain: [], drawn: [] }, render: null, job: { status: 'idle' }, save: null });

function fakeBridge() {
  const s = { enabled: false, requests: [], projects: { Saved: project('Saved'), [DRAFT]: project(DRAFT, 'draft') }, drafts: [], built: false };
  const bump = (p) => { p.revision++; p.version = String(p.revision + 1).padStart(16, '0'); p.history = { canUndo: true, count: p.history.count + 1 }; };
  s.answer = (method, url, body) => {
    s.requests.push({ method, path: url.pathname + url.search, body });
    const p0 = url.pathname;
    if (p0 === '/health') return { body: { ok: true, product: 'hadrius-studio-beta' } };
    if (p0 === '/voices') return { body: { ok: true, voices: [{ value: A, label: 'Elena', available: true }, { value: B, label: 'Josh', available: true }], default: A, elevenLabsCredits: { remaining: 5000 } } };
    if (p0 === '/resolve-module') return { body: { ok: true, module: 'Marketing', modules: ['Marketing', 'Testing Program'] } };
    if (p0 === '/pylon/articles') return { body: { ok: true, modules: { Marketing: { articles: [{ title: 'Saved video', linkedScript: 'Saved', url: 'https://example.invalid/1', isPublished: true }, { title: 'No script', url: 'https://example.invalid/2', isPublished: false }] } } } };
    if (p0 === '/drift/jobs') return { body: { ok: true, jobs: [] } };
    if (p0 === '/version') return { body: { ok: true, version: '0.1.0+7.abcdef0', upToDate: false, commitsBehind: 2 } };
    if (p0 === '/render/status') return { body: { ok: true, phase: 'idle' } };
    if (p0 === '/workflows') return { body: { ok: true, modules: [] } };
    if (['/academy-lessons', '/drift', '/decks', '/decks/library', '/status/tools'].includes(p0)) return { body: { ok: true, modules: [], scripts: {}, decks: [] } };
    if (!p0.startsWith('/motion')) return { status: 503, body: { ok: false, error: 'offline' } };
    if (p0 === '/motion') return { body: { ok: true, enabled: s.enabled, items: [] } };
    if (!s.enabled) return { body: { ok: true, enabled: false } };
    if (p0 === '/motion/open') {
      const name = method === 'POST' ? body.name : url.searchParams.get('name');
      if (!name) return { body: { ok: true, enabled: true, items: [{ id: 'Saved', title: 'Saved', module: 'Marketing', reviewable: true }, { id: 'Only-Motion', title: 'Only Motion', module: 'marketing', reviewable: true }, { id: 'Stray', title: 'Stray video', module: '', reviewable: true }], job: { status: 'idle' } } };
      return method === 'GET' ? { body: { ok: true, enabled: true, name, outcome: 'ready', id: name, sentence: 'The Motion project of this video is on this Mac.' } } : { body: { ok: true, outcome: 'opened', id: name, sentence: 'The Motion project of this video is on this Mac.' } };
    }
    if (p0 === '/motion/drafts') { s.drafts.push(body); setTimeout(() => { s.built = true; }, 1200); return { body: { ok: true, id: DRAFT, build: { id: DRAFT, status: 'building', phase: 'Starting' } } }; }
    const [, , id, action] = p0.split('/');
    if (action === 'preview') return { type: 'text/html', body: '<!doctype html><title>Silent preview fixture</title>' };
    if (action === 'img') return { type: 'image/png', raw: PNG };
    const p = s.projects[decodeURIComponent(id)];
    if (!p) return { status: 404, body: { ok: false, error: 'not found' } };
    if (id === DRAFT && !s.built) return { body: { ok: true, id, build: { id, status: 'building', phase: 'Voicing narration', lines: { done: 1, total: 3 } } } };
    if (action === 'revoice-all') return { body: { ok: true, enabled: true, id, revision: p.revision, version: p.version, current: { voice: A, label: 'Elena' }, lock: null, sentence: '', suggested: A, lines: 3, creditsLeft: 5000, uncertain: [], blocked: null, voices: [{ value: A, label: 'Elena', characters: 0, quote: 'q' }], job: { status: 'idle' } } };
    if (method === 'GET' && !action) return { body: p };
    if (action === 'spec') {
      if (body.revision !== p.revision) return { status: 409, body: { ok: false, code: 'conflict', error: 'This video was not changed: it was edited somewhere else.' } };
      const keep = new Map(p.spec.scenes.map((x) => [x.id, x]));
      p.spec.scenes = body.spec.scenes.map((x) => ({ ...keep.get(x.id), narration: x.narration, caption: x.caption }));
      bump(p);
      return { body: p };
    }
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
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'studio-test-'));
  const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: true, viewport: { width: 1440, height: 900 },
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, `--proxy-server=http://127.0.0.1:${proxy.address().port}`, '--proxy-bypass-list=<-loopback>', '--disable-background-networking', '--disable-component-update'] });
  t.after(async () => { await ctx.close(); proxy.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const errors = [];
  await ctx.route('**/*', async (route) => {
    const req = route.request(), u = req.url();
    if (/^(chrome-extension|data|blob):|^about:blank/.test(u)) return route.continue();
    if (u.startsWith(HADRIUS)) return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><h1>People</h1><button id="add">Add member</button>' });
    if (!u.startsWith('http://127.0.0.1:8787/')) return route.abort();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,DELETE' } });
    const a = bridge.answer(req.method(), new URL(u), req.postData() ? JSON.parse(req.postData()) : undefined);
    return route.fulfill({ status: a.status || 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: a.type || 'application/json', body: a.raw || (a.type ? a.body : JSON.stringify(a.body)) });
  });
  ctx.on('page', (p) => { p.on('pageerror', (e) => errors.push(e.message)); p.on('dialog', (d) => d.accept()); });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const id = sw.url().split('/')[2];
  const page = async (file, width = 1440, height = 900) => { const p = await ctx.newPage(); p.on('pageerror', (e) => errors.push(e.message)); await p.setViewportSize({ width, height }); await p.goto(`chrome-extension://${id}/${file}`); return p; };
  return { ctx, sw, id, page, errors, escaped, muts: () => bridge.requests.filter((r) => r.method !== 'GET') };
}
const until = (page, fn, arg, timeout = 20000) => page.waitForFunction(fn, arg, { timeout });

test('flag off: no popup, the classic side panel (no minimal mode, no Motion pill), the Studio page shows only its notice', async (t) => {
  const bridge = fakeBridge(), env = await launch(t, bridge);
  assert.equal(await env.sw.evaluate(() => syncActionPopup()), false);
  assert.equal(await env.sw.evaluate(() => chrome.action.getPopup({})), '');
  assert.equal((await env.sw.evaluate(() => chrome.sidePanel.getPanelBehavior())).openPanelOnActionClick, true);
  const panel = await env.page('sidepanel.html', 360);
  await sleep(1500);
  assert.deepEqual(await panel.evaluate(() => [document.body.className, !!document.querySelector('#studioMotionBadge'), getComputedStyle(document.querySelector('nav')).display]), ['', false, 'flex']);
  const studio = await env.page('studio.html#editor');
  await until(studio, () => !document.querySelector('#svOff').hidden);
  assert.equal(await studio.evaluate(() => document.querySelector('.sv-tabs').hidden && document.querySelector('#svMotionBadge').hidden && document.querySelector('#svEditor').hidden), true);
  assert.deepEqual(env.muts(), []);
  assert.ok(env.escaped.filter((x) => x.includes('127.0.0.1:8787')).every((x) => x.startsWith('GET ')));
  assert.deepEqual(env.errors, []);
});

test('flag on: popup with two buttons, minimal side panel with the Motion pill, Record with Claude opens the Studio page', async (t) => {
  const bridge = fakeBridge(); bridge.enabled = true;
  const env = await launch(t, bridge);
  assert.equal(await env.sw.evaluate(() => syncActionPopup()), true);
  assert.match(await env.sw.evaluate(() => chrome.action.getPopup({})), /\/popup\.html$/);
  assert.equal((await env.sw.evaluate(() => chrome.sidePanel.getPanelBehavior())).openPanelOnActionClick, false);
  const panel = await env.page('sidepanel.html', 360);
  await until(panel, () => document.body.classList.contains('studio-minimal'));
  const p = await panel.evaluate(() => { const shown = (s) => getComputedStyle(document.querySelector(s)).display !== 'none'; const b = document.querySelector('#appVersionLine #studioMotionBadge');
    return { nav: shown('nav'), ai: shown('#recordBtn'), load: shown('#loadScriptBtn'), clear: shown('#clearBtn'), bar: shown('#floatingRenderBar'), now: shown('#recordNowBtn'), name: shown('#scriptName'), badge: b?.textContent, title: b?.title }; });
  assert.deepEqual(p, { nav: false, ai: false, load: false, clear: true, bar: false, now: true, name: true, badge: 'Motion', title: 'Motion is on (KBS_STUDIO_V2=0 in .env turns it off on this Mac)' });
  assert.equal(await panel.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
  const popup = await env.page('popup.html', 300, 220);
  assert.deepEqual(await popup.evaluate(() => [...document.querySelectorAll('button b')].map((b) => b.textContent)), ['Record now', 'Record with Claude']);
  const opened = env.ctx.waitForEvent('page', { predicate: (x) => x.url().includes('/studio.html'), timeout: 10000 });
  await popup.click('#ppRecordClaude');
  const studio = await opened;
  await until(studio, () => document.querySelector('#svCreate')?.hidden === false && document.querySelector('#svMotionBadge')?.hidden === false);   // the page may still be parsing its head
  assert.match(studio.url(), /studio\.html#create/);
  assert.match(await studio.locator('#svVersion').textContent(), /^v0\.1\.0\+7/);
  assert.deepEqual(env.errors, []);
});

test('recording-only panel: drag a step to reorder it, ✕ deletes it', async (t) => {
  const bridge = fakeBridge(); bridge.enabled = true;
  const env = await launch(t, bridge);
  const seed = () => env.sw.evaluate(async () => {
    state.steps = ['A', 'B', 'C', 'D'].map((n, index) => ({ index, action: 'click', target: { text: n }, captureId: `cap-${n}`, url: 'http://localhost:47124/' }));
    await persist(); broadcast({ type: 'KB_STEPS_UPDATED', steps: state.steps });
  });
  const order = () => env.sw.evaluate(() => state.steps.map((s) => `${s.index}:${s.captureId.slice(4)}`).join(' '));
  await seed();
  const panel = await env.page('sidepanel.html', 360);
  await until(panel, () => document.body.classList.contains('studio-minimal') && document.querySelectorAll('#steps .step[draggable="true"]').length === 4);
  const vis = await panel.evaluate(() => { const c = document.querySelector('#steps .step'); const shown = (s) => c.querySelector(s).checkVisibility(); return [shown('.del'), shown('.up'), shown('.down')]; });
  assert.deepEqual(vis, [true, false, false]);
  // drag A below C
  await panel.locator('#steps .step').nth(0).dragTo(panel.locator('#steps .step').nth(2), { targetPosition: { x: 40, y: 30 } });
  await until(panel, () => document.querySelectorAll('#steps .step')[2]?.textContent.includes('A'));
  assert.equal(await order(), '0:B 1:C 2:A 3:D');
  // drag D above B (to the top)
  await panel.locator('#steps .step').nth(3).dragTo(panel.locator('#steps .step').nth(0), { targetPosition: { x: 40, y: 2 } });
  await until(panel, () => document.querySelectorAll('#steps .step')[0]?.textContent.includes('D'));
  assert.equal(await order(), '0:D 1:B 2:C 3:A');
  // delete C
  await panel.locator('#steps .step').nth(2).locator('.del').click();
  await until(panel, () => document.querySelectorAll('#steps .step').length === 3);
  assert.equal(await order(), '0:D 1:B 2:A');
  assert.deepEqual(await panel.evaluate(() => [...document.querySelectorAll('#steps .step .idx')].map((n) => n.textContent)), ['1', '2', '3']);
  assert.equal(await panel.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
  await panel.screenshot({ path: path.join(process.env.HOME, '.hermes/cache/scratch/studio-panel-drag-360.png') }).catch(() => {});
  // Clear: always shown in the recording-only panel; empties the list, and a recording in progress keeps going
  await env.sw.evaluate(async () => { state.recording = true; await persist(); });
  await panel.evaluate(() => loadState());
  assert.equal(await panel.locator('#clearBtn').isVisible(), true);
  await panel.screenshot({ path: path.join(process.env.HOME, '.hermes/cache/scratch/studio-panel-clear-360.png') }).catch(() => {});
  await panel.click('#clearBtn');
  await until(panel, () => document.querySelectorAll('#steps .step').length === 0);
  assert.deepEqual(await env.sw.evaluate(() => [state.steps.length, state.recording]), [0, true]);
  assert.equal(await panel.locator('#clearBtn').isDisabled(), true);
  assert.equal(env.muts().filter((m) => m.path.startsWith('/render')).length, 0, 'no classic render state touched');
  await env.sw.evaluate(async () => { state.recording = false; await persist(); });
  assert.deepEqual(env.errors, []);
});

test('classic panel (flag off) keeps ↑/↓ and no drag', async (t) => {
  const bridge = fakeBridge(), env = await launch(t, bridge);
  await env.sw.evaluate(async () => { state.steps = ['A', 'B'].map((n, index) => ({ index, action: 'click', target: { text: n }, captureId: `cap-${n}` })); await persist(); });
  const panel = await env.page('sidepanel.html', 360);
  await until(panel, () => document.querySelectorAll('#steps .step').length === 2);
  await sleep(1200);
  const r = await panel.evaluate(() => { const c = document.querySelectorAll('#steps .step')[1]; const shown = (s) => getComputedStyle(c.querySelector(s)).display !== 'none'; return [document.body.classList.contains('studio-minimal'), c.draggable, shown('.up'), shown('.del')]; });
  assert.deepEqual(r, [false, false, true, true]);
  assert.deepEqual(env.errors, []);
});

test('New video -> build -> Editor (draft): three columns, strip select and drag reorder, Library, Slides, Updates', async (t) => {
  const bridge = fakeBridge(); bridge.enabled = true;
  const env = await launch(t, bridge);
  // a stopped recording in the recorder's own state (what the panel's Stop leaves behind)
  await env.sw.evaluate(() => { state.recording = false; state.recordingId = '11111111-2222-4333-8444-555555555555'; state.script = { name: 'Demo', recording: { id: state.recordingId } };
    state.steps = [0, 1, 2].map((i) => ({ index: i, action: 'click', route: '/people', url: 'https://staging.hadrius.com/people', captureId: `c${i}`, target: { role: 'button', name: `B${i}` } })); return persist(); });
  const studio = await env.page('studio.html#new');
  await until(studio, () => document.querySelector('.sv-new-frame')?.contentDocument?.querySelector('#mdVoice')?.options.length === 2);
  const nf = studio.frames().find((f) => f.url().includes('studio=newvideo'));
  await nf.click('#mdBuild');
  await until(studio, () => sv.draft?.state && document.querySelectorAll('#svStrip .rv-thumb').length === 3, null, 30000);
  assert.equal(bridge.drafts.length, 1);
  assert.equal(bridge.drafts[0].script.steps.length, 3);
  assert.equal(bridge.drafts[0].narrate, true);
  assert.equal(await env.sw.evaluate(() => state.steps.length), 0, 'the recorder list is cleared once the draft exists');
  for (const [w, h] of [[1440, 900], [1280, 800]]) {
    await studio.setViewportSize({ width: w, height: h }); await sleep(300);
    const g = await studio.evaluate(() => { const r = (s) => document.querySelector(s).getBoundingClientRect(); return { chat: r('.sv-chat-slot').right, center: [r('.sv-center').left, r('.sv-center').right], right: r('.sv-settings').left, strip: r('.sv-strip').top, stage: r('.rv-studio .rv-stage').bottom, over: document.documentElement.scrollWidth - innerWidth }; });
    assert.ok(g.chat <= g.center[0] && g.center[1] <= g.right + 1 && g.stage <= g.strip + 1 && g.over <= 0, `${w}: ${JSON.stringify(g)}`);
  }
  assert.equal(await studio.locator('.rv-s-top [data-rv=titleText]').inputValue(), 'Demo');
  assert.equal(await studio.locator('.rv-s-top [data-rv=save]').textContent(), 'Save on this Mac');
  // "Describe a change" is the slide chat's box now (studio-chat.js; tests/studio-chat.test.mjs)
  await until(studio, () => !document.querySelector('[data-rv=describeText]').disabled && /slide 1/.test(document.querySelector('[data-rv=describeText]').placeholder));
  await studio.click('#svStrip .rv-thumb:nth-child(3)');
  assert.equal(await studio.locator('.rv-s-right [data-rv=narration]').inputValue(), 'Three.');
  await studio.dragAndDrop('#svStrip .rv-thumb:nth-child(1)', '#svStrip .rv-thumb:nth-child(3)');
  await until(studio, () => sv.draft.state.spec.scenes.filter((s) => s.type === 'step').map((s) => s.id).join() === 's02,s03,s01');
  assert.equal(env.muts().filter((m) => m.path.endsWith('/spec')).length, 1);
  // Library: one list of videos by module, each badged Classic or Motion; Motion projects without an article join
  // their module (or Other); a video opens in the Editor through /motion/open
  await studio.click('.sv-tab[data-sv=library]');
  const lib = () => studio.evaluate(() => {
    const d = document.querySelector('.sv-frame-host[data-embed=library] iframe')?.contentDocument;
    if (!d) return null;
    return [...d.querySelectorAll('#pylonModules .module')].filter((m) => m.querySelector('.pylon-article-item')).map((m) => [m.querySelector('h2').textContent, m.querySelector('.counts').textContent,
      [...m.querySelectorAll('.pylon-article-item')].map((it) => `${it.querySelector('.pylon-article-title').textContent.trim()}|${it.querySelector('.video-kind')?.textContent}`)]);
  });
  await until(studio, () => document.querySelector('.sv-frame-host[data-embed=library] iframe')?.contentDocument?.querySelector('.video-kind.motion'));
  assert.equal(await studio.evaluate(() => getComputedStyle(document.querySelector('#edList')).display), 'none', 'one list only');
  // the articles and the Motion projects arrive separately; wait for the list built from both
  const want = [
    ['Marketing', '3 videos', ['Saved video|Motion', 'No script|Classic', 'Only Motion|Motion']],
    ['Other', '1 video', ['Stray video|Motion']],
  ];
  for (let i = 0; i < 100 && JSON.stringify(await lib()) !== JSON.stringify(want); i++) await sleep(100);
  assert.deepEqual(await lib(), want);
  await studio.fill('#edSearch', 'stray');
  await until(studio, () => document.querySelector('.sv-frame-host[data-embed=library] iframe').contentDocument.querySelectorAll('.pylon-article-item').length === 1);
  await studio.fill('#edSearch', '');
  const frame = studio.frameLocator('.sv-frame-host[data-embed=library] iframe');
  await frame.locator('.module-head', { hasText: 'Marketing' }).click();
  await frame.locator('.pylon-article-item', { hasText: 'Saved video' }).locator('.pylon-edit-btn').click();
  await until(studio, () => window.studioEdit?.review?.id === 'Saved' && document.querySelectorAll('#svStrip .rv-thumb').length === 3 && !document.querySelector('#svEditor').hidden);
  assert.equal(await studio.evaluate(() => [window.studioEdit.review.mode, document.querySelector('#edOpen').dataset.mode, !!document.querySelector('#edReview .rv-studio')].join()), 'saved,edit,true');
  await studio.click('.sv-tab[data-sv=library]');
  await studio.setViewportSize({ width: 1440, height: 900 }); await sleep(400);
  await studio.screenshot({ path: path.join(process.env.HOME, '.hermes/cache/scratch/studio-library-one-1440.png') }).catch(() => {});
  // Slides and Updates: today's views in their frames
  await studio.click('.sv-tab[data-sv=slides]');
  await until(studio, () => { const d = document.querySelector('.sv-frame-host[data-embed=slides] iframe')?.contentDocument; return d?.querySelector('#createView') && !d.querySelector('#createView').hidden; });
  await studio.click('.sv-tab[data-sv=updates]');
  await until(studio, () => /2 commits behind/.test(document.querySelector('.sv-frame-host[data-embed=updates] iframe')?.contentDocument?.querySelector('#studioVersionState')?.textContent || ''));
  assert.ok(env.escaped.filter((x) => x.includes('127.0.0.1:8787')).every((x) => x.startsWith('GET ')));
  assert.deepEqual(env.errors, []);
});

test('a drawn slide is labelled "Drawn, not captured" on the strip, over the player and in the slide settings; Save stays enabled', async (t) => {
  const bridge = fakeBridge(); bridge.enabled = true;
  const p = bridge.projects.Saved;
  Object.assign(p.spec.scenes[2], { source: 'drawn', drawn: { reason: 'The capture could not reach this screen: <b>the list never loaded</b>', label: 'Drawn, not captured' } });
  p.review.drawn = [{ sceneId: 's02', label: 'Drawn, not captured', reason: 'The capture could not reach this screen: <b>the list never loaded</b>' }];
  const env = await launch(t, bridge);
  const studio = await env.page('studio.html#editor');
  await until(studio, () => window.studioEdit?.enabled);
  await studio.evaluate(() => window.studioEdit.open('Saved'));
  await until(studio, () => window.studioEdit?.review?.id === 'Saved' && document.querySelectorAll('#svStrip .rv-thumb').length === 3);
  const tags = await studio.evaluate(() => [...document.querySelectorAll('#svStrip .rv-thumb')].map((b) => b.querySelector('.rv-thumb-drawn')?.textContent || ''));
  assert.deepEqual(tags, ['', 'Drawn, not captured', '']);
  assert.match(await studio.locator('#svStrip .rv-thumb:nth-child(2)').getAttribute('title'), /\(drawn, not captured\)/);
  await studio.click('#svStrip .rv-thumb:nth-child(2)');
  await until(studio, () => !document.querySelector('[data-rv=stageDrawn]').hidden);
  assert.equal(await studio.locator('.rv-s-right [data-rv=drawn]').textContent(), 'Drawn, not captured');
  assert.equal(await studio.locator('.rv-s-right [data-rv=drawnReason]').textContent(), 'The capture could not reach this screen: <b>the list never loaded</b>', 'reason shown as text');
  assert.equal(await studio.locator('.rv-s-right [data-rv=drawnReason] b').count(), 0);
  assert.equal(await studio.locator('[data-rv=stageDrawn]').textContent(), 'Drawn, not captured');
  await studio.screenshot({ path: path.join(process.env.HOME, '.hermes/cache/scratch/studio-drawn-badge-1440.png') }).catch(() => {});
  await studio.click('#svStrip .rv-thumb:nth-child(1)');
  await until(studio, () => document.querySelector('[data-rv=stageDrawn]').hidden);
  assert.equal(await studio.locator('.rv-s-top [data-rv=save]').isDisabled(), false, 'a drawn slide never gates Save');
  assert.deepEqual(env.errors, []);
});
