// M6 Phase 3: the publish saga over the REAL M1 studio gate and M3 review, with fake Drive / Pylon / library / sheet /
// recording store / bundle store / Claude. No network. Every test runs in its own os.tmpdir() repo.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createMotionStudio } from '../tools/motion-studio.mjs';
import { createMotionReview } from '../tools/motion-review.mjs';
import { createMotionOpen } from '../tools/motion-open.mjs';
import { createMotionPublisher, readMotionBaseline, readMotionLive, assetHashes, originRecord, MOTION_RENDER_IDENTITY_FILES } from '../tools/motion-publish.mjs';
import { createMotionBundleAdapter } from '../tools/motion-bundle.mjs';
import { createMotionRecordingUploader } from '../tools/motion-recording-upload.mjs';
import { specVersion } from '../tools/motion-spec.mjs';
import { sharedFingerprint } from '../tools/motion-script.mjs';
import { previewBaseIsLive } from '../tools/drift/live-check.mjs';
import { expectedLiveMd5 } from '../tools/drift/live-version.mjs';
import { clearAcademyVideoLink } from '../tools/academy-lessons.mjs';
import { fakePylon, ARTICLE_BODY } from './drift/publish-fakes.mjs';
import { memoryStore } from './motion-publish-fakes.mjs';
import { lessonFromScript, replacesRecord, REPLACES_FILE } from '../tools/motion-replace.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const md5 = (b) => crypto.createHash('md5').update(b).digest('hex'), sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const CLASSIC = Buffer.from('classic-mp4');
const VOICE = 'el:AAAAAAAAAAAAAAAAAAAA';
const PNG = (s) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(s)]);
const SHARED = () => ({ name: 'Demo', title: 'Demo video', module: 'Marketing', driveVideoId: 'FILE1', pylonArticleId: 'ART1', recording: { id: 'rec-1' }, environment: { startUrl: 'https://app.hadrius.com/p0?company_id=1150' }, steps: [{ index: 0, narration: 'Old.' }] });
const GOOD_DRAFT = '[1,2]\n---BODY---\n<p>Prepared article.</p>\n[[SCREENSHOT:1]]\n<ol><li>Open it.</li></ol>[[SCREENSHOT:2]]';

// Every file under a folder with its bytes hash: proves a GET wrote nothing.
const tree = (dir) => { const out = {}; const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else out[path.relative(dir, p)] = sha(fs.readFileSync(p)) + ':' + fs.statSync(p).mtimeMs; } }; walk(dir); return out; };

function world(t, over = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-publish-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const w = (rel, data) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); return f; };
  for (const rel of MOTION_RENDER_IDENTITY_FILES) w(rel, `// identity ${rel}`);
  const name = over.name || 'Demo', P = `out/_motion/${name}`, dir = path.join(root, P);
  const calls = [], state = { rendering: false, locked: false, driveUp: true, libraryUp: true, cell: '', model: 'claude-opus-5-5', drafts: 0 };
  const step = (i, id, scene) => ({ index: i, action: 'click', url: `https://app.hadrius.com/p${i}?company_id=1150`, route: `/p${i}?company_id=1150`, capture: true, captureId: id, motionSceneId: scene, media: { pre: `step_${id}.png` }, motionCapture: `assets/captures/step_${id}.png`, target: { name: `B${i}` }, narration: `Line ${i}.`, caption: `Line ${i}` });
  const script = { name, title: 'Demo video', module: 'Marketing', voice: VOICE, engine: 'motion', recording: { id: 'rec-1' }, environment: { startUrl: 'https://app.hadrius.com/p0?company_id=1150' }, steps: [step(0, 'c1', 's01'), step(1, 'c2', 's02')] };
  const scene = (id, stepId, k) => ({ id, type: 'step', source: 'capture', stepId, image: `${P}/assets/slides/${id}.png`, audio: `${P}/assets/takes/${id}-el-${'a'.repeat(32)}.mp3`, audioText: `Line ${k}.`, dur: 4, narration: `Line ${k}.`, caption: `Line ${k}`, overlays: [] });
  const spec = { version: 2, engine: 'motion', name, language: 'en', output: 'video+article', module: 'Marketing', voice: VOICE, captions: 'narration', music: null, bumpers: { pre: [], post: [] },
    scenes: [{ id: 'title', type: 'title', dur: 3.4, kicker: 'Marketing', title: 'Demo video' }, scene('s01', 'step_c1.png', 0), scene('s02', 'step_c2.png', 1)], ...over.spec };
  let revision = 0, lastText = null;
  const saveSpec = () => {
    const text = JSON.stringify(spec, null, 1);
    if (text !== lastText) revision++;
    lastText = text;
    w(`${P}/spec.json`, text);
    w(`${P}/script.json`, JSON.stringify(script, null, 1));
    w(`${P}/review.json`, JSON.stringify({ schema: 1, revision, nextScene: 3, history: [], operations: {} }));
    return specVersion(text);
  };
  const render = (bytes = 'motion-mp4-v1') => {
    w(`${P}/${name}.motion.mp4`, bytes);
    w(`${P}/render.json`, JSON.stringify({ specVersion: saveSpec(), duration: 8.2, renderedAt: '2026-12-01T10:00:00.000Z', warnings: [], revoiced: [] }));
    return { sha256: sha(Buffer.from(bytes)), md5: md5(Buffer.from(bytes)) };
  };
  w(`${P}/costs.json`, JSON.stringify({ version: 1, provider: 'elevenlabs', characters: 0, entries: [] }));
  for (const id of ['s01', 's02']) { w(`${P}/assets/slides/${id}.png`, PNG(`slide-${id}`)); w(`${P}/assets/takes/${id}-el-${'a'.repeat(32)}.mp3`, `ID3-${id}`); }
  for (const id of ['c1', 'c2']) w(`${P}/assets/captures/step_${id}.png`, PNG(`raw-${id}`));

  // Drive: files with revisions. uploadVideo is googleDriveUploadVideo with createOnly.
  const files = new Map(); let seq = 0;
  const put = (id, content, fname = `${name}.mp4`) => { const f = files.get(id) || { id, name: fname, trashed: false, perms: [{ id: 'P1', type: 'anyone', role: 'reader' }], revisions: [] }; f.revisions.push({ id: `r${++seq}`, content: Buffer.from(content), keepForever: false }); files.set(id, f); return f; };
  const meta = (f) => ({ id: f.id, name: f.name, md5Checksum: md5(f.revisions.at(-1).content), headRevisionId: f.revisions.at(-1).id, trashed: f.trashed });
  const journalNow = () => { const d = path.join(dir, 'publish'); if (!fs.existsSync(d)) return null; const ids = fs.readdirSync(d).filter((x) => fs.existsSync(path.join(d, x, 'journal.json'))); return ids.length ? JSON.parse(fs.readFileSync(path.join(d, ids.sort((a, b) => fs.statSync(path.join(d, b)).mtimeMs - fs.statSync(path.join(d, a)).mtimeMs)[0], 'journal.json'), 'utf8')) : null; };
  const seen = [];   // journal state at each outside write: proves intent is durable before the call
  const note = (what, key) => { const j = journalNow(); seen.push({ what, intent: j?.[key]?.intent || null, done: j?.[key]?.done ?? null }); };
  const fail = over.fail || {};
  const hit = async (k) => { if (fail[k]) await fail[k](); };
  const drive = {
    uploadContent: async (id, file) => { note('drive.upload', 'drive'); await hit('uploadContent'); put(id, fs.readFileSync(file)); return meta(files.get(id)); },
    listPermissions: async (id) => files.get(id).perms.map((p) => ({ ...p })),
    viewUrl: (id) => `https://drive.google.com/file/d/${id}/view`,
    getFile: async (id) => { if (!files.has(id)) throw new Error('drive_http_error: file get: HTTP 404'); return meta(files.get(id)); },
    getRevision: async (id, r) => { const x = files.get(id).revisions.find((v) => v.id === r); return x ? { id: r, keepForever: x.keepForever } : null; },
    setKeepForever: async (id, r, keep) => { files.get(id).revisions.find((v) => v.id === r).keepForever = keep; },
    downloadRevision: async (id, r, dest) => { fs.writeFileSync(dest, files.get(id).revisions.find((v) => v.id === r).content); return dest; },
  };
  const uploadVideo = async (file, title, module, { existingId, createOnly } = {}) => {
    note('drive.create', 'drive'); calls.push(['uploadVideo', title, module, existingId || null, !!createOnly]);
    await hit('uploadVideo');
    const id = `NEW${files.size + 1}`; put(id, fs.readFileSync(file), `${title}.mp4`);
    await hit('afterCreate');
    return { id, url: `https://drive.google.com/file/d/${id}/view`, replaced: false };
  };
  const basePylon = fakePylon(over.pylon), made = new Map();
  const pylon = { ...basePylon,
    getArticle: async (id) => (made.has(id) ? { ...made.get(id) } : basePylon.getArticle(id)),
    uploadAttachment: async (file) => { await hit('uploadAttachment'); return basePylon.uploadAttachment(file); },
    updateBody: async (id, b) => { note('pylon.update', 'pylon'); await hit('updateBody'); return basePylon.updateBody.call(basePylon, id, b); },
    createPrepared: async (a) => { note('pylon.create', 'pylon'); await hit('createPrepared'); const art = { id: `ART${made.size + 2}`, title: a.title, is_published: false, current_published_content_html: '', current_draft_content_html: over.pylonNormalize ? pylonLike(a.bodyHtml) : a.bodyHtml, collection: a.collectionId }; made.set(art.id, art); calls.push(['createArticle', a.title, a.collectionId]); return art; },
    deleteArticle: async (id) => { made.delete(id); calls.push(['deleteArticle', id]); } };
  const lib = new Map(Object.entries(over.library || {}).map(([k, v]) => [k, structuredClone(v)]));
  const library = {
    get: async (n) => { if (!state.libraryUp) throw new Error('library returned HTTP 503'); return lib.has(n) ? { script: structuredClone(lib.get(n)), updatedBy: over.updatedBy || 'benhuber', updatedAt: '2026-11-30T12:00:00.000Z' } : null; },
    put: async (s) => { note('library.put', 'library'); await hit('libraryPut'); lib.set(s.name, structuredClone(s)); },
    remove: async (n) => { lib.delete(n); },
  };
  const sheet = {
    record: async ({ url }, { onIntent } = {}) => { note('sheet.record', 'sheet'); if (/^https?:/.test(state.cell)) return { status: state.cell === url ? 'already' : 'conflict', cell: 'E7' }; const previous = state.cell; await onIntent?.({ cell: 'E7', previous }); await hit('sheet'); state.cell = url; return { status: 'written', cell: 'E7', previous }; },
    clear: async ({ url, previous }) => { if (state.cell === previous) return { status: 'already' }; if (state.cell !== url) return { status: 'conflict' }; state.cell = previous; return { status: 'cleared' }; },
  };
  const recordings = new Map();
  const uploadRecordings = createMotionRecordingUploader({
    uploadRecording: async (id, d, names) => { note('recordings', 'files'); await hit('recordings'); for (const n of names) if (!recordings.has(`${id}/${n}`)) recordings.set(`${id}/${n}`, fs.readFileSync(path.join(d, n))); },
    downloadRecording: async (id, d, names) => { fs.mkdirSync(d, { recursive: true }); for (const n of names) fs.writeFileSync(path.join(d, n), recordings.get(`${id}/${n}`)); },
  });
  const store = over.store || memoryStore();
  if (fail.putManifest) { const orig = store.putManifest; store.putManifest = async (...a) => { await fail.putManifest(); return orig.apply(store, a); }; }
  const realStudio = createMotionStudio({ REPO_ROOT: root });
  const studio = { ...realStudio, rendering: (id) => state.rendering || realStudio.rendering(id) };
  const review = createMotionReview({ studio: realStudio, REPO_ROOT: root });
  const pub = createMotionPublisher({ REPO_ROOT: root, studio, reviewService: review, store, enabled: () => over.enabled !== false, whoami: 'stephen', now: () => '2026-12-01T12:00:00.000Z',
    classicBusy: () => !!state.classic, driftLock: () => (state.locked ? null : { release() {} }), writerAllowed: () => true,
    driveConnected: async () => (state.driveUp ? { connected: true } : { connected: false, detail: 'Connect Google Drive in Connectors.' }), libraryConfigured: () => state.libraryConfigured !== false, pylonConnected: async () => ({ connected: state.pylonUp !== false }),
    drive, uploadVideo, findVideo: async () => null, trashFile: async (id) => { files.get(id).trashed = true; }, uploadRecordings, pylon, library, scriptPath: (n) => path.join(root, 'scripts', `${n}.script.json`),
    resolveModule: async (n, s) => s.module, formatTitle: (s) => s.replace(/-/g, ' '), driveTitleFor: (title, lang) => (lang === 'es' ? `${title} (Spanish)` : title), collectionFor: () => 'COL-MKT', sheet,
    draftArticle: async () => { state.drafts++; return { result: over.draft || GOOD_DRAFT, model: state.model, turns: 3 }; } });
  const tokens = (st) => st.confirm.map((c) => c.token);
  const go = async (confirm = null) => {
    let st = await pub.status(name);
    if (st.refusals.some((r) => r.code === 'article_review_required')) {
      const pr = await pub.prepare(name, { revision: st.revision, version: st.version, sha256: st.review?.sha256 });
      assert.equal(pr.code, 200, JSON.stringify(pr.body));
      st = await pub.status(name);
    }
    const r = await pub.publish(name, { revision: st.revision, version: st.version, sha256: st.review?.sha256, reviewSha256: st.reviewManifest?.sha256, reviewedOutputs: true, confirm: confirm ?? tokens(st) });
    if (r.done) await r.done;
    return { r, st, after: await pub.status(name) };
  };
  saveSpec();
  return { root, dir, P, name, w, spec, script, saveSpec, render, files, put, drive, pylon, basePylon, made, lib, state, store, calls, pub, go, tokens, recordings, seen, review, realStudio, scriptPath: (n) => path.join(root, 'scripts', `${n}.script.json`) };
}
// What Pylon's editor does to saved HTML (seen on a real article, 2026-12-02).
const pylonLike = (h) => h.replace(/>\s+</g, '><').replace(/<h2>/g, '<h2 level="2" id="">').replace(/<li>([\s\S]*?)<\/li>/g, '<li><p>$1</p></li>').replace(/<img ([^>]*?)alt=/g, '<img $1data-width="100%" style="width: 100%;" data-align="center" alt=');
const codes = async (x) => (await x.pub.status(x.name)).refusals.map((r) => r.code);
const classicLive = (x) => previewBaseIsLive({ video_name: 'Demo', details: { execution: { rebaselineDir: path.join(x.root, 'classic-baseline') } } }, { repo: x.root, drive: x.drive, readScript: () => ({ driveVideoId: 'FILE1' }) });

test('preflight says in words why a video cannot be published yet; drawn slides are labeled, never a refusal', async (t) => {
  const x = world(t, { spec: { output: 'video' } });
  assert.deepEqual(await codes(x), ['not_rendered']);
  x.render();
  const ready = await x.pub.status('Demo');
  assert.equal(ready.ready, true, JSON.stringify(ready.refusals));
  assert.match(ready.review.videoUrl, /^\/motion\/Demo\/publish\/video\.mp4\?sha256=[0-9a-f]{64}$/);
  x.state.driveUp = false;
  const off = await x.pub.status('Demo');
  assert.deepEqual(off.refusals.map((r) => r.code), ['drive_not_connected']);
  assert.match(off.refusals[0].message, /Google Drive is not connected on this Mac/);
  x.state.driveUp = true; x.state.libraryConfigured = false;
  assert.deepEqual(await codes(x), ['library_not_configured']);
  x.state.libraryConfigured = true;
  // A drawn slide (M3's shape: a step with capture:false, motionSource:'drawn', no motionCapture) is published as it is.
  x.spec.scenes.push({ id: 's03', type: 'step', source: 'drawn', stepId: null, image: `${x.P}/assets/drawn/s03.png`, dur: 4, narration: 'Drawn.', caption: 'Drawn', overlays: [], drawn: { html: '<p></p>', reason: 'No data.', references: [] } });
  x.script.steps.push({ index: 2, action: 'click', url: 'https://app.hadrius.com/p2', capture: false, motionSource: 'drawn', motionSceneId: 's03' });
  x.w(`${x.P}/assets/drawn/s03.png`, PNG('drawn'));
  x.saveSpec();
  assert.deepEqual(await codes(x), ['render_stale']);
  x.render('motion-mp4-drawn');
  const drawn = await x.pub.status('Demo');
  assert.deepEqual(drawn.refusals, []);
  assert.deepEqual(drawn.drawn, [{ slide: 3, sceneId: 's03', label: 'Drawn, not captured', reason: 'No data.' }]);
  assert.match(drawn.notices.join(' '), /drawn, not captured \(slide 3\)/);
  x.state.rendering = true;
  assert.deepEqual(await codes(x), ['rendering']);
  x.state.rendering = false; x.state.classic = true;
  assert.deepEqual(await codes(x), ['classic_busy']);
  x.state.classic = false;
  const held = x.realStudio.reserve('Demo', 'save');
  assert.deepEqual(await codes(x), ['busy']);
  held.release();
  fs.rmSync(path.join(x.dir, 'assets/captures/step_c2.png'));
  const missing = await x.pub.status('Demo');
  assert.deepEqual(missing.refusals.map((r) => r.code), ['captures_missing']);
  assert.match(missing.refusals[0].message, /missing from its project \(assets\/captures\/step_c2\.png\)/);
  x.w(`${x.P}/assets/captures/step_c2.png`, PNG('raw-c2'));
  x.script.steps[1].motionSceneId = 'sXX'; x.saveSpec(); x.render('motion-mp4-drawn');
  assert.ok((await codes(x)).includes('script_out_of_step'));
  assert.equal(x.calls.length, 0);
});

test('Pylon states, a changed shared script and an unreadable library each stop the publish', async (t) => {
  const x = world(t, { library: { Demo: SHARED() }, pylon: { draft: '<p>someone is editing</p>' } });
  x.put('FILE1', CLASSIC); x.render();
  fs.writeFileSync(path.join(x.dir, 'origin.json'), JSON.stringify({ schema: 1, sharedFingerprint: sharedFingerprint(SHARED()) }));
  assert.deepEqual(await codes(x), ['pylon_pending_draft']);
  const y = world(t, { library: { Demo: SHARED() }, pylon: { review: 'needs_review' } }); y.put('FILE1', CLASSIC); y.render();
  assert.ok((await codes(y)).includes('pylon_pending_review'));
  const z = world(t, { library: { Demo: SHARED() }, pylon: { body: '<video src="a"></video><video src="b"></video>' } }); z.put('FILE1', CLASSIC); z.render();
  assert.ok((await codes(z)).includes('pylon_article_shape'));
  x.lib.get('Demo').steps[0].narration = 'A teammate changed this.';
  const st = await x.pub.status('Demo');
  assert.ok(st.refusals.some((r) => r.code === 'script_changed' && /changed by benhuber after you opened it/.test(r.message)));
  const r = await x.pub.publish('Demo', { revision: st.revision, version: st.version, sha256: st.review.sha256, reviewSha256: 'a'.repeat(64), reviewedOutputs: true, confirm: [] });
  assert.equal(r.code, 409); assert.match(r.body.error, /Nothing was published\.$/);
  x.state.libraryUp = false;
  assert.deepEqual(await codes(x), ['library_unreadable']);
  assert.deepEqual([x.calls.length, x.basePylon.patches.length], [0, 0]);
});

test('only the reviewed bytes are published: the MP4 SHA and the review hash must both match, and any changed byte refuses', async (t) => {
  const x = world(t, { spec: { output: 'video' } }); x.render();
  const st = await x.pub.status('Demo'), body = (over = {}) => ({ revision: st.revision, version: st.version, sha256: st.review.sha256, reviewSha256: st.reviewManifest.sha256, reviewedOutputs: true, confirm: [], ...over });
  assert.equal((await x.pub.publish('Demo', body({ sha256: 'f'.repeat(64) }))).code, 409);
  assert.equal((await x.pub.publish('Demo', body({ reviewSha256: 'f'.repeat(64) }))).code, 409);
  assert.equal((await x.pub.publish('Demo', body({ reviewedOutputs: false }))).code, 409);
  assert.equal((await x.pub.publish('Demo', body({ force: true }))).code, 409);
  // One byte of a take (same size): the review hash changes, the stale approval is refused.
  const take = path.join(x.dir, `assets/takes/s01-el-${'a'.repeat(32)}.mp3`), keep = fs.readFileSync(take);
  fs.writeFileSync(take, Buffer.from(keep.toString().replace('s01', 's0X')));
  const r1 = await x.pub.publish('Demo', body());
  assert.equal(r1.code, 409); assert.match(r1.body.error, /What you reviewed changed.*Nothing was published\.$/s);
  fs.writeFileSync(take, keep);
  x.render('motion-mp4-rendered-again');
  const r2 = await x.pub.publish('Demo', body({ revision: (await x.pub.status('Demo')).revision }));
  assert.equal(r2.code, 409); assert.match(r2.body.error, /(not the file you watched|changed after you opened)/);
  assert.deepEqual([x.calls.length, x.files.size, x.lib.size, x.recordings.size], [0, 0, 0, 0]);
});

test('a first publish creates the Drive file and a reviewed draft article, saves the Motion script, records the baseline and the bundle; every write is journaled first', async (t) => {
  const x = world(t), mp4 = x.render();
  let st = await x.pub.status('Demo');
  assert.deepEqual(st.refusals.map((r) => r.code), ['article_review_required']);
  // Prepare: one strict Claude call; a wrong model is refused and nothing is written.
  x.state.model = 'claude-sonnet-5';
  const wrong = await x.pub.prepare('Demo', { revision: st.revision, version: st.version, sha256: st.review.sha256 });
  assert.equal(wrong.code, 409); assert.match(wrong.body.error, /did not come from claude-opus-5-5 \(it came from claude-sonnet-5\)/);
  assert.equal(fs.existsSync(path.join(x.dir, 'article-review.json')), false);
  x.state.model = 'claude-opus-5-5';
  const { r, after } = await x.go();
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.equal(after.job.status, 'published', after.job.error);
  assert.equal(x.state.drafts, 2);                                   // the refused one and the used one; publish itself made no model call
  const prepared = JSON.parse(fs.readFileSync(path.join(x.dir, 'article-review.json'), 'utf8'));
  assert.deepEqual([prepared.modelEvidence.actual, prepared.modelEvidence.requested], ['claude-opus-5-5', 'claude-opus-5-5']);
  assert.deepEqual(x.calls, [['uploadVideo', 'Demo', 'Marketing', null, true], ['createArticle', 'Demo video', 'COL-MKT']]);
  const [file] = [...x.files.values()], saved = x.lib.get('Demo'), mirror = JSON.parse(fs.readFileSync(x.scriptPath('Demo'), 'utf8'));
  assert.equal(md5(file.revisions.at(-1).content), mp4.md5);
  assert.deepEqual([saved.engine, saved.driveVideoId, saved.pylonArticleId, saved.motionPublish.sha256, mirror.engine], ['motion', file.id, 'ART2', mp4.sha256, 'motion']);
  assert.equal(saved.steps.some((s) => 'motionCapture' in s), false);
  const art = x.made.get('ART2');
  assert.match(art.current_draft_content_html, /^<video src="https:\/\/assets\.usepylon\.com\/new-1\.mp4\?a=1&amp;b=2"/);
  assert.match(art.current_draft_content_html, /Prepared article/); assert.doesNotMatch(art.current_draft_content_html, /__MOTION_|\[\[SCREENSHOT/);
  assert.equal(art.is_published, false);
  const b = readMotionBaseline(x.root, 'Demo');
  assert.deepEqual([b.status, b.spec.version, b.mp4.sha256, b.drive.md5, b.drive.created, b.pylon.mode, b.replaces], ['live', after.version, mp4.sha256, mp4.md5, true, 'created', null]);
  assert.deepEqual(b.assets.map((a) => a.role).sort(), ['capture', 'capture', 'original-capture', 'original-capture', 'take', 'take']);
  assert.deepEqual(b.assets.map(({ path: p, sha256 }) => [p, sha256]).sort(), assetHashes(x.root, x.spec, x.script).map(({ path: p, sha256 }) => [p, sha256]).sort());
  const live = readMotionLive(x.root, 'Demo');
  assert.deepEqual([live.schema, live.name, live.originalSha256, live.driveMd5, live.jobId], [1, 'Demo', mp4.sha256, mp4.md5, b.publishId]);
  // Drift's own reader answers for the Motion record with name '_motion/<name>'.
  assert.deepEqual(expectedLiveMd5({ repo: x.root, name: '_motion/Demo', originalSha256: mp4.sha256, originalPath: path.join(x.root, b.mp4.file) }), { md5: mp4.md5, source: 'promoted', jobId: b.publishId });
  assert.equal(sha(fs.readFileSync(path.join(x.root, b.mp4.file))), mp4.sha256);
  assert.equal(x.state.cell, `https://drive.google.com/file/d/${file.id}/view`);
  assert.deepEqual([...x.recordings.keys()].sort(), ['rec-1/step_c1.png', 'rec-1/step_c2.png']);
  assert.deepEqual(x.recordings.get('rec-1/step_c1.png'), PNG('raw-c1'));
  const manifest = (await x.store.head('Demo')).manifest;
  assert.ok(manifest.files.some((f) => f.path === 'baseline.json') && manifest.files.some((f) => f.path === 'drive-live.json'));
  assert.ok(!manifest.files.some((f) => /\.mp4$|journal|origin|bundle\.json|article-review/.test(f.path)));
  assert.deepEqual([after.published.current, after.published.canUnpublish, after.ready], [true, true, false]);
  // the light status (the Editor's Published chip) knows too; a new render of the same spec is not the published file
  assert.deepEqual((await x.pub.status('Demo', { light: true })).published, { ...(await x.pub.status('Demo', { light: true })).published, current: true, article: { live: false } }, 'uploaded; the Pylon article Studio created is still a draft');
  x.made.get('ART2').is_published = true;
  assert.equal((await x.pub.status('Demo', { light: true })).published.article.live, false, 'cached for 60 s');
  x.render('motion-mp4-v2');
  assert.equal((await x.pub.status('Demo', { light: true })).published.current, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(x.dir, 'bundle.json'), 'utf8')).contentSha256, manifest.contentSha256);
  // Each outside write found its own intent already durable in the journal, not yet done.
  for (const s of x.seen) assert.ok(s.intent && s.done === false, JSON.stringify(s));
  assert.deepEqual(x.seen.map((s) => s.what), ['recordings', 'drive.create', 'pylon.create', 'library.put', 'sheet.record']);
  const journal = JSON.parse(fs.readFileSync(path.join(x.dir, 'publish', b.publishId, 'journal.json'), 'utf8'));
  for (const k of ['files', 'drive', 'pylon', 'library', 'sheet', 'bundle', 'baseline']) assert.equal(journal[k].done, true, k);
  assert.equal(journal.finished.status, 'published');
});

test('publishing over a classic video needs both explicit confirmations, keeps its revision, swaps only the article video, and Undo puts all of it back byte for byte', async (t) => {
  const x = world(t, { library: { Demo: SHARED() } }), mp4 = x.render(), localBytes = JSON.stringify(SHARED(), null, 2);
  x.put('FILE1', CLASSIC); x.w('scripts/Demo.script.json', localBytes); x.w('out/Demo/Demo.mp4', CLASSIC);
  const classicRecord = x.w('out/Demo/drive-live.json', '{"schema":1,"keep":"me"}');
  x.w('classic-baseline/baseline-manifest.json', JSON.stringify({ original: { sha256: sha(CLASSIC) } }));
  assert.equal((await classicLive(x)).ok, true);
  const st = await x.pub.status('Demo');
  assert.deepEqual(st.confirm.map((c) => c.code), ['replaces_shared_script', 'replaces_published_video', 'replaces_article_video']);
  assert.ok(st.confirm.every((c) => /^[0-9a-f]{64}$/.test(c.token)));
  const codesOnly = await x.go(st.confirm.map((c) => c.code));
  assert.equal(codesOnly.r.code, 409);                                    // a bare code is not an approval of these bytes
  assert.match(codesOnly.r.body.error, /needs your agreement first/);
  const partial = await x.go(x.tokens(st).slice(0, 1));
  assert.deepEqual(partial.r.body.confirm.map((c) => c.code), ['replaces_published_video', 'replaces_article_video']);
  assert.equal(x.files.get('FILE1').revisions.length, 1);
  const { after } = await x.go();
  assert.equal(after.job.status, 'published', after.job.error);
  const f = x.files.get('FILE1'), b = readMotionBaseline(x.root, 'Demo');
  assert.deepEqual([f.revisions.length, f.revisions[0].keepForever, md5(f.revisions[1].content)], [2, true, mp4.md5]);
  assert.equal(x.basePylon.patches.length, 1);
  assert.equal(x.basePylon.patches[0].bodyHtml.replace(/new-1\.mp4\?a=1&(amp;)?b=2/, 'old%20video.mp4'), ARTICLE_BODY);
  assert.deepEqual([b.replaces.engine, b.replaces.driveMd5, b.pylon.mode], ['classic', md5(CLASSIC), 'video_src']);
  assert.equal(fs.readFileSync(classicRecord, 'utf8'), '{"schema":1,"keep":"me"}');
  assert.deepEqual((({ ok, reason }) => [ok, reason])(await classicLive(x)), [false, 'live_video_differs_from_preview_base']);
  assert.deepEqual(expectedLiveMd5({ repo: x.root, name: path.join('_motion', 'Demo'), originalSha256: mp4.sha256, originalPath: path.join(x.root, b.mp4.file) }), { md5: mp4.md5, source: 'promoted', jobId: b.publishId });
  const un = await x.pub.unpublish('Demo', {});
  assert.deepEqual([un.code, un.body.ok], [200, true], JSON.stringify(un.body));
  assert.deepEqual(Object.fromEntries(Object.entries(un.body.steps).map(([k, v]) => [k, v.outcome])), { bundle: 'restored', sheet: 'restored', library: 'restored', pylon: 'restored', drive: 'restored', baseline: 'restored' });
  assert.equal(md5(f.revisions.at(-1).content), md5(CLASSIC));
  assert.equal(x.basePylon.article.current_published_content_html, ARTICLE_BODY);
  assert.deepEqual(x.lib.get('Demo'), SHARED());
  assert.equal(fs.readFileSync(x.scriptPath('Demo'), 'utf8'), localBytes);
  assert.deepEqual([readMotionBaseline(x.root, 'Demo'), x.state.cell, (await classicLive(x)).ok, await x.store.head('Demo')], [null, '', true, null]);
});

test('undoing a first publish trashes the new file, deletes the untouched draft, removes the script and clears the sheet; the project is untouched', async (t) => {
  const x = world(t); x.render(); await x.go();
  const before = tree(path.join(x.dir, 'assets'));
  const un = await x.pub.unpublish('Demo', {});
  assert.equal(un.body.ok, true, JSON.stringify(un.body));
  const [file] = [...x.files.values()];
  assert.deepEqual([file.trashed, x.calls.at(-1), x.lib.has('Demo'), fs.existsSync(x.scriptPath('Demo')), x.state.cell, readMotionBaseline(x.root, 'Demo'), await x.store.head('Demo')],
    [true, ['deleteArticle', 'ART2'], false, false, '', null, null]);
  assert.equal((await x.pub.unpublish('Demo', {})).code, 404);
  assert.deepEqual(tree(path.join(x.dir, 'assets')), before);
  assert.ok(fs.existsSync(path.join(x.dir, 'spec.json')));
  assert.equal((await x.pub.status('Demo')).published, null);
});

test('a failure at each stage puts back only what this publish wrote, and says so', async (t) => {
  const SH = () => ({ name: 'Demo', title: 'Demo video', module: 'Marketing', driveVideoId: 'FILE1', recording: { id: 'rec-1' }, environment: { startUrl: 'https://app.hadrius.com/p0' }, steps: [] });
  const boom = (m) => async () => { throw new Error(m); };
  const cases = [
    ['recordings', /fake recordings.*Nothing was published|fake recordings/],
    ['uploadContent', /fake uploadContent/],
    ['updateBody', /fake updateBody/],
    ['libraryPut', /fake libraryPut/],
    ['putManifest', /fake putManifest/],
  ];
  for (const [where, msg] of cases) {
    const x = world(t, { library: { Demo: SH() }, fail: { [where]: boom(`fake ${where}`) }, spec: { output: 'video+article' } });
    x.lib.get('Demo').pylonArticleId = 'ART1';
    x.render(); x.put('FILE1', CLASSIC);
    const localBytes = JSON.stringify(x.lib.get('Demo'), null, 2); x.w('scripts/Demo.script.json', localBytes);
    const { after } = await x.go();
    assert.equal(after.job.status, 'failed', where);
    assert.match(after.job.error, msg, where);
    if (where !== 'recordings') assert.match(after.job.error, /put back and read back, so nothing is published/, where);
    assert.equal(md5(x.files.get('FILE1').revisions.at(-1).content), md5(CLASSIC), where);
    assert.equal(x.basePylon.article.current_published_content_html, ARTICLE_BODY, where);
    assert.equal(x.lib.get('Demo').motionPublish, undefined, where);
    assert.equal(fs.readFileSync(x.scriptPath('Demo'), 'utf8'), localBytes, where);
    assert.deepEqual([readMotionBaseline(x.root, 'Demo'), readMotionLive(x.root, 'Demo'), await x.store.head('Demo'), x.state.cell], [null, null, null, ''], where);
    assert.deepEqual(after.interrupted, [], where);
    assert.equal(after.ready, true, `${where}: ${JSON.stringify(after.refusals)}`);
  }
  // The sheet is best effort: its failure does not fail the publish, and the link cell is left for Undo to check.
  const s = world(t, { spec: { output: 'video' }, fail: { sheet: boom('fake sheet') } }); s.render();
  assert.equal((await s.go()).after.job.status, 'published');
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.dir, 'publish', readMotionBaseline(s.root, 'Demo').publishId, 'journal.json'), 'utf8')).sheet.status, 'failed');
});

test('compensation reports conflict and unknown truthfully, keeps the baseline, and blocks the next publish until recovered', async (t) => {
  // Someone replaces the Drive video while the library write fails: Drive is a conflict and is left alone.
  let x;
  x = world(t, { spec: { output: 'video' }, fail: { libraryPut: async () => { x.put([...x.files.keys()][0], Buffer.from('someone-elses-upload')); throw new Error('fake library failure'); } } });
  x.render();
  const { after } = await x.go();
  assert.equal(after.job.status, 'failed');
  assert.match(after.job.error, /Not everything could be put back: the video on Google Drive \(conflict: it was replaced again after this publish, so it was left as it is\)/);
  assert.equal(after.job.steps.drive.outcome, 'conflict');
  assert.equal([...x.files.values()][0].trashed, false);
  assert.deepEqual(after.interrupted.map((i) => i.status), ['recovery_required']);
  assert.ok(after.refusals.some((r) => r.code === 'recovery_required'));
  // An upload whose outcome is unknown (the call failed after Drive may have made the file) is never guessed.
  const u = world(t, { spec: { output: 'video' }, fail: { afterCreate: async () => { throw new Error('socket hang up'); } } }); u.render();
  const ua = (await u.go()).after;
  assert.equal(ua.job.steps.drive.outcome, 'unknown');
  assert.match(ua.job.error, /unknown: a new video may have been created on Google Drive/);
  // Explicit recovery (POST unpublish) retries the undo: still unknown, still held, nothing invented.
  const again = await u.pub.unpublish('Demo', {});
  assert.equal(again.code, 409); assert.equal(again.body.steps.drive.outcome, 'unknown');
});

test('an edited version replaces the same file after explicit approval, and Undo goes back to the first Motion version', async (t) => {
  const x = world(t, { spec: { output: 'video' } }), v1 = x.render(); await x.go();
  x.spec.scenes[1].narration = 'Line 0, edited.'; x.spec.scenes[1].audioText = 'Line 0, edited.'; x.script.steps[0].narration = 'Line 0, edited.';
  const v2 = x.render('motion-mp4-v2'), st = await x.pub.status('Demo');
  assert.deepEqual([st.ready, st.confirm.map((c) => c.code), st.plan.drive, st.published.current], [true, ['replaces_published_video'], 'replace', false]);
  assert.equal((await x.go([])).r.code, 409);                              // never overwritten without the explicit yes
  const { after } = await x.go(), [file] = [...x.files.values()], b2 = readMotionBaseline(x.root, 'Demo');
  assert.deepEqual([after.job.status, x.files.size, md5(file.revisions.at(-1).content), b2.replaces.engine, b2.replaces.sha256, x.lib.get('Demo').steps[0].narration],
    ['published', 1, v2.md5, 'motion', v1.sha256, 'Line 0, edited.']);
  assert.equal((await x.pub.unpublish('Demo', {})).body.ok, true);
  assert.deepEqual([readMotionBaseline(x.root, 'Demo').mp4.sha256, md5(file.revisions.at(-1).content), x.lib.get('Demo').steps[0].narration, readMotionLive(x.root, 'Demo').driveMd5],
    [v1.sha256, v1.md5, 'Line 0.', v1.md5]);
  assert.equal((await x.pub.status('Demo')).published.canUnpublish, true);
});

test('an undo never overwrites what someone changed afterwards', async (t) => {
  const x = world(t, { spec: { output: 'video' } }); x.render(); await x.go();
  const [file] = [...x.files.values()]; x.put(file.id, Buffer.from('someone-elses-upload'));
  const un = await x.pub.unpublish('Demo', {});
  assert.deepEqual([un.code, un.body.ok, un.body.steps.drive.outcome, file.trashed], [409, false, 'conflict', false]);
  assert.match(un.body.error, /the video on Google Drive \(conflict: .*left as it is\)/);
  assert.equal(un.body.steps.baseline.outcome, 'conflict');
  assert.ok(readMotionBaseline(x.root, 'Demo'));
  const y = world(t, { spec: { output: 'video' } }); y.render(); await y.go();
  y.lib.get('Demo').steps[0].narration = 'A teammate edited it after the publish.';
  const un2 = await y.pub.unpublish('Demo', {});
  assert.equal(un2.body.steps.library.outcome, 'conflict');
  assert.equal(y.lib.get('Demo').steps[0].narration, 'A teammate edited it after the publish.');
});

test('a Spanish video is published as a video only, onto the English record\'s translations', async (t) => {
  const english = { name: 'Demo', title: 'Demo video', module: 'Marketing', driveVideoId: 'FILE1', pylonArticleId: 'ART1', engine: 'motion', steps: [] };
  const x = world(t, { library: { Demo: english }, spec: { language: 'es' } }); x.render(); x.w('scripts/Demo.script.json', JSON.stringify(english, null, 2));
  x.put('FILE1', CLASSIC);
  const { st, after } = await x.go();
  assert.deepEqual([st.plan.article, st.confirm.length, after.job.status], ['none', 0, 'published'], after.job.error);
  assert.deepEqual(x.calls, [['uploadVideo', 'Demo (Spanish)', 'Marketing', null, true]]);
  const rec = x.lib.get('Demo');
  assert.deepEqual([x.basePylon.patches.length, x.state.cell, rec.engine, rec.driveVideoId, rec.translations.es.driveVideoId, readMotionBaseline(x.root, 'Demo').pylon], [0, '', 'motion', 'FILE1', 'NEW2', null]);
  assert.equal(md5(x.files.get('FILE1').revisions.at(-1).content), md5(CLASSIC));
});

test('nothing is published while a drift update is being published; the drift lock is taken before anything is read', async (t) => {
  const x = world(t, { spec: { output: 'video' } }); x.render();
  x.state.locked = true;
  const { r } = await x.go();
  assert.equal(r.code, 409); assert.match(r.body.error, /drift update is being published.*Nothing was published/s);
  assert.equal(x.calls.length, 0);
  assert.equal(fs.existsSync(path.join(x.dir, 'publish')), false);
});

test('the sheet cell is put back only while it still holds the link that was written', async () => {
  let cell = 'https://drive.google.com/file/d/NEW1/view'; const puts = [];
  const api = async (p, opts) => { if (opts?.method !== 'PUT') return { values: [[cell]] }; cell = opts.body.values[0][0]; puts.push(cell); return {}; };
  const args = { cell: "'Marketing Review'!E7", url: 'https://drive.google.com/file/d/NEW1/view', previous: 'On Hold' };
  assert.equal((await clearAcademyVideoLink(args, { api })).status, 'cleared');
  assert.equal((await clearAcademyVideoLink(args, { api })).status, 'already');
  cell = 'https://drive.google.com/file/d/OTHER/view';
  assert.equal((await clearAcademyVideoLink(args, { api })).status, 'conflict');
  assert.deepEqual(puts, ['On Hold']);
});

test('the routes: off without the flag, a draft is refused, the review video is served only while it is the same file, and GETs write nothing', async (t) => {
  const x = world(t), y = world(t, { enabled: false }), mp4 = x.render();
  x.w('out/_motion/_drafts/d0123456789ab/spec.json', '{}');
  const serve = async (pub) => { const s = http.createServer((req, res) => (pub.owns(new URL(req.url, 'http://x')) ? pub.handle(req, res, new URL(req.url, 'http://x')) : (res.writeHead(418), res.end()))); await new Promise((r) => s.listen(0, '127.0.0.1', r)); t.after(() => s.close()); return `http://127.0.0.1:${s.address().port}`; };
  const on = await serve(x.pub), off = await serve(y.pub);
  assert.deepEqual(await (await fetch(`${off}/motion/Demo/publish`)).json(), { ok: true, enabled: false });
  const draft = await fetch(`${on}/motion/d0123456789ab/publish`, { method: 'POST', body: '{}' });
  assert.equal(draft.status, 409); assert.match((await draft.json()).error, /still a draft/);
  const before = tree(x.root);
  const st = await (await fetch(`${on}/motion/Demo/publish`)).json();
  assert.equal(st.review.sha256, mp4.sha256);
  assert.equal((await (await fetch(`${on}/motion/Demo/publish?light=1`)).json()).job.status, 'idle');
  const full = await fetch(`${on}/motion/Demo/publish/video.mp4?sha256=${mp4.sha256}`);
  assert.equal(full.status, 200); assert.equal(sha(Buffer.from(await full.arrayBuffer())), mp4.sha256);
  const part = await fetch(`${on}/motion/Demo/publish/video.mp4?sha256=${mp4.sha256}`, { headers: { Range: 'bytes=2-5' } });
  assert.equal(part.status, 206); assert.equal(Buffer.from(await part.arrayBuffer()).toString(), 'tion');
  assert.equal((await fetch(`${on}/motion/Demo/publish/video.mp4?sha256=${mp4.sha256}`, { headers: { Range: 'bytes=999-' } })).status, 416);
  assert.equal((await fetch(`${on}/motion/Demo/publish/video.mp4?sha256=${'0'.repeat(64)}`)).status, 409);
  assert.deepEqual(tree(x.root), before, 'GETs wrote nothing');
  assert.equal(x.store.writes, 0);
  assert.equal((await fetch(`${on}/motion/..%2F..%2Fscripts/publish`)).status, 404);
  assert.equal((await fetch(`${on}/motion/Nope/publish`)).status, 404);
  assert.equal((await fetch(`${on}/motion/Demo/unpublish`, { method: 'POST', body: '{}' })).status, 404);
  const bad = await fetch(`${on}/motion/Demo/publish`, { method: 'POST', body: '{"revision":1}' });
  assert.equal(bad.status, 400);
  const pr = await fetch(`${on}/motion/Demo/publish/prepare`, { method: 'POST', body: JSON.stringify({ revision: st.revision, version: st.version, sha256: st.review.sha256 }) });
  const prBody = await pr.json();
  assert.equal(pr.status, 200, JSON.stringify(prBody));
  assert.deepEqual([prBody.ready, prBody.article.mode, prBody.article.template.attachments.length], [true, 'create', 3]);
  const pubRes = await fetch(`${on}/motion/Demo/publish`, { method: 'POST', body: JSON.stringify({ revision: prBody.revision, version: prBody.version, sha256: prBody.review.sha256, reviewSha256: prBody.reviewManifest.sha256, reviewedOutputs: true, confirm: [] }) });
  const pubBody = await pubRes.json();
  assert.equal(pubRes.status, 200, JSON.stringify(pubBody));
  assert.match(pubBody.publishId, /^[0-9a-f-]{36}$/);
  for (let i = 0; i < 100 && x.pub.job('Demo').status === 'publishing'; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(x.pub.job('Demo').status, 'published', x.pub.job('Demo').error);
});

test('the bundle round-trips to a second Mac: M4 downloads it into a project the M3 review opens; later it is behind; keep mine or get the latest', async (t) => {
  const a = world(t, { spec: { output: 'video' } }); a.render(); assert.equal((await a.go()).after.job.status, 'published');
  const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-publish-macB-')); t.after(() => fs.rmSync(rootB, { recursive: true, force: true }));
  const studioB = createMotionStudio({ REPO_ROOT: rootB }), reviewB = createMotionReview({ studio: studioB, REPO_ROOT: rootB });
  const openB = createMotionOpen({ REPO_ROOT: rootB, studio: studioB, review: reviewB, bundle: createMotionBundleAdapter({ store: a.store }), getScript: async () => a.lib.get('Demo') || null, voices: async () => [] });
  const serve = async () => { const s = http.createServer((req, res) => openB.handle(req, res, new URL(req.url, 'http://x'))); await new Promise((r) => s.listen(0, '127.0.0.1', r)); t.after(() => s.close()); return `http://127.0.0.1:${s.address().port}`; };
  const B = await serve(), wait = async () => { for (let i = 0; i < 200 && openB.openJob().status === 'working'; i++) await new Promise((r) => setTimeout(r, 10)); return openB.openJob(); };
  const look = await (await fetch(`${B}/motion/open?name=Demo`)).json();
  assert.deepEqual([look.outcome, look.published.publishedBy], ['download', 'stephen']);
  assert.equal((await (await fetch(`${B}/motion/open`, { method: 'POST', body: JSON.stringify({ name: 'Demo' }) })).json()).outcome, 'working');
  assert.equal((await wait()).status, 'done', openB.openJob().error);
  const snap = reviewB.snapshot('Demo'), view = reviewB.view('Demo');
  assert.deepEqual([snap.revision, snap.version, view.history.count], [a.review.snapshot('Demo').revision, a.review.snapshot('Demo').version, 0]);
  assert.equal(readMotionBaseline(rootB, 'Demo').publishId, readMotionBaseline(a.root, 'Demo').publishId);
  assert.equal(fs.existsSync(path.join(rootB, 'out/_motion/Demo/Demo.motion.mp4')), false);
  assert.equal((await (await fetch(`${B}/motion/open?name=Demo`)).json()).outcome, 'ready');
  // Mac A publishes a newer version: Mac B is behind.
  a.spec.scenes[1].caption = 'Line 0 newer'; a.render('motion-mp4-v2'); assert.equal((await a.go()).after.job.status, 'published');
  const behind = await (await fetch(`${B}/motion/open?name=Demo`)).json();
  assert.equal(behind.outcome, 'behind', JSON.stringify(behind));
  const refused = await fetch(`${B}/motion/open`, { method: 'POST', body: JSON.stringify({ name: 'Demo' }) });
  assert.equal(refused.status, 409);
  const mine = await (await fetch(`${B}/motion/open`, { method: 'POST', body: JSON.stringify({ name: 'Demo', take: 'mine' }) })).json();
  assert.equal(mine.outcome, 'opened');
  assert.equal(JSON.parse(fs.readFileSync(path.join(rootB, 'out/_motion/Demo/spec.json'), 'utf8')).scenes[1].caption, 'Line 0');
  await fetch(`${B}/motion/open`, { method: 'POST', body: JSON.stringify({ name: 'Demo', take: 'latest' }) });
  assert.equal((await wait()).status, 'done', openB.openJob().error);
  assert.equal(JSON.parse(fs.readFileSync(path.join(rootB, 'out/_motion/Demo/spec.json'), 'utf8')).scenes[1].caption, 'Line 0 newer');
  assert.equal(fs.readdirSync(path.join(rootB, 'out/_motion/_replaced')).length, 1);
  assert.equal((await (await fetch(`${B}/motion/open?name=Demo`)).json()).outcome, 'ready');
  // On Mac B, the publish sheet sees the baseline from Mac A: no Undo here, and the shared script is not "changed".
  const pubB = createMotionPublisher({ REPO_ROOT: rootB, studio: studioB, store: a.store, scriptPath: (n) => path.join(rootB, 'scripts', `${n}.script.json`), library: { get: async (n) => ({ script: a.lib.get(n) }) }, drive: a.drive, pylon: a.pylon });
  const lightB = await pubB.status('Demo', { light: true });
  assert.deepEqual([lightB.published.canUnpublish, (await pubB.unpublish('Demo', {})).code], [false, 404]);
});

test('certified (drift) publish: register, write and read back, then wait for promotion; a stale control writes nothing; promotion installs the M3 revision before the final bundle', async (t) => {
  const x = world(t, { spec: { output: 'video' }, library: { Demo: { ...SHARED(), engine: 'motion' } } }); x.render(); x.put('FILE1', CLASSIC);
  const prevBaseline = { schema: 1, engine: 'motion', name: 'Demo', publishId: 'old', mp4: { sha256: 'x' }, spec: {} };
  x.w(`${x.P}/baseline.json`, JSON.stringify(prevBaseline));
  const publishId = crypto.randomUUID(), cdir = path.join(x.dir, 'publish', publishId, 'candidate');
  fs.cpSync(path.join(x.dir, 'assets'), path.join(cdir, 'assets'), { recursive: true });
  const cspec = structuredClone(x.spec); cspec.scenes[1].caption = 'Line 0 (drift)';
  const ctext = JSON.stringify(cspec, null, 1), cscript = JSON.stringify(x.script, null, 1);
  fs.writeFileSync(path.join(cdir, 'spec.json'), ctext); fs.writeFileSync(path.join(cdir, 'script.json'), cscript);
  fs.writeFileSync(path.join(cdir, 'render.json'), JSON.stringify({ specVersion: specVersion(ctext), duration: 8 }));
  fs.writeFileSync(path.join(cdir, 'costs.json'), '{"characters":0}');
  fs.writeFileSync(path.join(cdir, 'Demo.motion.mp4'), 'certified-mp4');
  fs.writeFileSync(path.join(cdir, 'manifest.json'), JSON.stringify({ publishId, files: { 'spec.json': sha(ctext), 'script.json': sha(cscript) } }));
  const r = x.realStudio.reserve('Demo', 'drift');
  t.after(() => r.release());
  const live = x.review.snapshot('Demo');
  await assert.rejects(() => x.pub.publishCertified({ name: 'Demo', publishId, reservation: r, control: { sha256: 'f'.repeat(64) } }), /not the one that was approved. Nothing was published/);
  assert.equal(md5(x.files.get('FILE1').revisions.at(-1).content), md5(CLASSIC));
  const out = await x.pub.publishCertified({ name: 'Demo', publishId, reservation: r, jobId: 'job-1', control: { sha256: sha('certified-mp4') }, expected: { revision: live.revision, version: live.version, driveMd5: md5(CLASSIC) } });
  assert.equal(out.status, 'awaiting_promotion');
  assert.equal(out.driveReadback.md5, md5('certified-mp4'));
  const pending = (await x.store.head('Demo')).manifest;
  assert.ok(!pending.files.some((f) => /baseline|drive-live/.test(f.path)), 'no baseline/live in the candidate bundle');
  assert.equal(JSON.parse(fs.readFileSync(path.join(x.dir, 'baseline.json'), 'utf8')).publishId, 'old', 'the old baseline stays active');
  assert.equal(x.review.snapshot('Demo').revision, live.revision, 'the project is not adopted yet');
  assert.ok((await x.pub.status('Demo')).refusals.some((f) => f.code === 'recovery_required'), 'manual publishes hold meanwhile');
  // A promotion whose Drive readback no longer matches is not promoted, and the old baseline stays active.
  const saved = x.files.get('FILE1').revisions.at(-1).content;
  x.put('FILE1', Buffer.from('tampered'));
  await assert.rejects(() => x.pub.promoteCertified({ name: 'Demo', publishId, artifactId: out.artifactId, reservation: r }), /not the certified one/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(x.dir, 'publish', publishId, 'journal.json'), 'utf8')).finished.status, 'published-but-unpromoted');
  assert.equal(readMotionBaseline(x.root, 'Demo').publishId, 'old');
  // Back to the certified bytes; reset the journal state the owner would reconcile, then promote.
  x.put('FILE1', saved);
  const jf = path.join(x.dir, 'publish', publishId, 'journal.json'), j = JSON.parse(fs.readFileSync(jf, 'utf8')); j.finished = { status: 'awaiting_promotion' }; fs.writeFileSync(jf, JSON.stringify(j));
  const promoted = await x.pub.promoteCertified({ name: 'Demo', publishId, artifactId: out.artifactId, reservation: r });
  assert.equal(promoted.status, 'promoted');
  assert.equal(promoted.projectRevision, live.revision + 1);
  assert.equal(x.review.snapshot('Demo').spec.scenes[1].caption, 'Line 0 (drift)');
  const final = (await x.store.head('Demo')).manifest;
  assert.ok(final.files.some((f) => f.path === 'baseline.json'));
  assert.equal(readMotionBaseline(x.root, 'Demo').publishId, publishId);
  assert.equal(readMotionLive(x.root, 'Demo').originalSha256, sha('certified-mp4'));
  // And undone: M3 reverts the adopted revision, Drive and the library go back, the old baseline returns.
  const undone = await x.pub.undoCertified({ name: 'Demo', publishId, reservation: r });
  assert.equal(undone.ok, true, JSON.stringify(undone.steps));
  assert.equal(x.review.snapshot('Demo').spec.scenes[1].caption, 'Line 0');
  assert.equal(md5(x.files.get('FILE1').revisions.at(-1).content), md5(CLASSIC));
  assert.equal(JSON.parse(fs.readFileSync(path.join(x.dir, 'baseline.json'), 'utf8')).publishId, 'old');
});

test('the owner\'s real saved project (copied to a temp repo) publishes, round-trips and undoes with fakes', { skip: !fs.existsSync(path.join(REPO, 'out/_motion/Add-a-new-employee-in-the-People-directory/spec.json')) }, async (t) => {
  const name = 'Add-a-new-employee-in-the-People-directory';
  const x = world(t, { name: 'Placeholder', spec: { output: 'video' } });
  const dest = path.join(x.root, 'out/_motion', name);
  fs.cpSync(path.join(REPO, 'out/_motion', name), dest, { recursive: true, filter: (src) => !/\/_build(\/|$)|\/publish(\/|$)|chat\.json$|article-review\.json$|(baseline|drive-live|origin|bundle)\.json$/.test(src) });   // the real project's own publish attempts and article draft are not part of this test
  fs.mkdirSync(path.join(x.root, 'assets'), { recursive: true }); fs.writeFileSync(path.join(x.root, 'assets/music_upbeat.wav'), 'music bed');
  // The owner may be editing the real project right now: in the COPY only, mark its render as current for this spec.
  const renderFile = path.join(dest, 'render.json');
  fs.writeFileSync(renderFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(renderFile, 'utf8')), specVersion: specVersion(fs.readFileSync(path.join(dest, 'spec.json'), 'utf8')) }));
  const studio = createMotionStudio({ REPO_ROOT: x.root });
  const pub = createMotionPublisher({ REPO_ROOT: x.root, studio, store: x.store, whoami: 'stephen', drive: x.drive, pylon: x.pylon, sheet: null, collectionFor: () => 'COL',
    library: { get: async (n) => (x.lib.has(n) ? { script: structuredClone(x.lib.get(n)) } : null), put: async (s) => { x.lib.set(s.name, structuredClone(s)); }, remove: async (n) => { x.lib.delete(n); } },
    uploadVideo: async (file, title) => { x.put('REAL1', fs.readFileSync(file), `${title}.mp4`); return { id: 'REAL1', url: 'https://drive.google.com/file/d/REAL1/view', replaced: false }; },
    trashFile: async (id) => { x.files.get(id).trashed = true; }, scriptPath: (n) => path.join(x.root, 'scripts', `${n}.script.json`),
    draftArticle: async () => ({ result: '[2]\n---BODY---\n<p>Add an employee.</p>[[SCREENSHOT:2]]', model: 'claude-opus-5-5' }) });
  let st = await pub.status(name);
  assert.deepEqual(st.refusals.map((r) => r.code), ['article_review_required'], JSON.stringify(st.refusals));
  assert.equal(st.drawn.length, 0);
  assert.equal((await pub.prepare(name, { revision: st.revision, version: st.version, sha256: st.review.sha256 })).code, 200);
  st = await pub.status(name);
  assert.equal(st.ready, true, JSON.stringify(st.refusals));
  const r = await pub.publish(name, { revision: st.revision, version: st.version, sha256: st.review.sha256, reviewSha256: st.reviewManifest.sha256, reviewedOutputs: true, confirm: [] });
  await r.done;
  assert.equal(pub.job(name).status, 'published', pub.job(name).error);
  const b = readMotionBaseline(x.root, name);
  assert.ok(b.assets.some((a) => a.path === 'assets/music_upbeat.wav' && a.shared));
  assert.ok(b.assets.some((a) => a.path.endsWith('assets/captures/step_motion_s10.png')));
  assert.equal(x.lib.get(name).steps.length, JSON.parse(fs.readFileSync(path.join(dest, 'script.json'), 'utf8')).steps.length);
  const manifest = (await x.store.head(name)).manifest;
  assert.ok(JSON.parse(fs.readFileSync(path.join(dest, 'review.json'), 'utf8')).history.every((h) => manifest.files.some((f) => f.path === `history/${h}`)));
  assert.ok(!manifest.files.some((f) => /voice-journal|chat|\.motion\.mp4$/.test(f.path)));
  const un = await pub.unpublish(name, {});
  assert.equal(un.body.ok, true, JSON.stringify(un.body));
  assert.equal(readMotionBaseline(x.root, name), null);
});

test('M4 conversion stamps origin.json once (the shared script it was made from); re-opening never refreshes it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-publish-origin-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const w = (rel, data) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); return p; };
  const takeName = (text) => `el-${sha(`${VOICE}|${text}`).slice(0, 32)}.mp3`;
  const t1 = w(`out/_cache/tts/${takeName('Line one.')}`, 'ID3 one'), t2 = w(`out/_cache/tts/${takeName('Line two.')}`, 'ID3 two');
  w('out/Demo/slides/slide_01.png', PNG('one')); w('out/Demo/slides/slide_02.png', PNG('two'));
  w('out/Demo/report.json', JSON.stringify({ title: 'Demo video', module: 'Marketing' }));
  w('out/Demo/_build/logo_card.mp4', 'card'); w('out/Demo/_build/support_card.mp4', 'card'); w('assets/music_upbeat.wav', 'music');
  const slide = (n, src, text, audio) => ({ slide: n, step: n === 1 ? 0 : 2, file: `slide_0${n}.png`, src, action: 'click', sdur: 4.8, adur: 2.9, narration: text, caption: text, audio, target: { x: 1, y: 1, width: 40, height: 20 } });
  w('out/Demo/assembly.json', JSON.stringify({ slides: [slide(1, 'step_a.png', 'Line one.', t1), slide(2, 'step_b.png', 'Line two.', t2)] }));
  w('out/_recordings/rec-1/step_a.png', PNG('a')); w('out/_recordings/rec-1/step_b.png', PNG('b'));
  const st = (over) => ({ index: 0, action: 'click', capture: true, media: { pre: 'step_a.png' }, narration: 'Line one.', caption: 'Line one.', ...over });
  let shared = { name: 'Demo', title: 'Demo video', module: 'Marketing', voice: VOICE, recording: { id: 'rec-1' }, steps: [st(), { index: 1, action: 'wait', capture: false, value: 1 }, st({ index: 2, media: { pre: 'step_b.png' }, narration: 'Line two.', caption: 'Line two.' })] };
  const studio = createMotionStudio({ REPO_ROOT: root }), review = createMotionReview({ studio, REPO_ROOT: root });
  const open = createMotionOpen({ REPO_ROOT: root, studio, review, getScript: async () => shared, voices: async () => [], originOf: (s) => originRecord(s, { now: () => '2026-12-02T00:00:00.000Z' }) });
  const s = http.createServer((req, res) => open.handle(req, res, new URL(req.url, 'http://x'))); await new Promise((r) => s.listen(0, '127.0.0.1', r)); t.after(() => s.close());
  const base = `http://127.0.0.1:${s.address().port}`;
  const made = await (await fetch(`${base}/motion/open`, { method: 'POST', body: JSON.stringify({ name: 'Demo' }) })).json();
  assert.equal(made.outcome, 'converted', JSON.stringify(made));
  const file = path.join(root, 'out/_motion/Demo/origin.json'), bytes = fs.readFileSync(file);
  assert.deepEqual(JSON.parse(bytes), { schema: 1, sharedFingerprint: sharedFingerprint(shared), recordedAt: '2026-12-02T00:00:00.000Z', source: 'opened' });
  shared = { ...shared, steps: [...shared.steps.slice(0, 2), { ...shared.steps[2], narration: 'Teammate words.' }] };
  assert.equal((await (await fetch(`${base}/motion/open`, { method: 'POST', body: JSON.stringify({ name: 'Demo' }) })).json()).outcome, 'opened');
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test('a failed article create is reported as unknown (never assumed absent); Drive is still put back', async (t) => {
  const x = world(t, { fail: { createPrepared: async () => { throw new Error('fake createPrepared'); } } }); x.render();
  const { after } = await x.go();
  assert.equal(after.job.status, 'failed');
  assert.match(after.job.error, /fake createPrepared.*Not everything could be put back: the Pylon article \(unknown: the article may have been created/s);
  assert.deepEqual(Object.fromEntries(Object.entries(after.job.steps).map(([k, v]) => [k, v.outcome])), { pylon: 'unknown', drive: 'restored' });
  assert.equal([...x.files.values()][0].trashed, true);
  assert.deepEqual([x.made.size, x.lib.size, readMotionBaseline(x.root, 'Demo')], [0, 0, null]);
  assert.deepEqual(after.interrupted.map((i) => i.status), ['recovery_required']);
});

test('Pylon re-serializing the new draft is still the reviewed article; Undo deletes it; a real wording edit is a conflict', async (t) => {
  const x = world(t, { pylonNormalize: true }); x.render();
  const { after } = await x.go();
  assert.equal(after.job.status, 'published', JSON.stringify(after.job));
  const art = x.made.get('ART2');
  assert.match(art.current_draft_content_html, /<li><p>Open it\.<\/p><\/li>/, 'the fake stored a re-serialized body, not the bytes sent');
  const un = await x.pub.unpublish('Demo', {});
  assert.equal(un.body.ok, true, JSON.stringify(un.body)); assert.equal(x.made.size, 0);
  const y = world(t, { pylonNormalize: true }); y.render(); await y.go();
  const a2 = y.made.get('ART2'); a2.current_draft_content_html = a2.current_draft_content_html.replace(/Prepared article/, 'Edited by a person');
  const un2 = await y.pub.unpublish('Demo', {});
  assert.equal(un2.body.steps.pylon.outcome, 'conflict'); assert.equal(y.made.size, 1);
});

test('articleContent ignores Pylon formatting but not wording, media or structure', async () => {
  const { sameArticle } = await import('../tools/motion-publish.mjs');
  const ours = '<video src="https://x/v.mp4?a=1&amp;b=2" controls="true"></video>\n<h2>Open it</h2>\n<ol><li><strong>Click</strong> Add.</li></ol>\n<img src="https://x/i.png?k=1&amp;s=2" alt="shot">';
  const theirs = pylonLike(ours);
  assert.notEqual(theirs, ours); assert.equal(sameArticle(theirs, ours), true);
  assert.equal(sameArticle(theirs.replace('Add.', 'Save.'), ours), false);
  assert.equal(sameArticle(theirs.replace('i.png', 'j.png'), ours), false);
  assert.equal(sameArticle(theirs.replace('<h2 level="2" id="">Open it</h2>', '<p>Open it</p>'), ours), false);
});

test('M6 changed nothing under tools/drift', () => {
  const out = execFileSync('git', ['status', '--porcelain', '--', 'tools/drift'], { cwd: REPO, encoding: 'utf8' });
  assert.equal(out.trim(), '');
});

// ---------------------------------------------------------------- "Replace lesson": a linked project takes over a classic lesson
const linkLesson = (x, script = SHARED()) => { const l = lessonFromScript(x.name, script); assert.equal(l.ok, true, l.message); x.w(`${x.P}/${REPLACES_FILE}`, JSON.stringify(replacesRecord(l.lesson, { at: '2026-12-04T10:00:00.000Z' }))); return l.lesson; };
const LESSON_SENTENCE = 'This replaces the published lesson "Demo video" (same Drive link, same Pylon article).';

test('Replace lesson: publish updates the lesson\'s Drive file in place and swaps the video in its EXISTING article (live stays live), only after the explicit confirmation', async (t) => {
  const x = world(t, { library: { Demo: SHARED() }, spec: { output: 'video' } });     // video-only draft: the lesson's article still gets the new video
  x.put('FILE1', CLASSIC); const localBytes = JSON.stringify(SHARED(), null, 2); x.w('scripts/Demo.script.json', localBytes);
  const mp4 = x.render(); linkLesson(x);
  const st = await x.pub.status('Demo');
  assert.deepEqual(st.refusals, []);
  assert.deepEqual(st.confirm.map((c) => c.code), ['replaces_lesson', 'replaces_published_video', 'replaces_article_video'], 'no "replaces_shared_script": the link is the approval of that script');
  assert.equal(st.confirm[0].message, LESSON_SENTENCE);
  assert.deepEqual((({ drive, driveFileId, article, articleId, output, library, replaces }) => ({ drive, driveFileId, article, articleId, output, library, replaces }))(st.plan),
    { drive: 'replace', driveFileId: 'FILE1', article: 'swap', articleId: 'ART1', output: 'video+article', library: 'replace', replaces: { name: 'Demo', title: 'Demo video', driveVideoId: 'FILE1', pylonArticleId: 'ART1' } });
  // without the lesson confirmation nothing is written
  const no = await x.go(x.tokens(st).slice(1));
  assert.equal(no.r.code, 409); assert.deepEqual(no.r.body.confirm.map((c) => c.code), ['replaces_lesson']);
  assert.deepEqual([x.files.get('FILE1').revisions.length, x.basePylon.patches.length, x.lib.get('Demo').engine], [1, 0, undefined]);
  const { after } = await x.go();
  assert.equal(after.job.status, 'published', after.job.error);
  // Drive: the same file got a new revision; nothing was created
  assert.deepEqual([x.files.size, x.files.get('FILE1').revisions.length, md5(x.files.get('FILE1').revisions.at(-1).content)], [1, 2, mp4.md5]);
  assert.equal(x.calls.filter((c) => c[0] === 'uploadVideo' || c[0] === 'createArticle').length, 0);
  // Pylon: the same article, only its video src, still published
  assert.equal(x.made.size, 0);
  assert.equal(x.basePylon.patches.length, 1); assert.equal(x.basePylon.patches[0].publish, true);
  assert.equal(x.basePylon.patches[0].bodyHtml.replace(/new-1\.mp4\?a=1&(amp;)?b=2/, 'old%20video.mp4'), ARTICLE_BODY);
  assert.equal(x.basePylon.article.is_published, true);
  // Library: ONE lesson, now the Motion version, with the lesson's ids
  assert.deepEqual([...x.lib.keys()], ['Demo']);
  const lib = x.lib.get('Demo');
  assert.deepEqual([lib.engine, lib.driveVideoId, lib.pylonArticleId, lib.voice, typeof lib.motionPublish?.publishId, lib.motionPublish?.sha256], ['motion', 'FILE1', 'ART1', VOICE, 'string', mp4.sha256]);
  assert.deepEqual(JSON.parse(fs.readFileSync(x.scriptPath('Demo'), 'utf8')), lib);
  const b = readMotionBaseline(x.root, 'Demo');
  assert.deepEqual([b.drive.fileId, b.drive.created, b.pylon.articleId, b.replaces.engine, b.replaces.lesson.name], ['FILE1', false, 'ART1', 'classic', 'Demo']);
  assert.equal(after.published.current, true);
  // the next publish of this project is an ordinary Motion update (no lesson sentence any more)
  x.spec.scenes[1].caption = 'Edited'; x.saveSpec(); x.render('motion-mp4-v2');
  const next = await x.pub.status('Demo');
  assert.equal(next.confirm.some((c) => c.code === 'replaces_lesson'), false);
  assert.equal(next.plan.driveFileId, 'FILE1'); assert.equal(next.plan.replaces, undefined);
});

test('Replace lesson: a draft article stays a draft; a lesson without an article replaces only the Drive video and never creates one', async (t) => {
  const x = world(t, { library: { Demo: SHARED() }, pylon: { published: false } });
  x.put('FILE1', CLASSIC); x.render(); linkLesson(x);
  const { after } = await x.go();
  assert.equal(after.job.status, 'published', after.job.error);
  assert.deepEqual([x.basePylon.patches.length, x.basePylon.patches[0].publish, x.basePylon.article.is_published, x.made.size], [1, false, false, 0]);

  const noArt = { ...SHARED(), pylonArticleId: undefined };
  const y = world(t, { library: { Demo: noArt } });                                   // spec output video+article
  y.put('FILE1', CLASSIC); const mp4 = y.render(); linkLesson(y, noArt);
  const st = await y.pub.status('Demo');
  assert.deepEqual(st.refusals, [], JSON.stringify(st.refusals));
  assert.equal(st.confirm[0].message, 'This replaces the published lesson "Demo video" (same Drive link; the lesson has no Pylon article).');
  assert.deepEqual([st.plan.article, st.plan.output], ['none', 'video']);
  const r = await y.go();
  assert.equal(r.after.job.status, 'published', r.after.job.error);
  assert.deepEqual([y.files.size, md5(y.files.get('FILE1').revisions.at(-1).content), y.made.size, y.state.drafts], [1, mp4.md5, 0, 0]);
  assert.equal(y.calls.filter((c) => c[0] === 'uploadVideo' || c[0] === 'createArticle').length, 0);
});

test('Replace lesson refuses instead of creating: the lesson\'s Drive video or article is gone, the lesson moved, or it already became Motion; a changed lesson script needs its own confirmation', async (t) => {
  const gone = world(t, { library: { Demo: SHARED() } }); gone.render(); linkLesson(gone);       // FILE1 never existed
  assert.deepEqual(await codes(gone), ['lesson_video_missing']);
  const trashed = world(t, { library: { Demo: SHARED() } }); trashed.put('FILE1', CLASSIC).trashed = true; trashed.render(); linkLesson(trashed);
  assert.deepEqual(await codes(trashed), ['drive_changed']);
  const noArticle = world(t, { library: { Demo: SHARED() }, pylon: { id: 'ART9' } }); noArticle.put('FILE1', CLASSIC); noArticle.render(); linkLesson(noArticle);
  assert.deepEqual(await codes(noArticle), ['lesson_article_missing']);
  const moved = world(t, { library: { Demo: { ...SHARED(), driveVideoId: 'FILE2' } } }); moved.put('FILE1', CLASSIC); moved.put('FILE2', CLASSIC); moved.render(); linkLesson(moved);
  assert.ok((await codes(moved)).includes('lesson_moved'));
  const movedArt = world(t, { library: { Demo: { ...SHARED(), pylonArticleId: 'ART2' } } }); movedArt.put('FILE1', CLASSIC); movedArt.render(); linkLesson(movedArt);
  assert.ok((await codes(movedArt)).includes('lesson_moved'));
  const motion = world(t, { library: { Demo: { ...SHARED(), engine: 'motion' } } }); motion.put('FILE1', CLASSIC); motion.render(); linkLesson(motion);
  assert.ok((await codes(motion)).includes('lesson_is_motion'));
  for (const w of [gone, trashed, noArticle, moved, movedArt, motion]) {
    const st = await w.pub.status('Demo');
    const r = await w.pub.publish('Demo', { revision: st.revision, version: st.version, sha256: st.review.sha256, reviewSha256: 'a'.repeat(64), reviewedOutputs: true, confirm: [] });
    assert.equal(r.code, 409);
    assert.equal(w.calls.length, 0); assert.equal(w.made.size, 0); assert.equal(w.basePylon.patches.length, 0);
  }
  const changed = world(t, { library: { Demo: SHARED() } }); changed.put('FILE1', CLASSIC); changed.render(); linkLesson(changed);
  changed.lib.get('Demo').steps[0].narration = 'A teammate changed the lesson.';
  const st = await changed.pub.status('Demo');
  assert.deepEqual(st.refusals, []);
  assert.deepEqual(st.confirm.map((c) => c.code), ['replaces_lesson', 'lesson_script_changed', 'replaces_published_video', 'replaces_article_video']);
  assert.match(st.confirm[1].message, /changed by benhuber after this video was linked/);
  // a link that names another project is ignored (the file is inert)
  const other = world(t, { library: { Demo: SHARED() } }); other.put('FILE1', CLASSIC); other.render();
  const l = lessonFromScript('Other', { ...SHARED(), name: 'Other' }).lesson; other.w(`${other.P}/${REPLACES_FILE}`, JSON.stringify(replacesRecord(l, { at: 'x' })));
  assert.equal((await other.pub.status('Demo')).confirm.some((c) => c.code === 'replaces_lesson'), false);
});

test('Replace lesson: Undo of the replacing publish puts the classic lesson back (same Drive file, same article, the classic script)', async (t) => {
  const x = world(t, { library: { Demo: SHARED() } });
  x.put('FILE1', CLASSIC); const localBytes = JSON.stringify(SHARED(), null, 2); x.w('scripts/Demo.script.json', localBytes);
  x.render(); linkLesson(x);
  assert.equal((await x.go()).after.job.status, 'published');
  const un = await x.pub.unpublish('Demo', {});
  assert.deepEqual([un.code, un.body.ok], [200, true], JSON.stringify(un.body));
  assert.equal(md5(x.files.get('FILE1').revisions.at(-1).content), md5(CLASSIC));
  assert.equal(x.basePylon.article.current_published_content_html, ARTICLE_BODY);
  assert.deepEqual(x.lib.get('Demo'), SHARED());
  assert.equal(fs.readFileSync(x.scriptPath('Demo'), 'utf8'), localBytes);
  assert.equal(readMotionBaseline(x.root, 'Demo'), null);
  assert.equal((await x.pub.status('Demo')).confirm[0].code, 'replaces_lesson', 'unpublished: it again replaces the lesson');
});

// ---------------------------------------------------------------- Re-shoot over the lesson's OWN published Motion video
// The published project was moved aside on Save; the re-shoot carries replaces.json with engine 'motion', the lesson's
// CURRENT ids from the shared script (the article may have been repointed since that publish) and what that publish was.
const OLD_MOTION = Buffer.from('old-published-motion-mp4');
const MOTION_SHARED = (extra = {}) => ({ ...SHARED(), engine: 'motion', voice: VOICE, motionPublish: { publishId: 'old-publish' }, ...extra });
const linkOwn = (x, { script = MOTION_SHARED(), motion = {} } = {}) => {
  const l = lessonFromScript(x.name, script, { motion: { ok: true, motion: { publishId: 'old-publish', publishedAt: '2026-12-01T09:00:00.000Z', publishedBy: 'stephen', driveFileId: 'FILE1', driveMd5: md5(OLD_MOTION), articleId: 'ART-OLD', bundleSha256: null, ...motion } } });
  assert.equal(l.ok, true, l.message);
  x.w(`${x.P}/${REPLACES_FILE}`, JSON.stringify(replacesRecord(l.lesson, { at: '2026-12-07T10:00:00.000Z' })));
  return l.lesson;
};

test('Re-shoot over its own Motion lesson: publish replaces the video in place (same Drive file) in the article the shared script names NOW, with the same lesson sentence', async (t) => {
  // The lesson was published as Motion with article ART-OLD, then repointed to ART1 (the live one) in the shared script.
  const x = world(t, { library: { Demo: MOTION_SHARED() }, spec: { output: 'video' } });
  x.put('FILE1', OLD_MOTION);
  const mp4 = x.render(); const lesson = linkOwn(x);
  assert.deepEqual([lesson.engine, lesson.pylonArticleId], ['motion', 'ART1']);
  const st = await x.pub.status('Demo');
  assert.deepEqual(st.refusals, [], JSON.stringify(st.refusals));
  assert.deepEqual(st.confirm.map((c) => c.code), ['replaces_lesson', 'replaces_published_video', 'replaces_article_video']);
  assert.equal(st.confirm[0].message, LESSON_SENTENCE);
  assert.deepEqual([st.plan.drive, st.plan.driveFileId, st.plan.article, st.plan.articleId], ['replace', 'FILE1', 'swap', 'ART1']);
  const { after } = await x.go();
  assert.equal(after.job.status, 'published', after.job.error);
  assert.deepEqual([x.files.size, x.files.get('FILE1').revisions.length, md5(x.files.get('FILE1').revisions.at(-1).content)], [1, 2, mp4.md5]);
  assert.equal(x.calls.filter((c) => c[0] === 'uploadVideo' || c[0] === 'createArticle').length, 0, 'nothing new is created');
  assert.deepEqual([x.basePylon.patches.length, x.basePylon.patches[0].publish, x.basePylon.article.is_published, x.made.size], [1, true, true, 0]);
  assert.equal(x.basePylon.patches[0].bodyHtml.replace(/new-1\.mp4\?a=1&(amp;)?b=2/, 'old%20video.mp4'), ARTICLE_BODY, 'only the video changed');
  const lib = x.lib.get('Demo');
  assert.deepEqual([lib.engine, lib.driveVideoId, lib.pylonArticleId], ['motion', 'FILE1', 'ART1']);
  const b = readMotionBaseline(x.root, 'Demo');
  assert.deepEqual([b.drive.fileId, b.pylon.articleId], ['FILE1', 'ART1']);
  assert.equal(after.published.article.live, true, 'live is read from the repointed article');
});

test('Re-shoot over its own Motion lesson refuses: Drive changed since that publish, a teammate shared another version, the Drive video or article is gone, or the lesson moved', async (t) => {
  const changed = world(t, { library: { Demo: MOTION_SHARED() } }); changed.put('FILE1', Buffer.from('someone-else')); changed.render(); linkOwn(changed);
  assert.deepEqual(await codes(changed), ['drive_changed']);
  const team = world(t, { library: { Demo: MOTION_SHARED() } }); team.put('FILE1', OLD_MOTION); team.render(); linkOwn(team, { motion: { bundleSha256: 'a'.repeat(64) } });
  await team.store.putManifest('Demo', { contentSha256: 'b'.repeat(64), savedBy: 'benhuber', savedAt: '2026-12-07T11:00:00Z' });
  assert.ok((await codes(team)).includes('teammate_edits'));
  const gone = world(t, { library: { Demo: MOTION_SHARED() } }); gone.render(); linkOwn(gone);
  assert.deepEqual(await codes(gone), ['lesson_video_missing']);
  const noArticle = world(t, { library: { Demo: MOTION_SHARED() }, pylon: { id: 'ART9' } }); noArticle.put('FILE1', OLD_MOTION); noArticle.render(); linkOwn(noArticle);
  assert.deepEqual(await codes(noArticle), ['lesson_article_missing']);
  const moved = world(t, { library: { Demo: MOTION_SHARED() } }); moved.put('FILE1', OLD_MOTION); moved.render(); linkOwn(moved);
  moved.lib.get('Demo').pylonArticleId = 'ART2';
  assert.ok((await codes(moved)).includes('lesson_moved'));
  for (const w of [changed, team, gone, noArticle, moved]) { assert.equal(w.calls.length, 0); assert.equal(w.basePylon.patches.length, 0); }
  // the same service checks the review asks when linking / saving
  const ok = world(t, { library: { Demo: MOTION_SHARED() } }); ok.put('FILE1', OLD_MOTION);
  const lesson = lessonFromScript('Demo', MOTION_SHARED(), { motion: { ok: true, motion: { publishId: 'old-publish', driveFileId: 'FILE1', driveMd5: md5(OLD_MOTION), bundleSha256: null } } }).lesson;
  assert.deepEqual(await ok.pub.checkMotionLesson('Demo', lesson), { ok: true });
  ok.put('FILE1', Buffer.from('replaced'));
  assert.equal((await ok.pub.checkMotionLesson('Demo', lesson)).code, 'drive_changed');
  assert.equal((await ok.pub.checkMotionLesson('Demo', { ...lesson, driveVideoId: 'NOPE' })).code, 'lesson_video_missing');
  ok.put('FILE1', OLD_MOTION);
  assert.equal((await ok.pub.checkMotionLesson('Demo', { ...lesson, pylonArticleId: 'ART9' })).code, 'lesson_article_missing');
  await ok.store.putManifest('Demo', { contentSha256: 'c'.repeat(64), savedBy: 'benhuber' });
  const tm = await ok.pub.checkMotionLesson('Demo', lesson);
  assert.equal(tm.code, 'teammate_edits'); assert.match(tm.message, /benhuber saved a different version/);
});

test('Studio reads "live" from the article the shared script names now (a repointed lesson), else from the baseline', async (t) => {
  const x = world(t, { library: { Demo: MOTION_SHARED({ pylonArticleId: 'ART1' }) } });
  const mp4 = x.render();
  x.w(`${x.P}/baseline.json`, JSON.stringify({ schema: 1, engine: 'motion', name: 'Demo', status: 'live', publishId: '11111111-1111-4111-8111-111111111111', publishedAt: '2026-12-01T09:00:00.000Z',
    mp4: { sha256: mp4.sha256 }, drive: { fileId: 'FILE1', md5: mp4.md5 }, pylon: { articleId: 'ART-OLD', mode: 'video_src' } }));
  assert.equal((await x.pub.status('Demo', { light: true })).published.article.live, true, 'ART1 (published) is the article now');
  const y = world(t, { library: { Demo: MOTION_SHARED({ pylonArticleId: undefined }) } });
  const m2 = y.render();
  y.w(`${y.P}/baseline.json`, JSON.stringify({ schema: 1, engine: 'motion', name: 'Demo', status: 'live', publishId: '11111111-1111-4111-8111-111111111111', publishedAt: '2026-12-01T09:00:00.000Z',
    mp4: { sha256: m2.sha256 }, drive: { fileId: 'FILE1', md5: m2.md5 }, pylon: { articleId: 'ART1', mode: 'video_src' } }));
  y.basePylon.article.is_published = false;
  assert.equal((await y.pub.status('Demo', { light: true })).published.article.live, false, 'no article in the shared script: the baseline one');
});

test('while a publish runs (minutes), its own unfinished journal is not reported as an interrupted publish: no false recovery_required', async (t) => {
  let release; const gate = new Promise((r) => { release = r; });
  let reached; const atDrive = new Promise((r) => { reached = r; });
  const x = world(t, { fail: { uploadVideo: async () => { reached(); await gate; } } });
  x.render();
  let st = await x.pub.status('Demo');
  const pr = await x.pub.prepare('Demo', { revision: st.revision, version: st.version, sha256: st.review.sha256 });
  assert.equal(pr.code, 200, JSON.stringify(pr.body));
  st = await x.pub.status('Demo');
  const r = await x.pub.publish('Demo', { revision: st.revision, version: st.version, sha256: st.review.sha256, reviewSha256: st.reviewManifest.sha256, reviewedOutputs: true, confirm: x.tokens(st) });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  await atDrive;                                                   // the journal is written; the Drive upload is in flight
  const journals = fs.readdirSync(path.join(x.dir, 'publish'));
  assert.equal(journals.length, 1, 'the running publish has its journal on disk');
  const during = await x.pub.status('Demo');
  assert.equal(during.job.status, 'publishing');
  assert.deepEqual(during.interrupted, [], 'the live publish is not an interrupted one');
  assert.equal(during.refusals.some((f) => f.code === 'recovery_required'), false, JSON.stringify(during.refusals));
  const light = await x.pub.status('Demo', { light: true });
  assert.deepEqual(light.interrupted, []);
  release(); await r.done;
  const after = await x.pub.status('Demo');
  assert.equal(after.job.status, 'published', after.job.error);
  assert.deepEqual(after.interrupted, []);
});

test('an unfinished journal that is NOT the live publish still requires recovery (after a restart the job is forgotten)', async (t) => {
  const x = world(t);
  x.render();
  const id = crypto.randomUUID();
  fs.mkdirSync(path.join(x.dir, 'publish', id), { recursive: true });
  fs.writeFileSync(path.join(x.dir, 'publish', id, 'journal.json'), JSON.stringify({ startedAt: '2026-12-01T11:00:00.000Z', publishId: id }));
  const st = await x.pub.status('Demo');
  assert.deepEqual(st.interrupted.map((i) => [i.publishId, i.status]), [[id, 'interrupted']]);
  assert.ok(st.refusals.some((f) => f.code === 'recovery_required'));
});
