// Hadrius Studio Motion review (M3): the one writer of a version 2 project's spec + script + history + ledger.
//
// The bridge builds exactly one motionStudio (tools/motion-studio.mjs) and one review over it:
//   const motionReview = createMotionReview({ studio: motionStudio, REPO_ROOT, ... });
// and mounts motionReview.handle BEFORE motionStudio.handle (handle returns false for anything it does not own, which
// then falls through to M1: images, takes, music, video, preview, render, cancel, drafts, classic videos, v1 edits).
//
// Every change runs under the studio's per-project reservation (studio.reserve), re-reads the project, checks the
// caller's { revision, version } and a UUID operationId, and commits spec.json + script.json + review.json through one
// write-ahead journal (.review-transaction.json), so a crash leaves either the old pair or the new pair, never half.
// review.json is { schema: 1, revision, nextScene, history, operations }: revision rises on every successful change,
// Undo included; nextScene is the high-water slide id and never goes down; history names up to 30 earlier paired
// snapshots in history/<n>.json; operations holds idempotency receipts (a paid or ambiguous one is never evicted).
//
// One edited line is voiced by POST /motion/:id/voice/:sceneId in the project's own voice only (renderer/motion_line.py:
// strict ElevenLabs, original-voice proof from the takes already in the video, a known balance, a cap equal to the exact
// dry-run count, every paid call journaled in <project>/voice-journal.json). Every receipt goes into costs.json with the
// request's operationId; a charge that cannot be confirmed stays 'uncertain' and blocks further paid lines.
// Save renders on this Mac only (a draft is then promoted to out/_motion/<name>/); it never publishes. Dismiss deletes a
// draft folder and nothing else. Drawn slides are labeled "Drawn, not captured" and never gate Save (owner decision).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { stepKey, sourceHash, titleHash } from './translation.mjs';
import { specVersion, validateSpecEdit, narrationEdits, applyTake, carryTakes, minDurFor } from './motion-spec.mjs';
import { recordSpend, DRAFT_ID, draftsDir } from './motion-build.mjs';
import { readReplaces, writeReplaces, removeReplaces, resolveLesson, replacesRecord, replacesSummary, suggestLesson, localMotionCopy, ownMotionLesson, reshootSentence, supersededPath, supersededFolder, SUPERSEDED_FILE } from './motion-replace.mjs';

export const HISTORY_LIMIT = 30;
const OPERATIONS_LIMIT = 300;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SCENE_ID = /^s\d+$/;
const HISTORY_FILE = /^\d+\.json$/;
const PUBLISH_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SAVED_NAME = /^[A-Za-z0-9][\w.-]*$/;
const TAKE_FILE = /^s\d+-el-[0-9a-f]{16,64}\.mp3$/;
const DRAWN_LABEL = 'Drawn, not captured';
const TXN = '.review-transaction.json';
const TXN_FILES = new Set(['spec.json', 'script.json', 'review.json', 'costs.json']);

// ---------- small file helpers ----------
const read = (p, fallback = null) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; } };
export const put = (p, v) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try { fs.writeFileSync(tmp, JSON.stringify(v, null, 1)); fs.renameSync(tmp, p); } finally { fs.rmSync(tmp, { force: true }); }
};
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const hashOf = (v) => crypto.createHash('sha256').update(JSON.stringify(canon(v))).digest('hex');
const sha256File = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const insideDir = (p, base) => { const r = path.relative(base, p); return r !== '' && !r.startsWith('..') && !path.isAbsolute(r); };

export class ReviewError extends Error {
  constructor(status, code, message, extra = {}) { super(message); Object.assign(this, { status, code, extra }); }
}
const fail = (status, code, error, extra = {}) => ({ status, body: { ok: false, code, error, ...extra } });

// ---------- Tasks 1-2: keep the regular script in step with the slides ----------
// Scenes join script steps by motionSceneId (main plan 10.1 item 1), falling back to the capture key (stepKey) for a
// script that has none yet. Noncaptured replay actions travel with the next captured step; trailing ones stay last.
// A Spanish project edits only translations.es (keyed by stepKey, hashed from the unchanged English).
export function syncScript(spec, previous) {
  const script = structuredClone(previous), steps = spec.scenes.filter((s) => s.type === 'step');
  const byScene = new Map(), byKey = new Map();
  let pending = [];
  for (const step of script.steps || []) {
    pending.push(step);
    if (step.motionSceneId || (step.capture !== false && step.media?.pre)) {
      if (step.motionSceneId) byScene.set(step.motionSceneId, pending);
      if (step.motionSource !== 'drawn') byKey.set(stepKey(step), pending);
      pending = [];
    }
  }
  const trailing = pending, out = [], es = spec.language === 'es';
  if (es) { script.translations ??= {}; script.translations.es = { ...(script.translations.es || {}), steps: {} }; }
  const used = new Set();
  for (const scene of steps) {
    const block = byScene.get(scene.id) ?? (scene.stepId ? byKey.get(scene.stepId) : undefined);
    if (!block || used.has(block)) throw new ReviewError(409, 'script_mismatch', `Nothing was saved: slide ${scene.id} has no matching step in the script.`);
    used.add(block);
    const copied = structuredClone(block), step = copied[copied.length - 1];
    step.motionSceneId = scene.id;
    if (scene.source === 'drawn') { step.capture = false; step.motionSource = 'drawn'; delete step.motionCapture; }
    if (es) script.translations.es.steps[stepKey(step)] = { narration: scene.narration || '', caption: scene.caption || '', sourceHash: sourceHash(step) };
    else { step.narration = scene.narration || ''; step.caption = scene.caption || ''; }
    out.push(...copied);
  }
  script.steps = [...out, ...trailing].map((s, index) => ({ ...s, index }));
  const title = spec.scenes.find((s) => s.type === 'title')?.title;
  if (es) { if (title !== undefined) script.translations.es.title = title; script.translations.es.titleSourceHash = titleHash(script.title || script.name); script.translations.es.voice = spec.voice; }
  else { if (title !== undefined) script.title = title; script.voice = spec.voice; }
  script.engine = 'motion'; script.module = spec.module || ''; delete script.fx;
  return script;
}

// The bridge's (and the side panel's) safeName: a title as a file and folder name.
export const safeFolderName = (name) => String(name || 'untitled').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'untitled';

// ---------- Task 3: recoverable paired writes ----------
export function recoverProject(dir) {
  const file = path.join(dir, TXN);
  let txn;
  try { txn = read(file); } catch { throw new ReviewError(409, 'damaged', 'This project cannot be opened: its edit journal is unreadable.'); }
  if (!txn) return false;
  const names = txn && typeof txn.files === 'object' ? Object.keys(txn.files) : [];
  if (!names.length || names.some((n) => !TXN_FILES.has(n)) || !['spec.json', 'script.json', 'review.json'].every((n) => names.includes(n))) {
    throw new ReviewError(409, 'damaged', 'This project cannot be opened: its edit journal is invalid.');
  }
  for (const name of names) put(path.join(dir, name), txn.files[name]);
  fs.rmSync(file);
  return true;
}

export function defaultMeta(spec) {
  const max = Math.max(0, ...spec.scenes.map((s) => (SCENE_ID.test(String(s.id)) ? Number(s.id.slice(1)) : 0)));
  return { schema: 1, revision: 0, nextScene: max + 1, history: [], operations: {} };
}

export function readProject(dir) {
  recoverProject(dir);
  let spec, script, meta, text;
  try {
    text = fs.readFileSync(path.join(dir, 'spec.json'), 'utf8'); spec = JSON.parse(text);
    script = read(path.join(dir, 'script.json'));
  } catch (e) { throw new ReviewError(e.code === 'ENOENT' ? 404 : 409, e.code === 'ENOENT' ? 'not_found' : 'damaged', 'This project cannot be reviewed: its spec or script could not be read.'); }
  if (!spec || !Array.isArray(spec.scenes) || !script || !Array.isArray(script.steps)) throw new ReviewError(409, 'damaged', 'This project cannot be reviewed: its spec or script is missing.');
  try { meta = read(path.join(dir, 'review.json'), null); } catch { throw new ReviewError(409, 'damaged', 'This project cannot be reviewed: its edit history could not be read.'); }
  meta ??= defaultMeta(spec);
  if (meta.schema !== 1 || !Number.isSafeInteger(meta.revision) || meta.revision < 0 || !Number.isSafeInteger(meta.nextScene) || meta.nextScene < 1
    || !Array.isArray(meta.history) || meta.history.some((h) => !HISTORY_FILE.test(String(h))) || !meta.operations || typeof meta.operations !== 'object' || Array.isArray(meta.operations)) {
    throw new ReviewError(409, 'damaged', 'This project cannot be reviewed: its edit history is invalid.');
  }
  return { spec, script, meta, version: specVersion(text), revision: meta.revision };
}

// write is injectable for fault-injection tests; it must be an atomic whole-file write.
export function commitProject(dir, before, spec, script, { history = true, meta = before.meta, costs, write = put } = {}) {
  const m = structuredClone(meta);
  m.revision = before.meta.revision + 1;
  m.nextScene = Math.max(m.nextScene, before.meta.nextScene);   // the high-water id never goes down
  if (history) {
    const key = `${m.revision}.json`;
    write(path.join(dir, 'history', key), { spec: before.spec, script: before.script });
    m.history = [...m.history.filter((h) => h !== key), key].slice(-HISTORY_LIMIT);
  }
  const files = { 'spec.json': spec, 'script.json': script, 'review.json': m };
  if (costs) files['costs.json'] = costs;
  write(path.join(dir, TXN), { files });                 // from here a crash recovers to the new pair
  for (const [name, value] of Object.entries(files)) write(path.join(dir, name), value);
  fs.rmSync(path.join(dir, TXN), { force: true });
  fs.mkdirSync(path.join(dir, 'history'), { recursive: true });
  const retained = new Set(m.history);
  for (const f of fs.readdirSync(path.join(dir, 'history'), { withFileTypes: true })) {
    if (f.isFile() && HISTORY_FILE.test(f.name) && !retained.has(f.name)) fs.rmSync(path.join(dir, 'history', f.name));
  }
  return readProject(dir);
}

// review.json alone (receipts, the advanced allocator): never a revision change.
const writeMeta = (dir, meta) => put(path.join(dir, 'review.json'), meta);
// Every receipt written by a review created with deps.whoami also names who did it (`by`, this Mac's user, the same name
// the publisher records); createMotionReview shadows withReceipt with that stamp. Older receipts have no `by`.
function addReceipt(meta, operationId, receipt) {
  const m = structuredClone(meta);
  m.operations = { ...m.operations, [operationId]: receipt };
  const keys = Object.keys(m.operations);
  if (keys.length > OPERATIONS_LIMIT) {
    const evictable = keys.filter((k) => ['done', 'refused'].includes(m.operations[k]?.status) && k !== operationId);
    for (const k of evictable.slice(0, keys.length - OPERATIONS_LIMIT)) delete m.operations[k];
  }
  return m;
}

// ---------- Task 6: spend before adoption ----------
export function appendOperationSpend(dir, operationId, entries) {
  const costs = read(path.join(dir, 'costs.json'), { version: 1, provider: 'elevenlabs', characters: 0, entries: [] });
  if (costs.entries.some((e) => e.operationId === operationId)) return costs;
  return recordSpend(dir, entries.map((e) => ({ ...e, operationId })));
}

// ---------- Task 8: ids and path rebasing ----------
export function allocateScene(meta) {
  const n = meta.nextScene;
  return { id: `s${String(n).padStart(2, '0')}`, meta: { ...meta, nextScene: n + 1 } };
}
export function rebaseOwned(value, from, to) {
  if (typeof value === 'string') return value === from ? to : value.startsWith(`${from}/`) ? to + value.slice(from.length) : value;
  if (Array.isArray(value)) return value.map((v) => rebaseOwned(v, from, to));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rebaseOwned(v, from, to)]));
  return value;
}
// Only the known path-bearing fields of a spec move with the folder; narration, captions and HTML never do.
export function rebaseSpecPaths(spec, from, to) {
  const out = structuredClone(spec), r = (v) => (typeof v === 'string' ? rebaseOwned(v, from, to) : v);
  for (const s of out.scenes || []) {
    if ('image' in s) s.image = r(s.image);
    if ('audio' in s) s.audio = r(s.audio);
    if (s.drawn && typeof s.drawn === 'object' && 'image' in s.drawn) s.drawn.image = r(s.drawn.image);
  }
  if (out.bumpers) for (const k of ['pre', 'post']) if (Array.isArray(out.bumpers[k])) out.bumpers[k] = out.bumpers[k].map(r);
  if (typeof out.music === 'string') out.music = r(out.music);
  return out;
}
const pathless = (spec) => {
  const s = structuredClone(spec);
  for (const sc of s.scenes || []) { delete sc.image; delete sc.audio; if (sc.drawn) delete sc.drawn.image; }
  delete s.bumpers; delete s.music;
  return s;
};

// PNG width/height from the header only (no decoder); null when it is not a PNG.
export function pngSize(file) {
  try {
    const fd = fs.openSync(file, 'r'), b = Buffer.alloc(24);
    try { fs.readSync(fd, b, 0, 24, 0); } finally { fs.closeSync(fd); }
    if (b.readUInt32BE(0) !== 0x89504e47 || b.toString('ascii', 12, 16) !== 'IHDR') return null;
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  } catch { return null; }
}

// ---------- production adapters (tests inject fakes) ----------
function ffprobe(args) {
  return new Promise((resolve, reject) => execFile('ffprobe', ['-v', 'error', ...args], { timeout: 60000 }, (e, out) => (e ? reject(e) : resolve(String(out)))));
}
export async function probeDuration(file) {
  const d = Number((await ffprobe(['-show_entries', 'format=duration', '-of', 'csv=p=0', file])).trim());
  if (!Number.isFinite(d) || d <= 0) throw new Error('the take has no duration');
  return d;
}
export async function verifyMp4(file) {
  try {
    const j = JSON.parse(await ffprobe(['-show_entries', 'stream=codec_type:format=duration', '-of', 'json', file]));
    const types = new Set((j.streams || []).map((s) => s.codec_type)), d = Number(j.format?.duration);
    if (!types.has('video') || !types.has('audio')) return { ok: false, error: 'the rendered video is missing its picture or its sound' };
    if (!Number.isFinite(d) || d <= 0) return { ok: false, error: 'the rendered video has no length' };
    return { ok: true, duration: d };
  } catch (e) { return { ok: false, error: `the rendered video could not be read (${String(e?.message || e).slice(0, 200)})` }; }
}
export function pythonVoiceLine(root, { timeoutMs = 5 * 60e3 } = {}) {
  return (request) => new Promise((resolve) => {
    const venv = path.join(root, '.venv', 'bin', 'python');
    const py = spawn(fs.existsSync(venv) ? venv : 'python3', ['-m', 'renderer.motion_line'], {
      cwd: root, env: { ...process.env, NARRATION_VOICE: String(request.voice || ''), NARRATION_STRICT: '1' },
    });
    let out = '', err = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; py.kill('SIGTERM'); }, timeoutMs);
    py.stdout.on('data', (d) => { out += d; });
    py.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    py.stdin.on('error', () => {});
    py.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: e.message }); });
    py.on('close', () => {
      clearTimeout(timer);
      if (timedOut) return resolve({ ok: false, timedOut: true, error: 'the voice check did not answer in time' });
      try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch { resolve({ ok: false, error: err.trim().split('\n').pop() || 'the voice check returned nothing' }); }
    });
    py.stdin.end(JSON.stringify(request));
  });
}

const readBody = (req) => new Promise((resolve, reject) => {
  let data = '';
  req.on('data', (c) => { data += c; if (data.length > 4e6) { reject(new Error('too large')); req.destroy(); } });
  req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('invalid JSON')); } });
  req.on('error', reject);
});
const send = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };

// ======================================================================================================================
// The receipt a draft's Save leaves in out/_motion/_receipts/<draftId>.json once the draft was promoted to its saved name
// (the draft folder is gone then). GET /motion/<draftId> answers `redirect` from it; the Record with Claude chat reads the
// same receipt to say what became of its draft. Read only; null when there is none (or it is not a finished save).
export function readSaveReceiptAt(root, draftId) {
  if (!DRAFT_ID.test(String(draftId))) return null;
  try { const r = read(path.join(root, 'out', '_motion', '_receipts', `${draftId}.json`)); return r?.status === 'done' && typeof r.id === 'string' ? r : null; } catch { return null; }
}

// A new take on a slide (one line re-voiced in the review, or a whole-video voicing). A slide that already had a take
// keeps any length the owner added by hand: its length moves by the difference between the takes (applyTake). A slide
// that had NO take gets a length that follows the new take only, as a build gives it (voice delay + take + the 1.9 s
// tail, never under the 1.9 s hold), unless the owner had already made it longer by hand. Without this, a line moved
// onto a slide that already carried that line's length came out at old length + take (12.7 s instead of 6.4 s).
const TAKE_TAIL = 1.9, NO_NARRATION_HOLD = 1.9;
export function applyLineTake(scene, take) {
  const silent = !scene.audio, before = Number(scene.dur);
  applyTake(scene, take);
  if (take && silent) {
    const natural = Math.max(NO_NARRATION_HOLD, (Number(scene.voiceDelay) > 0 ? Number(scene.voiceDelay) : 0) + take.audioDur + TAKE_TAIL);
    scene.dur = Math.round(Math.max(natural, Number.isFinite(before) ? before : 0) * 1000) / 1000;
  }
  // Never shorter than the take (+ tail), whatever length the slide had (applyTake holds the same floor).
  if (take) scene.dur = Math.max(scene.dur, minDurFor(scene));
  return scene;
}

export function createMotionReview(deps) {
  const { studio, REPO_ROOT } = deps;
  if (!studio || !REPO_ROOT) throw new Error('createMotionReview needs the bridge motion studio and REPO_ROOT');
  const enabled = deps.enabled || (() => true);
  const voiceLine = deps.voiceLine || pythonVoiceLine(REPO_ROOT);
  const duration = deps.duration || probeDuration;
  const verifyRender = deps.verifyRender || verifyMp4;
  const imageSize = deps.imageSize || ((f) => pngSize(f));
  const nameExists = deps.nameExists || (() => false);
  // "Replace lesson" (tools/motion-replace.mjs): getLesson(name) -> the lesson's shared (else local) script, lessons() ->
  // [{name,title,engine}] for the suggestion. Without getLesson a draft cannot be linked (the route says so).
  const getLesson = deps.getLesson || null;
  const lessons = deps.lessons || (() => []);
  // Re-shoot over the lesson's OWN published Motion video: checkMotionLesson(name, lesson) -> {ok} | {ok:false, code,
  // message} asks the services (shared project bundle, Drive file + md5, Pylon article; the publisher implements it).
  // Without it a published Motion lesson cannot be linked.
  const checkMotionLesson = deps.checkMotionLesson || null;
  const ownMotion = (name) => ownMotionLesson(REPO_ROOT, name, { whoami: author });
  const safeName = deps.safeName || safeFolderName;
  const now = deps.now || (() => new Date().toISOString());
  const author = typeof deps.whoami === 'function' ? deps.whoami : () => deps.whoami || null;
  const withReceipt = (meta, operationId, rec) => { const by = author(); return addReceipt(meta, operationId, by ? { ...rec, by } : rec); };
  const newId = deps.uuid || (() => crypto.randomUUID());
  const abs = (p) => (path.isAbsolute(p) ? p : path.resolve(REPO_ROOT, p));
  const relRepo = (p) => path.relative(REPO_ROOT, p).split(path.sep).join('/');
  const receiptsDir = path.join(REPO_ROOT, 'out', '_motion', '_receipts');

  const busy = new Map();         // id -> 'voice' | 'save'   (what this service is doing right now)
  // Drawn-screen artifacts (M5 Task 13/§3.4): bridge-issued opaque handles for a drawn PNG + its provenance, bound to one
  // project and one operation id, single use, in memory only (a restart forgets them; nothing is applied from them).
  const drawnArtifacts = new Map();   // artifactId -> { projectId, operationId, png, sha256, target, viewport, html, reason, references, label, at }
  const lastError = new Map();    // id -> sentence
  const saveJobs = new Map();     // id -> { operationId, status, phase, error, target }
  const recovered = new Set();
  let providerLane = Promise.resolve();
  const inProviderLane = (fn) => { const run = providerLane.then(fn, fn); providerLane = run.catch(() => {}); return run; };

  const projectDir = (id) => studio.dirOf(id);
  const isV2 = (spec) => Number(spec?.version) >= 2;

  // ---- restart recovery for one project: journal, interrupted paid lines, interrupted saves ----
  function recoverOnce(id, dir) {
    if (recovered.has(id) || studio.held(id)) return;
    recoverProject(dir);
    let meta;
    try { meta = read(path.join(dir, 'review.json'), null); } catch { return; }
    if (meta?.operations) {
      let changed = false;
      for (const [op, rec] of Object.entries(meta.operations)) {
        if (rec?.status !== 'started') continue;
        changed = true;
        if (rec.kind === 'line') {
          const settled = settleLine(dir, op, rec, null);
          if (settled.spend) appendOperationSpend(dir, op, [settled.spend]);   // idempotent by operationId
          Object.assign(rec, settled.receipt);
        }
        else if (rec.kind === 'save') {
          const promoted = rec.target && finishPromotionIfDone(id, rec.target, op);
          if (!promoted) Object.assign(rec, { status: 'failed', error: 'The save stopped when Studio restarted. Nothing was published; save again.' });
          else return void recovered.add(id);   // the draft is gone: it was promoted
        }
      }
      if (changed) writeMeta(dir, meta);
    }
    recovered.add(id);
  }

  // ---- the full GET shape ----
  function view(id) {
    const base = studio.view(id);
    if (!base) return null;
    const dir = projectDir(id), p = readProject(dir);
    const edits = narrationEdits(p.spec);
    const ops = Object.entries(p.meta.operations);
    const lastSave = ops.filter(([, r]) => r?.kind === 'save').map(([operationId, r]) => ({ operationId, ...r })).sort((a, b) => String(a.at).localeCompare(String(b.at))).pop() || null;
    const job = saveJobs.get(id);
    return {
      ...base, revision: p.revision, version: p.version, spec: p.spec, script: p.script,
      costs: base.costs || { version: 1, provider: 'elevenlabs', characters: 0, entries: [] },
      history: { canUndo: p.meta.history.length > 0, count: p.meta.history.length },
      review: {
        busy: busy.get(id) || null, error: lastError.get(id) || null,
        pending: [...edits.revoice.map((l) => l.id), ...edits.drop],
        uncertain: ops.filter(([, r]) => r?.status === 'uncertain').map(([operationId, r]) => ({ operationId, sceneId: r.sceneId || null, at: r.at || null, error: r.error || null })),
        drawn: p.spec.scenes.filter((s) => s.source === 'drawn').map((s) => ({ sceneId: s.id, label: DRAWN_LABEL, reason: s.drawn?.reason || null })),
      },
      save: job ? { ...job, published: false } : lastSave ? { operationId: lastSave.operationId, status: lastSave.status, phase: null, error: lastSave.error || null, id: lastSave.id || id, published: false } : null,
      replaces: linkedView(readReplaces(dir, p.spec.name)),
    };
  }
  const linkedView = (r) => (r ? { ...replacesSummary(r), module: r.module || '', driveVideoUrl: r.driveVideoUrl || null, pylonArticleUrl: r.pylonArticleUrl || null, linkedAt: r.linkedAt || null, linkedBy: r.linkedBy || null,
    ...(r.engine === 'motion' ? { engine: 'motion', reshoot: { sentence: reshootSentence(r.title || r.name), publishedAt: r.motion?.publishedAt || null, publishedBy: r.motion?.publishedBy || null } } : {}) } : null);
  const ok = (id, extra = {}) => ({ status: 200, body: { ...view(id), ...extra } });

  // ---- the shared guarded-mutation wrapper ----
  function checkTokens(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(400, 'bad_request', 'Nothing was changed: the request is not valid.');
    if (typeof body.operationId !== 'string' || !UUID.test(body.operationId)) return fail(400, 'bad_request', 'Nothing was changed: the request has no valid operation id.');
    if (!Number.isSafeInteger(body.revision) || typeof body.version !== 'string') return fail(400, 'bad_request', 'Nothing was changed: the request does not say which version it edits.');
    return null;
  }
  async function guarded(id, body, kind, bound, fn) {
    const bad = checkTokens(body);
    if (bad) return bad;
    let r;
    try { r = studio.reserve(id, kind); }
    catch (e) { if (e?.code === 'BUSY') return fail(409, 'project_busy', `Nothing was changed: this video is busy (${e.held}). Try again when that finishes.`); throw e; }
    let kept = false;
    try {
      const dir = projectDir(id);
      recoverOnce(id, dir);
      const cur = readProject(dir);
      const operationId = body.operationId.toLowerCase(), hash = hashOf({ kind, ...bound, revision: body.revision, version: body.version });
      const prior = cur.meta.operations[operationId];
      if (prior) {
        if (prior.hash !== hash) return fail(409, 'operation_mismatch', 'Nothing was changed: that operation id was already used for a different request.');
        if (prior.status === 'done') return ok(id, { replayed: true, ...(prior.result || {}) });
        if (prior.status === 'uncertain') return fail(409, 'voice_uncertain', 'This line may already have been charged by ElevenLabs, and that could not be confirmed. It was not voiced again.');
        if (prior.status === 'started') return fail(409, 'operation_running', 'That request is still finishing.');
        return { status: prior.httpStatus || 409, body: { ok: false, code: prior.code || 'failed', error: prior.error || 'That request did not complete.', replayed: true } };
      }
      if (body.revision !== cur.revision || body.version !== cur.version) {
        return fail(409, 'conflict', 'This video was not changed: it was edited somewhere else. Reload it before continuing.', { conflict: true });
      }
      if (studio.rendering(id)) return fail(409, 'project_busy', 'Nothing was changed: this video is rendering.');
      return await fn({ dir, cur, r, operationId, hash, keep: () => { kept = true; } });
    } catch (e) {
      if (e instanceof ReviewError) return fail(e.status, e.code, e.message, e.extra);
      throw e;
    } finally { if (!kept) r.release(); }
  }
  const receipt = (kind, hash, extra = {}) => ({ kind, hash, status: 'done', at: now(), ...extra });

  // The folder name a draft would be saved under after this edit, or null when the name stays as it is.
  function draftName(id, before, after, dir = null) {
    if (!DRAFT_ID.test(id) || (after.language && after.language !== 'en')) return null;
    if (dir && readReplaces(dir, before.name)) return null;          // a draft that replaces a lesson keeps the lesson's name
    const title = (s) => s.scenes.find((x) => x.type === 'title')?.title;
    const t = title(after);
    if (typeof t !== 'string' || !t.trim() || t === title(before)) return null;
    const name = safeName(t.trim());
    return name !== after.name ? name : null;
  }

  // ---- POST /motion/:id/spec : wording, numbers, boxes, remove, reorder ----
  async function editSpec(id, body) {
    return guarded(id, body, 'edit', { spec: body?.spec }, async ({ dir, cur, operationId, hash }) => {
      if (!body.spec || typeof body.spec !== 'object' || !Array.isArray(body.spec.scenes)) return fail(400, 'bad_request', 'Nothing was saved: the edit has no slides.');
      // An unchanged value is not an edit: an old out-of-range length must not block an unrelated change.
      const saved = new Map(cur.spec.scenes.map((s) => [s.id, s]));
      const next = { ...body.spec, scenes: body.spec.scenes.map((s) => {
        if (!s || typeof s !== 'object') return s;
        const was = saved.get(s.id);
        return was ? Object.fromEntries(Object.entries(s).filter(([k, v]) => k === 'id' || !same(v, was[k]))) : s;
      }) };
      const v = validateSpecEdit(cur.spec, next);
      if (!v.ok) return fail(400, 'invalid_edit', `Nothing was saved: ${v.error}.`);
      // Takes follow their lines: an emptied line drops its take, a line moved to another slide takes its take along
      // (motion-spec carryTakes). A length the edit itself set is kept (never under the slide's take).
      carryTakes(cur.spec, v.spec, { explicitDur: new Set(next.scenes.filter((x) => x && typeof x === 'object' && 'dur' in x).map((x) => x.id)) });
      // The highlight (target) and the typing box (typedTarget, where the TYPE chip sits) are checked the same way.
      for (const s of v.spec.scenes) {
        const was = saved.get(s.id);
        if (s.type !== 'step') continue;
        for (const [key, what] of [['target', 'highlight'], ['typedTarget', 'typing box']]) {
          if (!s[key] || same(s[key], was[key])) continue;
          const size = imageSize(abs(s.image));
          if (!size) return fail(400, 'invalid_edit', `Nothing was saved: the screenshot of ${s.id} could not be measured, so its ${what} cannot be checked.`);
          const t = s[key];
          if (t.x < 0 || t.y < 0 || t.x + t.width > size.width || t.y + t.height > size.height) return fail(400, 'invalid_edit', `Nothing was saved: the ${what} of ${s.id} goes outside its screenshot.`);
        }
      }
      // A draft is saved under its title: a changed English title renames the draft's future folder (spec.name), so a
      // name already used on this Mac can be fixed by retitling. A saved project keeps its folder name; a Spanish draft
      // keeps its English base name (the title there is the translation).
      const renamed = draftName(id, cur.spec, v.spec, dir);
      if (renamed) v.spec.name = renamed;
      if (same(v.spec, cur.spec)) return ok(id, { changed: false });
      const script = syncScript(v.spec, cur.script);
      if (renamed) script.name = renamed;
      commitProject(dir, cur, v.spec, script, { meta: withReceipt(cur.meta, operationId, receipt('edit', hash)) });
      lastError.delete(id);
      return ok(id, { changed: true });
    });
  }

  // ---- POST /motion/:id/voice/:sceneId : voice one saved line now ----
  function journalEntries(dir, operationId) {
    try { const j = read(path.join(dir, 'voice-journal.json'), { entries: [] }); return (j.entries || []).filter((e) => e?.buildId === operationId); }
    catch { return null; }
  }
  // What a finished (or interrupted) paid attempt proves. Returns { receipt, spend } where spend is a costs entry or null.
  function settleLine(dir, operationId, rec, result) {
    const entries = journalEntries(dir, operationId);
    const base = { sceneId: rec.sceneId, voice: rec.voice, by: 'line', at: now() };
    if (entries === null) return { receipt: { status: 'uncertain', error: 'The narration spend journal could not be read, so this charge is unknown.' }, spend: null };
    const committed = entries.filter((e) => e.status === 'committed'), open = entries.filter((e) => e.status !== 'committed');
    if (open.length) {
      // A provider receipt written by this attempt (renderer/take_provider.py <scene>.take.json) proves the charge.
      const evidence = path.join(dir, 'assets', 'takes', `${rec.sceneId}.take.json`);
      try {
        const st = fs.statSync(evidence), t = JSON.parse(fs.readFileSync(evidence, 'utf8'));
        if (st.mtimeMs > (rec.takeReceiptMtime || 0) && t.text === rec.text && t.voice === rec.voice && Number.isSafeInteger(t.characters) && open.length === 1 && !committed.length) {
          const doc = read(path.join(dir, 'voice-journal.json'));
          for (const e of doc.entries) if (e.buildId === operationId && e.status !== 'committed') Object.assign(e, { status: 'committed', characters: t.characters, cached: !!t.cached, reconciled: 'take-receipt' });
          put(path.join(dir, 'voice-journal.json'), doc);
          return { receipt: { status: 'failed', characters: t.characters, error: 'Voiced, but could not attach the take.' }, spend: { ...base, model: t.model || null, characters: t.characters, cached: !!t.cached } };
        }
      } catch { /* no proof: uncertain */ }
      return { receipt: { status: 'uncertain', error: 'ElevenLabs may have charged for this line, and that could not be confirmed. It will not be voiced again until that is checked.' }, spend: null };
    }
    if (committed.length) {
      const characters = committed.reduce((n, e) => n + (e.characters || 0), 0);
      return { receipt: { status: result?.attached ? 'done' : 'failed', characters, ...(result?.attached ? {} : { error: 'Voiced, but could not attach the take.' }) },
        spend: { ...base, model: committed[0].model || null, characters, cached: committed.every((e) => e.cached) } };
    }
    return { receipt: { status: 'refused', characters: 0, error: rec.error || 'This line was saved, but it was not voiced. Nothing was charged.' }, spend: null };
  }

  async function voice(id, sceneId, body) {
    return guarded(id, body, 'voice', { sceneId }, async ({ dir, cur, operationId, hash }) => {
      if (!isV2(cur.spec)) return fail(409, 'not_review', 'This video is not edited in the review.');
      const scene = cur.spec.scenes.find((s) => s.id === sceneId);
      if (!scene) return fail(404, 'scene_missing', 'Nothing was voiced: that slide is not in this video.');
      if (scene.type !== 'step') return fail(400, 'bad_request', 'Nothing was voiced: only a slide has narration.');
      const text = (scene.narration || '').trim();
      if (!text) {
        if (!scene.audio) return ok(id, { voiced: false, characters: 0 });
        const spec = structuredClone(cur.spec);
        applyTake(spec.scenes.find((s) => s.id === sceneId), null);
        commitProject(dir, cur, spec, syncScript(spec, cur.script), { history: false, meta: withReceipt(cur.meta, operationId, receipt('line', hash, { sceneId, characters: 0 })) });
        return ok(id, { voiced: false, characters: 0 });
      }
      if (scene.audio && text === (scene.audioText || '').trim()) return ok(id, { voiced: false, characters: 0 });
      if (Object.values(cur.meta.operations).some((r) => r?.status === 'uncertain')) {
        return fail(409, 'voice_uncertain', 'This line was saved, but it was not voiced: an earlier ElevenLabs charge in this video could not be confirmed. Nothing was charged.');
      }
      if (!/^el:[A-Za-z0-9]{20}$/.test(String(cur.spec.voice || ''))) return fail(409, 'voice_refused', 'This line was saved, but it was not voiced: the video has no ElevenLabs voice. Nothing was charged.');
      busy.set(id, 'voice');
      try {
        const out = await inProviderLane(async () => {
          const request = {
            voice: cur.spec.voice, dir: path.join(dir, 'assets'), line: { id: sceneId, text }, operationId, journal: path.join(dir, 'voice-journal.json'),
            reference: cur.spec.scenes.filter((s) => s.audio).map((s) => ({ id: s.id, text: s.audioText || '', audio: s.audio })),
          };
          const dry = await voiceLine({ ...request, dry: true });
          if (!dry?.ok || !Number.isSafeInteger(dry.need) || dry.need < 0) {
            const error = `This line was saved, but it was not voiced: ${dry?.error || 'the voice check failed'}. Nothing was charged.`;
            lastError.set(id, error);
            return fail(409, 'voice_refused', error);
          }
          let takeReceiptMtime = 0;
          try { takeReceiptMtime = fs.statSync(path.join(dir, 'assets', 'takes', `${sceneId}.take.json`)).mtimeMs; } catch { /* none yet */ }
          const started = { kind: 'line', hash, status: 'started', at: now(), sceneId, revision: cur.revision, version: cur.version, text, voice: cur.spec.voice, need: dry.need, takeReceiptMtime };
          writeMeta(dir, withReceipt(cur.meta, operationId, started));     // durable before any paid attempt
          const wet = await voiceLine({ ...request, dry: false, maxCharacters: dry.need });
          const finish = (patch, spend, status, code) => {
            if (spend) appendOperationSpend(dir, operationId, [spend]);
            const now2 = readProject(dir);
            writeMeta(dir, withReceipt(now2.meta, operationId, { ...started, ...patch, ...(code ? { code, httpStatus: status } : {}) }));
            if (patch.error) lastError.set(id, patch.error);
            return fail(status, code, patch.error, { characters: patch.characters || 0 });
          };
          if (!wet?.ok) {
            const s = settleLine(dir, operationId, { ...started, error: `This line was saved, but it was not voiced: ${wet?.error || 'the voice call failed'}. Nothing was charged.` }, null);
            const code = s.receipt.status === 'refused' ? 'voice_refused' : s.receipt.status === 'uncertain' ? 'voice_uncertain' : 'voice_failed';
            return finish(s.receipt, s.spend, code === 'voice_refused' ? 409 : 502, code);
          }
          // Spend first: whatever happens to the take below, a confirmed charge is in costs.json.
          const take = wet.take || {};
          const entries = journalEntries(dir, operationId) || [];
          const paidOk = take.cached ? take.characters === 0 && entries.every((e) => e.status === 'committed')
            : entries.length === 1 && entries[0].status === 'committed' && entries[0].characters === take.characters;
          if (!Number.isSafeInteger(take.characters) || take.characters < 0 || take.id !== sceneId || !paidOk) {
            const s = settleLine(dir, operationId, started, null);
            return finish(s.receipt.status === 'refused' ? { status: 'uncertain', error: 'The voiced line did not match its spend receipt, so its charge is unknown.' } : s.receipt, s.spend, 502, 'voice_uncertain');
          }
          const spend = { by: 'line', at: now(), sceneId, voice: wet.voice, model: wet.model, characters: take.characters, cached: !!take.cached };
          appendOperationSpend(dir, operationId, [spend]);
          let file, audioDur;
          try {
            file = path.resolve(String(take.path || ''));
            const takes = fs.realpathSync(path.join(dir, 'assets', 'takes'));
            if (fs.lstatSync(file).isSymbolicLink() || path.dirname(fs.realpathSync(file)) !== takes || !TAKE_FILE.test(path.basename(file)) || !path.basename(file).startsWith(`${sceneId}-`)) throw new Error('take outside the project');
            audioDur = await duration(file);
            if (!Number.isFinite(audioDur) || audioDur <= 0) throw new Error('no duration');
          } catch {
            return finish({ status: 'failed', characters: take.characters, error: `Voiced, but could not attach the take. ${take.characters} ElevenLabs characters were counted; the line keeps its old audio.` }, null, 502, 'voice_failed');
          }
          const now2 = readProject(dir), spec = structuredClone(now2.spec);
          applyLineTake(spec.scenes.find((s) => s.id === sceneId), { audio: relRepo(file), audioDur });
          const result = { voiced: true, characters: take.characters, cached: !!take.cached };
          commitProject(dir, now2, spec, syncScript(spec, now2.script), { history: false, meta: withReceipt(now2.meta, operationId, { ...started, status: 'done', characters: take.characters, result }) });
          lastError.delete(id);
          return ok(id, result);
        });
        // The answer describes the project after this line: it is no longer being voiced.
        busy.delete(id);
        if (out.body?.review) out.body.review.busy = null;
        return out;
      } finally { busy.delete(id); }
    });
  }

  // ---- POST /motion/:id/slides : add a slide (copy of an existing one) ----
  async function addSlideRoute(id, body) {
    const bound = { source: body?.source, sceneId: body?.sceneId ?? null, afterId: body?.afterId ?? null, artifactId: body?.artifactId ?? null };
    return guarded(id, body, 'slides', bound, async ({ dir, cur, operationId, hash }) => {
      if (!isV2(cur.spec)) return fail(409, 'not_review', 'This video is not edited in the review.');
      if (body.source === 'capture') return fail(409, 'source_unavailable', 'No slide was added: new captures are not available here yet.');
      if (body.source === 'drawn') return addDrawn(id, body, { dir, cur, operationId, hash });
      if (body.source !== 'copy') return fail(400, 'bad_request', 'No slide was added: choose which slide to copy.');
      const scene = cur.spec.scenes.find((s) => s.id === body.sceneId);
      if (!scene) return fail(404, 'scene_missing', 'No slide was added: the slide to copy is not in this video.');
      if (scene.type !== 'step') return fail(400, 'bad_request', 'No slide was added: the title cannot be copied.');
      if (scene.source === 'drawn') return fail(409, 'source_unavailable', 'No slide was added: a drawn slide cannot be copied yet.');
      const afterIdx = cur.spec.scenes.findIndex((s) => s.id === body.afterId);
      if (afterIdx < 0) return fail(400, 'bad_request', 'No slide was added: it has no place to go.');
      const stepIdx = cur.script.steps.findIndex((st) => st.motionSceneId === scene.id);
      const sIdx = stepIdx >= 0 ? stepIdx : cur.script.steps.findIndex((st) => st.capture !== false && st.media?.pre && stepKey(st) === scene.stepId);
      if (sIdx < 0) return fail(409, 'script_mismatch', `No slide was added: slide ${scene.id} has no matching step in the script.`);
      const step = cur.script.steps[sIdx];
      // Every source file must be a real file inside this project.
      const realDir = fs.realpathSync(dir);
      const own = (p) => { try { const a = abs(p), real = fs.realpathSync(a); return !fs.lstatSync(a).isSymbolicLink() && insideDir(real, realDir) && fs.statSync(real).isFile() ? real : null; } catch { return null; } };
      const capture = typeof step.motionCapture === 'string' && /^assets\/captures\/[A-Za-z0-9_-]+\.png$/.test(step.motionCapture) ? own(path.join(dir, step.motionCapture)) : null;
      if (!capture) return fail(409, 'capture_missing', `No slide was added: the original screenshot of ${scene.id} is not in this project, so it cannot be copied.`);
      const image = typeof scene.image === 'string' ? own(scene.image) : null;
      if (!image) return fail(409, 'capture_missing', `No slide was added: the screenshot of ${scene.id} is not in this project.`);
      const audio = scene.audio ? (typeof scene.audio === 'string' ? own(scene.audio) : null) : null;
      if (scene.audio && !audio) return fail(409, 'capture_missing', `No slide was added: the narration take of ${scene.id} is not in this project.`);
      // The id is spent before any file is made: a failed copy never hands it out again.
      const { id: sid, meta: advanced } = allocateScene(cur.meta);
      writeMeta(dir, advanced);
      const key = `step_motion_${sid}.png`;
      const copy = (from, to) => { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL); return to; };
      const newCapture = copy(capture, path.join(dir, 'assets', 'captures', key));
      const newImage = copy(image, path.join(dir, 'assets', 'slides', `${sid}.png`));
      let newAudio = null;
      if (audio) {
        const base = path.basename(scene.audio), stripped = base.startsWith(`${scene.id}-`) ? base.slice(scene.id.length + 1) : base;   // motion_voice.take_name
        newAudio = copy(audio, path.join(dir, 'assets', 'takes', `${sid}-${stripped}`));
      }
      const before = readProject(dir);
      const spec = structuredClone(before.spec), script = structuredClone(before.script);
      const clone = { ...structuredClone(scene), id: sid, image: relRepo(newImage), audio: newAudio ? relRepo(newAudio) : null, stepId: key, sourceStepId: scene.sourceStepId ?? scene.stepId ?? null };
      spec.scenes.splice(spec.scenes.findIndex((s) => s.id === body.afterId) + 1, 0, clone);
      const newStep = structuredClone(step);
      delete newStep.captureId;   // stepKey prefers captureId over media.pre
      newStep.media = { ...(newStep.media || {}), pre: key };
      newStep.motionCapture = path.relative(dir, newCapture).split(path.sep).join('/');
      newStep.motionSceneId = sid;
      script.steps.splice(sIdx + 1, 0, newStep);
      commitProject(dir, before, spec, syncScript(spec, script), { meta: withReceipt(before.meta, operationId, receipt('slides', hash, { result: { sceneId: sid } })) });
      return ok(id, { sceneId: sid });
    });
  }

  // ---- drawn screens: the artifact registry, adding a drawn slide, replacing a drawn slide's drawing ----
  const ARTIFACT_ID = /^a[0-9a-f]{24}$/, PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ARTIFACT_TTL_MS = 30 * 60e3;
  // Register a drawn result (tools/motion-chat-drawn.mjs drawScreen) for ONE project and ONE operation; returns the handle.
  function registerDrawnArtifact(projectId, { operationId, result } = {}) {
    if (typeof operationId !== 'string' || !UUID.test(operationId)) throw new ReviewError(400, 'bad_request', 'The drawn screen has no valid operation id.');
    const r = result || {};
    const bad = (why) => new ReviewError(400, 'invalid_drawn', `The drawn screen cannot be used: ${why}.`);
    if (!Buffer.isBuffer(r.png) || r.png.length < 24 || !r.png.subarray(0, 8).equals(PNG_SIG)) throw bad('it is not a PNG');
    if (!/^[0-9a-f]{64}$/.test(String(r.sha256)) || crypto.createHash('sha256').update(r.png).digest('hex') !== r.sha256) throw bad('its hash does not match');
    const w = r.png.readUInt32BE(16), h = r.png.readUInt32BE(20), t = r.target || {};
    if (w !== r.viewport?.width || h !== r.viewport?.height) throw bad('its size does not match');
    if (Math.abs(w * 9 - h * 16) > 16) throw bad('it is not 16:9');
    if (![t.x, t.y, t.width, t.height].every(Number.isFinite) || t.x < 0 || t.y < 0 || t.width < 4 || t.height < 4 || t.x + t.width > w || t.y + t.height > h) throw bad('its highlight is outside the image');
    if (typeof r.html !== 'string' || !r.html || typeof r.reason !== 'string' || !r.reason || !Array.isArray(r.references)) throw bad('its provenance is missing');
    const nowMs = Date.now();
    for (const [k, v] of drawnArtifacts) if (nowMs - v.at > ARTIFACT_TTL_MS) drawnArtifacts.delete(k);
    while (drawnArtifacts.size >= 20) drawnArtifacts.delete(drawnArtifacts.keys().next().value);
    const artifactId = `a${crypto.randomBytes(12).toString('hex')}`;
    drawnArtifacts.set(artifactId, { projectId, operationId: operationId.toLowerCase(), png: Buffer.from(r.png), sha256: r.sha256, target: { x: Math.round(t.x), y: Math.round(t.y), width: Math.round(t.width), height: Math.round(t.height) },
      viewport: { width: w, height: h }, html: r.html, reason: r.reason.slice(0, 400), references: structuredClone(r.references).slice(0, 40), label: DRAWN_LABEL, at: nowMs });
    return artifactId;
  }
  // The artifact for this project + operation (never another project's, never twice).
  function takeArtifact(id, body) {
    const a = typeof body.artifactId === 'string' && ARTIFACT_ID.test(body.artifactId) ? drawnArtifacts.get(body.artifactId) : null;
    if (!a || a.projectId !== id || a.operationId !== body.operationId.toLowerCase() || Date.now() - a.at > ARTIFACT_TTL_MS) return null;
    return a;
  }
  // The drawing's PNG as a project asset: assets/drawn/<sha256>.png, content-addressed, never overwritten (Undo keeps it).
  function writeDrawnAsset(dir, a) {
    const file = path.join(dir, 'assets', 'drawn', `${a.sha256}.png`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file)) { if (fs.lstatSync(file).isSymbolicLink() || sha256File(file) !== a.sha256) throw new ReviewError(409, 'damaged', 'Nothing was changed: a drawn image of this project does not match its name.'); }
    else fs.writeFileSync(file, a.png, { flag: 'wx' });
    return file;
  }
  const drawnOf = (a, image) => ({ html: a.html, reason: a.reason, references: a.references, label: DRAWN_LABEL, image });
  async function addDrawn(id, body, { dir, cur, operationId, hash }) {
    const a = takeArtifact(id, body);
    if (!a) return fail(409, 'artifact_unknown', 'No slide was added: that drawn screen is not one Studio made for this video and this request.');
    const afterIdx = cur.spec.scenes.findIndex((s) => s.id === body.afterId);
    if (afterIdx < 0) return fail(400, 'bad_request', 'No slide was added: it has no place to go.');
    const { id: sid, meta: advanced } = allocateScene(cur.meta);
    writeMeta(dir, advanced);
    const image = relRepo(writeDrawnAsset(dir, a));
    const before = readProject(dir);
    const spec = structuredClone(before.spec), script = structuredClone(before.script);
    const key = `drawn_${a.sha256.slice(0, 16)}`;
    const scene = { id: sid, type: 'step', action: 'view', image, dur: 3, target: a.target, caption: '', narration: '', audio: null, audioDur: 0, audioText: '', route: '', viewport: a.viewport,
      source: 'drawn', stepId: `step_${key}.png`, overlays: [], drawn: drawnOf(a, image) };
    spec.scenes.splice(afterIdx + 1, 0, scene);
    const afterStep = script.steps.findIndex((st) => st.motionSceneId === body.afterId);
    script.steps.splice(afterStep >= 0 ? afterStep + 1 : script.steps.length, 0, { index: 0, action: 'view', capture: false, drawn: true, drawnReason: a.reason, captureId: key, motionSceneId: sid, motionSource: 'drawn', narration: '', caption: '' });
    commitProject(dir, before, spec, syncScript(spec, script), { meta: withReceipt(before.meta, operationId, receipt('slides', hash, { result: { sceneId: sid } })) });
    drawnArtifacts.delete(body.artifactId);
    return ok(id, { sceneId: sid });
  }
  // Replace a DRAWN slide's drawing (slide-chat redraw): new image, highlight and provenance; narration, timing, order
  // and every other slide unchanged. One transaction, one Undo (which restores the previous drawing's paths).
  async function replaceDrawnRoute(id, body) {
    const bound = { sceneId: body?.sceneId ?? null, artifactId: body?.artifactId ?? null };
    return guarded(id, body, 'redraw', bound, async ({ dir, cur, operationId, hash }) => {
      const a = takeArtifact(id, body);
      if (!a) return fail(409, 'artifact_unknown', 'This slide was not changed: that drawn screen is not one Studio made for this video and this request.');
      const idx = cur.spec.scenes.findIndex((s) => s.id === body.sceneId && s.type === 'step');
      if (idx < 0) return fail(404, 'scene_missing', 'This slide was not changed: it is no longer in this video.');
      if (cur.spec.scenes[idx].source !== 'drawn') return fail(409, 'not_drawn', 'This slide was not changed: it is a real capture, and only drawn slides are redrawn.');
      const image = relRepo(writeDrawnAsset(dir, a));
      const spec = structuredClone(cur.spec);
      const s = spec.scenes[idx];
      Object.assign(s, { image, target: a.target, viewport: a.viewport, drawn: drawnOf(a, image) });
      const script = syncScript(spec, cur.script);
      const st = script.steps.find((x) => x.motionSceneId === s.id);
      if (st) st.drawnReason = a.reason;
      commitProject(dir, cur, spec, script, { meta: withReceipt(cur.meta, operationId, receipt('redraw', hash, { result: { sceneId: s.id } })) });
      drawnArtifacts.delete(body.artifactId);
      lastError.delete(id);
      return ok(id, { sceneId: s.id, redrawn: true });
    });
  }

  // ---- POST /motion/:id/undo ----
  async function undoRoute(id, body) {
    return guarded(id, body, 'undo', {}, async ({ dir, cur, operationId, hash }) => {
      const key = cur.meta.history[cur.meta.history.length - 1];
      if (!key) return fail(409, 'nothing_to_undo', 'There is nothing to undo.');
      if (!HISTORY_FILE.test(key)) throw new ReviewError(409, 'damaged', 'Nothing was undone: the edit history is invalid.');
      let snap;
      try { snap = read(path.join(dir, 'history', key)); } catch { snap = null; }
      if (!snap?.spec?.scenes || !Array.isArray(snap?.script?.steps)) return fail(409, 'damaged', 'Nothing was undone: the earlier version could not be read.');
      const meta = withReceipt({ ...cur.meta, history: cur.meta.history.slice(0, -1) }, operationId, receipt('undo', hash));
      commitProject(dir, cur, snap.spec, snap.script, { history: false, meta });
      lastError.delete(id);
      return ok(id, { undone: true });
    });
  }

  // ---- POST /motion/:id/save : render on this Mac; a draft is then promoted to out/_motion/<name>/ ----
  // A draft linked to the lesson it replaces (replaces.json naming its current name) may take that lesson's name: the
  // classic script and render stay where they are until Publish replaces the lesson. A Motion project of that name never.
  function nameProblem(name, draftDir = null) {
    if (typeof name !== 'string' || !SAVED_NAME.test(name) || name.includes('..') || DRAFT_ID.test(name)) return 'Nothing was saved: the video name cannot be used as a folder name.';
    if (/^(chat|drafts|fonts|open)$/i.test(name)) return `Nothing was saved: ${name} is a name Studio keeps for itself. Give the video another title.`;   // /motion/<name> routes
    const linkedTo = draftDir ? readReplaces(draftDir, name) : null;
    if (linkedTo?.engine === 'motion') return ownMotionProblem(name, linkedTo);
    if (linkedTo) {
      // An older conversion of the lesson's classic render (old screenshots, never published as Motion) is set aside
      // on Save (promote); a real Motion project of that name never is.
      const copy = localMotionCopy(REPO_ROOT, name, { whoami: author });
      return copy && !copy.replaceable ? `Nothing was saved: a Motion video named ${name} already exists on this Mac (${copy.why}). Nothing was overwritten.` : null;
    }
    if (fs.existsSync(path.join(REPO_ROOT, 'out', '_motion', name)) || fs.existsSync(path.join(REPO_ROOT, 'out', name)) || nameExists(name)) {
      return `Nothing was saved: a video named ${name} already exists on this Mac. Nothing was overwritten.`;
    }
    return null;
  }
  // A re-shoot linked to the lesson's own published Motion video: the project of that name must still be THAT published
  // version (same publish), with no unfinished publish and no teammate's unpublished edits. Its absence is fine.
  function ownMotionProblem(name, linked) {
    if (!fs.existsSync(path.join(REPO_ROOT, 'out', '_motion', name))) return null;
    const own = ownMotion(name), title = linked.title || name;
    if (!own) return `Nothing was saved: the Motion video named ${name} on this Mac is no longer the published version this re-shoot was linked to. Nothing was overwritten.`;
    if (!own.ok) return `Nothing was saved: ${own.message.replace(/<title>/g, title).replace(/ Nothing was linked\.$/, '')} Nothing was overwritten.`;
    if (linked.motion?.publishId && own.motion.publishId !== linked.motion.publishId) return `Nothing was saved: "${title}" was published again after this re-shoot was linked to it. Link it again so the newest version is the one kept aside. Nothing was overwritten.`;
    return null;
  }
  function finishPromotionIfDone(draftId, target, operationId) {
    const dest = path.join(REPO_ROOT, 'out', '_motion', target);
    let doneMeta = null;
    try { doneMeta = read(path.join(dest, 'review.json')); } catch { return false; }
    const r = doneMeta?.operations?.[operationId];
    if (r?.kind !== 'save' || r.status !== 'done' || r.fromDraft !== draftId) return false;
    put(path.join(receiptsDir, `${draftId}.json`), { operationId, draftId, id: target, status: 'done', version: specVersion(fs.readFileSync(path.join(dest, 'spec.json'), 'utf8')), at: now(),
      ...(r.replaces ? { replaces: r.replaces } : {}), ...(r.supersedes ? { supersedes: r.supersedes } : {}) });
    removeDraft(draftId);
    return true;
  }
  function removeDraft(draftId) {
    if (!DRAFT_ID.test(draftId)) return;
    const dir = path.join(draftsDir(REPO_ROOT), draftId);
    if (!fs.existsSync(dir) || fs.lstatSync(dir).isSymbolicLink()) return;
    if (path.dirname(fs.realpathSync(dir)) !== fs.realpathSync(draftsDir(REPO_ROOT))) return;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const readSaveReceipt = (draftId) => readSaveReceiptAt(REPO_ROOT, draftId);
  function noSymlinks(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) throw new Error(`the project contains a link (${path.relative(dir, p)})`);
      if (ent.isDirectory()) noSymlinks(p);
    }
  }
  function promote(draftId, name, operationId, rec) {
    const src = projectDir(draftId), motionDir = path.join(REPO_ROOT, 'out', '_motion');
    const staging = path.join(motionDir, `.${name}.${operationId}.saving`), dest = path.join(motionDir, name);
    fs.rmSync(staging, { recursive: true, force: true });
    // A linked draft taking over an older conversion of the lesson (nameProblem allowed it): that copy is moved aside,
    // never deleted, under the lesson's own reservation, and the receipts name where it went.
    let aside = null, hold = null;
    const linked = readReplaces(src, name);
    if (linked && fs.existsSync(dest) && linked.engine === 'motion') {
      // Re-shoot over its own published Motion video: the published project is moved aside (kept, restorable).
      const why = ownMotionProblem(name, linked);
      if (why) throw new Error(why.replace(/^Nothing was saved: /, '').replace(/ Nothing was overwritten\.$/, ''));
      try { hold = studio.reserve(name, 'supersede'); }
      catch (e) { if (e?.code === 'BUSY') throw new Error(`the current Motion video of ${name} is busy (${e.held}); try again when that finishes`); throw e; }
      const own = ownMotion(name).motion, at = now();
      aside = { ...supersededPath(REPO_ROOT, name, at), how: 'published', at, kind: 'published-motion', motion: own };
      rec = { ...rec, supersedes: { name, path: aside.rel, how: 'published', publishId: own.publishId, publishedAt: own.publishedAt, at } };
    } else if (linked && fs.existsSync(dest)) {
      const copy = localMotionCopy(REPO_ROOT, name, { whoami: author });
      if (!copy?.replaceable) throw new Error(`a Motion video named ${name} already exists on this Mac${copy?.why ? ` (${copy.why})` : ''}`);
      try { hold = studio.reserve(name, 'supersede'); }
      catch (e) { if (e?.code === 'BUSY') throw new Error(`the older converted copy of ${name} is busy (${e.held}); try again when that finishes`); throw e; }
      const at = now();
      aside = { ...supersededPath(REPO_ROOT, name, at), how: copy.how, convertedAt: copy.at, at };
      rec = { ...rec, supersedes: { name, path: aside.rel, how: copy.how, convertedAt: copy.at, at } };
    }
    try {
      noSymlinks(src);
      fs.cpSync(src, staging, { recursive: true, errorOnExist: true, force: false });
      const from = relRepo(src), to = relRepo(dest);
      const spec = read(path.join(staging, 'spec.json')), oldVersion = specVersion(fs.readFileSync(path.join(staging, 'spec.json'), 'utf8'));
      const moved = rebaseSpecPaths(spec, from, to);
      if (!same(pathless(moved), pathless(spec))) throw new Error('moving the project would change more than its file paths');
      const text = JSON.stringify(moved, null, 1);
      fs.writeFileSync(path.join(staging, 'spec.json'), text);
      const meta = read(path.join(staging, 'review.json')) || defaultMeta(spec);
      for (const key of meta.history) {
        const f = path.join(staging, 'history', key), snap = read(f);
        if (snap?.spec) put(f, { ...snap, spec: rebaseSpecPaths(snap.spec, from, to) });
      }
      const render = read(path.join(staging, 'render.json'));
      put(path.join(staging, 'render.json'), { ...render, specVersion: specVersion(text), relocatedFromVersion: oldVersion });
      fs.rmSync(path.join(staging, 'preview.html'), { force: true });   // derived, and it names the draft's absolute paths
      // A retitled draft still holds renders under its earlier names; the saved project keeps only its own video.
      for (const f of fs.readdirSync(staging)) if (f.endsWith('.motion.mp4') && f !== `${name}.motion.mp4`) fs.rmSync(path.join(staging, f), { force: true });
      put(path.join(staging, 'review.json'), withReceipt(meta, operationId, { ...rec, status: 'done', id: name, fromDraft: draftId, published: false, at: now() }));
      if (nameProblem(name, src)) throw new Error(`a video named ${name} appeared while saving`);
      if (aside) {
        fs.mkdirSync(path.dirname(aside.abs), { recursive: true });
        fs.renameSync(dest, aside.abs);
        try {
          put(path.join(aside.abs, SUPERSEDED_FILE), aside.kind === 'published-motion'
            ? { schema: 1, name, kind: 'published-motion', how: 'published', publishId: aside.motion.publishId, publishedAt: aside.motion.publishedAt, publishedBy: aside.motion.publishedBy,
              driveFileId: aside.motion.driveFileId, driveMd5: aside.motion.driveMd5, articleId: aside.motion.articleId, supersededAt: aside.at,
              by: author() || null, replacedBy: { draftId, operationId }, lesson: replacesSummary(linked) }
            : { schema: 1, name, kind: 'converted-copy', how: aside.how, convertedAt: aside.convertedAt, supersededAt: aside.at,
              by: author() || null, replacedBy: { draftId, operationId }, lesson: replacesSummary(linked) });
          fs.renameSync(staging, dest);
        } catch (e) {                                                      // put the older copy back exactly where it was
          if (!fs.existsSync(dest)) { fs.rmSync(path.join(aside.abs, SUPERSEDED_FILE), { force: true }); fs.renameSync(aside.abs, dest); }
          throw e;
        }
      } else fs.renameSync(staging, dest);
    } catch (e) { fs.rmSync(staging, { recursive: true, force: true }); throw e; }
    finally { hold?.release(); }
    recovered.delete(name); lastError.delete(name);
    put(path.join(receiptsDir, `${draftId}.json`), { operationId, draftId, id: name, status: 'done', version: specVersion(fs.readFileSync(path.join(dest, 'spec.json'), 'utf8')), at: now(),
      ...(rec.replaces ? { replaces: rec.replaces } : {}), ...(rec.supersedes ? { supersedes: rec.supersedes } : {}) });
    removeDraft(draftId);
    return rec;
  }

  async function saveRoute(id, body) {
    return guarded(id, body, 'save', {}, async ({ dir, cur, operationId, hash, r, keep }) => {
      if (!isV2(cur.spec)) return fail(409, 'not_review', 'This video is not edited in the review.');
      const edits = narrationEdits(cur.spec);
      if (edits.revoice.length || edits.drop.length) return fail(409, 'pending_narration', `Nothing was saved: the narration of ${[...edits.revoice.map((l) => l.id), ...edits.drop].join(', ')} was edited but not voiced yet.`);
      if (Object.values(cur.meta.operations).some((o) => o?.status === 'uncertain')) return fail(409, 'voice_uncertain', 'Nothing was saved: an ElevenLabs charge in this video could not be confirmed.');
      if (!cur.spec.scenes.some((s) => s.type === 'step')) return fail(409, 'invalid_edit', 'Nothing was saved: the video has no slides.');
      if (studio.rendering() || studio.building() || studio.classicRendering()) return fail(409, 'project_busy', 'Nothing was saved: Studio is rendering or building another video. Try again when it finishes.');
      const draft = DRAFT_ID.test(id);
      const name = cur.spec.name;
      if (draft) { const problem = nameProblem(name, dir); if (problem) return fail(409, 'name_taken', problem); }
      else if (name !== id) return fail(409, 'invalid_edit', 'Nothing was saved: the video name does not match its folder.');
      const linked = draft ? readReplaces(dir, name) : null;
      if (linked && studio.held(name)) return fail(409, 'project_busy', `Nothing was saved: the ${linked.engine === 'motion' ? 'current Motion video' : 'older converted copy'} of ${name} on this Mac is busy (${studio.held(name)}). Try again when that finishes.`);
      if (linked?.engine === 'motion' && fs.existsSync(path.join(REPO_ROOT, 'out', '_motion', name))) {
        // The published version is about to go aside: ask the services again (teammate's shared version, Drive, Pylon).
        if (!checkMotionLesson) return fail(409, 'unavailable', 'Nothing was saved: re-shooting a published Motion video is not available on this Mac.');
        let c;
        try { c = await checkMotionLesson(name, linked); } catch (e) { c = { ok: false, code: 'lesson_unreadable', message: `The lesson could not be checked (${String(e?.message || e).slice(0, 160)}). Try again in a moment.` }; }
        if (!c?.ok) return fail(409, c?.code || 'lesson_unreadable', `Nothing was saved: ${String(c?.message || 'the lesson could not be checked.').replace(/ Nothing was (linked|changed)\.$/, '')} Nothing was overwritten.`);
      }
      const rec = { kind: 'save', hash, status: 'started', at: now(), revision: cur.revision, version: cur.version, ...(draft ? { target: name } : {}), ...(linked ? { replaces: replacesSummary(linked) } : {}) };
      writeMeta(dir, withReceipt(cur.meta, operationId, rec));
      keep();
      busy.set(id, 'save');
      const job = { operationId, status: 'rendering', phase: 'Rendering', error: null, id };
      saveJobs.set(id, job);
      (async () => {
        const failSave = (error) => {
          Object.assign(job, { status: 'failed', phase: null, error });
          try { const m = readProject(dir).meta; writeMeta(dir, withReceipt(m, operationId, { ...rec, status: 'failed', error })); } catch { /* the job record still says why */ }
          lastError.set(id, error);
        };
        try {
          const mp4 = path.join(dir, `${name}.motion.mp4`);
          const current = () => { try { return read(path.join(dir, 'render.json'))?.specVersion === cur.version && fs.existsSync(mp4); } catch { return false; } };
          let reuse = current() && (await verifyRender(mp4))?.ok;
          if (!reuse) {
            let out;
            try { out = await studio.renderWith(r); } catch (e) { return failSave(`Nothing was saved: ${e.message}`); }
            if (out?.status !== 'done') return failSave(`Nothing was saved: the render did not finish (${out?.error || out?.status || 'stopped'}). The previous video is unchanged.`);
            if (!current()) return failSave('Nothing was saved: the render does not match the current version of this video.');
            const v = await verifyRender(mp4);
            if (!v?.ok) return failSave(`Nothing was saved: ${v?.error || 'the rendered video could not be checked'}.`);
          }
          if (!draft) {
            Object.assign(job, { status: 'done', phase: 'Saved', id });
            const m = readProject(dir).meta;
            writeMeta(dir, withReceipt(m, operationId, { ...rec, status: 'done', id, published: false }));
            lastError.delete(id);
            return;
          }
          job.phase = 'Saving on this Mac';
          let promoted;
          try { promoted = promote(id, name, operationId, rec); }
          catch (e) { return failSave(`Nothing was saved: ${String(e?.message || e)}. The draft is unchanged.`); }
          Object.assign(job, { status: 'done', phase: 'Saved', id: name, ...(promoted?.supersedes ? { supersedes: promoted.supersedes } : {}) });
          lastError.delete(id);
        } catch (e) { failSave(`Nothing was saved: ${String(e?.message || e)}.`); }
        finally { busy.delete(id); r.release(); }
      })();
      return { status: 202, body: { ok: true, id, operationId, review: { busy: 'save' }, save: { operationId, status: 'rendering', published: false } } };
    });
  }

  // ---- GET/POST /motion/:id/replaces : link a draft to the classic lesson it replaces (tools/motion-replace.mjs) ----
  // GET: { linked, suggestion, canLink }. POST { revision, version, operationId, name: <lesson name> | null }: the owner's
  // explicit "Replace lesson <title>" (or "Don't replace"). Linking reads the lesson's script, records its Drive/Pylon
  // ids in replaces.json and gives the draft the lesson's name (an edit with Undo); unlinking names it after its title again.
  function replacesInfo(id) {
    const dir = projectDir(id), p = readProject(dir);
    const draft = DRAFT_ID.test(id), english = !p.spec.language || p.spec.language === 'en';
    const linked = readReplaces(dir, p.spec.name);
    const title = p.spec.scenes.find((s) => s.type === 'title')?.title || '';
    let suggestion = null;
    if (draft && english && !linked) {
      let list = [];
      try { list = lessons() || []; } catch { list = []; }
      const s = suggestLesson({ title, name: p.spec.name }, list, { motionOk: (n) => !!checkMotionLesson && ownMotion(n)?.ok === true });
      if (s?.engine === 'motion') suggestion = { ...s, reshoot: { sentence: reshootSentence(s.title) } };
      else {
        const copy = s ? localMotionCopy(REPO_ROOT, s.name, { whoami: author }) : null;
        if (s && (!copy || copy.replaceable)) suggestion = copy ? { ...s, supersedes: supersedeView(copy) } : s;
      }
    }
    const linkedOut = linkedView(linked);
    if (linkedOut && draft && linked.engine === 'motion') {
      const why = ownMotionProblem(linked.name, linked);
      linkedOut.supersedes = why ? { replaceable: false, why, sentence: why.replace(/^Nothing was saved: /, 'This draft cannot be saved yet: ') }
        : fs.existsSync(path.join(REPO_ROOT, 'out', '_motion', linked.name)) ? { replaceable: true, how: 'published', sentence: RESHOOT_ASIDE_SENTENCE } : null;
    } else if (linkedOut && draft) {
      const copy = localMotionCopy(REPO_ROOT, linked.name, { whoami: author });
      if (copy) linkedOut.supersedes = copy.replaceable ? supersedeView(copy) : { replaceable: false, why: copy.why, sentence: `A Motion video named ${linked.name} is already on this Mac (${copy.why}), so this draft cannot be saved under the lesson's name.` };
    }
    return { ok: true, id, revision: p.revision, version: p.version, name: p.spec.name, draft, canLink: draft && english && !!getLesson, linked: linkedOut, suggestion,
      ...(draft ? {} : { superseded: supersededView(id, dir, p.meta) }) };
  }
  const SUPERSEDE_SENTENCE = 'An older converted copy of this lesson (old screenshots) will be kept aside and replaced.';
  const RESHOOT_ASIDE_SENTENCE = 'On Save, the current Motion video is moved aside (kept, not deleted) and can be put back until this re-shoot is published.';
  const supersedeView = (copy) => ({ replaceable: true, how: copy.how, convertedAt: copy.at, sentence: SUPERSEDE_SENTENCE });
  // The older copy a saved project's Save set aside (its newest save receipt with `supersedes`), and whether it can go back.
  function lastSuperseded(meta) {
    return Object.entries(meta?.operations || {}).filter(([, r]) => r?.kind === 'save' && r.status === 'done' && r.supersedes?.path)
      .sort((a, b) => String(a[1].at).localeCompare(String(b[1].at))).map(([operationId, r]) => ({ operationId, ...r.supersedes })).pop() || null;
  }
  function restoreProblem(id, dir, s) {
    if (!s) return 'This video did not set an older copy aside.';
    if (!supersededFolder(REPO_ROOT, s.path, id)) return `The older copy is no longer in ${s.path}, so it cannot be put back.`;
    if (['baseline.json', 'bundle.json', 'drive-live.json', 'publish'].some((f) => fs.existsSync(path.join(dir, f)))) return 'This video was published (or a publish was started), so the older copy stays aside. It is kept in ' + s.path + '.';
    return null;
  }
  function supersededView(id, dir, meta) {
    const s = lastSuperseded(meta);
    if (!s) return null;
    const why = restoreProblem(id, dir, s);
    const published = s.how === 'published';
    return { path: s.path, how: s.how || null, convertedAt: s.convertedAt || null, at: s.at || null, canRestore: !why, why: why || null,
      ...(published ? { publishId: s.publishId || null, publishedAt: s.publishedAt || null } : {}),
      sentence: published ? 'The previously published Motion video of this lesson was kept aside when this re-shoot was saved.' : 'An older converted copy of this lesson (old screenshots) was kept aside when this video was saved.' };
  }
  // ---- POST /motion/:name/superseded/restore : Undo the take-over (puts the older converted copy back) ----
  // { revision, version, operationId } of the saved project. Only before it is published. Nothing is deleted: this
  // project moves to out/_motion/_superseded/<name>-<time>-replacement/ and the older copy returns byte for byte.
  async function restoreRoute(id, body) {
    return guarded(id, body, 'restore-superseded', {}, async ({ dir, cur, operationId, hash }) => {
      if (DRAFT_ID.test(id)) return fail(409, 'not_saved', 'Only a saved video can put back an older copy. Nothing was changed.');
      if (busy.get(id) || studio.rendering(id) || saveJobs.get(id)?.status === 'rendering') return fail(409, 'project_busy', 'Nothing was changed: this video is busy.');
      const s = lastSuperseded(cur.meta), why = restoreProblem(id, dir, s);
      if (why) return fail(409, s ? 'cannot_restore' : 'nothing_superseded', `${why} Nothing was changed.`);
      const old = supersededFolder(REPO_ROOT, s.path, id), at = now();
      const mine = supersededPath(REPO_ROOT, id, at, '-replacement');
      writeMeta(dir, withReceipt(cur.meta, operationId, receipt('restore-superseded', hash, { restored: s.path, setAside: mine.rel })));
      fs.renameSync(dir, mine.abs);
      try {
        fs.renameSync(old.abs, dir);
      } catch (e) { if (!fs.existsSync(dir)) fs.renameSync(mine.abs, dir); throw e; }
      fs.rmSync(path.join(dir, SUPERSEDED_FILE), { force: true });           // the older copy is back exactly as it was
      try { put(path.join(mine.abs, SUPERSEDED_FILE), { schema: 1, name: id, kind: 'replacement', supersededAt: at, by: author() || null, restored: s.path, saveOperationId: s.operationId }); }
      catch { /* the folder is kept either way; the receipt in its review.json says what happened */ }
      recovered.delete(id); lastError.delete(id); saveJobs.delete(id);
      return { status: 200, body: { ok: true, id, restored: true, restoredFrom: s.path, setAside: mine.rel } };
    });
  }
  async function replacesRoute(id, body) {
    const want = body?.name;
    if (want !== null && typeof want !== 'string') return fail(400, 'bad_request', 'Nothing was changed: say which lesson this draft replaces (or none).');
    return guarded(id, body, 'replaces', { name: want }, async ({ dir, cur, operationId, hash }) => {
      if (!DRAFT_ID.test(id)) return fail(409, 'not_draft', 'Only a new draft can be linked to the lesson it replaces. Nothing was changed.');
      if (cur.spec.language && cur.spec.language !== 'en') return fail(409, 'not_english', 'Only an English draft can replace a lesson. Nothing was changed.');
      if (!getLesson) return fail(409, 'unavailable', 'Linking a draft to a lesson is not available on this Mac. Nothing was changed.');
      const linked = readReplaces(dir, cur.spec.name);
      const commitName = (name, extra) => {
        const spec = { ...cur.spec, name }, script = { ...cur.script, name };
        commitProject(dir, cur, spec, script, { meta: withReceipt(cur.meta, operationId, receipt('replaces', hash, extra)) });
      };
      if (want === null) {
        if (!linked) return ok(id, { changed: false });
        removeReplaces(dir);
        const t = cur.spec.scenes.find((s) => s.type === 'title')?.title;
        const name = typeof t === 'string' && t.trim() ? safeName(t.trim()) : cur.spec.name;
        if (name === cur.spec.name) writeMeta(dir, withReceipt(cur.meta, operationId, receipt('replaces', hash, { replaces: null })));
        else commitName(name, { replaces: null });
        lastError.delete(id);
        return ok(id, { changed: true });
      }
      const r = await resolveLesson(want, { getScript: getLesson, ownMotion: checkMotionLesson ? () => ownMotion(want) : null });
      if (!r.ok) return fail(409, r.code, r.message);
      if (r.lesson.engine === 'motion') {
        // Re-shoot over its own published Motion video: the services must agree too (no teammate's newer shared
        // version, the Drive file is there and unchanged since that publish, the Pylon article is there).
        let c;
        try { c = await checkMotionLesson(want, r.lesson); } catch (e) { c = { ok: false, code: 'lesson_unreadable', message: `The lesson could not be checked (${String(e?.message || e).slice(0, 160)}). Nothing was linked; try again in a moment.` }; }
        if (!c?.ok) return fail(409, c?.code || 'lesson_unreadable', /Nothing was linked/.test(String(c?.message)) ? c.message : `${String(c?.message || 'The lesson could not be checked.').replace(/ Nothing was changed\.$/, '')} Nothing was linked.`);
      } else {
        // An older conversion of the classic render (never published as Motion) may be taken over: Save sets it aside.
        const copy = localMotionCopy(REPO_ROOT, want, { whoami: author });
        if (copy && !copy.replaceable) return fail(409, 'lesson_is_motion', `A Motion version of "${r.lesson.title}" is already on this Mac (${copy.why}). Open it in the Editor instead. Nothing was linked.`);
      }
      const record = replacesRecord(r.lesson, { at: now(), by: author() });
      writeReplaces(dir, record, put);                                     // inert until the draft carries the lesson's name
      if (cur.spec.name === want) writeMeta(dir, withReceipt(cur.meta, operationId, receipt('replaces', hash, { replaces: replacesSummary(record) })));
      else commitName(want, { replaces: replacesSummary(record) });
      lastError.delete(id);
      return ok(id, { changed: true });
    });
  }

  // ---- DELETE /motion/:id : dismiss a draft ----
  async function dismiss(id, body) {
    if (!DRAFT_ID.test(id)) {
      return studio.lookup(id)?.cur ? fail(409, 'saved_project', 'A saved video cannot be dismissed. Nothing was deleted.') : fail(404, 'not_found', 'There is no draft with that id on this Mac.');
    }
    if (studio.building(id)) return fail(409, 'project_busy', 'This draft is still being built. Nothing was deleted.');
    return guarded(id, body, 'dismiss', {}, async ({ dir }) => {
      if (studio.lookup(id)?.video?.kind !== 'draft') return fail(409, 'saved_project', 'Only a draft can be dismissed. Nothing was deleted.');
      if (busy.get(id) || studio.rendering(id) || studio.building(id)) return fail(409, 'project_busy', 'This draft is busy. Nothing was deleted.');
      const parent = fs.realpathSync(draftsDir(REPO_ROOT));
      if (fs.lstatSync(dir).isSymbolicLink() || path.dirname(fs.realpathSync(dir)) !== parent || path.basename(dir) !== id) return fail(409, 'damaged', 'This draft is not where Studio keeps drafts. Nothing was deleted.');
      fs.rmSync(dir, { recursive: true });
      lastError.delete(id); recovered.delete(id);
      return { status: 200, body: { ok: true, dismissed: true, id } };
    });
  }

  // ---- the HTTP surface (returns false for anything M1 serves) ----
  async function handle(req, res, u) {
    if (!enabled()) return false;
    const parts = u.pathname.replace(/\/+$/, '').split('/').slice(2).map((p) => { try { return decodeURIComponent(p); } catch { return '\u0000'; } });
    const [id, action = '', arg = '', extra] = parts;
    if (!id || id === 'drafts' || id === 'fonts' || extra !== undefined) return false;
    const m = req.method, route = m === 'GET' && !action ? 'get' : m === 'DELETE' && !action ? 'dismiss'
      : m === 'POST' && action === 'spec' && !arg ? 'spec' : m === 'POST' && action === 'voice' && arg ? 'voice'
        : m === 'POST' && action === 'slides' && !arg ? 'slides' : m === 'POST' && action === 'undo' && !arg ? 'undo'
          : m === 'POST' && action === 'save' && !arg ? 'save' : m === 'GET' && action === 'replaces' && !arg ? 'replacesInfo'
            : m === 'POST' && action === 'replaces' && !arg ? 'replaces' : m === 'POST' && action === 'superseded' && arg === 'restore' ? 'restore' : null;
    if (!route) return false;
    try {
      let body = {};
      if (route !== 'get' && route !== 'replacesInfo') {
        try { body = await readBody(req); } catch { send(res, 400, { ok: false, code: 'bad_request', error: 'Nothing was changed: the request is not valid JSON.' }); return true; }
      }
      let found;
      const look = () => { try { return { found: studio.lookup(id) }; } catch (e) { send(res, e?.statusCode || 409, { ok: false, code: 'damaged', error: String(e?.message || e) }); return null; } };
      let l = look();
      if (!l) return true;
      found = l.found;
      if (found?.cur && isV2(found.cur.spec) && !studio.held(id)) {
        recoverOnce(id, projectDir(id));                               // may finish an interrupted promotion
        l = look(); if (!l) return true; found = l.found;
      }
      if (!found?.cur) {
        const promoted = readSaveReceipt(id);
        if (promoted && (route === 'get' || route === 'save')) {
          if (route === 'save' && body.operationId && String(body.operationId).toLowerCase() !== promoted.operationId) { send(res, 409, { ok: false, code: 'saved_project', error: 'This draft was already saved as another video.' }); return true; }
          send(res, 200, { ok: true, id, redirect: promoted.id, operationId: promoted.operationId, save: { operationId: promoted.operationId, status: 'done', id: promoted.id, published: false } });
          return true;
        }
        if (route === 'dismiss' && DRAFT_ID.test(id) && !studio.building(id)) { send(res, 404, { ok: false, code: 'not_found', error: 'There is no draft with that id on this Mac.' }); return true; }
        return false;                                                   // building drafts, classic videos, unknown ids: M1
      }
      if (route === 'dismiss' && !DRAFT_ID.test(id)) { send(res, 409, { ok: false, code: 'saved_project', error: 'A saved video cannot be dismissed. Nothing was deleted.' }); return true; }
      if (!isV2(found.cur.spec)) return false;                           // a version 1 project keeps M1's own routes
      if (route === 'get') { send(res, 200, view(id)); return true; }
      if (route === 'replacesInfo') { send(res, 200, replacesInfo(id)); return true; }
      if (route === 'save') {
        const job = saveJobs.get(id);
        if (job && job.operationId === String(body.operationId || '').toLowerCase() && !['done', 'failed'].includes(job.status)) {
          send(res, 202, { ok: true, id, operationId: job.operationId, review: { busy: 'save' }, save: { ...job, published: false } }); return true;
        }
      }
      const out = route === 'spec' ? await editSpec(id, body) : route === 'voice' ? await voice(id, arg, body) : route === 'slides' ? await addSlideRoute(id, body)
        : route === 'undo' ? await undoRoute(id, body) : route === 'save' ? await saveRoute(id, body) : route === 'replaces' ? await replacesRoute(id, body)
          : route === 'restore' ? await restoreRoute(id, body) : await dismiss(id, body);
      send(res, out.status, out.body);
      return true;
    } catch (e) {
      if (!res.headersSent) send(res, e?.status || e?.statusCode || 500, { ok: false, code: e?.code && typeof e.code === 'string' ? e.code : 'error', error: String(e?.message || e) });
      return true;
    }
  }

  // ---- internal API for M4/M5/M6/M7 ----
  const unwrap = (out) => { if (out.status >= 300) throw new ReviewError(out.status, out.body.code, out.body.error, out.body); return out.body; };
  function snapshot(id) {
    const dir = projectDir(id);
    if (!studio.held(id)) recoverOnce(id, dir);
    const p = readProject(dir), v = studio.view(id);
    return { spec: p.spec, script: p.script, version: p.version, revision: p.revision, dir, costs: v?.costs || null, render: v?.render || null };
  }
  // apply({ spec, script }) -> { spec, script }: the new pair (script is re-synced from spec when apply returns none).
  async function mutate(id, { revision, version, operationId, kind = 'edit', signal } = {}, apply) {
    return unwrap(await guarded(id, { revision, version, operationId }, `mutate:${kind}`, { kind }, async ({ dir, cur, operationId: op, hash }) => {
      if (signal?.aborted) return fail(409, 'cancelled', 'Nothing was changed: the change was cancelled.');
      const next = await apply({ spec: structuredClone(cur.spec), script: structuredClone(cur.script) });
      if (!next?.spec) return fail(400, 'invalid_edit', 'Nothing was changed: the change produced no spec.');
      const ids = next.spec.scenes.map((s) => s.id);
      if (new Set(ids).size !== ids.length) return fail(400, 'invalid_edit', 'Nothing was changed: a slide appears twice.');
      const script = next.script || syncScript(next.spec, cur.script);
      commitProject(dir, cur, next.spec, script, { meta: withReceipt(cur.meta, op, receipt(`mutate:${kind}`, hash)) });
      return ok(id);
    }));
  }
  // The spec just before revision `revision` was committed and the spec AT that revision, from the review history only
  // (read-only: no recovery, no write), or null when either side is no longer kept (trimmed, stepped back by Undo, or a
  // later commit that kept no snapshot). The slide chat uses it to undo one older change on its own.
  function revisionPair(id, revision) {
    if (!Number.isSafeInteger(revision) || revision < 1) return null;
    try {
      const dir = projectDir(id);
      if (fs.existsSync(path.join(dir, TXN))) return null;
      const meta = read(path.join(dir, 'review.json'), null);
      if (!meta || !Array.isArray(meta.history) || !meta.history.includes(`${revision}.json`)) return null;
      const before = read(path.join(dir, 'history', `${revision}.json`), null)?.spec;
      const after = meta.history.includes(`${revision + 1}.json`) ? read(path.join(dir, 'history', `${revision + 1}.json`), null)?.spec
        : meta.revision === revision ? read(path.join(dir, 'spec.json'), null) : null;
      return Array.isArray(before?.scenes) && Array.isArray(after?.scenes) ? { before, after } : null;
    } catch { return null; }
  }
  const addSlide = async (id, body) => unwrap(await addSlideRoute(id, body));
  const replaceDrawn = async (id, body) => unwrap(await replaceDrawnRoute(id, body));
  const undo = async (id, body) => unwrap(await undoRoute(id, body));

  // ---- M6 certified publication: register / install / revert a candidate under the caller's held reservation ----
  function heldBy(id, reservation) {
    if (!studio.holds(reservation) || reservation.id !== id) throw new ReviewError(409, 'no_reservation', 'This change needs the live reservation for the video. Nothing was changed.');
  }
  function publishPaths(id, publishId) {
    if (typeof publishId !== 'string' || !PUBLISH_ID.test(publishId)) throw new ReviewError(400, 'bad_request', 'The publish id is invalid.');
    const dir = projectDir(id), root = path.join(dir, 'publish', publishId);
    return { dir, root, candidate: path.join(root, 'candidate'), prepared: path.join(root, 'prepared'), artifact: path.join(root, 'artifact.json') };
  }
  function checkLive(cur, revision, version) {
    if (cur.revision !== revision || cur.version !== version) throw new ReviewError(409, 'conflict', 'The video changed after this publish was prepared. Nothing was changed.', { conflict: true });
  }
  function mappingProblem(spec, script) {
    const steps = spec.scenes.filter((s) => s.type === 'step').map((s) => s.id), ids = new Set(steps);
    const mapped = script.steps.filter((s) => s.motionSceneId).map((s) => s.motionSceneId);
    if (new Set(mapped).size !== mapped.length) return 'a slide is mapped to two script steps';
    if (mapped.some((m) => !ids.has(m))) return 'a script step names a slide that is not in the video';
    if (steps.some((s) => !mapped.includes(s))) return 'a slide has no script step';
    return null;
  }
  function registerPublishedCandidate(id, { revision, version, operationId, publishId, reservation } = {}) {
    heldBy(id, reservation);
    if (typeof operationId !== 'string' || !UUID.test(operationId)) throw new ReviewError(400, 'bad_request', 'The operation id is invalid.');
    const P = publishPaths(id, publishId);
    const cur = readProject(P.dir);
    const existing = read(P.artifact, null);
    if (existing) {
      if (existing.registeredBy === operationId) return { artifactId: existing.artifactId, revision: existing.liveRevision + 1 };
      throw new ReviewError(409, 'operation_mismatch', 'This publish candidate was already registered.');
    }
    checkLive(cur, revision, version);
    const realRoot = fs.realpathSync(P.dir);
    if (!fs.existsSync(P.candidate) || fs.lstatSync(P.candidate).isSymbolicLink() || !insideDir(fs.realpathSync(P.candidate), realRoot)) throw new ReviewError(404, 'not_found', 'There is no publish candidate for that publish id.');
    const manifest = read(path.join(P.candidate, 'manifest.json'), null);
    if (manifest?.publishId !== publishId || !manifest.files) throw new ReviewError(409, 'damaged', 'The publish candidate has no valid manifest.');
    for (const f of ['spec.json', 'script.json']) {
      const p = path.join(P.candidate, f);
      if (!fs.existsSync(p) || fs.lstatSync(p).isSymbolicLink() || sha256File(p) !== manifest.files[f]) throw new ReviewError(409, 'damaged', `The publish candidate's ${f} does not match its manifest.`);
    }
    const spec = read(path.join(P.candidate, 'spec.json')), script = read(path.join(P.candidate, 'script.json'));
    const problem = mappingProblem(spec, script);
    if (problem) throw new ReviewError(409, 'mapping', `The publish candidate cannot be used: ${problem}.`);
    // The prepared bundle: next revision, a paired snapshot of the live project, no baseline/live records.
    fs.rmSync(P.prepared, { recursive: true, force: true });
    const key = `${cur.revision + 1}.json`;
    const meta = { ...structuredClone(cur.meta), revision: cur.revision + 1, nextScene: Math.max(cur.meta.nextScene, defaultMeta(spec).nextScene), history: [...cur.meta.history.filter((h) => h !== key), key].slice(-HISTORY_LIMIT) };
    put(path.join(P.prepared, 'spec.json'), spec); put(path.join(P.prepared, 'script.json'), script);
    put(path.join(P.prepared, 'review.json'), meta);
    put(path.join(P.prepared, 'history', key), { spec: cur.spec, script: cur.script });
    const hashes = Object.fromEntries(['spec.json', 'script.json', 'review.json', `history/${key}`].map((f) => [f, sha256File(path.join(P.prepared, f))]));
    const artifactId = newId();
    put(P.artifact, { artifactId, publishId, registeredBy: operationId, status: 'registered', liveRevision: cur.revision, liveVersion: cur.version, historyKey: key, hashes, at: now() });
    return { artifactId, revision: cur.revision + 1 };
  }
  function installPublishedCandidate(id, { revision, version, operationId, artifactId, publishId, reservation } = {}) {
    heldBy(id, reservation);
    const P = publishPaths(id, publishId), art = read(P.artifact, null);
    if (!art || art.artifactId !== artifactId) throw new ReviewError(409, 'artifact', 'That publish artifact is not registered for this video.');
    if (art.status === 'installed' && art.installedBy === operationId) return { revision: art.installedRevision, version: art.installedVersion };
    if (art.status !== 'registered') throw new ReviewError(409, 'artifact', 'That publish artifact was already used.');
    const cur = readProject(P.dir);
    checkLive(cur, revision, version);
    if (cur.revision !== art.liveRevision || cur.version !== art.liveVersion) throw new ReviewError(409, 'conflict', 'The video changed after this publish was prepared. Nothing was changed.', { conflict: true });
    for (const [f, h] of Object.entries(art.hashes)) if (sha256File(path.join(P.prepared, f)) !== h) throw new ReviewError(409, 'damaged', 'The prepared publish bundle changed after it was registered. Nothing was changed.');
    const spec = read(path.join(P.prepared, 'spec.json')), script = read(path.join(P.prepared, 'script.json')), meta = read(path.join(P.prepared, 'review.json'));
    put(path.join(P.dir, 'history', art.historyKey), read(path.join(P.prepared, 'history', art.historyKey)));
    // The prepared revision is already live+1: commit without another history entry and without advancing it twice.
    const installed = commitProject(P.dir, { ...cur, meta: { ...cur.meta, revision: meta.revision - 1 } }, spec, script, { history: false, meta: { ...meta, operations: cur.meta.operations } });
    put(P.artifact, { ...art, status: 'installed', installedBy: operationId, installedRevision: installed.revision, installedVersion: installed.version, at: now() });
    return { revision: installed.revision, version: installed.version };
  }
  function revertPublishedCandidate(id, { revision, version, operationId, publishId, reservation } = {}) {
    heldBy(id, reservation);
    const P = publishPaths(id, publishId), art = read(P.artifact, null);
    if (!art) throw new ReviewError(404, 'artifact', 'There is no publish artifact for that publish id.');
    const cur = readProject(P.dir);
    if (art.status === 'registered' || art.status === 'retired') {
      if (art.status === 'registered') put(P.artifact, { ...art, status: 'retired', retiredBy: operationId, at: now() });
      return { revision: cur.revision, version: cur.version, reverted: false };
    }
    if (art.status === 'reverted' && art.revertedBy === operationId) return { revision: art.revertedRevision, version: art.revertedVersion, reverted: true };
    if (art.status !== 'installed') throw new ReviewError(409, 'artifact', 'That publish artifact cannot be reverted.');
    checkLive(cur, revision, version);
    if (cur.revision !== art.installedRevision || cur.version !== art.installedVersion) throw new ReviewError(409, 'conflict', 'The video changed after it was published, so the publish cannot be undone here.', { conflict: true });
    const snap = read(path.join(P.dir, 'history', art.historyKey), null);
    if (!snap?.spec || !snap?.script) throw new ReviewError(409, 'damaged', 'The version before the publish could not be read. Nothing was changed.');
    const meta = { ...cur.meta, history: cur.meta.history.filter((h) => h !== art.historyKey) };
    const out = commitProject(P.dir, cur, snap.spec, snap.script, { history: false, meta });
    put(P.artifact, { ...art, status: 'reverted', revertedBy: operationId, revertedRevision: out.revision, revertedVersion: out.version, at: now() });
    return { revision: out.revision, version: out.version, reverted: true };
  }

  // ---- M4 whole-video voicing: writes under the caller's held reservation (tools/motion-open.mjs) ----
  // noteHeld: one operation receipt in review.json (no revision change): 'started' before any paid call, then
  // 'failed' or 'uncertain'. An uncertain receipt shows in GET review.uncertain and blocks paid lines and Save.
  function noteHeld(id, { reservation, operationId, record } = {}) {
    heldBy(id, reservation);
    if (typeof operationId !== 'string' || !UUID.test(operationId)) throw new ReviewError(400, 'bad_request', 'The operation id is invalid.');
    if (!record || typeof record !== 'object' || typeof record.kind !== 'string') throw new ReviewError(400, 'bad_request', 'The operation record is invalid.');
    const dir = projectDir(id), cur = readProject(dir), op = operationId.toLowerCase();
    if (cur.meta.operations[op]?.status === 'done') throw new ReviewError(409, 'operation_mismatch', 'That operation already finished.');
    writeMeta(dir, withReceipt(cur.meta, op, record));
    return { revision: cur.revision, version: cur.version };
  }
  // commitHeld: the paired spec+script(+history) commit for a writer that already holds the project's reservation. apply
  // is synchronous. boundary: the commit is a history boundary (Undo cannot step back across it; the caller keeps its own
  // backup), which is how a whole-video voice change is recorded (9.3: the voice changes only through that route).
  function commitHeld(id, { reservation, revision, version, operationId, kind = 'edit', boundary = false, result = null } = {}, apply) {
    heldBy(id, reservation);
    if (typeof operationId !== 'string' || !UUID.test(operationId)) throw new ReviewError(400, 'bad_request', 'The operation id is invalid.');
    const dir = projectDir(id), cur = readProject(dir), op = operationId.toLowerCase();
    const prior = cur.meta.operations[op];
    if (prior?.status === 'done' && prior.kind === kind) return { revision: cur.revision, version: cur.version, replayed: true };
    if (prior && !(prior.status === 'started' && prior.kind === kind)) throw new ReviewError(409, 'operation_mismatch', 'That operation id was already used for a different request.');
    checkLive(cur, revision, version);
    if (!isV2(cur.spec)) throw new ReviewError(409, 'not_review', 'This video is not edited in the review.');
    const next = apply({ spec: structuredClone(cur.spec), script: structuredClone(cur.script) });
    if (!next?.spec || !Array.isArray(next.spec.scenes)) throw new ReviewError(400, 'invalid_edit', 'Nothing was changed: the change produced no spec.');
    const ids = next.spec.scenes.map((s) => s.id);
    if (new Set(ids).size !== ids.length) throw new ReviewError(400, 'invalid_edit', 'Nothing was changed: a slide appears twice.');
    const script = next.script || syncScript(next.spec, cur.script);
    const base = boundary ? { ...cur.meta, history: [] } : cur.meta;
    const meta = withReceipt(base, op, { ...(prior || {}), kind, status: 'done', at: now(), ...(result ? { result } : {}) });
    const out = commitProject(dir, cur, next.spec, script, { history: !boundary, meta });
    lastError.delete(id);
    return { revision: out.revision, version: out.version };
  }

  return { handle, snapshot, mutate, revisionPair, addSlide, replaceDrawn, registerDrawnArtifact, undo, registerPublishedCandidate, installPublishedCandidate, revertPublishedCandidate, view, noteHeld, commitHeld };
}
