// Studio page Publish sheet (studio-publish.js, M6, KBS_STUDIO_V2=1) in a real Chromium with the REAL unpacked extension
// loaded and a synthetic bridge: every http://127.0.0.1:8787 request is answered here, and the M6 publish routes
// (GET /motion/:id/publish[?light=1], /publish/video.mp4, POST /publish/prepare, /publish, /unpublish) are a small scripted
// state machine the test drives. Anything else is aborted or goes to a 503 catch-all proxy: no live bridge, no Drive,
// Pylon or Claude. Screenshots (light and dark, 1440x900) go to ~/.hermes/cache/scratch/publish-*.png.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(ROOT, 'extension');
const SHOTS = path.join(os.homedir(), '.hermes/cache/scratch');
const A = 'el:AAAAAAAAAAAAAAAAAAAA';
const DRAFT = 'd0123456789ab';
const NAME = 'Add-a-new-employee';
const RESHOOT_SENT = 'This re-shoot replaces the current Motion video of "Add a new employee" (the current version is kept aside and can be restored).';
const SHA = 'a'.repeat(64), RSHA = 'b'.repeat(64);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAJCAIAAAC0SDtlAAAAEklEQVR4nGNgGAWjYBSMAggAAAQQAAGFP6pVAAAAAElFTkSuQmCC', 'base64');
const EVIL = '<img src=x onerror="window.__xss=1">';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STAGE = { freeze: 'Freezing the reviewed video', files: 'Uploading the project files', drive: 'Uploading the video to Google Drive', pylon: 'Updating the Pylon article',
  library: 'Saving the script for the team', baseline: 'Recording the baseline for drift', sheet: 'Filling the Academy sheet link', bundle: 'Saving the project for the team' };

// A few seconds of video for the player (a WebM: Playwright's Chromium has no H.264). From the owner's rendered Motion
// video when it is on this Mac (read only), else a plain colour.
function clip() {
  const out = path.join(SHOTS, 'publish-fixture.webm');
  if (fs.existsSync(out)) return fs.readFileSync(out);
  fs.mkdirSync(SHOTS, { recursive: true });
  const src = path.join(ROOT, 'out/_motion/Add-a-new-employee-in-the-People-directory/Add-a-new-employee-in-the-People-directory.motion.mp4');
  try {
    const input = fs.existsSync(src) ? ['-ss', '6', '-t', '3', '-i', src] : ['-f', 'lavfi', '-i', 'color=c=0x4c3dab:s=1280x720:d=3'];
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...input, '-an', '-vf', 'scale=1280:-2', '-c:v', 'libvpx', '-b:v', '1M', out], { stdio: 'ignore', timeout: 60000 });
    return fs.readFileSync(out);
  } catch { return Buffer.alloc(0); }
}

const project = (id, mode) => ({ ok: true, id, revision: 4, version: '0000000000000005', video: { kind: mode === 'draft' ? 'draft' : 'motion', title: 'Add a new employee', steps: 3 },
  spec: { version: 2, name: id === DRAFT ? 'Demo' : id, language: 'en', captions: 'narration', voice: A, output: 'video+article', scenes: [
    { id: 'title', type: 'title', title: 'Add a new employee', kicker: 'People', dur: 3.4 },
    ...['Open People.', 'Click Add employee.', 'Fill in the form and save.'].map((t, i) => ({ id: `s0${i + 1}`, type: 'step', image: `img${i + 1}`, narration: t, caption: t, audioText: t, audio: `take-${i}`, audioDur: 1, dur: 4, target: null, overlays: [], ...(i === 1 ? { source: 'drawn' } : {}) }))] },
  costs: { version: 1, provider: 'elevenlabs', characters: 12, entries: [] }, history: { canUndo: false, count: 0 },
  review: { busy: null, error: null, pending: [], uncertain: [], drawn: [] }, render: mode === 'unrendered' ? null : { specVersion: '0000000000000005', stale: false, renderedAt: '2026-12-01T15:00:00Z' }, job: { status: 'idle' }, save: null });

const confirmOf = (code, message) => ({ code, message, token: `tok-${code}` });
const BEFORE = { name: NAME, title: 'Add a new employee', engine: 'classic', steps: [{ index: 1 }, { index: 2 }, { index: 3 }, { index: 4 }] };
const AFTER = { name: NAME, title: 'Add a new employee in People', engine: 'motion', steps: [{ index: 1 }, { index: 2 }, { index: 3 }] };
const TEMPLATE = { schema: 1, title: 'Add a new employee in People', collectionId: 'col-people', publish: false,
  bodyHtml: `<video src="__MOTION_VIDEO__" data-width="100%" class="kb-video" controls="true" preload="metadata"></video>\n<h2>Overview</h2><p>Admins add employees from the <strong>People</strong> page &amp; invite them.</p>${EVIL}<h3>Steps</h3><ol><li>Open People.</li><li>Click <em>Add employee</em>.</li><li>Fill in the form and save.</li></ol><p>Done &mdash; the employee gets an invite.</p><img src="__MOTION_SHOT_1__" alt="Add a new employee — screenshot 1">` };

// variant: 'create' (new Drive file + new article, needs Claude) | 'replace' (Drive replace + article swap) | 'unrendered'
function publishState(variant) {
  const review = variant === 'unrendered' ? null : { sha256: SHA, md5: 'c'.repeat(32), bytes: 123456, specVersion: '0000000000000005', renderedAt: '2026-12-01T15:00:00Z', duration: 83.4, videoUrl: `/motion/${NAME}/publish/video.mp4?sha256=${SHA}` };
  const create = variant !== 'replace' && variant !== 'lesson';
  const s = { ok: true, enabled: true, id: NAME, revision: 4, version: '0000000000000005', ready: false, refusals: [], confirm: [], notices: [], drawn: [{ slide: 2, sceneId: 's02', label: 'Drawn, not captured', reason: 'The form was drawn from the source code' }],
    review, reviewManifest: review ? { sha256: RSHA } : null,
    plan: { title: 'Add a new employee in People', module: 'People', language: 'en', output: 'video+article', drive: create ? 'create' : 'replace', driveTitle: 'Add a new employee', driveFileId: create ? null : 'drv1',
      article: create ? 'create' : 'swap', articleId: create ? null : 'art-77', library: 'replace', sheet: 'fill-if-empty', bundle: 'create', links: { drive: create ? null : 'https://drive.google.com/file/d/drv1/view', pylon: create ? null : 'https://app.usepylon.com/kb/x/articles/art-77' } },
    article: null, script: review ? { before: BEFORE, after: AFTER } : null, published: null, interrupted: [], job: { status: 'idle', stage: null, publishId: null, error: null, steps: null, result: null } };
  s.notices.push('One slide is drawn, not captured (slide 2). They are published as they are and drift does not check them.');
  if (variant === 'unrendered') { s.refusals.push({ code: 'not_rendered', message: 'This video has not been rendered on this Mac yet. Save it so it renders, watch it, then publish.' }); s.plan = null; s.drawn = []; s.notices = []; return s; }
  if (variant === 'lesson') {                                        // "Replace lesson": the linked lesson's Drive file + article, in place
    s.plan.replaces = { name: NAME, title: 'Add a new employee', driveVideoId: 'drv1', pylonArticleId: 'art-77' };
    s.confirm.push(confirmOf('replaces_lesson', 'This replaces the published lesson "Add a new employee" (same Drive link, same Pylon article).'));
  } else s.confirm.push(confirmOf('replaces_shared_script', 'A video with this name is already in the shared library. Publishing replaces its script with this one (Undo puts it back).'));
  if (create) {
    s.refusals.push({ code: 'article_review_required', message: 'This video gets a new Pylon article. Prepare its text and read it before publishing.' });
    s.confirm.push(confirmOf('overwrite_bundle', 'Maria saved a different version of this project for the team (2026-11-30T10:00:00Z). Publishing replaces it with yours; theirs is kept on Google Drive.'));
  } else {
    s.confirm.push(confirmOf('replaces_published_video', 'This replaces the video on Google Drive (Add a new employee). Its link stays the same, and the current video is kept so Undo can put it back.'));
    s.confirm.push(confirmOf('replaces_article_video', 'This replaces the video in the published Pylon article "Add a new employee". Only the video changes; its text stays as it is, and Undo puts the old video back.'));
    s.article = { mode: 'swap', template: { schema: 1, title: 'Add a new employee', publish: true, bodyHtml: '<video src="__MOTION_VIDEO__"></video><p>Old text.</p>' }, sha256: 'd'.repeat(64), preparedAt: null, model: null };
    s.ready = true;
  }
  return s;
}

function fakeBridge(variant = 'create') {
  const s = { requests: [], pub: publishState(variant), video: clip(), prepareDelay: 2500, unpublishAnswer: null, projects: { [NAME]: project(NAME, variant), [DRAFT]: project(DRAFT, 'draft') } };
  s.stage = (key) => { s.pub.job = { ...s.pub.job, status: 'publishing', stage: STAGE[key] }; };
  s.finish = () => {
    s.pub.job = { ...s.pub.job, status: 'published', stage: 'Published', result: { publishId: s.pub.job.publishId, links: { drive: 'https://drive.google.com/file/d/new1/view', pylon: 'https://app.usepylon.com/kb/x/articles/new-9' }, sheet: 'filled', notes: ['Captures, project files and uploaded article files are additive and stay on Drive/Pylon even after an Undo.'] } };
    s.pub.published = { publishId: s.pub.job.publishId, publishedAt: '2026-12-02T14:05:00Z', by: 'stephen', sha256: SHA, specVersion: s.pub.version, links: { drive: 'https://drive.google.com/file/d/new1/view', pylon: 'https://app.usepylon.com/kb/x/articles/new-9' }, current: true, canUnpublish: true };
    s.pub.refusals = [{ code: 'already_on_drive', message: 'This exact video is already the one on Google Drive.' }]; s.pub.ready = false;
  };
  s.fail = () => {
    s.pub.job = { ...s.pub.job, status: 'failed', stage: STAGE.library, error: 'The shared script changed after you reviewed the publish. Not everything could be put back: the video on Google Drive (conflict: the file was changed by someone else); the drift baseline on this Mac (unknown: no answer). Use Undo to try again.',
      steps: { library: { ok: true, outcome: 'unchanged', note: 'nothing was written' }, pylon: { ok: true, outcome: 'restored', note: 'put back and read back' }, drive: { ok: false, outcome: 'conflict', note: 'the file was changed by someone else' }, baseline: { ok: false, outcome: 'unknown', note: 'no answer' } } };
    s.pub.refusals = [{ code: 'recovery_required', message: 'An earlier publish of this video did not finish (failed). Undo it first, so nothing is left half done.' }]; s.pub.ready = false;
    s.pub.interrupted = [{ publishId: s.pub.job.publishId, status: 'failed' }];
  };
  s.answer = (method, url, body) => {
    s.requests.push({ method, path: url.pathname + url.search, body, at: Date.now() });
    const p0 = url.pathname;
    if (p0 === '/voices') return { body: { ok: true, voices: [{ value: A, label: 'Elena', available: true }], default: A, elevenLabsCredits: { remaining: 5000 } } };
    if (p0 === '/resolve-module') return { body: { ok: true, module: 'People', modules: ['People'] } };
    if (p0 === '/version') return { body: { ok: true, version: '0.1.0+7.abcdef0' } };
    if (p0 === '/pylon/articles') return { body: { ok: true, modules: {} } };
    if (p0 === '/connectors') return { body: { ok: true, connectors: [] } };
    if (!p0.startsWith('/motion')) return { status: 503, body: { ok: false, error: 'offline' } };
    if (p0 === '/motion') return { body: { ok: true, enabled: true, items: [] } };
    if (p0 === '/motion/open') {
      const name = method === 'POST' ? body.name : url.searchParams.get('name');
      if (!name) return { body: { ok: true, enabled: true, items: [{ id: NAME, title: 'Add a new employee', module: 'People', reviewable: true }], job: { status: 'idle' } } };
      return method === 'GET' ? { body: { ok: true, enabled: true, name, outcome: 'ready', id: name, sentence: 'The Motion project of this video is on this Mac.' } } : { body: { ok: true, outcome: 'opened', id: name, sentence: 'The Motion project of this video is on this Mac.' } };
    }
    if (p0.startsWith('/motion/chat')) return { body: { ok: true, enabled: true, chats: [], more: false } };
    const [, , rawId, action, sub] = p0.split('/');
    const id = decodeURIComponent(rawId);
    if (action === 'preview') return { type: 'text/html', body: '<!doctype html><title>Silent preview fixture</title><body style="margin:0;background:#f4f7f5"></body>' };
    if (action === 'img') return { type: 'image/png', raw: PNG };
    if (action === 'slides') return { body: { ok: true, enabled: true, chats: [], more: false } };
    if (action === 'publish' || action === 'unpublish') {
      if (id !== NAME) return { status: id === DRAFT ? 409 : 404, body: { ok: false, error: 'This video is still a draft. Save it first, then publish it. Nothing was published.' } };
      if (action === 'publish' && sub === 'video.mp4') return url.searchParams.get('sha256') === SHA ? { type: 'video/webm', raw: s.video } : { status: 409, body: { ok: false, error: 'changed' } };
      if (action === 'publish' && !sub && method === 'GET') {
        if (url.searchParams.get('light') === '1') return { body: { ok: true, enabled: true, revision: s.pub.revision, job: s.pub.job, published: s.pub.published, interrupted: s.pub.interrupted } };
        return { body: s.pub };
      }
      if (action === 'publish' && sub === 'prepare') {
        assert.deepEqual(body, { revision: s.pub.revision, version: s.pub.version, sha256: SHA });
        return { delay: s.prepareDelay, then: () => {
          s.pub.article = { mode: 'create', template: TEMPLATE, sha256: 'e'.repeat(64), preparedAt: '2026-12-02T14:00:00Z', model: { purpose: 'publish-article', requested: 'claude-opus-5-5', actual: 'claude-opus-5-5', turns: 1, at: '2026-12-02T14:00:00Z' } };
          s.pub.refusals = s.pub.refusals.filter((r) => r.code !== 'article_review_required'); s.pub.ready = !s.pub.refusals.length;
          return { body: s.pub };
        } };
      }
      if (action === 'publish' && !sub && method === 'POST') {
        if (!s.pub.ready) return { status: 409, body: { ok: false, error: `${s.pub.refusals.map((r) => r.message).join(' ')} Nothing was published.` } };
        if (s.addConfirmOnPublish) {                                   // the world moved: a new go-ahead is needed
          s.addConfirmOnPublish = false;
          const c = confirmOf('replaces_published_video', 'This replaces the video on Google Drive (Add a new employee). Its link stays the same, and the current video is kept so Undo can put it back.');
          s.pub.confirm.push(c); s.pub.plan.drive = 'replace';
          return { status: 409, body: { ok: false, error: `Publishing needs your agreement first. ${c.message} Nothing was published.`, confirm: [c] } };
        }
        const missing = s.pub.confirm.filter((c) => !body.confirm.includes(c.token));
        if (missing.length) return { status: 409, body: { ok: false, error: 'Publishing needs your agreement first. Nothing was published.', confirm: missing } };
        s.pub.job = { status: 'publishing', stage: 'Starting', publishId: '11111111-2222-4333-8444-555555555555', error: null, steps: null, result: null };
        return { body: { ok: true, publishId: s.pub.job.publishId, job: s.pub.job } };
      }
      if (action === 'unpublish' && method === 'POST') {
        const a = s.unpublishAnswer || { status: 200, body: { ok: true, publishId: s.pub.job.publishId, steps: { bundle: { ok: true, outcome: 'restored', note: 'put back and read back' }, sheet: { ok: true, outcome: 'restored', note: 'cleared' }, library: { ok: true, outcome: 'restored', note: 'put back and read back' }, pylon: { ok: true, outcome: 'restored', note: 'the draft was removed' }, drive: { ok: true, outcome: 'restored', note: 'the new file was trashed' }, baseline: { ok: true, outcome: 'restored', note: 'removed' } }, message: 'The publish was undone: the previous video, article, script and baseline are back (uploaded capture and project files stay on Google Drive).' } };
        if (a.body.ok) { s.pub.published = null; s.pub.job = { status: 'idle', stage: null, publishId: null, error: null, steps: null, result: null }; s.pub.refusals = []; s.pub.interrupted = []; }
        return a;
      }
    }
    if (action === 'replaces' && id === DRAFT) {
      const p = s.projects[DRAFT];
      if (method === 'POST') {
        assert.deepEqual([body.revision, body.version, typeof body.operationId], [p.revision, p.version, 'string']);
        s.linked = body.name ? { name: body.name, title: 'Add a new employee', driveVideoId: 'drv1', pylonArticleId: 'art-77', module: 'People', driveVideoUrl: 'https://drive.google.com/file/d/drv1/view', pylonArticleUrl: 'https://app.usepylon.com/kb/x/articles/art-77' } : null;
        if (s.linked && s.reshoot) Object.assign(s.linked, { engine: 'motion', reshoot: { sentence: RESHOOT_SENT } });
        p.revision++; p.replaces = s.linked; p.spec = { ...p.spec, name: s.linked ? NAME : 'Demo' };
        return { body: p };
      }
      const sup = s.supersede ? { supersedes: { replaceable: true, how: 'converted', convertedAt: '2026-12-02T23:56:41.794Z', sentence: 'An older converted copy of this lesson (old screenshots) will be kept aside and replaced.' } } : {};
      const own = s.reshoot ? { engine: 'motion', reshoot: { sentence: RESHOOT_SENT } } : {};
      const ownAside = s.reshoot ? { supersedes: { replaceable: true, how: 'published', sentence: 'On Save, the current Motion video is moved aside (kept, not deleted) and can be put back until this re-shoot is published.' } } : {};
      return { body: { ok: true, id, revision: p.revision, version: p.version, name: 'Demo', draft: true, canLink: true, linked: s.linked ? { ...s.linked, ...sup, ...ownAside } : null, suggestion: s.linked || s.noSuggest ? null : { name: NAME, title: 'Add a new employee', why: 'same title', ...(s.noLinks ? {} : { driveVideoUrl: 'https://drive.google.com/file/d/drv1/view', pylonArticleUrl: 'https://app.usepylon.com/kb/x/articles/art-77' }), ...sup, ...own } } };
    }
    // a saved video whose Save set an older converted copy aside (only when the test turns it on)
    if (action === 'replaces' && id === NAME && method === 'GET' && (s.superseded !== undefined || s.savedLinked)) {
      const p = s.projects[NAME];
      const linked = s.savedLinked ? { name: NAME, title: 'Add a new employee', driveVideoId: 'drv1', pylonArticleId: 'art-77', module: 'People', driveVideoUrl: 'https://drive.google.com/file/d/drv1/view', pylonArticleUrl: 'https://app.usepylon.com/kb/x/articles/art-77' } : null;
      return { body: { ok: true, id, revision: p.revision, version: p.version, name: NAME, draft: false, canLink: false, linked, suggestion: null, superseded: s.superseded ?? null } };
    }
    if (action === 'superseded' && sub === 'restore' && id === NAME && method === 'POST') {
      const p = s.projects[NAME];
      assert.deepEqual([body.revision, body.version, typeof body.operationId], [p.revision, p.version, 'string']);
      s.superseded = null;
      return { body: { ok: true, id, restored: true, restoredFrom: 'out/_motion/_superseded/Add-a-new-employee-20261204150000', setAside: 'out/_motion/_superseded/Add-a-new-employee-20261204160000-replacement' } };
    }
    const p = s.projects[id];
    if (!p) return { status: 404, body: { ok: false, error: 'not found' } };
    if (action === 'revoice-all') return { body: { ok: true, enabled: true, id, revision: p.revision, version: p.version, current: { voice: A, label: 'Elena' }, lock: null, sentence: '', suggested: A, lines: 3, creditsLeft: 5000, uncertain: [], blocked: null, voices: [{ value: A, label: 'Elena', characters: 0, quote: 'q' }], job: { status: 'idle' } } };
    if (action === 'video.mp4') return { type: 'video/webm', raw: s.video };
    if (method === 'GET' && !action) return { body: p };
    if (action === 'save') { s.saved = (s.saved || 0) + 1; return { body: { ok: true, operationId: body?.operationId || 'op', save: { operationId: body?.operationId || 'op', status: 'running', phase: 'Rendering' } } }; }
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
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'studio-publish-test-'));
  const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: true, viewport: { width: 1440, height: 900 },
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, `--proxy-server=http://127.0.0.1:${proxy.address().port}`, '--proxy-bypass-list=<-loopback>', '--disable-background-networking', '--disable-component-update', '--autoplay-policy=no-user-gesture-required'] });
  t.after(async () => { await ctx.close(); proxy.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const errors = [];
  await ctx.route('**/*', async (route) => {
    const req = route.request(), u = req.url();
    if (/^(chrome-extension|data|blob):|^about:blank/.test(u)) return route.continue();
    if (!u.startsWith('http://127.0.0.1:8787/')) return route.abort();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,DELETE' } });
    let a = bridge.answer(req.method(), new URL(u), req.postData() ? JSON.parse(req.postData()) : undefined);
    if (a.delay) { await sleep(a.delay); a = a.then(); }
    return route.fulfill({ status: a.status || 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: a.type || 'application/json', body: a.raw || (a.type ? a.body : JSON.stringify(a.body)) });
  });
  ctx.on('page', (p) => { p.on('pageerror', (e) => errors.push(e.message)); });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const id = sw.url().split('/')[2];
  const page = async (file) => { const p = await ctx.newPage(); await p.setViewportSize({ width: 1440, height: 900 }); await p.goto(`chrome-extension://${id}/${file}`); return p; };
  return { ctx, id, page, errors, escaped, muts: () => bridge.requests.filter((r) => r.method !== 'GET') };
}
const until = (page, fn, arg, timeout = 20000) => page.waitForFunction(fn, arg, { timeout });
const text = (page, sel) => page.evaluate((s) => document.querySelector(s)?.innerText || '', sel);
const pubPosts = (env) => env.muts().filter((m) => /\/(publish|unpublish)(\/|$)/.test(m.path));
const UX = path.join(os.homedir(), '.hermes/projects/replace-ux');
const SAVE = '#svTopReview [data-rv="save"]', SAVE_ALT = '#svTopReview [data-rv="saveAlt"]';
// "Replace a different lesson…" with the lesson's name: links without saving (the card has no Save-like button)
async function linkByName(page, name) {
  await page.click('.ed-replaces-pick');
  await page.fill('#edReplacesName', name);
  await page.click('.ed-replaces-link');
  await until(page, () => document.querySelector('#edReplaces')?.dataset.state === 'linked');
}
async function themed(page, file) {
  for (const theme of ['light', 'dark']) { await page.evaluate((th) => window.studioTheme.set(th), theme); await sleep(300); await page.screenshot({ path: path.join(SHOTS, `${file}-${theme}.png`) }); }
  await page.evaluate(() => window.studioTheme.set('light'));
}
const stepsOf = (page) => page.$$eval('#edReplaces .ed-steps li', (l) => l.map((li) => [li.querySelector('.ed-step-label').textContent, li.dataset.state]));
async function openEditor(env) {
  const studio = await env.page('studio.html#library');
  await until(studio, () => window.studioEdit?.enabled);
  await studio.evaluate((n) => window.studioOpenVideo(n, 'Add a new employee'), NAME);
  await until(studio, (n) => window.studioEdit?.id === n && document.querySelector('#edPublish')?.offsetWidth > 0 && !document.querySelector('#edPublish').disabled, NAME);
  return studio;
}
async function shots(page, name) {
  await page.evaluate(() => new Promise((r) => { const v = document.querySelector('#pbVideo'); if (v.hidden || v.readyState >= 2) return r(); v.addEventListener('loadeddata', r, { once: true }); setTimeout(r, 3000); }));
  for (const theme of ['light', 'dark']) {
    await page.evaluate((th) => window.studioTheme.set(th), theme);
    await sleep(400);
    const over = await page.evaluate(() => [document.documentElement.scrollWidth - innerWidth, (() => { const m = document.querySelector('.pb-modal').getBoundingClientRect(); return m.right > innerWidth || m.bottom > innerHeight ? 1 : 0; })()]);
    assert.deepEqual(over, [0, 0], `${name} ${theme}: overflow`);
    await page.screenshot({ path: path.join(SHOTS, `publish-${name}-${theme}.png`) });
  }
  await page.evaluate(() => window.studioTheme.set('light'));
}

test('drafts get no Publish button; a not rendered video says so and "Render it first" runs the Editor\'s render', async (t) => {
  const bridge = fakeBridge('unrendered'), env = await launch(t, bridge);
  // a draft in the Editor: the button is not shown and the sheet refuses to open for a draft id
  const draft = await env.page(`studio.html#editor=${DRAFT}`);
  await until(draft, () => document.querySelector('#edOpen')?.dataset.mode === 'draft' && !document.querySelector('#edOpen').hidden);
  await sleep(800);
  assert.equal(await draft.locator('#edPublish').isVisible(), false);
  await draft.evaluate((d) => window.studioPublish.open(d), DRAFT);
  assert.equal(await draft.locator('#pbSheet').isVisible(), false);
  assert.match(await text(draft, '#toast'), /Save this draft first/);
  assert.equal(bridge.requests.filter((r) => r.path.includes('/publish')).length, 0, 'no publish route asked for a draft');
  await draft.close();
  // a saved video that was never rendered
  bridge.projects[NAME].render = null;
  const studio = await env.page('studio.html#library');
  await until(studio, () => window.studioEdit?.enabled);
  await studio.evaluate((n) => window.studioOpenVideo(n, 'Add a new employee'), NAME);
  await until(studio, (n) => window.studioEdit?.id === n && document.querySelector('#edPublish')?.offsetWidth > 0, NAME);
  await studio.click('#edPublish');
  await until(studio, () => document.querySelector('#pbRefusals li[data-code="not_rendered"]'));
  assert.equal(await studio.locator('#pbVideo').isVisible(), false);
  assert.equal(await studio.locator('#pbNoVideo').isVisible(), true);
  assert.equal(await studio.locator('#pbGo').isDisabled(), true);
  assert.equal(await text(studio, '#pbChip'), 'Not ready');
  await studio.click('#pbRefusals li[data-code="not_rendered"] button:text("Render it first")');
  assert.equal(await studio.locator('#pbSheet').isVisible(), false);
  await until(studio, () => /Rendering/.test(document.querySelector('#edRender').textContent));
  assert.deepEqual(pubPosts(env), []);
  assert.ok(env.muts().some((m) => m.path === `/motion/${NAME}/save`), 'the render ran through the review\'s Save');
  assert.deepEqual(env.errors, []);
});

test('Publish sheet: refusals, Claude drafts the article (text only), confirmations gate Publish, only ticked tokens are sent, stages, success, Unpublish', async (t) => {
  const bridge = fakeBridge('create'), env = await launch(t, bridge);
  const studio = await openEditor(env);
  await studio.click('#edPublish');
  await until(studio, () => document.querySelector('#pbRefusals li') && document.querySelector('#pbVideo').getAttribute('src'));
  // the exact reviewed MP4 and its duration
  assert.equal(await studio.getAttribute('#pbVideo', 'src'), `http://127.0.0.1:8787/motion/${NAME}/publish/video.mp4?sha256=${SHA}`);
  assert.match(await text(studio, '#pbVideoMeta'), /^1:23 · the exact file that is published/);
  // what will change, in plain words
  const changes = await studio.$$eval('#pbChanges li', (l) => l.map((li) => [li.querySelector('.pb-ch-k').textContent, li.querySelector('.pb-ch-v').textContent]));
  assert.deepEqual(changes.map((c) => c[0]), ['Google Drive', 'Pylon article', 'Library script', 'Academy sheet', 'Team copy']);
  assert.match(changes[0][1], /^A new video file, Add a new employee, in the People folder/);
  assert.match(changes[1][1], /^A new draft article in People/);
  assert.match(changes[2][1], /Replaces the shared script \(4 → 3 steps; title “Add a new employee” → “Add a new employee in People”; classic → Motion\)/);
  // refusal with its action, the drawn slide (never blocking), confirmations unticked, Publish off
  assert.deepEqual(await studio.$$eval('#pbRefusals li', (l) => l.map((li) => [li.dataset.code, li.querySelector('button')?.textContent])), [['article_review_required', 'Draft the article with Claude']]);
  assert.match(await text(studio, '#pbDrawn'), /Drawn, not captured\s+Slide 2: The form was drawn from the source code/);
  assert.deepEqual(await studio.$$eval('#pbConfirms input', (l) => l.map((i) => [i.dataset.token, i.checked])), [['tok-replaces_shared_script', false], ['tok-overwrite_bundle', false]]);
  assert.equal(await studio.locator('#pbGo').isDisabled(), true);
  assert.equal(await text(studio, '#pbChip'), 'Not ready');
  await studio.evaluate(() => document.querySelector('#pbVideo').pause());
  await shots(studio, 'refusals');
  // Claude drafts the article: the mark and "Claude is drafting…", then the draft as text with the model named
  await studio.click('#pbRefusals button:text("Draft the article with Claude")');
  await until(studio, () => document.querySelector('#pbArticle .pb-claude'));
  assert.match(await text(studio, '#pbArticle .pb-claude'), /Claude is drafting…/);
  assert.deepEqual(await studio.evaluate(() => { const i = document.querySelector('#pbArticle .pb-claude img.cc-claude-mark'); return [i?.getAttribute('src'), i?.offsetWidth]; }), ['icons/status/claude-connected.svg', 18]);
  assert.equal(await studio.locator('#pbGo').isDisabled(), true);
  await until(studio, () => document.querySelector('#pbArticle .pb-article-preview'));
  const art = await studio.evaluate(() => ({ by: document.querySelector('.pb-article-by').textContent, blocks: [...document.querySelectorAll('.pb-article-preview > *')].map((n) => [n.tagName, n.textContent]),
    imgs: document.querySelectorAll('#pbArticle img').length, media: document.querySelectorAll('#pbSheet video').length }));
  assert.match(art.by, /^Drafted by claude-opus-5-5/);
  assert.deepEqual(art.blocks, [['P', 'Add a new employee in People'], ['P', '▶ The reviewed video (the file in the player on the left)'], ['H4', 'Overview'], ['P', 'Admins add employees from the People page & invite them.'],
    ['P', '▣ Picture'], ['H5', 'Steps'], ['P', '• Open People.'], ['P', '• Click Add employee.'], ['P', '• Fill in the form and save.'], ['P', 'Done — the employee gets an invite.'], ['P', '▣ Picture: Add a new employee — screenshot 1']]);
  assert.equal(art.imgs, 1, 'only the static Claude mark is an <img>; the model\'s <img onerror> became text');
  assert.equal(art.media, 1, 'only the sheet\'s own player');
  await sleep(300);
  assert.equal(await studio.evaluate(() => window.__xss), undefined);
  assert.equal(await studio.locator('#pbStop').isVisible(), false);
  assert.equal(await text(studio, '#pbChip'), 'Ready to publish');
  // every box gates Publish; the reviewed-video box is required
  assert.equal(await studio.locator('#pbGo').isDisabled(), true);
  await studio.check('#pbConfirms input >> nth=0');
  assert.equal(await studio.locator('#pbGo').isDisabled(), true);
  await studio.check('#pbReviewed');
  assert.equal(await studio.locator('#pbGo').isDisabled(), true, 'one confirmation still unticked');
  await studio.locator('#pbGo').click({ force: true });
  assert.deepEqual(pubPosts(env).map((m) => m.path), [`/motion/${NAME}/publish/prepare`], 'a disabled Publish sends nothing');
  await studio.check('#pbConfirms input >> nth=1');
  assert.equal(await studio.locator('#pbGo').isDisabled(), false);
  await studio.uncheck('#pbReviewed');
  assert.equal(await studio.locator('#pbGo').isDisabled(), true, 'reviewedOutputs is required');
  await studio.check('#pbReviewed');
  await studio.evaluate(() => document.querySelector('#pbRight, .pb-right').scrollTo(0, 9999));
  await shots(studio, 'ready');
  // the bridge asks for one more go-ahead: the new box appears unticked, the ticked ones stay ticked, Publish waits
  bridge.addConfirmOnPublish = true;
  await studio.click('#pbGo');
  await until(studio, () => document.querySelectorAll('#pbConfirms input').length === 3);
  assert.match(await text(studio, '#pbStatus'), /Publishing needs your agreement first\. This replaces the video on Google Drive[\s\S]*Nothing was published\./);
  assert.deepEqual(await studio.$$eval('#pbConfirms input', (l) => l.map((i) => i.checked)), [true, true, false]);
  assert.equal(await studio.locator('#pbGo').isDisabled(), true);
  let posts = pubPosts(env).filter((m) => m.path === `/motion/${NAME}/publish`);
  assert.deepEqual(posts.at(-1).body, { revision: 4, version: '0000000000000005', sha256: SHA, reviewSha256: RSHA, reviewedOutputs: true, confirm: ['tok-replaces_shared_script', 'tok-overwrite_bundle'] });
  assert.match(await text(studio, '#pbChanges'), /Replaces the existing video \(Add a new employee\)/);
  await studio.check('#pbConfirms input >> nth=2');
  await studio.click('#pbGo');
  // stage progress (light=1 polls every 1.5 s)
  await until(studio, () => !document.querySelector('#pbProgress').hidden);
  posts = pubPosts(env).filter((m) => m.path === `/motion/${NAME}/publish`);
  assert.deepEqual(posts.at(-1).body.confirm, ['tok-replaces_shared_script', 'tok-overwrite_bundle', 'tok-replaces_published_video']);
  assert.equal(await text(studio, '#pbTitle'), 'Publishing…');
  assert.equal(await studio.locator('#pbGo').isDisabled(), true);
  bridge.stage('drive');
  await until(studio, () => document.querySelector('#pbStages li.now')?.dataset.stage === 'drive');
  assert.deepEqual(await studio.$$eval('#pbStages li', (l) => l.map((li) => `${li.dataset.stage}:${li.className}`)), ['freeze:done', 'files:done', 'drive:now', 'pylon:todo', 'library:todo', 'baseline:todo', 'sheet:todo', 'bundle:todo']);
  assert.equal(await text(studio, '#pbStageNow'), 'Uploading the video to Google Drive…');
  const lights = bridge.requests.filter((r) => r.path === `/motion/${NAME}/publish?light=1`).map((r) => r.at);
  assert.ok(lights.length >= 1);
  const gaps = lights.slice(1).map((x, i) => x - lights[i]);
  assert.ok(gaps.every((g) => g >= 1300), `poll gaps ${gaps}`);
  bridge.stage('library');
  await until(studio, () => document.querySelector('#pbStages li.now')?.dataset.stage === 'library');
  await shots(studio, 'progress');
  // published: links from the status, Unpublish offered, Publish gone
  bridge.finish();
  await until(studio, () => !document.querySelector('#pbResult').hidden && document.querySelector('#pbResult').classList.contains('ok'));
  assert.deepEqual(await studio.$$eval('#pbResult a', (l) => l.map((a) => [a.textContent, a.href, a.target])), [['Open on Google Drive', 'https://drive.google.com/file/d/new1/view', '_blank'], ['Open the Pylon article', 'https://app.usepylon.com/kb/x/articles/new-9', '_blank']]);
  assert.equal(await text(studio, '#pbTitle'), 'This version is published');
  assert.equal(await text(studio, '#pbChip'), 'Published');
  assert.equal(await studio.locator('#pbGo').isVisible(), false);
  assert.equal(await studio.locator('#pbUnpublish').isVisible(), true);
  await shots(studio, 'published');
  // closing the sheet: the Editor says Published, the Publish button is inactive, and Details reopens the sheet
  await studio.click('#pbClose');
  await until(studio, () => document.querySelector('#edChip').textContent === 'Published');
  assert.deepEqual(await studio.$eval('#edPublish', (b) => [b.textContent, b.disabled]), ['This version is published', true]);
  assert.equal(await studio.locator('#edPubDetails').isVisible(), true);
  await studio.screenshot({ path: path.join(process.env.HOME, '.hermes/cache/scratch/publish-editor-published.png') });
  await studio.click('#edPubDetails');
  await until(studio, () => !document.querySelector('#pbSheet').hidden && document.querySelector('#pbTitle').textContent === 'This version is published');
  // Unpublish: a confirmation naming what is undone, then the per-destination outcome
  await studio.click('#pbUnpublish');
  await until(studio, () => !document.querySelector('#pbAsk').hidden);
  const ask = await text(studio, '#pbAsk');
  for (const what of ['The video on Google Drive', 'The Pylon article', 'The shared script', 'The Academy sheet link', 'The project saved for the team', 'The drift baseline on this Mac']) assert.ok(ask.includes(what), what);
  assert.deepEqual(pubPosts(env).filter((m) => m.path.endsWith('/unpublish')), [], 'nothing sent before the confirmation');
  await shots(studio, 'unpublish-confirm');
  await studio.click('#pbAskNo');
  assert.equal(await studio.locator('#pbAsk').isVisible(), false);
  assert.deepEqual(pubPosts(env).filter((m) => m.path.endsWith('/unpublish')), []);
  await studio.click('#pbUnpublish');
  await studio.click('#pbAskGo');
  await until(studio, () => /Unpublished/.test(document.querySelector('#pbResult').textContent));
  assert.deepEqual(pubPosts(env).filter((m) => m.path.endsWith('/unpublish')).map((m) => m.body), [{}]);
  assert.deepEqual(await studio.$$eval('#pbResult .pb-undo-steps li', (l) => l.map((li) => [li.dataset.step, li.querySelector('.pb-undo-out').textContent])),
    [['bundle', 'Put back'], ['sheet', 'Put back'], ['library', 'Put back'], ['pylon', 'Put back'], ['drive', 'Put back'], ['baseline', 'Put back']]);
  assert.equal(await studio.locator('#pbUnpublish').isVisible(), false);
  // Escape closes; nothing was ever sent outside the fake bridge
  await studio.keyboard.press('Escape');
  assert.equal(await studio.locator('#pbSheet').isVisible(), false);
  assert.deepEqual(env.errors, []);
});

test('a failed publish shows the error and what was put back in plain words; "Undo the unfinished publish" confirms, then shows each outcome', async (t) => {
  const bridge = fakeBridge('replace'), env = await launch(t, bridge);
  const studio = await openEditor(env);
  await studio.click('#edPublish');
  await until(studio, () => document.querySelectorAll('#pbConfirms input').length === 3);
  assert.match(await text(studio, '#pbChanges'), /Replaces the existing video \(Add a new employee\)\. Its link stays the same[\s\S]*Swaps the video in the existing article art-77\. Only the video changes/);
  assert.deepEqual(await studio.$$eval('#pbChanges a', (l) => l.map((a) => a.href)), ['https://drive.google.com/file/d/drv1/view', 'https://app.usepylon.com/kb/x/articles/art-77']);
  assert.equal(await studio.locator('#pbArticle').isVisible(), false, 'a video swap has no new article to read');
  for (let i = 0; i < 3; i++) await studio.check(`#pbConfirms input >> nth=${i}`);
  await studio.check('#pbReviewed');
  await studio.click('#pbGo');
  await until(studio, () => !document.querySelector('#pbProgress').hidden);
  assert.equal(await studio.$$eval('#pbStages li', (l) => l.length), 8);
  bridge.stage('library');
  await sleep(1700);
  bridge.fail();
  await until(studio, () => document.querySelector('#pbResult.bad'));
  assert.match(await text(studio, '#pbResult .pb-error'), /^The shared script changed after you reviewed the publish\. Not everything could be put back/);
  assert.deepEqual(await studio.$$eval('#pbResult .pb-undo-steps li', (l) => l.map((li) => [li.querySelector('.pb-undo-what').textContent, li.querySelector('.pb-undo-out').textContent])),
    [['The shared script (library)', 'Unchanged (nothing to put back)'], ['The Pylon article', 'Put back'], ['The video on Google Drive', 'Not put back: someone changed it since'], ['The drift baseline on this Mac', 'Unknown: check it by hand']]);
  assert.match(await text(studio, '#pbResult .pb-guide'), /Not everything was put back\. Use “Undo the unfinished publish”/);
  assert.deepEqual(await studio.$$eval('#pbRefusals li', (l) => l.map((li) => [li.dataset.code, li.querySelector('button')?.textContent])), [['recovery_required', 'Undo the unfinished publish…']]);
  assert.equal(await studio.locator('#pbGo').isDisabled(), true);
  await shots(studio, 'failed');
  // the unfinished publish is undone only after its own confirmation; a 409 shows each outcome
  bridge.unpublishAnswer = { status: 409, body: { ok: false, publishId: '11111111-2222-4333-8444-555555555555', steps: { drive: { ok: false, outcome: 'failed', note: 'Drive answered 500' }, baseline: { ok: true, outcome: 'restored', note: 'removed' } }, error: 'Not everything could be put back: the video on Google Drive (failed: Drive answered 500).' } };
  await studio.click('#pbRefusals button:text("Undo the unfinished publish…")');
  await until(studio, () => !document.querySelector('#pbAsk').hidden);
  assert.equal(await text(studio, '#pbAskTitle'), 'Undo the unfinished publish?');
  await studio.click('#pbAskGo');
  await until(studio, () => /Unpublish did not finish/.test(document.querySelector('#pbResult').textContent));
  assert.match(await text(studio, '#pbResult'), /Not everything could be put back: the video on Google Drive \(failed: Drive answered 500\)\./);
  assert.deepEqual(await studio.$$eval('#pbResult .pb-undo-steps li', (l) => l.map((li) => [li.dataset.step, li.querySelector('.pb-undo-out').textContent])), [['drive', 'Undo failed'], ['baseline', 'Put back']]);
  assert.deepEqual(pubPosts(env).map((m) => m.path), [`/motion/${NAME}/publish`, `/motion/${NAME}/unpublish`]);
  assert.deepEqual(env.errors, []);
  assert.ok(env.escaped.filter((x) => x.includes('127.0.0.1:8787')).length === 0, `escaped ${env.escaped}`);
});

test('Replace lesson: a suggested lesson turns Save into "Save as replacement" (links, then saves, in one click) plus "Save as a new video"; the card explains, the linked draft shows Save → Publish; the Publish sheet says it replaces the lesson', async (t) => {
  const bridge = fakeBridge('lesson'), env = await launch(t, bridge);
  const draft = await env.page(`studio.html#editor=${DRAFT}`);
  await until(draft, (sel) => document.querySelector('#edReplaces')?.hidden === false && /^Save as replacement/.test(document.querySelector(sel)?.textContent || ''), SAVE);
  // the choice lives in Save itself
  assert.equal(await text(draft, SAVE), 'Save as replacement for “Add a new employee”');
  assert.match(await draft.getAttribute(SAVE, 'title'), /^Links this draft to “Add a new employee”, then saves it on this Mac\. Publish later updates the same Drive video and Pylon article\. Nothing is published now\.$/);
  assert.equal(await draft.locator(SAVE_ALT).isVisible(), true);
  assert.equal(await text(draft, SAVE_ALT), 'Save as a new video');
  // the line under the title says the same as Save
  assert.equal(await text(draft, '[data-rv="nameHint"]'), 'Save as replacement for “Add a new employee” (same Drive link and Pylon article). Or choose Save as a new video to keep it separate.');
  assert.equal(await draft.getAttribute(SAVE_ALT, 'title'), 'Publish will create a new Drive video and a new Pylon article.');
  // the card only explains, with the two ways out
  assert.equal(await text(draft, '#edReplacesTitle'), 'Looks like a re-shoot');
  assert.match(await text(draft, '#edReplaces'), /looks like a re-shoot of the published lesson “Add a new employee” \(Watch video · Pylon article\)\. Saving will replace it \(same Drive link and Pylon article; the current version is kept aside and can be restored\)\./);
  assert.equal(await draft.locator('#edReplaces button.primary').count(), 0, 'no second primary button in the card');
  assert.equal(await text(draft, '.ed-replaces-new'), 'Save as a new video instead');
  // “X” and the small links open the published video and article in a new tab
  const lessonLinks = (page) => page.$$eval('#edReplaces .ed-replaces-text a.ed-replaces-title-link, #edReplaces .ed-replaces-lesson-links a', (l) => l.map((a) => [a.className.split(' ').pop(), a.textContent, a.getAttribute('href'), a.target, a.rel]));
  const WANT_LINKS = [['ed-replaces-title-link', '“Add a new employee”', 'https://drive.google.com/file/d/drv1/view', '_blank', 'noopener noreferrer'],
    ['ed-replaces-watch', 'Watch video', 'https://drive.google.com/file/d/drv1/view', '_blank', 'noopener noreferrer'],
    ['ed-replaces-article', 'Pylon article', 'https://app.usepylon.com/kb/x/articles/art-77', '_blank', 'noopener noreferrer']];
  assert.deepEqual(await lessonLinks(draft), WANT_LINKS);
  // tooltips
  assert.equal(await draft.getAttribute('#svTopReview [data-rv="dismiss"]', 'title'), 'Throws away this draft. The published lesson is not touched.');
  assert.match(await draft.getAttribute('[data-rv="undo"]', 'title'), /^Undoes your last change/);
  assert.equal(await draft.getAttribute('.ed-replaces-pick', 'title'), 'Choose another published lesson for this draft to replace.');
  assert.match(await draft.getAttribute('.ed-replaces-new', 'title'), /Publish will create a new Drive video and a new Pylon article\./);
  for (const a of await draft.$$eval('#edReplaces button, #svTopReview button', (l) => l.map((b) => b.title || ''))) assert.ok(!a.includes('—'), `no em dash: ${a}`);
  assert.equal(env.muts().length, 0, 'a suggestion links and saves nothing');
  await themed(draft, 'replaces-suggest');
  // linking from the card (another lesson by name) without saving: Save names the lesson, the card shows Save → Publish
  await linkByName(draft, NAME);
  assert.equal(env.muts().filter((m) => m.path === `/motion/${DRAFT}/replaces`).at(-1).body.name, NAME);
  await until(draft, (sel) => /^Save \(replaces/.test(document.querySelector(sel)?.textContent || ''), SAVE);
  assert.equal(await text(draft, SAVE), 'Save (replaces “Add a new employee”)');
  assert.equal(await draft.getAttribute(SAVE, 'title'), 'Saves this draft as a video on this Mac. Nothing is published until you click Publish.');
  assert.equal(await draft.locator(SAVE_ALT).isVisible(), false);
  assert.deepEqual(await stepsOf(draft), [['Save', 'now'], ['Publish (updates in place)', 'todo']]);
  assert.equal(await draft.getAttribute('#edReplaces .ed-steps li[data-state="now"]', 'aria-current'), 'step');
  assert.equal(await draft.locator('#edReplacesChip').isVisible(), true);
  assert.match(await text(draft, '#edReplaces'), /This draft replaces the published lesson “Add a new employee”/);
  assert.match(await text(draft, '#edReplaces'), /Same Google Drive link/); assert.match(await text(draft, '#edReplaces'), /Same Pylon article/);
  assert.equal(await draft.getAttribute('.ed-replaces-where a', 'href'), 'https://drive.google.com/file/d/drv1/view');
  assert.match(await draft.getAttribute('.ed-replaces-unlink', 'title'), /^Stops replacing this lesson\./);
  assert.deepEqual(await lessonLinks(draft), WANT_LINKS, 'the linked card links the lesson the same way');
  await until(draft, () => /replacing the lesson “Add a new employee”/.test(document.body.innerText));
  assert.match(await draft.evaluate(() => document.body.innerText), new RegExp(`Saves on this Mac as ${NAME}, replacing the lesson “Add a new employee”\\.`));
  await themed(draft, 'replaces-linked');
  await draft.click('.ed-replaces-unlink');
  await until(draft, () => document.querySelector('#edReplaces')?.dataset.state === 'suggested');
  assert.equal(env.muts().filter((m) => m.path === `/motion/${DRAFT}/replaces`).at(-1).body.name, null);
  await until(draft, (sel) => /^Save as replacement/.test(document.querySelector(sel)?.textContent || ''), SAVE);
  // one click on "Save as replacement": link, then save, in that order
  const before = env.muts().length;
  await draft.click(SAVE);
  for (let i = 0; i < 200 && !env.muts().slice(before).some((m) => m.path.endsWith('/save')); i++) await sleep(50);
  assert.deepEqual(env.muts().slice(before).map((m) => m.path), [`/motion/${DRAFT}/replaces`, `/motion/${DRAFT}/save`]);
  assert.equal(env.muts().slice(before)[0].body.name, NAME);
  assert.equal(bridge.saved, 1);
  await draft.close();
  // the Publish sheet of a linked project
  const studio = await openEditor(env);
  await studio.click('#edPublish');
  await until(studio, () => document.querySelector('#pbReplaces')?.hidden === false);
  assert.equal(await text(studio, '#pbReplacesText'), 'This replaces the published lesson "Add a new employee" (same Drive link, same Pylon article).');
  assert.equal(await studio.locator('#pbConfirms input[data-code="replaces_lesson"]').count(), 1);
  await studio.check('#pbReviewed');
  for (const c of await studio.locator('#pbConfirms input').all()) if ((await c.getAttribute('data-code')) !== 'replaces_lesson') await c.check();
  assert.equal(await studio.locator('#pbGo').isDisabled(), true, 'Publish waits for the lesson sentence to be ticked');
  await studio.check('#pbConfirms input[data-code="replaces_lesson"]');
  assert.equal(await studio.locator('#pbGo').isDisabled(), false);
  await shots(studio, 'replaces-lesson');
  assert.deepEqual(pubPosts(env), []);
  assert.deepEqual(env.errors, []);
});

test('Replace lesson: "Save as a new video" is remembered per draft (card shrinks to one line, Save is plain again, a reload keeps it, Change undoes it); the top-bar "Save as a new video" saves without linking', async (t) => {
  const bridge = fakeBridge('lesson'), env = await launch(t, bridge);
  const KEY = `studioReplacesNew:${DRAFT}`;
  bridge.noLinks = true;                                             // a suggestion without known URLs: plain title, no links
  let draft = await env.page(`studio.html#editor=${DRAFT}`);
  await until(draft, () => document.querySelector('#edReplaces')?.dataset.state === 'suggested' && !!document.querySelector('.ed-replaces-new'));
  assert.equal(await draft.locator('#edReplaces .ed-replaces-text a').count(), 0);
  assert.equal(await text(draft, '#edReplaces .ed-replaces-text strong'), '“Add a new employee”');
  assert.match(await text(draft, '#edReplaces'), /published lesson “Add a new employee”\. Saving will replace it/);
  await draft.click('.ed-replaces-new');
  await until(draft, () => document.querySelector('#edReplaces')?.dataset.state === 'new');
  assert.equal((await text(draft, '#edReplaces')).replace(/\s+/g, ' '), 'Saving as a new video · Change');
  assert.equal(await draft.locator('#edReplaces .ed-replaces-head').isVisible(), false);
  await until(draft, (sel) => document.querySelector(sel)?.textContent === 'Save on this Mac', SAVE);
  assert.equal(await draft.locator(SAVE_ALT).isVisible(), false);
  assert.equal(await draft.getAttribute(SAVE, 'title'), 'Saves this draft as a video on this Mac. Nothing is published until you click Publish.');
  assert.ok(await draft.evaluate((k) => localStorage.getItem(k), KEY), 'the choice is stored for this draft');
  assert.equal(await draft.evaluate(() => window.studioReplaces.state().undecided), false);
  await themed(draft, 'replaces-new');
  await draft.close();
  // a reload keeps the choice
  draft = await env.page(`studio.html#editor=${DRAFT}`);
  await until(draft, () => document.querySelector('#edReplaces')?.dataset.state === 'new' && !document.querySelector('#edReplaces').hidden);
  assert.equal(await text(draft, SAVE), 'Save on this Mac');
  // Change asks again
  await draft.click('.ed-replaces-change');
  await until(draft, (sel) => document.querySelector('#edReplaces')?.dataset.state === 'suggested' && /^Save as replacement/.test(document.querySelector(sel)?.textContent || ''), SAVE);
  assert.equal(await draft.evaluate((k) => localStorage.getItem(k), KEY), null);
  // the top-bar "Save as a new video": records the choice and saves, nothing linked
  await draft.click(SAVE_ALT);
  for (let i = 0; i < 200 && !bridge.saved; i++) await sleep(50);
  assert.equal(bridge.saved, 1);
  assert.deepEqual(env.muts().map((m) => m.path), [`/motion/${DRAFT}/save`]);
  assert.ok(await draft.evaluate((k) => localStorage.getItem(k), KEY));
  await until(draft, () => document.querySelector('#edReplaces')?.dataset.state === 'new');
  assert.deepEqual(env.errors, []);
});

test('Replace lesson: a draft with no suggestion keeps plain "Save on this Mac" (with its tooltip); a saved re-shoot shows Save ✓ → Publish until that version is published', async (t) => {
  const bridge = fakeBridge('lesson'), env = await launch(t, bridge);
  bridge.noSuggest = true;
  const draft = await env.page(`studio.html#editor=${DRAFT}`);
  await until(draft, () => document.querySelector('#edReplaces')?.hidden === false && !!document.querySelector('.ed-replaces-pick'));
  assert.equal(await text(draft, SAVE), 'Save on this Mac');
  assert.equal(await draft.getAttribute(SAVE, 'title'), 'Saves this draft as a video on this Mac. Nothing is published until you click Publish.');
  assert.equal(await draft.locator(SAVE_ALT).isVisible(), false);
  assert.equal(await text(draft, '#edReplacesTitle'), 'Replaces a lesson');
  assert.match(await text(draft, '#edReplaces'), /Publishing makes a new lesson\. If this video re-shoots a published one, link it/);
  await draft.click(SAVE);
  for (let i = 0; i < 200 && !bridge.saved; i++) await sleep(50);
  assert.deepEqual(env.muts().map((m) => m.path), [`/motion/${DRAFT}/save`], 'saves at once, nothing asked or linked');
  await draft.close();
  // the saved video that replaces the lesson, not published yet
  bridge.savedLinked = true;
  const studio = await openEditor(env);
  await until(studio, () => document.querySelector('#edReplaces')?.dataset.state === 'saved-linked' && !document.querySelector('#edReplaces').hidden);
  assert.deepEqual(await stepsOf(studio), [['Save', 'done'], ['Publish (updates in place)', 'now']]);
  assert.match(await text(studio, '#edReplaces'), /Click Publish… at the top to update “Add a new employee”: same Drive link and Pylon article\./);
  await themed(studio, 'replaces-saved');
  // published: the steps are done, the card goes away
  bridge.pub.published = { publishId: 'p1', publishedAt: '2026-12-02T14:05:00Z', by: 'stephen', sha256: SHA, current: true, canUnpublish: true, links: {} };
  await studio.evaluate((n) => window.studioOpenVideo(n, 'Add a new employee'), NAME);
  await until(studio, () => window.studioEdit?.publishedKnown === true && document.querySelector('#edReplaces')?.hidden === true);
  assert.deepEqual(env.errors, []);
});

test('Replace lesson over an older converted copy: the draft card says it is kept aside; the saved video can put it back (two clicks), then reopens', async (t) => {
  const bridge = fakeBridge('lesson'), env = await launch(t, bridge);
  bridge.supersede = true;
  const SENT = 'An older converted copy of this lesson (old screenshots) will be kept aside and replaced.';
  const draft = await env.page(`studio.html#editor=${DRAFT}`);
  await until(draft, () => document.querySelector('#edReplaces')?.hidden === false && !!document.querySelector('.ed-replaces-new'));
  assert.equal(await text(draft, '.ed-replaces-superseded'), SENT);
  await linkByName(draft, NAME);
  assert.equal(await text(draft, '.ed-replaces-superseded'), SENT);
  for (const theme of ['light', 'dark']) { await draft.evaluate((th) => window.studioTheme.set(th), theme); await sleep(300); await draft.screenshot({ path: path.join(SHOTS, `replaces-superseded-${theme}.png`) }); }
  await draft.close();
  // the saved video: Undo of the take-over
  bridge.superseded = { path: 'out/_motion/_superseded/Add-a-new-employee-20261204150000', how: 'converted', convertedAt: '2026-12-02T23:56:41.794Z', at: '2026-12-04T15:00:00Z', canRestore: true, why: null,
    sentence: 'An older converted copy of this lesson (old screenshots) was kept aside when this video was saved.' };
  const studio = await openEditor(env);
  await until(studio, () => document.querySelector('#edReplaces')?.dataset.state === 'superseded' && !document.querySelector('#edReplaces').hidden);
  assert.match(await text(studio, '#edReplaces'), /older converted copy of this lesson \(old screenshots\) was kept aside when this video was saved\. It is kept in out\/_motion\/_superseded\/Add-a-new-employee-20261204150000\./);
  const opensBefore = bridge.requests.filter((r) => r.path === `/motion/open?name=${NAME}`).length;
  await studio.click('.ed-replaces-restore');
  assert.equal(env.muts().filter((m) => m.path.endsWith('/superseded/restore')).length, 0, 'the first click only asks');
  await studio.click('.ed-replaces-restore-go');
  await until(studio, () => document.querySelector('#edReplaces')?.hidden === true);
  const posts = env.muts().filter((m) => m.path === `/motion/${NAME}/superseded/restore`);
  assert.equal(posts.length, 1);
  for (let i = 0; i < 200 && bridge.requests.filter((r) => r.path === `/motion/open?name=${NAME}`).length <= opensBefore; i++) await sleep(50);
  assert.ok(bridge.requests.filter((r) => r.path === `/motion/open?name=${NAME}`).length > opensBefore, 'the Editor reopens the video (now the older copy)');
  // a published re-shoot: no button, the reason instead
  bridge.superseded = { ...bridge.superseded, canRestore: false, why: 'This video was published (or a publish was started), so the older copy stays aside.' };
  await studio.evaluate((n) => window.studioOpenVideo(n, 'Add a new employee'), NAME);
  await until(studio, () => document.querySelector('#edReplaces')?.dataset.state === 'superseded' && !document.querySelector('#edReplaces').hidden);
  assert.equal(await studio.locator('.ed-replaces-restore').count(), 0);
  assert.match(await text(studio, '#edReplaces'), /was published/);
  assert.deepEqual(env.errors, []);
  assert.ok(env.escaped.filter((x) => x.includes('127.0.0.1:8787')).length === 0, `escaped ${env.escaped}`);
});

test('Re-shoot over its own published Motion lesson: the draft card says plainly that it replaces the current Motion video (kept aside, restorable)', async (t) => {
  const bridge = fakeBridge('lesson'), env = await launch(t, bridge);
  bridge.reshoot = true;
  const draft = await env.page(`studio.html#editor=${DRAFT}`);
  await until(draft, () => document.querySelector('#edReplaces')?.hidden === false && !!document.querySelector('.ed-replaces-new'));
  assert.match(await text(draft, '#edReplaces'), /looks like a re-shoot of “Add a new employee” \(Watch video · Pylon article\), which is already a published Motion video/);
  assert.match(await text(draft, '#edReplaces'), /This re-shoot replaces the current Motion video of "Add a new employee" \(the current version is kept aside and can be restored\)\./);
  await linkByName(draft, NAME);
  await until(draft, () => document.querySelector('#edReplaces')?.dataset.kind === 'reshoot');
  const card = await text(draft, '#edReplaces');
  assert.match(card, /This re-shoot replaces the current Motion video of “Add a new employee” \(Watch video · Pylon article\) \(the current version is kept aside and can be restored\)\. Publish updates it in place:/);
  assert.match(card, /Same Google Drive link/); assert.match(card, /Same Pylon article/);
  assert.match(card, /On Save, the current Motion video is moved aside \(kept, not deleted\)/);
  await until(draft, () => /replacing the current Motion video of “Add a new employee” \(kept aside, can be restored\)/.test(document.body.innerText));
  for (const theme of ['light', 'dark']) { await draft.evaluate((th) => window.studioTheme.set(th), theme); await sleep(300); await draft.screenshot({ path: path.join(SHOTS, `replaces-reshoot-${theme}.png`) }); }
  assert.deepEqual(pubPosts(env), []);
  assert.deepEqual(env.errors, []);
});
