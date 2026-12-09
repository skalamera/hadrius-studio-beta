// Hadrius Studio Motion (M6): publish a saved project's reviewed MP4, and undo it.
//
//   GET  /motion/:id/publish                    what publishing would do, and why it cannot yet (reads only)
//   GET  /motion/:id/publish/video.mp4?sha256=   the exact reviewed MP4 (409 once its bytes change)
//   POST /motion/:id/publish/prepare            draft the new Pylon article text once (strict claude-opus-5-5), locally
//   POST /motion/:id/publish                    publish, bound to the MP4 SHA-256 and the review-manifest SHA-256
//   POST /motion/:id/unpublish                  undo the latest publish from this Mac (or recover an interrupted one)
//
// Save is not Publish (main plan 10.1 item 6): nothing here runs from Save, and nothing publishes automatically. A publish
// writes where a classic render writes (the module's Drive folder, the Pylon article, the shared script and its scripts/
// mirror, the Academy sheet) plus what Motion needs: the project bundle (tools/motion-bundle.mjs) and a baseline for drift
// (baseline.json + drive-live.json in out/_motion/<name>/). Every outside write is journaled before and after in
// out/_motion/<name>/publish/<publishId>/journal.json (tools/motion-journal.mjs); a failure puts back only what still holds
// what this publish wrote and reports each destination truthfully (restored / unchanged / conflict / unknown / failed).
// It is a compensating saga, not a transaction. Nothing here talks to a service directly: every provider is injected.
// The project itself (spec, script, history) is never changed by a manual publish; the certified (drift, M7) entry points
// adopt a candidate only through M3's registerPublishedCandidate / installPublishedCandidate / revertPublishedCandidate.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { articleState, planVideoReplacement, md5File, sha256File } from './drift/publish.mjs';
import { readLiveRecord, LIVE_RECORD } from './drift/live-version.mjs';
import { openMotionJournal, writeDurable, writeDurableJson, syncFile, listInterruptedMotionPublishes } from './motion-journal.mjs';
import { bindReview, checkReview, freezeReviewFiles, prepareArticleTemplate, finalizeArticleTemplate, swapArticleTemplate, assertMotionName, canon, ignoredEntry, VIDEO_TOKEN } from './motion-publish-review.mjs';
import { specVersion } from './motion-spec.mjs';
import { motionArticlePatch } from './drift/motion-article.mjs';
import { libraryScriptFor, sharedFingerprint, drawnSlides } from './motion-script.mjs';
import { buildManifest, bundlePaths, pushBlobs, uploadBundle, markSynced, SHARED_MUSIC } from './motion-bundle.mjs';
import { readReplaces, replacesSummary } from './motion-replace.mjs';

export const MOTION_RENDER_IDENTITY_FILES = Object.freeze(['tools/motion-render.mjs', 'tools/motion-page.mjs', 'tools/motion-spec.mjs', 'renderer/motion/player.html', 'renderer/motion_voice.py', 'renderer/take_provider.py', 'renderer/tts.py']);
export const PUBLISH_MODEL = 'claude-opus-5-5';
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
const unAmp = (s) => String(s ?? '').replace(/&amp;/g, '&');
// Pylon's editor re-serializes saved HTML (drops whitespace between blocks, adds level/id to headings, wraps list items
// in <p>, adds width/align attributes to images), so its read-back never equals the bytes we sent. An article is "the
// same" when its visible text, its media sources (in order) and its heading/list structure are the same; any wording,
// media or structure edit still differs.
const decodeHtml = (s) => s.replace(/&nbsp;|&#160;/g, ' ').replace(/&quot;|&#34;/g, '"').replace(/&#39;|&#x27;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
export function articleContent(html) {
  const s = String(html ?? '');
  const media = [...s.matchAll(/<(video|img|source|iframe)\b[^>]*?\bsrc\s*=\s*"([^"]*)"/gi)].map((m) => `${m[1].toLowerCase()}:${decodeHtml(m[2])}`);
  const blocks = [...s.matchAll(/<(h[1-6]|ol|ul|li|blockquote|pre|table|tr|td|th)\b/gi)].map((m) => m[1].toLowerCase());
  const text = decodeHtml(s.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
  return JSON.stringify({ media, blocks, text });
}
export const sameArticle = (a, b) => unAmp(a) === unAmp(b) || articleContent(a) === articleContent(b);
const json = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DRAFT_ID = /^d[0-9a-f]{12}$/;
const LOCAL = ['baseline.json', LIVE_RECORD, 'origin.json', 'bundle.json'];   // this module's files in a project folder
export const STAGES = Object.freeze({ freeze: 'Freezing the reviewed video', files: 'Uploading the project files', drive: 'Uploading the video to Google Drive', pylon: 'Updating the Pylon article',
  library: 'Saving the script for the team', baseline: 'Recording the baseline for drift', sheet: 'Filling the Academy sheet link', bundle: 'Saving the project for the team' });
const WHAT = { bundle: 'the project on Google Drive', sheet: 'the Academy sheet link', library: 'the shared script', pylon: 'the Pylon article', drive: 'the video on Google Drive', project: 'the project on this Mac', baseline: 'the drift baseline on this Mac' };
const UNDO_ORDER = ['bundle', 'sheet', 'library', 'pylon', 'drive', 'project', 'baseline'];
const describe = (steps) => `${Object.entries(steps).filter(([, r]) => !r.ok).map(([k, r]) => `${WHAT[k]} (${r.outcome}: ${r.note})`).join('; ')}.`;
const confirmToken = (code, mp4Sha, reviewSha) => sha(`${code}:${mp4Sha}:${reviewSha}`);

// What this publish wrote to the shared library, recognised on the fields that matter: English = the Motion stamp of
// this publish + its steps + links; Spanish = the translation's Drive link on the otherwise unchanged English record.
function libraryHolds(script, expected, english, publishId) {
  if (!script || !expected) return false;
  if (english) return script.motionPublish?.publishId === publishId && script.engine === 'motion' && canon(script.steps) === canon(expected.steps) && script.driveVideoId === expected.driveVideoId;
  return script.translations?.es?.driveVideoId === expected.translations?.es?.driveVideoId && canon(script.steps) === canon(expected.steps);
}
export const rendererIdentity = (root) => sha(JSON.stringify(MOTION_RENDER_IDENTITY_FILES.map((f) => {
  const file = path.join(root, f);
  if (!fs.existsSync(file)) throw new Error(`A renderer file is missing (${f}).`);
  return [f, sha256File(file)];
})));

/**
 * Every file the published video depends on, keyed by its logical repo path. Slides, drawn images, takes and cards must
 * be inside the project's assets/ (self-contained); the music bed may be the repo's shared track (marked shared). Every
 * captured step's original screenshot (motionCapture) is included. `projectDir` may be a candidate snapshot whose files
 * keep their logical out/_motion/<name>/... keys.
 */
export function assetHashes(root, spec, script, projectDir = path.join(root, 'out', '_motion', spec.name)) {
  assertMotionName(spec.name);
  const seen = new Map(), prefix = `out/_motion/${spec.name}/`, projectRoot = fs.realpathSync(projectDir);
  const resolve = (relative) => {
    if (typeof relative !== 'string' || !relative.startsWith('assets/') || relative.split('/').some((part) => !part || part === '..' || part.startsWith('.'))) throw new Error('An asset path of this video is unsafe.');
    let at = projectRoot;
    for (const part of relative.split('/')) { at = path.join(at, part); if (!fs.existsSync(at) || fs.lstatSync(at).isSymbolicLink()) throw new Error(`A file this video needs is missing from its project (${relative}).`); }
    if (!fs.statSync(at).isFile()) throw new Error(`A file this video needs is not a file (${relative}).`);
    return at;
  };
  const add = (logical, file, role, scene, shared = false) => { if (!seen.has(logical)) seen.set(logical, { path: logical, sha256: sha256File(file), bytes: fs.statSync(file).size, role, scene, ...(shared ? { shared: true } : {}) }); };
  const specAsset = (p, role, scene = null) => {
    if (!p) return;
    if (typeof p !== 'string' || !p.startsWith(`${prefix}assets/`)) throw new Error(`A file this video uses is outside its project (${String(p).slice(0, 120)}). Save it again so the project owns it.`);
    add(p, resolve(p.slice(prefix.length)), role, scene);
  };
  for (const s of spec.scenes) {
    if (s.type === 'step') specAsset(s.image, s.source === 'drawn' ? 'drawn' : 'capture', s.id);
    specAsset(s.audio, 'take', s.id);
    // A drawn slide's unfitted drawing (its provenance image) travels with the project when it is a separate file.
    if (s.type === 'step' && s.source === 'drawn' && typeof s.drawn?.image === 'string' && s.drawn.image !== s.image) specAsset(s.drawn.image, 'drawn-original', s.id);
  }
  for (const step of script?.steps || []) if (step.motionSceneId && step.capture !== false) {
    if (typeof step.motionCapture !== 'string') throw new Error(`Slide ${step.motionSceneId} has no original screenshot in this project.`);
    specAsset(`${prefix}${step.motionCapture}`, 'original-capture', step.motionSceneId);
  }
  for (const p of [...(spec.bumpers?.pre || []), ...(spec.bumpers?.post || [])]) specAsset(p, 'card');
  if (spec.music === SHARED_MUSIC) { const f = path.join(root, SHARED_MUSIC); if (!fs.existsSync(f)) throw new Error('The shared music bed is missing on this Mac.'); add(SHARED_MUSIC, f, 'music', null, true); }
  else specAsset(spec.music, 'music');
  return [...seen.values()];
}

export const readMotionBaseline = (root, name) => { assertMotionName(name); const b = json(path.join(root, 'out', '_motion', name, 'baseline.json')); return b?.schema === 1 && b.engine === 'motion' ? b : null; };
// The Drive md5 the live video must have, read with drift's own reader (tools/drift/live-version.mjs).
export const readMotionLive = (root, name) => { assertMotionName(name); return readLiveRecord(root, path.join('_motion', name)); };
/** What the shared script was when this Mac made the project from it. Written once (never refreshed by a re-open). */
export function stampOrigin(root, name, sharedScript, { now = () => new Date().toISOString() } = {}) {
  assertMotionName(name);
  const f = path.join(root, 'out', '_motion', name, 'origin.json');
  if (!fs.existsSync(f)) writeDurableJson(f, originRecord(sharedScript, { now, source: 'opened' }));
  return json(f);
}
export const originRecord = (sharedScript, { now = () => new Date().toISOString(), source = 'opened' } = {}) => ({ schema: 1, sharedFingerprint: sharedFingerprint(sharedScript), recordedAt: now(), source });

// Read the whole file once: hashing a path and then reopening it for streaming would race a render's rename.
function sendReviewedVideo(req, res, file, expected) {
  let bytes;
  try { bytes = fs.readFileSync(file); } catch { return send(res, 409, { ok: false, error: 'The rendered video on this Mac is no longer the file this link was made for.' }); }
  if (sha(bytes) !== expected) return send(res, 409, { ok: false, error: 'The rendered video on this Mac is no longer the file this link was made for.' });
  const size = bytes.length, range = req.headers.range;
  const headers = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', ETag: `"${expected}"`, 'Cache-Control': 'no-store' };
  if (!range) { res.writeHead(200, { ...headers, 'Content-Length': size }); return res.end(bytes); }
  const m = /^bytes=(\d*)-(\d*)$/.exec(range);
  let start = m?.[1] ? Number(m[1]) : null, end = m?.[2] ? Number(m[2]) : null;
  if (!m || (start === null && end === null) || (start === null && end <= 0)) { res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` }); return res.end(); }
  if (start === null) { start = Math.max(0, size - end); end = size - 1; } else end = end === null ? size - 1 : Math.min(end, size - 1);
  if (start >= size || start > end) { res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` }); return res.end(); }
  res.writeHead(206, { ...headers, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${size}` });
  return res.end(bytes.subarray(start, end + 1));
}
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); return true; };
const readBody = (req) => new Promise((resolve, reject) => {
  let data = '';
  req.on('data', (c) => { data += c; if (data.length > 2e5) { reject(new Error('request too large')); req.destroy(); } });
  req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('invalid JSON')); } });
  req.on('error', reject);
});

/**
 * The exact article binding a certified (drift) publish may perform: the whole current body with ONE video src hole and,
 * for an approved narration repair, only the release's occurrence-bound text changes (tools/drift/motion-article.mjs).
 * Without textChanges the patch hash is the classic one-hole swap template's hash.
 */
export function certifiedArticleBinding(article, driveFileId, { textChanges = [] } = {}) {
  const b = motionArticlePatch(article, driveFileId, { textChanges });
  return { bodySha256: b.bodySha256, published: b.published, pendingReview: b.pendingReview, pendingDraft: b.pendingDraft, patchSha256: b.patchSha256, mode: b.mode, templateBody: b.templateBody, textChanges: b.textChanges };
}

/** publish/<publishId>/inputs/: the installed spec/script bytes, every asset and the renderer files, verified. */
function writeInputsSnapshot({ name, jdir, installed, assets, inputsRoot, renderer }) {
  const inputs = path.join(jdir, 'inputs'), prefix = `out/_motion/${name}/`;
  fs.rmSync(inputs, { recursive: true, force: true });
  const put = (logical, src) => { const dest = path.join(inputs, logical); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL); syncFile(dest); return dest; };
  put(`${prefix}spec.json`, path.join(installed.dir, 'spec.json'));
  put(`${prefix}script.json`, path.join(installed.dir, 'script.json'));
  for (const a of assets) {
    const dest = put(a.path, a.shared ? path.join(inputsRoot, a.path) : path.join(installed.dir, a.path.slice(prefix.length)));
    if (sha256File(dest) !== a.sha256) throw new Error(`The published file ${a.path} changed while the drift baseline was being frozen.`);
  }
  for (const f of MOTION_RENDER_IDENTITY_FILES) put(f, path.join(inputsRoot, f));
  if (rendererIdentity(inputs) !== renderer) throw new Error('The renderer files of the certified update are not the ones it was rendered with.');
  const spec = JSON.parse(fs.readFileSync(path.join(inputs, prefix, 'spec.json'), 'utf8')), script = JSON.parse(fs.readFileSync(path.join(inputs, prefix, 'script.json'), 'utf8'));
  if (canon(assetHashes(inputs, spec, script, path.join(inputs, prefix)).map((a) => [a.path, a.sha256])) !== canon(assets.map((a) => [a.path, a.sha256]))) throw new Error('The frozen drift baseline does not reference exactly the published files.');
}

export function createMotionPublisher(deps) {
  const { REPO_ROOT, studio, store } = deps;
  if (!REPO_ROOT || !studio || !store) throw new Error('createMotionPublisher needs REPO_ROOT, the bridge motion studio and a bundle store');
  const enabled = deps.enabled || (() => true);
  const whoami = deps.whoami || 'unknown';
  const now = deps.now || (() => new Date().toISOString());
  const log = deps.log || (() => {});
  const uuid = deps.uuid || (() => crypto.randomUUID());
  const reviewService = deps.reviewService || null;
  const classicBusy = deps.classicBusy || (() => false);
  const driftLock = deps.driftLock || (() => ({ release() {} }));
  const driveConnected = deps.driveConnected || (async () => ({ connected: true }));
  const libraryConfigured = deps.libraryConfigured || (() => true);
  const pylonConnected = deps.pylonConnected || (async () => ({ connected: true }));
  const writerAllowed = deps.writerAllowed || (() => true);
  const readJournals = deps.readInterrupted || ((name) => listInterruptedMotionPublishes(REPO_ROOT, name));
  // The publish running right now has an unfinished journal too: it is in progress, not interrupted. Reporting it as
  // "recovery required" while it ran (about 5 minutes) misled the operator, so only journals of publishes that are
  // NOT live in this bridge count (jobs below is the live record; a restart forgets it, and then they do count).
  const readInterrupted = (name) => {
    const live = jobs.get(name)?.status === 'publishing' ? jobs.get(name).publishId : null;
    return readJournals(name).filter((i) => !live || i.publishId !== live);
  };
  const { drive, uploadVideo, findVideo = async () => null, trashFile, pylon, library, scriptPath, sheet } = deps;
  const uploadRecordings = deps.uploadRecordings || (async () => ({ files: 0 }));
  const resolveModule = deps.resolveModule || (async (n, s) => s?.module || '');
  const formatTitle = deps.formatTitle || ((s) => String(s).replace(/-/g, ' '));
  const driveTitleFor = deps.driveTitleFor || ((title, lang) => (lang === 'es' ? `${title} (Spanish)` : title));
  const collectionFor = deps.collectionFor || (() => null);
  const draftArticle = deps.draftArticle || null;              // ({title, slides, module, sourceFile}) -> { result, model, turns }
  const jobs = new Map();
  const dirOf = (name) => path.join(REPO_ROOT, 'out', '_motion', name);
  const rel = (p) => path.relative(REPO_ROOT, p).split(path.sep).join('/');

  function project(name) {
    assertMotionName(name);
    const dir = dirOf(name);
    let text;
    try { text = fs.readFileSync(path.join(dir, 'spec.json'), 'utf8'); } catch { return null; }
    let spec = null;
    try { spec = JSON.parse(text); } catch { /* damaged: refused below */ }
    const edit = json(path.join(dir, 'review.json'));
    return { name, dir, text, spec, version: specVersion(text), revision: Number.isSafeInteger(edit?.revision) ? edit.revision : null, edit, script: json(path.join(dir, 'script.json')),
      render: json(path.join(dir, 'render.json')), mp4: path.join(dir, `${name}.motion.mp4`), baseline: readMotionBaseline(REPO_ROOT, name), origin: json(path.join(dir, 'origin.json')), bundle: json(path.join(dir, 'bundle.json')),
      replaces: readReplaces(dir, name) };
  }
  const publicJob = (name) => { const j = jobs.get(name); return { status: j?.status || 'idle', stage: j?.stage || null, publishId: j?.publishId || null, error: j?.error || null, steps: j?.steps || null, result: j?.result || null }; };
  const journalOf = (dir, id) => path.join(dir, 'publish', id, 'journal.json');
  const published = (p, review) => (p?.baseline ? { publishId: p.baseline.publishId, publishedAt: p.baseline.publishedAt, by: p.baseline.publishedBy, sha256: p.baseline.mp4?.sha256 || null,
    specVersion: p.baseline.spec?.version || null, links: { drive: p.baseline.drive?.url || null, pylon: p.baseline.pylon?.url || null }, current: !!review && review.sha256 === p.baseline.mp4?.sha256,
    canUnpublish: UUID.test(String(p.baseline.publishId || '')) && fs.existsSync(journalOf(p.dir, p.baseline.publishId)) } : null);

  // ---------------------------------------------------------------- preflight: everything that can stop a publish, read-only
  async function preflight(name, { reservation = null } = {}) {
    const p = project(name);
    if (!p) throw Object.assign(new Error('There is no saved Motion video with that name on this Mac.'), { statusCode: 404 });
    const refusals = [], confirm = [], notices = [];
    const no = (code, message) => { refusals.push({ code, message }); };
    const base = { p, refusals, confirm, notices, review: null, plan: null, reviewManifest: null, drawn: [], published: null };
    if (!p.spec || p.spec.version !== 2 || p.spec.engine !== 'motion' || !Array.isArray(p.spec.scenes) || p.spec.name !== name) { no('not_motion', 'This project is not a saved Motion video, so it cannot be published from here.'); return base; }
    if (p.revision === null) no('project_revision_missing', 'This project has no edit history yet. Open it in the Editor and save it before publishing.');
    const lang = p.spec.language === 'es' ? 'es' : 'en', english = lang === 'en', baseName = english ? name : name.replace(/__es$/, '');
    Object.assign(base, { lang, english, baseName, drawn: drawnSlides(p.spec) });
    if (base.drawn.length) notices.push(`${base.drawn.length === 1 ? 'One slide is' : `${base.drawn.length} slides are`} drawn, not captured (${base.drawn.map((d) => `slide ${d.slide}`).join(', ')}). They are published as they are and drift does not check them.`);
    if (!writerAllowed()) no('publisher_unavailable', 'Publishing is turned on only on the Mac that publishes for the team (KBS_MOTION_PUBLISHER_HOST).');
    const interrupted = readInterrupted(name);
    if (interrupted.length) no('recovery_required', `An earlier publish of this video did not finish (${interrupted.map((i) => i.status).join(', ')}). Undo it first, so nothing is left half done.`);
    const holder = studio.held(name);
    if (holder && !(reservation && studio.holds?.(reservation))) no('busy', `This video is busy (${holder}). Publish it when that has finished.`);
    if (Object.values(p.edit?.operations || {}).some((o) => o?.status === 'uncertain')) no('voice_uncertain', 'An ElevenLabs charge in this video could not be confirmed. That has to be checked before it is published.');
    if (studio.rendering(name)) no('rendering', 'This video is rendering right now. Publish it when the render has finished.');
    else if (!p.render || !fs.existsSync(p.mp4)) no('not_rendered', 'This video has not been rendered on this Mac yet. Save it so it renders, watch it, then publish.');
    else if (p.render.specVersion !== p.version) no('render_stale', 'This video was edited after it was last rendered. Save it again, watch the new render, then publish.');
    else {
      const bytes = fs.readFileSync(p.mp4), sum = sha(bytes);
      base.review = { sha256: sum, md5: crypto.createHash('md5').update(bytes).digest('hex'), bytes: bytes.length, specVersion: p.version, renderedAt: p.render.renderedAt || null, duration: p.render.duration ?? null,
        videoUrl: `/motion/${encodeURIComponent(name)}/publish/video.mp4?sha256=${sum}` };
    }
    base.published = published(p, base.review);
    if (classicBusy(baseName)) no('classic_busy', 'Studio is rendering or uploading another video right now. Publish this one when that has finished.');
    const built = libraryScriptFor(p.spec, p.script);
    if (!built.ok) for (const m of built.problems) no('script_out_of_step', `${m} Save the video again to bring the script in step with the slides.`);
    let assets = null;
    if (built.ok) { try { assets = assetHashes(REPO_ROOT, p.spec, p.script, p.dir); } catch (e) { no('captures_missing', e.message); } }
    const d = await driveConnected().catch((e) => ({ connected: false, detail: String(e?.message || e) }));
    if (!d?.connected) no('drive_not_connected', `Google Drive is not connected on this Mac, so the video cannot be published. ${d?.detail || 'Connect it in Connectors.'}`.trim());
    if (!libraryConfigured()) no('library_not_configured', 'The shared library is not set up on this Mac (STUDIO_SHARED_SECRET in .env), so the script could not be saved for the team.');
    if (!built.ok || !assets || !d?.connected || !libraryConfigured()) return base;

    const hold = (code, what) => (e) => { no(code, `${what} could not be read (${String(e?.message || e).slice(0, 200)}). Nothing was changed; try again in a moment.`); return undefined; };
    const script = built.script;
    const module = (await resolveModule(baseName, script).catch(() => '')) || 'Other';
    const title = english ? script.title : (p.spec.scenes.find((s) => s.type === 'title')?.title || script.title);
    const driveTitle = driveTitleFor(formatTitle(baseName), lang);
    const shared = await library.get(baseName).catch(hold('library_unreadable', 'The shared script'));
    if (shared === undefined) return base;
    const ids = english ? shared?.script : shared?.script?.translations?.es;
    if (!english && !shared) no('english_missing', 'The English video has to be published before its Spanish version.');
    // "Replace lesson" (tools/motion-replace.mjs): until its first publish, a project linked to a classic lesson replaces
    // exactly the Drive video and Pylon article recorded when the owner linked it. Nothing is looked up by title and
    // nothing is created: a lesson that moved, a missing video or a missing article stops the publish.
    // A re-shoot of the lesson's OWN published Motion video (lesson.engine 'motion') is the same in-place replace; its
    // published project was moved aside on Save, and the ids are the lesson's current ones from the shared script.
    const lesson = english && !p.baseline ? p.replaces : null;
    const ownMotion = lesson?.engine === 'motion';
    if (lesson) {
      const lessonTitle = lesson.title || name;
      const moved = (cur, was) => !!cur && cur !== was;
      if (shared?.script?.engine === 'motion' && !ownMotion) no('lesson_is_motion', `"${lessonTitle}" is already a Motion video in the shared library (someone published one). Open it from the Library instead.`);
      else if (moved(ids?.driveVideoId, lesson.driveVideoId) || moved(ids?.pylonArticleId, lesson.pylonArticleId || null))
        no('lesson_moved', `The lesson "${lessonTitle}" now points at a different Google Drive video or Pylon article than when this draft was linked to it, so it was not replaced. Nothing was changed.`);
      base.replaces = replacesSummary(lesson);
    }
    const known = p.baseline ? p.baseline.script?.fingerprint : (p.origin?.sharedFingerprint || lesson?.sharedFingerprint || null);
    if (english && shared) {
      if (lesson && known && sharedFingerprint(shared.script) !== known) confirm.push({ code: 'lesson_script_changed', message: `The lesson's shared script was changed${shared.updatedBy ? ` by ${shared.updatedBy}` : ''} after this video was linked to it. Publishing replaces that version too (Undo puts it back).` });
      else if (known && sharedFingerprint(shared.script) !== known) no('script_changed', `The shared script for this video was changed${shared.updatedBy ? ` by ${shared.updatedBy}` : ''} after you opened it. Open the video again from the Library to get that version, then make your edits again.`);
      else if (!known) confirm.push({ code: 'replaces_shared_script', message: 'A video with this name is already in the shared library. Publishing replaces its script with this one (Undo puts it back).' });
    }
    let live = null, gone = false;
    const fileId = lesson ? lesson.driveVideoId : ids?.driveVideoId || p.baseline?.drive?.fileId || null;
    if (fileId) {
      try { live = await drive.getFile(fileId); } catch (e) { if (/\b404\b|not found/i.test(String(e?.message || e))) gone = true; else return (hold('drive_unreadable', 'The video on Google Drive')(e), base); }
      if (live?.trashed) { no('drive_changed', 'The video this project is linked to is in the Google Drive trash. Restore it or remove the link before publishing.'); live = null; }
    }
    if (lesson && !live) {
      if (gone) no('lesson_video_missing', `The Google Drive video of the lesson "${lesson.title || name}" is gone, so it cannot be replaced in place. Nothing was changed.`);
      return base;                                                     // never fall back to a title search: that could create a file
    }
    if (!live && !gone) {
      const found = await findVideo(driveTitle, module).catch(hold('drive_unreadable', 'The module folder on Google Drive'));
      if (found === undefined) return base;
      if (found) live = await drive.getFile(found.id).catch(hold('drive_unreadable', 'The video on Google Drive'));
      if (live === undefined) return base;
    } else if (!live && gone) {
      const found = await findVideo(driveTitle, module).catch(() => null);
      if (found) live = await drive.getFile(found.id).catch(() => null);
    }
    if (live && base.review && live.md5Checksum === base.review.md5) no('already_on_drive', 'This exact video is already the one on Google Drive.');
    else if (live && p.baseline?.drive?.fileId === live.id && live.md5Checksum !== p.baseline.drive.md5) no('drive_changed', 'The video on Google Drive is not the one this project last published: someone replaced it since. Open the video again before publishing over it.');
    else if (live && ownMotion && lesson.motion?.driveMd5 && live.md5Checksum !== lesson.motion.driveMd5) no('drive_changed', `The video on Google Drive is not the one "${lesson.title || name}" last published as Motion: someone replaced it since. Nothing was changed.`);
    if (lesson) confirm.unshift({ code: 'replaces_lesson', message: lesson.pylonArticleId
      ? `This replaces the published lesson "${lesson.title || name}" (same Drive link, same Pylon article).`
      : `This replaces the published lesson "${lesson.title || name}" (same Drive link; the lesson has no Pylon article).` });
    if (live) confirm.push({ code: 'replaces_published_video', message: `This replaces the video on Google Drive (${live.name || driveTitle}). Its link stays the same, and the current video is kept so Undo can put it back.` });
    const livePermissions = live ? await drive.listPermissions(live.id).catch(hold('drive_unreadable', 'The sharing of the video on Google Drive')) : [];
    if (livePermissions === undefined) return base;
    // A linked lesson's article always gets the new video (whatever the draft's output setting), and only that article.
    // A video published before with an article (baseline.pylon) keeps updating the article the shared script names NOW
    // (it may have been repointed to another article since), so the article never keeps showing an older video.
    const wantsArticle = english && (lesson ? !!lesson.pylonArticleId : (p.spec.output === 'video+article' || !!(p.baseline?.pylon?.articleId && ids?.pylonArticleId)));
    let swap = null, prepared = null;
    if (wantsArticle) {
      const py = await pylonConnected().catch((e) => ({ connected: false, detail: String(e?.message || e) }));
      if (!py?.connected) no('pylon_not_connected', `Pylon is not connected on this Mac, so the article could not be written. ${py?.detail || ''}`.trim());
      else {
        const articleId = lesson ? lesson.pylonArticleId : ids?.pylonArticleId;
        const article = articleId ? await pylon.getArticle(articleId).catch(hold('pylon_unreadable', 'The Pylon article')) : null;
        if (article === undefined) return base;
        if (lesson && !article) { no('lesson_article_missing', `The Pylon article of the lesson "${lesson.title || name}" is gone, so its video cannot be swapped. Nothing was changed.`); return base; }
        const state = article && articleState(article);
        if (state?.pendingDraft) no('pylon_pending_draft', 'The Pylon article for this video has edits that are not published yet. Publish or discard that draft in Pylon first.');
        else if (state?.pendingReview) no('pylon_pending_review', 'The Pylon article for this video is waiting for review in Pylon. Finish that review first.');
        else if (article) {
          try { swap = { article, state, plan: planVideoReplacement(state.body, { driveFileId: live?.id || null }) }; }
          catch (e) { no('pylon_article_shape', `The Pylon article does not hold exactly one video that could be replaced (${e.code || e.message}). Fix the article in Pylon, or set this video to video only.`); }
          if (swap?.plan.mode === 'video_src') confirm.push({ code: 'replaces_article_video', message: `This replaces the video in the ${state.published ? 'published' : 'draft'} Pylon article "${article.title || ids.pylonArticleId}". Only the video changes; its text stays as it is, and Undo puts the old video back.` });
        } else {
          prepared = json(path.join(p.dir, 'article-review.json'));
          if (!prepared?.template || prepared.revision !== p.revision || prepared.specVersion !== p.version || prepared.sha256 !== base.review?.sha256) { prepared = null; no('article_review_required', 'This video gets a new Pylon article. Prepare its text and read it before publishing.'); }
        }
      }
    } else if (english && !lesson && ids?.pylonArticleId) notices.push('The Pylon article keeps the video it has now, because this video is set to video only.');
    if (lesson && !lesson.pylonArticleId) notices.push('The lesson has no Pylon article, so only its Google Drive video is replaced.');
    if (!english) notices.push('Spanish videos are published as a video only: no Pylon article and no Academy sheet link.');
    const head = await store.head(name).catch(hold('bundle_unreadable', 'The shared project on Google Drive'));
    if (head === undefined) return base;
    if (head && ownMotion) {
      // The shared project of the published version this re-shoot replaces is expected; anything else is a teammate's.
      if (head.manifest?.contentSha256 !== lesson.motion?.bundleSha256) no('teammate_edits', `${head.manifest?.savedBy || 'Someone'} saved a different version of "${lesson.title || name}" for the team${head.manifest?.savedAt ? ` (${head.manifest.savedAt})` : ''} since it was last published here. Open it from the Library and publish or discard that version first. Nothing was changed.`);
    } else if (head && head.manifest?.contentSha256 !== p.bundle?.contentSha256) confirm.push({ code: 'overwrite_bundle', message: `${head.manifest?.savedBy || 'Someone'} saved a different version of this project for the team${head.manifest?.savedAt ? ` (${head.manifest.savedAt})` : ''}. Publishing replaces it with yours; theirs is kept on Google Drive.` });
    const plan = { title, module, language: lang, output: wantsArticle ? 'video+article' : 'video', drive: live ? 'replace' : 'create', driveTitle, driveFileId: live?.id || null,
      ...(lesson ? { replaces: replacesSummary(lesson) } : {}),
      article: !wantsArticle ? 'none' : !swap ? 'create' : swap.plan.mode === 'drive_link' ? 'unchanged' : 'swap', articleId: swap?.article.id || null,
      library: shared ? 'replace' : 'create', sheet: english ? 'fill-if-empty' : 'none', bundle: head ? 'replace' : 'create',
      links: { drive: (lesson ? live?.webViewLink || drive.viewUrl?.(live.id) : ids?.driveVideoUrl) || (live ? drive.viewUrl?.(live.id) || null : null), pylon: (lesson ? lesson.pylonArticleUrl || (swap ? pylon.articleUrl?.(swap.article) : null) : ids?.pylonArticleUrl) || null } };
    const f = { ...base, plan, script, module, title, driveTitle, shared, live, livePermissions, swap, wantsArticle, prepared, head, assets };
    f.reviewManifest = bindReview({ name, revision: p.revision, version: p.version, lang, plan, review: base.review, script, shared, live, livePermissions, swap, wantsArticle, prepared, head },
      { root: REPO_ROOT, assets, renderer: rendererIdentity(REPO_ROOT), rendererFiles: MOTION_RENDER_IDENTITY_FILES, localScript: scriptPath(baseName) });
    if (base.review) for (const c of confirm) c.token = confirmToken(c.code, base.review.sha256, f.reviewManifest.sha256);
    return f;
  }

  // ---------------------------------------------------------------- stages (shared by manual and certified publishing)
  // c: { name, baseName, english, lang, dir, jdir, journal, frozen, review, live, livePermissions, driveTitle, module, title,
  //      swap, template, wantsArticle, shared, script (library script), projectScript, snapshot, stageDir, head, publishId, job }
  const at = (c, key) => { if (c.job) { c.job.stage = STAGES[key]; c.job.stageKey = key; } log(`[motion-publish] ${c.name}: ${key}`); };

  async function stageFiles(c) {
    at(c, 'files');
    c.journal.set('files', { intent: 'additive', done: false });
    const rec = await uploadRecordings(c.projectScript, { jdir: c.jdir, snapshot: c.snapshot, name: c.name });
    const blobs = await pushBlobs({ dir: c.stageDir, name: c.name, store });
    c.journal.merge('files', { done: true, recordings: rec?.files ?? 0, blobs });
  }
  async function stageDrive(c) {
    at(c, 'drive');
    const md5 = c.review.md5;
    c.journal.set('drive', { title: c.driveTitle, module: c.module, newMd5: md5, intent: c.live ? 'replace' : 'create', done: false,
      ...(c.live ? { fileId: c.live.id, created: false, prevRevisionId: c.live.headRevisionId, prevMd5: c.live.md5Checksum, prevPermissions: c.livePermissions } : { created: true }) });
    let up;
    if (c.live) {
      await drive.setKeepForever(c.live.id, c.live.headRevisionId, true);
      if (!(await drive.getRevision(c.live.id, c.live.headRevisionId))?.keepForever) throw new Error('Google Drive did not agree to keep the current video, so it could not be put back later.');
      const nowFile = await drive.getFile(c.live.id);
      if (nowFile.md5Checksum !== c.live.md5Checksum || nowFile.headRevisionId !== c.live.headRevisionId || nowFile.trashed) throw new Error('The video on Google Drive changed after you reviewed the publish.');
      c.journal.merge('drive', { requested: true });
      await drive.uploadContent(c.live.id, c.frozen, 'video/mp4');
      up = { id: c.live.id, url: c.live.webViewLink || drive.viewUrl(c.live.id), replaced: true };
    } else {
      c.journal.merge('drive', { requested: true });
      up = await uploadVideo(c.frozen, c.driveTitle, c.module, { createOnly: true });
      c.journal.merge('drive', { fileId: up.id });
      if (up.replaced) throw new Error('Google Drive replaced a video instead of creating a new one.');
    }
    c.journal.merge('drive', { fileId: up.id, url: up.url });
    const onDrive = await drive.getFile(up.id);
    if (onDrive.md5Checksum !== md5) throw new Error('Google Drive holds different bytes than the video you watched.');
    const newPermissions = await drive.listPermissions(up.id);
    if (c.live && canon(newPermissions) !== canon(c.livePermissions)) throw new Error('The sharing of the video on Google Drive changed while it was being published.');
    c.journal.merge('drive', { done: true, newRevisionId: onDrive.headRevisionId, newPermissions });
    c.up = { ...up, revisionId: onDrive.headRevisionId };
  }
  async function stagePylon(c) {
    if (!c.wantsArticle || c.plan.article === 'none') return;
    at(c, 'pylon');
    if (c.swap?.plan.mode === 'drive_link') { c.journal.set('pylon', { articleId: c.swap.article.id, mode: 'drive_link', url: pylon.articleUrl(c.swap.article), intent: 'none', done: true }); return; }
    if (c.swap) {
      const { article, state } = c.swap;
      const before = articleState(await pylon.getArticle(article.id));
      if (canon(before) !== canon(state)) throw new Error('The Pylon article changed after you reviewed the publish.');
      c.journal.set('pylon', { articleId: article.id, mode: 'video_src', wasPublished: state.published, prevBody: state.body, intent: 'attachment', done: false });
      const att = await pylon.uploadAttachment(c.frozen, c.title);
      if (!att?.url) throw new Error('Pylon did not return a link for the uploaded video.');
      const newBody = finalizeArticleTemplate(c.template, { [VIDEO_TOKEN]: att.url });
      c.journal.merge('pylon', { newBody, url: pylon.articleUrl(article), intent: 'patch' });
      await pylon.updateBody(article.id, { bodyHtml: newBody, publish: state.published });
      const after = articleState(await pylon.getArticle(article.id));
      if (!sameArticle(after.body, newBody) || after.published !== state.published) throw new Error('The Pylon article does not show the new video after the update.');
      c.journal.merge('pylon', { done: true });
      return;
    }
    const template = c.template;
    c.journal.set('pylon', { mode: 'attachments', intent: 'upload-assets', done: false });
    const replacements = {};
    for (const a of template.attachments) {
      const source = a.role === 'video' ? c.frozen : c.snapshot[a.path];
      if (!source || sha256File(source) !== a.sha256) throw new Error('A file the reviewed article uses changed.');
      const attachment = await pylon.uploadAttachment(source, c.title);
      if (!attachment?.url) throw new Error('Pylon did not return a link for an uploaded file.');
      replacements[a.token] = attachment.url;
    }
    const bodyHtml = finalizeArticleTemplate(template, replacements);
    c.journal.merge('pylon', { mode: 'created', intent: 'create', title: template.title, newBody: bodyHtml, collectionId: template.collectionId });
    const article = await pylon.createPrepared({ title: template.title, bodyHtml, collectionId: template.collectionId });
    c.journal.merge('pylon', { articleId: article?.id || null });
    const created = await pylon.getArticle(article.id);
    const st = articleState(created);
    if (st.published || !sameArticle(st.body, bodyHtml)) throw new Error('The new Pylon article is not the draft you reviewed.');
    c.journal.merge('pylon', { url: pylon.articleUrl(article), done: true });
  }
  async function stageLibrary(c) {
    at(c, 'library');
    const y = c.journal.get('pylon') || null, links = { driveVideoId: c.up.id, driveVideoUrl: c.up.url };
    const fresh = await library.get(c.baseName);
    if (canon(fresh?.script || null) !== canon(c.shared?.script || null)) throw new Error('The shared script changed after you reviewed the publish.');
    const local = scriptPath(c.baseName);
    let out;
    if (c.english) {
      const keep = c.shared?.script ? Object.fromEntries(['translations', 'pylonArticleId', 'pylonArticleUrl'].filter((k) => c.shared.script[k] !== undefined).map((k) => [k, c.shared.script[k]])) : {};
      out = { ...c.script, ...keep, ...links, ...(y?.articleId ? { pylonArticleId: y.articleId, pylonArticleUrl: y.url } : {}),
        motionPublish: { publishId: c.publishId, specVersion: c.specVersion, sha256: c.review.sha256, publishedAt: c.publishedAt, by: whoami } };
    } else {
      out = { ...c.shared.script, translations: { ...(c.shared.script.translations || {}), es: { ...(c.shared.script.translations?.es || {}), ...links } } };
    }
    c.journal.set('library', { name: c.baseName, english: c.english, intent: 'put', expected: out, existed: !!c.shared, done: false });
    await library.put(out);
    fs.mkdirSync(path.dirname(local), { recursive: true });
    writeDurable(local, JSON.stringify(out, null, 2));
    c.journal.merge('library', { localWritten: true });
    const back = await library.get(c.baseName);
    // The library may normalise a record, so its read-back is checked on what matters (as drift's publish does).
    if (!libraryHolds(back?.script, out, c.english, c.publishId) || canon(json(local)) !== canon(out)) throw new Error('The shared library or scripts/ does not hold the script that was just saved.');
    c.saved = back.script;
    c.journal.merge('library', { done: true, fingerprint: sharedFingerprint(back.script) });
  }
  function stageBaseline(c, { certified = false } = {}) {
    at(c, 'baseline');
    const saved = c.saved, y = c.journal.get('pylon') || null;
    c.baseline = { schema: 1, engine: 'motion', name: c.name, status: 'live', publishId: c.publishId, publishedAt: c.publishedAt, publishedBy: whoami, language: c.lang, output: c.plan.output,
      spec: { version: c.specVersion, sha256: c.specSha256, schema: 2 },
      review: { sha256: c.reviewSha256, articleSha256: c.articleSha256 || null },
      script: c.english ? { fingerprint: sharedFingerprint(saved), recordingId: saved?.recording?.id || null, steps: saved.steps.length, drawnSteps: saved.steps.filter((st) => st.drawn).map((st) => st.index) } : null,
      assets: c.assets, renderer: { files: MOTION_RENDER_IDENTITY_FILES, sha256: c.renderer },
      mp4: { file: rel(c.frozen), sha256: c.review.sha256, md5: c.review.md5, bytes: c.review.bytes, duration: c.review.duration },
      drive: { fileId: c.up.id, url: c.up.url, md5: c.review.md5, revisionId: c.up.revisionId, created: !c.live },
      pylon: y?.articleId ? { articleId: y.articleId, url: y.url || null, mode: y.mode } : null,
      replaces: c.prevBaseline ? { engine: 'motion', publishId: c.prevBaseline.publishId, sha256: c.prevBaseline.mp4?.sha256 || null, driveMd5: c.live?.md5Checksum || null, driveRevisionId: c.live?.headRevisionId || null }
        : c.live ? { engine: c.shared?.script?.engine === 'motion' ? 'motion' : 'classic', driveMd5: c.live.md5Checksum, driveRevisionId: c.live.headRevisionId, ...(c.plan?.replaces ? { lesson: c.plan.replaces } : {}) } : null,
      ...(certified ? { certified: { jobId: c.jobId || null } } : {}) };
    c.live_record = { schema: 1, name: c.name, jobId: c.publishId, originalSha256: c.review.sha256, driveMd5: c.review.md5, publishedSha256: c.review.sha256, similarity: null, promotedAt: c.publishedAt,
      engine: 'motion', specVersion: c.specVersion, driveFileId: c.up.id };
    c.origin = { schema: 1, sharedFingerprint: c.english ? sharedFingerprint(saved) : (c.prevOrigin?.sharedFingerprint ?? null), recordedAt: c.publishedAt, source: 'published' };
    c.journal.set('baseline', { intent: 'write', done: false });
  }
  async function stageSheet(c) {
    if (!c.english || !sheet) return;
    at(c, 'sheet');
    c.journal.set('sheet', { intent: 'write', url: c.up.url, done: false });
    const r = await sheet.record({ title: c.title, module: c.module, url: c.up.url }, { verify: true, onIntent: (i) => { c.journal.merge('sheet', { cell: i.cell, previous: i.previous ?? '' }); } })
      .catch((e) => ({ status: 'failed', error: String(e?.message || e) }));
    c.journal.merge('sheet', { status: r.status, ...(r.cell ? { cell: r.cell } : {}), ...(r.previous !== undefined ? { previous: r.previous } : {}), error: r.error || null, done: true });
  }
  async function stageBundle(c, { withBaseline }) {
    at(c, 'bundle');
    if (withBaseline) { writeDurableJson(path.join(c.stageDir, 'baseline.json'), c.baseline); writeDurableJson(path.join(c.stageDir, LIVE_RECORD), c.live_record); }
    c.journal.set('bundle', { intent: 'commit', contentSha256: buildManifest(c.stageDir, { name: c.name }).contentSha256, prev: c.head ? { fileId: c.head.fileId, revisionId: c.head.revisionId, contentSha256: c.head.manifest.contentSha256 } : null, done: false });
    const b = await uploadBundle({ dir: c.stageDir, name: c.name, store, by: whoami, force: true, expectedHead: c.head?.manifest.contentSha256 || null, now });
    if (!b.ok) throw new Error(b.error || 'The project could not be saved for the team.');
    c.journal.merge('bundle', { done: true, changed: !b.unchanged, fileId: b.fileId, revisionId: b.revisionId, previousRevisionId: b.previousRevisionId || null });
    c.bundleHead = await store.head(c.name);
  }
  function activateLocal(c) {
    // The accepted baseline changes only now, after every outside destination and the bundle read back.
    writeDurableJson(path.join(c.dir, 'baseline.json'), c.baseline);
    writeDurableJson(path.join(c.dir, LIVE_RECORD), c.live_record);
    writeDurableJson(path.join(c.dir, 'origin.json'), c.origin);
    if (c.bundleHead) markSynced(c.dir, c.bundleHead);
    c.journal.merge('baseline', { written: LOCAL.filter((f) => fs.existsSync(path.join(c.dir, f))) });
    if (readMotionBaseline(REPO_ROOT, c.name)?.publishId !== c.publishId || readMotionLive(REPO_ROOT, c.name)?.jobId !== c.publishId) throw new Error('The drift baseline did not read back.');
    c.journal.merge('baseline', { done: true });
  }

  // Frozen state every publish starts from: MP4 copy, approved inputs, previous local/library/baseline files.
  function freezeCommon(c, { mp4Source, inputs }) {
    at(c, 'freeze');
    fs.mkdirSync(c.jdir, { recursive: true });
    fs.copyFileSync(mp4Source, c.frozen, fs.constants.COPYFILE_EXCL);       // a real copy, never a link
    syncFile(c.frozen);
    if (sha256File(c.frozen) !== c.review.sha256) throw new Error('The rendered video changed while publishing was starting.');
    c.snapshot = inputs();
    const local = scriptPath(c.baseName);
    if (fs.existsSync(local)) writeDurable(path.join(c.jdir, 'prev-local-script.bytes'), fs.readFileSync(local));   // bytes: classic baselines pin them
    if (c.shared) writeDurableJson(path.join(c.jdir, 'prev-library-script.json'), c.shared.script);
    for (const x of LOCAL) if (fs.existsSync(path.join(c.dir, x))) writeDurable(path.join(c.jdir, `prev-${x}`), fs.readFileSync(path.join(c.dir, x)));
    // The bundle stage: the frozen project files only (never the MP4, journals, chat, origin or sync marker).
    const prefix = `out/_motion/${c.name}/`;
    for (const [logical, file] of Object.entries(c.snapshot)) {
      if (!logical.startsWith(prefix)) continue;
      const r = logical.slice(prefix.length);
      if (!/^(spec|script|costs|render|review)\.json$/.test(r) && !/^(assets|history)\//.test(r)) continue;
      const dest = path.join(c.stageDir, r);
      fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(file, dest);
    }
    bundlePaths(c.stageDir);                                               // throws on anything unsafe
    c.journal.merge('frozen', { mp4: rel(c.frozen), inputs: Object.keys(c.snapshot).length, at: now() });
  }

  // ---------------------------------------------------------------- undo: newest first, only what still holds our writes
  async function undo(name, journal, { reason, reservation = null }) {
    const s = journal.state, dir = dirOf(name), jdir = path.dirname(journal.file), steps = {};
    const restored = (note = 'put back and read back') => ({ ok: true, outcome: 'restored', note });
    const unchanged = (note) => ({ ok: true, outcome: 'unchanged', note });
    const conflict = (note) => ({ ok: false, outcome: 'conflict', note });
    const unknown = (note) => ({ ok: false, outcome: 'unknown', note });
    const step = async (key, fn) => {
      if (!s[key]?.intent || s[key].undone) return;
      try { steps[key] = await fn(s[key]); } catch (e) { steps[key] = { ok: false, outcome: 'failed', note: String(e?.message || e) }; }
      if (steps[key].ok) journal.merge(key, { undone: now(), outcome: steps[key].outcome });
    };
    await step('bundle', async (b) => {
      const head = await store.head(name);
      const cur = head?.manifest?.contentSha256 || null, prev = b.prev?.contentSha256 || null;
      if (cur === prev) return unchanged('the earlier project version is current');
      if (cur !== b.contentSha256) return conflict('someone saved another version after this publish, so it was left as it is');
      if (b.done && b.changed === false) return unchanged('the publish did not change it');
      await store.withWriter(() => store.restoreManifest(name, { fileId: head.fileId, revisionId: b.previousRevisionId || b.prev?.revisionId || null }));
      const back = await store.head(name);
      if ((back?.manifest?.contentSha256 || null) !== prev) throw new Error('the earlier project version did not read back');
      return restored();
    });
    await step('sheet', async (sh) => {
      if (!sh.cell) return sh.done ? unchanged('no link was written') : unknown('the sheet may have been written; check the lesson\'s link cell');
      if (sh.status === 'already' || sh.status === 'conflict' || sh.status === 'no-match' || sh.status === 'ambiguous') return unchanged('no link was written');
      const r = await sheet.clear({ cell: sh.cell, url: sh.url, previous: sh.previous || '' });
      if (r.status === 'cleared') return restored();
      if (r.status === 'already') return unchanged('the cell already holds what it had');
      return conflict('the cell holds a different link now, so it was left as it is');
    });
    await step('library', async (l) => {
      const cur = await library.get(l.name), prevLib = json(path.join(jdir, 'prev-library-script.json')), prevLocal = path.join(jdir, 'prev-local-script.bytes'), local = scriptPath(l.name);
      const ours = !!cur && !!l.expected && libraryHolds(cur.script, l.expected, l.english !== false, s.publishId);
      const untouched = prevLib ? !!cur && canon(cur.script) === canon(prevLib) : !cur;
      const localNow = fs.existsSync(local) ? fs.readFileSync(local) : null;
      const localOurs = !!localNow && !!l.expected && canon(json(local)) === canon(l.expected);
      const localPrev = fs.existsSync(prevLocal) ? (localNow ? localNow.equals(fs.readFileSync(prevLocal)) : false) : !localNow;
      if (!ours && !untouched) return conflict('the shared script was changed after this publish, so it was left as it is');
      if (!localOurs && !localPrev) return conflict('scripts/ on this Mac was edited after this publish, so it was left as it is');
      if (untouched && localPrev) return unchanged('it already was the previous script');
      if (ours) { if (prevLib) await library.put(prevLib); else await library.remove(l.name); }
      const back = await library.get(l.name);
      if (canon(back?.script || null) !== canon(prevLib)) throw new Error('the previous shared script did not read back');
      if (fs.existsSync(prevLocal)) writeDurable(local, fs.readFileSync(prevLocal)); else fs.rmSync(local, { force: true });
      if (fs.existsSync(prevLocal) ? !fs.readFileSync(local).equals(fs.readFileSync(prevLocal)) : fs.existsSync(local)) throw new Error('scripts/ did not get its previous bytes back');
      return restored();
    });
    await step('pylon', async (y) => {
      if (y.mode === 'drive_link') return unchanged('the article was not changed');
      if (y.mode === 'video_src') {
        const st = articleState(await pylon.getArticle(y.articleId));
        if (sameArticle(st.body, y.prevBody)) return unchanged('it already had the previous video');
        if (!y.newBody || !sameArticle(st.body, y.newBody)) return y.newBody ? conflict('the article was edited after this publish, so it was left as it is') : unchanged('the article was not changed (an uploaded video file may remain in Pylon)');
        if (st.pendingDraft || st.pendingReview) return conflict('the article has unpublished edits or a review now, so it was left as it is');
        await pylon.updateBody(y.articleId, { bodyHtml: y.prevBody, publish: y.wasPublished });
        const back = articleState(await pylon.getArticle(y.articleId));
        if (!sameArticle(back.body, y.prevBody) || back.published !== y.wasPublished || back.pendingDraft || back.pendingReview) throw new Error('the previous article did not read back');
        return restored('the previous video is back in the article (the uploaded file may remain in Pylon)');
      }
      if (y.mode !== 'created') return unchanged('no article was created (uploaded files may remain in Pylon)');
      if (!y.articleId) return unknown('the article may have been created; look for a new draft named after this video in Pylon');
      const a = await pylon.getArticle(y.articleId);
      if (!a) return unchanged('the draft is already gone');
      const st = articleState(a);
      if (a.is_published || !sameArticle(st.body, y.newBody) || (a.title !== undefined && a.title !== y.title)) return conflict('the new article was edited or published, so it was not deleted');
      await pylon.deleteArticle(y.articleId);
      if (await pylon.getArticle(y.articleId)) throw new Error('the draft article was not deleted');
      return restored('the draft article was deleted (uploaded files may remain in Pylon)');
    });
    await step('drive', async (d) => {
      if (!d.requested) return unchanged('nothing was uploaded');
      if (!d.fileId) return unknown('a new video may have been created on Google Drive; check the module folder before publishing again');
      const cur = await drive.getFile(d.fileId);
      if (d.newPermissions && canon(await drive.listPermissions(d.fileId)) !== canon(d.newPermissions)) return conflict('the sharing of the video changed, so it was left as it is');
      if (d.created) {
        if (cur.trashed) return unchanged('it is already in the trash');
        if (cur.md5Checksum !== d.newMd5) return conflict('it was replaced again after this publish, so it was left as it is');
        await trashFile(d.fileId);
        if (!(await drive.getFile(d.fileId)).trashed) throw new Error('the new video was not moved to the trash');
        return restored('the new video was moved to the Google Drive trash');
      }
      if (cur.md5Checksum === d.prevMd5) return unchanged('it already was the previous video');
      if (cur.md5Checksum !== d.newMd5) return conflict('it was replaced again after this publish, so it was left as it is');
      const tmp = path.join(jdir, `restore-${d.prevRevisionId}.mp4`);
      await drive.downloadRevision(d.fileId, d.prevRevisionId, tmp);
      if (md5File(tmp) !== d.prevMd5) throw new Error('the kept earlier video did not download intact');
      await drive.uploadContent(d.fileId, tmp, 'video/mp4');
      if ((await drive.getFile(d.fileId)).md5Checksum !== d.prevMd5) throw new Error('Google Drive does not hold the previous video after the restore');
      if (canon(await drive.listPermissions(d.fileId)) !== canon(d.prevPermissions)) throw new Error('the sharing of the video did not read back');
      fs.rmSync(tmp, { force: true });
      return restored('the previous video is back, same link');
    });
    await step('project', async (pr) => {
      if (!pr.installed) return unchanged('the project was not changed');
      if (!reviewService || !reservation) return unknown('the project needs the review service to be put back');
      const live = project(name);
      if (!pr.revertOperationId) journal.merge('project', { revertOperationId: uuid() });
      const r = await reviewService.revertPublishedCandidate(name, { revision: live.revision, version: live.version, operationId: journal.get('project').revertOperationId, publishId: s.publishId, reservation });
      return r.reverted ? restored('the project is back to the version before the publish') : unchanged('the project was not changed');
    });
    await step('baseline', async () => {
      if (Object.values(steps).some((r) => !r.ok)) return conflict('not everything outside this Mac could be put back, so the drift baseline was kept as it is');
      const staged = { 'baseline.json': s.baselineSha256, [LIVE_RECORD]: s.liveSha256, 'origin.json': s.originSha256 };
      for (const x of LOCAL) {
        const curFile = path.join(dir, x), prevFile = path.join(jdir, `prev-${x}`);
        if (!fs.existsSync(curFile)) continue;
        const bytes = fs.readFileSync(curFile);
        const isPrev = fs.existsSync(prevFile) && bytes.equals(fs.readFileSync(prevFile));
        const isOurs = x === 'bundle.json' ? true : staged[x] ? sha(bytes) === staged[x] : false;
        if (!isPrev && !isOurs) return conflict(`${x} was changed outside this publish, so the baseline was kept as it is`);
      }
      let changed = false;
      for (const x of LOCAL) {
        const prev = path.join(jdir, `prev-${x}`), cur = path.join(dir, x);
        if (fs.existsSync(prev)) { if (!fs.existsSync(cur) || !fs.readFileSync(cur).equals(fs.readFileSync(prev))) { writeDurable(cur, fs.readFileSync(prev)); changed = true; } }
        else if (fs.existsSync(cur)) { fs.rmSync(cur, { force: true }); changed = true; }
      }
      return changed ? restored('the previous drift baseline is back') : unchanged('the drift baseline was not changed');
    });
    const ok = Object.values(steps).every((r) => r.ok);
    journal.set('rollback', { at: now(), reason, ok, steps });
    log(`[motion-publish] ${name}: undo (${reason}) ${ok ? 'complete' : JSON.stringify(steps)}`);
    return { ok, steps: Object.fromEntries(UNDO_ORDER.filter((k) => steps[k]).map((k) => [k, steps[k]])) };
  }

  // ---------------------------------------------------------------- manual publish
  async function run(name, f, publishId, job) {
    const p = f.p, jdir = path.join(p.dir, 'publish', publishId);
    const journal = openMotionJournal(path.join(jdir, 'journal.json'), { now });
    const c = { name, baseName: f.baseName, english: f.english, lang: f.lang, dir: p.dir, jdir, journal, job, publishId, frozen: path.join(jdir, `${name}.mp4`), stageDir: path.join(jdir, 'bundle-stage'),
      review: f.review, live: f.live, livePermissions: f.livePermissions, driveTitle: f.driveTitle, module: f.module, title: f.title, swap: f.swap, wantsArticle: f.wantsArticle, plan: f.plan,
      template: f.reviewManifest.value.article.template, shared: f.shared, script: f.script, projectScript: p.script, head: f.head, specVersion: p.version, specSha256: sha(p.text),
      assets: f.assets, renderer: f.reviewManifest.value.renderer, reviewSha256: f.reviewManifest.sha256, articleSha256: f.reviewManifest.value.article.sha256,
      prevBaseline: p.baseline, prevOrigin: p.origin, publishedAt: now() };
    try {
      for (const [k, v] of Object.entries({ schema: 1, kind: 'manual', publishId, name, owner: whoami, startedAt: c.publishedAt, request: { revision: p.revision, version: p.version, sha256: f.review.sha256, reviewSha256: f.reviewManifest.sha256 } })) journal.set(k, v);
      freezeCommon(c, { mp4Source: p.mp4, inputs: () => freezeReviewFiles(jdir, f.reviewManifest, REPO_ROOT) });
      await stageFiles(c);
      await stageDrive(c);
      await stagePylon(c);
      await stageLibrary(c);
      stageBaseline(c);
      journal.set('baselineSha256', sha(JSON.stringify(c.baseline, null, 2) + '\n'));
      journal.set('liveSha256', sha(JSON.stringify(c.live_record, null, 2) + '\n'));
      journal.set('originSha256', sha(JSON.stringify(c.origin, null, 2) + '\n'));
      await stageSheet(c);
      await stageBundle(c, { withBaseline: true });
      activateLocal(c);
      const result = { publishId, links: { drive: c.up.url, pylon: journal.get('pylon')?.url || null }, sheet: journal.get('sheet')?.status || null, notes: ['Captures, project files and uploaded article files are additive and stay on Drive/Pylon even after an Undo.'] };
      journal.set('finished', { status: 'published', at: now(), ...result });
      return result;
    } catch (e) {
      const message = String(e?.message || e), applied = UNDO_ORDER.filter((k) => journal.get(k)?.intent);
      const back = applied.length ? await undo(name, journal, { reason: 'automatic: the publish failed' }) : null;
      journal.set('finished', { status: 'failed', at: now(), stage: job.stageKey || null, message, applied, rollback: back });
      job.steps = back?.steps || null;
      throw new Error(`${message} ${!applied.length ? 'Nothing was published.' : back.ok ? 'Everything that had already been changed was put back and read back, so nothing is published. (Uploaded capture and project files stay on Google Drive; they change nothing anyone sees.)' : `Not everything could be put back: ${describe(back.steps)} Use Undo to try again.`}`);
    }
  }

  // The light status also says whether the current render on this Mac is the exact published file (the Editor's Published
  // chip). Hashing reads the MP4 once per size+mtime; a stale render (edited since) is never "current".
  const shaCache = new Map();
  function renderedSha(p) {
    if (!p?.baseline || !p.render || p.render.specVersion !== p.version) return null;
    let st; try { st = fs.statSync(p.mp4); } catch { return null; }
    const key = `${st.size}:${st.mtimeMs}`, hit = shaCache.get(p.mp4);
    if (hit?.key === key) return hit.sha;
    try { const s = sha(fs.readFileSync(p.mp4)); shaCache.set(p.mp4, { key, sha: s }); return s; } catch { return null; }
  }
  // Studio uploads the video and creates or updates the Pylon article as a DRAFT; the article goes live only when someone
  // publishes it in Pylon. The light status says which (one Pylon read per article, cached 60 s; unknown on any error).
  const articleLive = new Map();
  // The article whose state is "live": the one the shared script names NOW (a lesson can be repointed to another
  // article after its publish), else the one the baseline recorded. One library read per video, cached 60 s.
  const sharedArticle = new Map();
  async function currentArticleId(p) {
    const recorded = p?.baseline?.pylon?.articleId || null;
    if (!recorded || !library?.get || p.spec?.language === 'es') return recorded;
    const hit = sharedArticle.get(p.name);
    if (hit && Date.now() - hit.at < 60000) return hit.id;
    let id = recorded;
    try { const cur = (await library.get(p.name))?.script?.pylonArticleId; if (typeof cur === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(cur)) id = cur; } catch { id = recorded; }
    sharedArticle.set(p.name, { at: Date.now(), id });
    return id;
  }
  async function pylonLive(p) {
    const id = await currentArticleId(p);
    if (!id || !pylon?.getArticle) return null;
    const hit = articleLive.get(id);
    if (hit && Date.now() - hit.at < (hit.live === false ? 30000 : 60000)) return hit.live;
    let live = null;
    try { const a = await pylon.getArticle(id); live = a ? articleState(a).published : null; } catch { live = null; }
    articleLive.set(id, { at: Date.now(), live });
    return live;
  }
  async function status(name, { light = false } = {}) {
    const p = project(name);
    if (light) {
      const s = renderedSha(p), pub = published(p, s ? { sha256: s } : null);
      if (pub) pub.article = p.baseline?.pylon?.articleId ? { live: await pylonLive(p) } : null;   // null = video only, no article
      return { ok: true, enabled: true, revision: p?.revision ?? null, job: publicJob(name), published: pub, interrupted: readInterrupted(name) };
    }
    const f = await preflight(name);
    if (f.published) f.published = { ...f.published, article: f.p.baseline?.pylon?.articleId ? { live: await pylonLive(f.p) } : null };
    const manifest = f.reviewManifest;
    return { ok: true, enabled: true, id: name, revision: f.p.revision, version: f.p.version, ready: !f.refusals.length && !!f.review && !!manifest, refusals: f.refusals,
      confirm: f.confirm.map(({ code, message, token }) => ({ code, message, token: token || null })), notices: f.notices, drawn: f.drawn,
      review: f.review, reviewManifest: manifest ? { sha256: manifest.sha256 } : null, plan: f.plan,
      article: manifest ? { mode: manifest.value.article.mode, template: manifest.value.article.template, sha256: manifest.value.article.sha256, preparedAt: f.prepared?.preparedAt || null, model: f.prepared?.modelEvidence || null } : null,
      script: manifest ? { before: f.shared?.script || null, after: f.script } : null,
      published: f.published, interrupted: readInterrupted(name), job: publicJob(name) };
  }

  // Re-shoot over the lesson's own published Motion video (tools/motion-replace.mjs ownMotionLesson; asked by the review
  // when linking and on Save): what only the services can tell. Reads only. -> { ok: true } | { ok: false, code, message }
  async function checkMotionLesson(name, lesson) {
    assertMotionName(name);
    const title = lesson?.title || name, m = lesson?.motion || {};
    const fail = (code, message) => ({ ok: false, code, message: `${message} Nothing was changed.` });
    const unreadable = (what) => (e) => { throw Object.assign(new Error(`${what} could not be read (${String(e?.message || e).slice(0, 160)})`), { unreadable: true }); };
    try {
      const interrupted = readInterrupted(name);
      if (interrupted.length) return fail('recovery_required', `An earlier publish of "${title}" did not finish (${interrupted.map((i) => i.status).join(', ')}). Undo it in the Editor first.`);
      const head = await store.head(name).catch(unreadable('The shared project on Google Drive'));
      if (head && head.manifest?.contentSha256 !== m.bundleSha256) return fail('teammate_edits', `${head.manifest?.savedBy || 'Someone'} saved a different version of "${title}" for the team${head.manifest?.savedAt ? ` (${head.manifest.savedAt})` : ''} that is not the one published from this Mac. Open it from the Library and publish or discard that version first.`);
      let live = null;
      try { live = await drive.getFile(lesson.driveVideoId); } catch (e) { if (!/\b404\b|not found/i.test(String(e?.message || e))) unreadable('The video on Google Drive')(e); }
      if (!live || live.trashed) return fail('lesson_video_missing', `The Google Drive video of the lesson "${title}" is gone${live?.trashed ? ' (in the trash)' : ''}, so it cannot be replaced in place.`);
      if (m.driveMd5 && live.md5Checksum !== m.driveMd5) return fail('drive_changed', `The video on Google Drive is not the one "${title}" last published as Motion: someone replaced it since.`);
      if (lesson.pylonArticleId) {
        const article = await pylon.getArticle(lesson.pylonArticleId).catch(unreadable('The Pylon article'));
        if (!article) return fail('lesson_article_missing', `The Pylon article of the lesson "${title}" is gone, so its video cannot be swapped.`);
      }
      return { ok: true };
    } catch (e) {
      if (e?.unreadable) return { ok: false, code: 'lesson_unreadable', message: `${e.message}. Nothing was changed; try again in a moment.` };
      throw e;
    }
  }

  const stop = (error, extra = {}) => ({ code: 409, body: { ok: false, error: `${error} Nothing was published.`, ...extra } });
  async function publish(name, body = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { code: 400, body: { ok: false, error: 'The request is not a publish request. Nothing was published.' } };
    if ('basedOn' in body || 'force' in body) return stop('That kind of approval is not accepted. Open the Publish sheet and review the current video.');
    if (!Number.isSafeInteger(body.revision) || typeof body.version !== 'string' || !/^[a-f0-9]{64}$/.test(String(body.sha256 || '')) || !/^[a-f0-9]{64}$/.test(String(body.reviewSha256 || ''))) return { code: 400, body: { ok: false, error: 'The request does not say which reviewed video and review it approves. Nothing was published.' } };
    if (jobs.get(name)?.status === 'publishing') return stop('This video is already being published.');
    let reservation;
    try { reservation = studio.reserve(name, 'publish'); } catch (e) { return stop(`This video is busy (${e?.held || e?.message}).`); }
    const lock = driftLock();
    if (!lock) { reservation.release(); return stop('A drift update is being published right now, and only one publish runs at a time. Try again in a few minutes.'); }
    let started = false;
    try {
      const f = await preflight(name, { reservation });
      if (body.revision !== f.p.revision || body.version !== f.p.version) return stop('This video was changed after you opened the Publish sheet. Open it again and watch the current render.', { conflict: true });
      if (f.published?.current) return stop('This exact video is already published.');
      if (f.refusals.length) return stop(f.refusals.map((r) => r.message).join(' '), { refusals: f.refusals });
      if (!f.review || body.sha256 !== f.review.sha256) return stop('The rendered video is not the file you watched: it was rendered again since.', { conflict: true });
      try { checkReview(body.reviewSha256, f.reviewManifest); } catch (e) { return stop(e.message, { conflict: true }); }
      if (body.reviewedOutputs !== true) return stop('Confirm that you watched the video and read the article text, the script and where it goes.');
      const given = new Set(Array.isArray(body.confirm) ? body.confirm : []);
      const missing = f.confirm.filter((c) => !given.has(c.token));
      if (missing.length) return stop(`Publishing needs your agreement first. ${missing.map((c) => c.message).join(' ')}`, { confirm: missing.map(({ code, message, token }) => ({ code, message, token })) });
      const publishId = uuid(), job = { status: 'publishing', stage: 'Starting', stageKey: null, publishId, error: null, steps: null, result: null };
      jobs.set(name, job);
      started = true;
      const done = run(name, f, publishId, job)
        .then((result) => Object.assign(job, { status: 'published', stage: 'Published', result }), (e) => Object.assign(job, { status: 'failed', error: String(e?.message || e) }))
        .finally(() => { lock.release(); reservation.release(); });
      return { code: 200, body: { ok: true, publishId, job: publicJob(name) }, done };
    } finally { if (!started) { lock.release(); reservation.release(); } }
  }

  async function prepare(name, body = {}) {
    const no = (error, code = 409) => ({ code, body: { ok: false, error: `${error} No article text was prepared.` } });
    if (!Number.isSafeInteger(body?.revision) || typeof body?.version !== 'string' || !/^[a-f0-9]{64}$/.test(String(body?.sha256 || ''))) return no('The request does not say which version of the video it is for.', 400);
    if (!draftArticle) return no('Drafting articles is not available on this Mac.');
    let reservation;
    try { reservation = studio.reserve(name, 'publish-prepare'); } catch (e) { return no(`This video is busy (${e?.held || e?.message}).`); }
    try {
      const f = await preflight(name, { reservation });
      if (!f.review || body.sha256 !== f.review.sha256) return no('The rendered video changed. Watch the current render first.');
      if (body.revision !== f.p.revision || body.version !== f.p.version) return no('This video was changed. Open the Publish sheet again.');
      if (!f.wantsArticle || f.swap || !f.plan) return no(f.plan ? 'This video does not get a new article.' : (f.refusals.map((r) => r.message).join(' ') || 'This video is not ready to publish.'));
      const slides = f.p.spec.scenes.filter((s) => s.type === 'step');
      const narrated = slides.map((s, i) => ({ slide: i + 1, text: String(s.narration || s.caption || '').trim() })).filter((s) => s.text);
      if (!narrated.length) return no('The video has no narration to write an article from.');
      let drafted;
      try { drafted = await draftArticle({ title: f.title, slides: narrated, module: f.module, sourceFile: f.script.sourceFiles?.[0] || null }); }
      catch (e) { return no(`Claude could not draft the article (${String(e?.message || e).slice(0, 300)}).`); }
      const evidence = { purpose: 'publish-article', requested: PUBLISH_MODEL, actual: typeof drafted?.model === 'string' ? drafted.model : null, turns: drafted?.turns ?? null, at: now() };
      if (evidence.actual !== PUBLISH_MODEL) return no(`The article draft did not come from ${PUBLISH_MODEL} (${evidence.actual ? `it came from ${String(evidence.actual).slice(0, 60)}` : 'the model that answered is unknown'}), so it was not used.`);
      let template;
      try { template = prepareArticleTemplate({ result: drafted.result, collectionId: collectionFor(f.module), title: f.title, slides, video: f.review, root: REPO_ROOT }); }
      catch (e) { return no(e.message); }
      writeDurableJson(path.join(f.p.dir, 'article-review.json'), { schema: 1, revision: f.p.revision, specVersion: f.p.version, sha256: f.review.sha256, template, modelEvidence: evidence, preparedAt: now(), preparedBy: whoami });
    } finally { reservation.release(); }
    return { code: 200, body: await status(name) };
  }

  async function unpublish(name, body = {}) {
    const p = project(name);
    const no = (code, error, extra = {}) => ({ code, body: { ok: false, error, ...extra } });
    if (!p) return no(404, 'There is no saved Motion video with that name on this Mac.');
    if (jobs.get(name)?.status === 'publishing') return no(409, 'This video is being published right now. Nothing was undone.');
    const interrupted = readInterrupted(name);
    const id = body?.publishId || interrupted[0]?.publishId || p.baseline?.publishId;
    if (!UUID.test(String(id || '')) || !fs.existsSync(journalOf(p.dir, id))) {
      return no(404, p.baseline ? 'This video was published from another Mac, and only that Mac holds the record needed to undo it. Nothing was undone.' : 'This video has not been published from this Mac, so there is nothing to undo.');
    }
    let reservation;
    try { reservation = studio.reserve(name, 'unpublish'); } catch (e) { return no(409, `This video is busy (${e?.held || e?.message}). Nothing was undone.`); }
    const lock = driftLock();
    if (!lock) { reservation.release(); return no(409, 'A drift update is being published right now. Nothing was undone. Try again in a few minutes.'); }
    try {
      let journal;
      try { journal = openMotionJournal(journalOf(p.dir, id), { now }); } catch { return no(409, 'The record of that publish cannot be read, so it needs a manual check. Nothing was undone.'); }
      const fin = journal.get('finished');
      const isLatest = p.baseline?.publishId === id;
      const recoverable = !fin || (fin.status === 'failed' && fin.rollback && !fin.rollback.ok) || ['awaiting_promotion', 'published-but-unpromoted'].includes(fin.status);
      if (fin?.status === 'undone') return no(409, 'That publish was already undone.');
      if (!isLatest && !recoverable) return no(409, 'Only the latest publish can be undone. Nothing was undone.');
      const r = await undo(name, journal, { reason: `manual by ${whoami}`, reservation });
      if (r.ok) {
        journal.set('finished', { status: 'undone', at: now(), rollback: r });
        jobs.delete(name);
        return { code: 200, body: { ok: true, publishId: id, steps: r.steps, message: 'The publish was undone: the previous video, article, script and baseline are back (uploaded capture and project files stay on Google Drive).' } };
      }
      return { code: 409, body: { ok: false, publishId: id, steps: r.steps, error: `Not everything could be put back: ${describe(r.steps)}` } };
    } finally { lock.release(); reservation.release(); }
  }

  // ---------------------------------------------------------------- certified (drift, M7) entry points
  // publishCertified -> awaiting_promotion -> promoteCertified (or undoCertified). The caller holds the M1 reservation for
  // the whole operation and passes it in; the drift executor lease is the caller's own and never comes here. The
  // candidate is publish/<publishId>/candidate/: a project root (spec.json, script.json, render.json, costs.json,
  // review.json, history/, assets/, <name>.motion.mp4, manifest.json for M3) whose spec keeps logical out/_motion/<name>/ paths.
  function candidateInputs(name, cdir) {
    const prefix = `out/_motion/${name}/`, map = {};
    const walk = (r) => {
      for (const e of fs.readdirSync(path.join(cdir, r), { withFileTypes: true })) {
        if (ignoredEntry(e.name)) continue;
        const child = r ? `${r}/${e.name}` : e.name;
        if (e.isSymbolicLink()) throw new Error('The candidate contains a link.');
        if (e.isDirectory()) walk(child); else if (e.isFile()) map[prefix + child] = path.join(cdir, child);
      }
    };
    walk('');
    return map;
  }
  async function publishCertified({ name, jobId = null, publishId, reservation, control = {}, expected = {}, release = null, inputsRoot = null } = {}) {
    assertMotionName(name);
    if (!studio.holds?.(reservation) || reservation.id !== name) throw new Error('A certified publish needs the live reservation for this video. Nothing was published.');
    if (!reviewService) throw new Error('A certified publish needs the review service. Nothing was published.');
    if (!UUID.test(String(publishId || ''))) throw new Error('The publish id is invalid. Nothing was published.');
    const p = project(name), jdir = path.join(p.dir, 'publish', publishId), cdir = path.join(jdir, 'candidate');
    if (!fs.existsSync(path.join(cdir, 'spec.json')) || fs.lstatSync(cdir).isSymbolicLink()) throw new Error('There is no publish candidate for that publish id. Nothing was published.');
    if (readInterrupted(name).some((i) => i.publishId !== publishId)) throw new Error('An earlier publish of this video did not finish. Nothing was published.');
    const cText = fs.readFileSync(path.join(cdir, 'spec.json'), 'utf8'), cSpec = JSON.parse(cText), cScript = json(path.join(cdir, 'script.json'));
    const mp4 = path.join(cdir, `${name}.motion.mp4`);
    if (!fs.existsSync(mp4)) throw new Error('The candidate has no rendered video. Nothing was published.');
    const mp4Sha = sha256File(mp4);
    if (!control.sha256 || control.sha256 !== mp4Sha) throw new Error('The candidate video is not the one that was approved. Nothing was published.');
    if (control.specVersion && control.specVersion !== specVersion(cText)) throw new Error('The candidate spec is not the one that was approved. Nothing was published.');
    if (expected.revision !== undefined && (expected.revision !== p.revision || expected.version !== p.version)) throw new Error('The project changed after the candidate was made. Nothing was published.');
    const built = libraryScriptFor(cSpec, cScript);
    if (!built.ok) throw new Error(`${built.problems.join(' ')} Nothing was published.`);
    // M7 drift: the candidate was rendered from a frozen repo-shaped root (renderer files + shared music); bind those.
    if (inputsRoot !== null && (typeof inputsRoot !== 'string' || !path.isAbsolute(inputsRoot) || !fs.existsSync(inputsRoot))) throw new Error('The certified inputs are missing. Nothing was published.');
    const assets = assetHashes(inputsRoot || REPO_ROOT, cSpec, cScript, cdir);
    const lang = cSpec.language === 'es' ? 'es' : 'en';
    if (lang !== 'en') throw new Error('A certified publish of a Spanish video is not supported. Nothing was published.');
    const shared = await library.get(name);
    const ids = shared?.script || null;
    const live = ids?.driveVideoId ? await drive.getFile(ids.driveVideoId) : null;
    if (!live || live.trashed) throw new Error('A certified publish replaces an existing video, and there is none on Google Drive. Nothing was published.');
    if (expected.driveMd5 && live.md5Checksum !== expected.driveMd5) throw new Error('The video on Google Drive is not the one the drift check started from. Nothing was published.');
    const livePermissions = await drive.listPermissions(live.id);
    let swap = null;
    const wantsArticle = cSpec.output === 'video+article' && !!ids?.pylonArticleId;
    if (wantsArticle) {
      const article = await pylon.getArticle(ids.pylonArticleId), state = article && articleState(article);
      if (!article || state.pendingDraft || state.pendingReview) throw new Error('The Pylon article is missing or has pending edits. Nothing was published.');
      swap = { article, state, plan: planVideoReplacement(state.body, { driveFileId: live.id }) };
    }
    // M7 release binding: refuse if anything changed since certification (Drive revision, shared script, article bytes).
    if (expected.driveRevisionId && live.headRevisionId !== expected.driveRevisionId) throw new Error('The video on Google Drive has a newer revision than the one the update was certified on. Nothing was published.');
    if (expected.sharedFingerprint && sharedFingerprint(shared?.script) !== expected.sharedFingerprint) throw new Error('The shared script changed after the update was certified. Nothing was published.');
    let certifiedTemplate = null;
    if (expected.article !== undefined) {
      let bound = null;
      try { bound = swap ? certifiedArticleBinding(swap.article, live.id, { textChanges: expected.article?.textChanges || [] }) : null; } catch { bound = false; }
      if (bound === false || !!bound !== !!expected.article || (bound && (bound.bodySha256 !== expected.article.baseBodySha256 || bound.published !== expected.article.published || bound.patchSha256 !== expected.article.patchSha256 || String(swap.article.id) !== String(expected.article.articleId)))) throw new Error('The Pylon article is not the one the update was certified for. Nothing was published.');
      // The approved article bytes: the certified body (with any bound narration text changes) and its one video hole.
      if (bound) certifiedTemplate = { ...swapArticleTemplate(swap, mp4Sha), bodyHtml: bound.templateBody };
    }
    if (expected.assets && canon(assets.map((a) => [a.path, a.sha256])) !== canon(expected.assets.map((a) => [a.path, a.sha256]))) throw new Error('The candidate files are not the certified ones. Nothing was published.');
    const head = await store.head(name);
    const bytes = fs.readFileSync(mp4), review = { sha256: mp4Sha, md5: crypto.createHash('md5').update(bytes).digest('hex'), bytes: bytes.length, duration: json(path.join(cdir, 'render.json'))?.duration ?? null };
    const journal = openMotionJournal(path.join(jdir, 'journal.json'), { now });
    const registerOperationId = journal.get('registerOperationId') || journal.set('registerOperationId', uuid());
    for (const [k, v] of Object.entries({ schema: 1, kind: 'certified', publishId, jobId, name, owner: whoami, startedAt: now(), control: { sha256: mp4Sha, specVersion: specVersion(cText) },
      ...(release ? { release } : {}), ...(inputsRoot ? { inputsRoot } : {}) })) if (!journal.get(k)) journal.set(k, v);
    const reg = reviewService.registerPublishedCandidate(name, { revision: p.revision, version: p.version, operationId: registerOperationId, publishId, reservation });
    journal.set('artifactId', reg.artifactId);
    const c = { name, baseName: name, english: true, lang, dir: p.dir, jdir, journal, job: null, publishId, jobId, frozen: path.join(jdir, `${name}.mp4`), stageDir: path.join(jdir, 'bundle-stage'),
      review, live, livePermissions, driveTitle: formatTitle(name), module: (await resolveModule(name, built.script)) || 'Other', title: built.script.title, swap, wantsArticle, plan: { output: wantsArticle ? 'video+article' : 'video', article: swap ? 'swap' : 'none' },
      template: swap ? (certifiedTemplate || swapArticleTemplate(swap, mp4Sha)) : null, shared, script: built.script, projectScript: cScript, head, specVersion: specVersion(cText), specSha256: sha(cText),
      assets, renderer: rendererIdentity(inputsRoot || REPO_ROOT), reviewSha256: null, articleSha256: null, prevBaseline: p.baseline, prevOrigin: p.origin, publishedAt: now() };
    try {
      // The candidate bundle carries M3's prepared edit state (next revision + its history), never the live review.json.
      freezeCommon(c, { mp4Source: mp4, inputs: () => {
        const prefix = `out/_motion/${name}/`, prepared = path.join(jdir, 'prepared'), map = candidateInputs(name, cdir);
        for (const k of Object.keys(map)) if (k === `${prefix}review.json` || k.startsWith(`${prefix}history/`) || k === `${prefix}manifest.json`) delete map[k];
        const meta = json(path.join(prepared, 'review.json'));
        if (!meta || !Array.isArray(meta.history)) throw new Error('The review service did not prepare the candidate\'s edit history.');
        map[`${prefix}review.json`] = path.join(prepared, 'review.json');
        map[`${prefix}spec.json`] = path.join(prepared, 'spec.json');
        map[`${prefix}script.json`] = path.join(prepared, 'script.json');
        for (const key of meta.history) {
          const f = [path.join(prepared, 'history', key), path.join(p.dir, 'history', key)].find((x) => fs.existsSync(x));
          if (!f) throw new Error(`The candidate's edit history ${key} is missing.`);
          map[`${prefix}history/${key}`] = f;
        }
        return map;
      } });
      await stageFiles(c);
      await stageDrive(c);
      await stagePylon(c);
      await stageLibrary(c);
      await stageBundle(c, { withBaseline: false });          // the candidate bundle: no baseline/live records yet
      const result = { publishId, status: 'awaiting_promotion', artifactId: reg.artifactId, links: { drive: c.up.url, pylon: journal.get('pylon')?.url || null },
        driveReadback: { fileId: c.up.id, md5: review.md5, revisionId: c.up.revisionId }, libraryReadback: { fingerprint: sharedFingerprint(c.saved) }, bundleReadback: { contentSha256: c.bundleHead?.manifest.contentSha256 || null } };
      journal.set('certified', { review, up: c.up, saved: c.saved, assets, specVersion: c.specVersion, specSha256: c.specSha256, renderer: c.renderer, module: c.module, title: c.title, publishedAt: c.publishedAt });
      journal.set('finished', { status: 'awaiting_promotion', at: now() });
      return result;
    } catch (e) {
      const applied = UNDO_ORDER.filter((k) => journal.get(k)?.intent);
      const back = applied.length ? await undo(name, journal, { reason: 'automatic: the certified publish failed', reservation }) : null;
      try { reviewService.revertPublishedCandidate(name, { revision: p.revision, version: p.version, operationId: journal.get('revertOperationId') || journal.set('revertOperationId', uuid()), publishId, reservation }); } catch { /* registered only: retired */ }
      journal.set('finished', { status: 'failed', at: now(), message: String(e?.message || e), applied, rollback: back });
      throw new Error(`${String(e?.message || e)} ${back ? (back.ok ? 'Everything that had been changed was put back.' : `Not everything could be put back: ${describe(back.steps)}`) : 'Nothing was published.'}`);
    }
  }
  async function promoteCertified({ name, publishId, artifactId, reservation, expected = {} } = {}) {
    assertMotionName(name);
    if (!studio.holds?.(reservation) || reservation.id !== name) throw new Error('Promotion needs the live reservation for this video. Nothing was changed.');
    const p = project(name), jdir = path.join(p.dir, 'publish', publishId), journal = openMotionJournal(path.join(jdir, 'journal.json'), { now });
    const fin = journal.get('finished'), cert = journal.get('certified');
    if (fin?.status !== 'awaiting_promotion' || !cert || journal.get('artifactId') !== artifactId) throw new Error('That publish is not waiting for promotion. Nothing was changed.');
    const unpromoted = (why) => { journal.set('finished', { status: 'published-but-unpromoted', at: now(), message: why }); return new Error(`${why} The video is published, but the earlier drift baseline stays active until this is resolved.`); };
    try {
      const onDrive = await drive.getFile(cert.up.id);
      if (onDrive.md5Checksum !== cert.review.md5 || (expected.driveMd5 && expected.driveMd5 !== cert.review.md5) || (expected.sha256 && expected.sha256 !== cert.review.sha256)) throw unpromoted('The video on Google Drive is not the certified one.');
      const cdir = path.join(jdir, 'candidate'), prefix = `out/_motion/${name}/`;
      // New candidate assets join the project; a same-named file with other bytes is never overwritten.
      for (const a of cert.assets) {
        if (a.shared) continue;
        const r = a.path.slice(prefix.length), src = path.join(cdir, r), dest = path.join(p.dir, r);
        if (fs.existsSync(dest)) { if (sha256File(dest) !== a.sha256) throw unpromoted(`The project already has a different ${r}, so the candidate was not adopted.`); continue; }
        fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
      }
      const installOperationId = journal.get('installOperationId') || journal.set('installOperationId', uuid());
      journal.set('project', { intent: 'install', installed: false });
      const inst = reviewService.installPublishedCandidate(name, { revision: p.revision, version: p.version, operationId: installOperationId, artifactId, publishId, reservation });
      journal.merge('project', { installed: true, revision: inst.revision, version: inst.version });
      const installed = project(name);
      const c = { name, baseName: name, english: true, lang: 'en', dir: p.dir, jdir, journal, job: null, publishId, frozen: path.join(jdir, `${name}.mp4`), stageDir: path.join(jdir, 'promote-stage'),
        review: cert.review, live: null, up: cert.up, saved: cert.saved, plan: { output: installed.spec.output === 'video+article' ? 'video+article' : 'video' }, specVersion: installed.version, specSha256: sha(installed.text),
        assets: cert.assets, renderer: cert.renderer, reviewSha256: null, articleSha256: null, prevBaseline: p.baseline, prevOrigin: p.origin, publishedAt: cert.publishedAt, jobId: journal.get('jobId'),
        head: await store.head(name) };
      c.live = journal.get('drive')?.prevMd5 ? { md5Checksum: journal.get('drive').prevMd5, headRevisionId: journal.get('drive').prevRevisionId } : null;
      for (const r of bundlePaths(installed.dir)) { if (['baseline.json', LIVE_RECORD].includes(r)) continue; const dest = path.join(c.stageDir, r); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(path.join(installed.dir, r), dest); }
      // M7 drift: the immutable publish snapshot the NEXT drift run resolves (publish/<publishId>/inputs/, repo-shaped).
      if (journal.get('inputsRoot')) writeInputsSnapshot({ name, jdir, installed, assets: cert.assets, inputsRoot: journal.get('inputsRoot'), renderer: cert.renderer });
      stageBaseline(c, { certified: true });
      journal.set('baselineSha256', sha(JSON.stringify(c.baseline, null, 2) + '\n'));
      journal.set('liveSha256', sha(JSON.stringify(c.live_record, null, 2) + '\n'));
      journal.set('originSha256', sha(JSON.stringify(c.origin, null, 2) + '\n'));
      const bundleBefore = journal.get('bundle');
      await stageBundle(c, { withBaseline: true });
      // Undo of the final bundle goes back to what was there before the candidate bundle.
      journal.merge('bundle', { prev: bundleBefore?.prev || null, previousRevisionId: bundleBefore?.previousRevisionId || null });
      activateLocal(c);
      journal.set('finished', { status: 'published', at: now(), promoted: true });
      return { publishId, status: 'promoted', projectRevision: inst.revision, projectVersion: inst.version, baselineSha256: journal.get('baselineSha256') };
    } catch (e) {
      if (journal.get('finished')?.status !== 'published-but-unpromoted') journal.set('finished', { status: 'published-but-unpromoted', at: now(), message: String(e?.message || e) });
      throw e;
    }
  }
  async function undoCertified({ name, publishId, reservation } = {}) {
    assertMotionName(name);
    if (!studio.holds?.(reservation) || reservation.id !== name) throw new Error('Undo needs the live reservation for this video. Nothing was undone.');
    const p = project(name), journal = openMotionJournal(journalOf(p.dir, publishId), { now });
    const r = await undo(name, journal, { reason: 'certified undo', reservation });
    if (r.ok) {
      if (!journal.get('project')?.installed) {
        try { reviewService?.revertPublishedCandidate(name, { revision: p.revision, version: p.version, operationId: journal.get('revertOperationId') || journal.set('revertOperationId', uuid()), publishId, reservation }); } catch { /* nothing registered */ }
      }
      journal.set('finished', { status: 'undone', at: now(), rollback: r });
    }
    return { ok: r.ok, steps: r.steps, ...(r.ok ? { message: 'The certified publish was undone.' } : {}) };
  }

  // ---------------------------------------------------------------- HTTP
  const ROUTE = /^\/motion\/([^/]+)\/(publish|unpublish)(\/(?:video\.mp4|prepare))?\/?$/;
  const owns = (u) => ROUTE.test(u.pathname);
  async function handle(req, res, u) {
    try {
      if (!enabled()) return send(res, 200, { ok: true, enabled: false });
      const m = ROUTE.exec(u.pathname);
      let name = '';
      try { name = m ? decodeURIComponent(m[1]) : ''; } catch { name = ''; }
      if (!m || !/^[A-Za-z0-9][\w.-]*$/.test(name) || name.includes('..') || ['open', 'drafts', 'chat', 'fonts'].includes(name)) return send(res, 404, { ok: false, error: 'not found' });
      if (DRAFT_ID.test(name)) return send(res, 409, { ok: false, error: 'This video is still a draft. Save it first, then publish it. Nothing was published.' });
      if (!project(name)) return send(res, 404, { ok: false, error: 'There is no saved Motion video with that name on this Mac.' });
      const sub = m[3] || '';
      if (req.method === 'GET' && m[2] === 'publish' && sub === '/video.mp4') {
        const want = u.searchParams.get('sha256') || '';
        if (!/^[a-f0-9]{64}$/.test(want)) return send(res, 400, { ok: false, error: 'The video link has no valid SHA-256.' });
        return sendReviewedVideo(req, res, path.join(dirOf(name), `${name}.motion.mp4`), want);
      }
      if (req.method === 'GET' && m[2] === 'publish' && !sub) return send(res, 200, await status(name, { light: u.searchParams.get('light') === '1' }));
      if (req.method !== 'POST' || (m[2] === 'unpublish' && sub) || sub === '/video.mp4') return send(res, 404, { ok: false, error: 'not found' });
      let body;
      try { body = await readBody(req); } catch { return send(res, 400, { ok: false, error: 'The request is not valid JSON. Nothing was changed.' }); }
      const out = m[2] === 'unpublish' ? await unpublish(name, body) : sub === '/prepare' ? await prepare(name, body) : await publish(name, body);
      return send(res, out.code, out.body);
    } catch (e) {
      if (!res.headersSent) send(res, e?.statusCode || 500, { ok: false, error: String(e?.message || e) });
      return true;
    }
  }
  return { handle, owns, preflight, status, prepare, publish, unpublish, checkMotionLesson, publishCertified, promoteCertified, undoCertified, job: publicJob };
}
