// Hadrius Studio Motion: bridge endpoints under /motion, and the per-project gate every Motion writer shares.
// Owns out/_motion/<name>/spec.json, serves the live preview, and runs tools/motion-render.mjs.
// Requests carry wording, numbers and boxes; every file this module reads or serves comes from the saved spec.
//
// The gate (main plan §10.1 item 3): reserve(id, kind) hands out an unforgeable in-process reservation, one per
// project at a time; persistSpec writes only under the live reservation for that project. For a version 2 project
// the review service (M3) is the only writer, so this module's spec-edit route refuses it, and a render never
// voices an edited line of it (the review voices lines; the render waits for a stable revision).
//
// M2 adds drafts: POST /motion/drafts builds a project straight from a recording (tools/motion-build.mjs) into
// out/_motion/_drafts/<draftId>/. One job at a time per bridge: a draft build, a Motion render and a classic render
// (classicRenderRunning) exclude each other.
//
// Instance shape (M2 plan 3.8, reconciled with main plan 10.1 item 3, which wins): the instance returns
// { handle, reserve, held, persistSpec, read, readSpec, writeSpec, dirOf, lookup, rendering, building, busy, cancel, store }, plus for M3
// holds(reservation), renderWith(reservation) (a render under the caller's own reservation), view(id) and classicRendering().
// 3.8 asks for `writeSpec(id, spec)` and `store.write = writeSpec`; here there is no unguarded writer. writeSpec(id, spec,
// reservation) and store.write(id, spec, reservation) write only under the caller's live reservation for that same id
// (from reserve(id, kind)), exactly like persistSpec; without one they throw and write nothing.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { buildSpecForVideo, adoptAssets, validateSpecEdit, specVersion, narrationEdits } from './motion-spec.mjs';
import { buildPageSpec, playerHtml } from './motion-page.mjs';
import { buildDraft, newDraftId, DRAFT_ID, draftsDir, recoverStaging, validateBuildRequest } from './motion-build.mjs';

const FONT = /^Satoshi-(Regular|Medium|Bold)\.otf$/;
const SAFE_NAME = /^[\w.-]+$/;
const safeName = (name) => typeof name === 'string' && SAFE_NAME.test(name) && !name.startsWith('.');
// Contract 3.3: a draft id (^d[0-9a-f]{12}$) or a saved name; neither starts with '.' or '_' (those are Studio's own folders).
const validId = (id) => typeof id === 'string' && SAFE_NAME.test(id) && !/^[._]/.test(id);
const EL_VOICE = /^el:[A-Za-z0-9]{20}$/;
const BUILD_FIELDS = new Set(['script', 'voice', 'language', 'output', 'module', 'narrate', 'operationId']);
const KEEP_BUILD_MS = 30 * 60e3;
const SHARED_MUSIC = 'assets/music_upbeat.wav';
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const hashOf = (body) => crypto.createHash('sha256').update(JSON.stringify(canon(body))).digest('hex');
const damaged = (message) => Object.assign(new Error(message), { statusCode: 409 });
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const readBody = (req) => new Promise((resolve, reject) => {
  let data = '';
  req.on('data', (c) => { data += c; if (data.length > 2e6) { reject(new Error('request too large')); req.destroy(); } });
  req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('invalid JSON')); } });
  req.on('error', reject);
});
function sendFile(req, res, file, type) {
  if (!fs.existsSync(file)) return send(res, 404, { ok: false, error: 'not found' });
  const size = fs.statSync(file).size, range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  const head = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
  if (range && (range[1] || range[2])) {
    const start = range[1] ? parseInt(range[1], 10) : 0, end = range[2] ? Math.min(parseInt(range[2], 10), size - 1) : size - 1;
    res.writeHead(206, { ...head, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...head, 'Content-Length': size });
  return fs.createReadStream(file).pipe(res);
}

export const parseProgress = (line) => { const m = /\[motion\] (\d+)\/(\d+) frames$/.exec(line.trim()); return m ? { done: Number(m[1]), total: Number(m[2]) } : null; };
const isV2 = (spec) => Number(spec?.version) >= 2;

// Can this rendered video become a Motion version, and if not, why (in words the panel shows as they are).
export function videoStatus(root, name) {
  const dir = path.join(root, 'out', name);
  let asm, rep = {};
  try { asm = JSON.parse(fs.readFileSync(path.join(dir, 'assembly.json'), 'utf8')); } catch { return null; }
  try { rep = JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8')); } catch { /* optional */ }
  const slides = asm.slides || [];
  const clips = slides.filter((s) => /\.mp4$/i.test(String(s.file || ''))).length;
  const noImage = slides.filter((s) => !fs.existsSync(path.join(dir, 'slides', String(s.file || '')))).length;
  const noTake = slides.filter((s) => (s.narration || '').trim() && !(s.audio && fs.existsSync(path.resolve(root, s.audio)))).length;
  const reason = clips ? `${clips} of its slides are video clips, which Motion cannot animate yet.`
    : rep.no_title || rep.no_captions ? 'It was rendered without a title card or captions, and Motion always adds both.'
    : noImage ? `${noImage} of its screenshots are no longer on this Mac.`
    : noTake ? `${noTake} of its narration lines have no audio on this Mac.`
    : null;
  return { name, title: rep.title || name.replace(/-/g, ' '), module: rep.module || '', steps: slides.length, eligible: !reason, reason };
}

// The ElevenLabs balance a draft build may rely on: read now, or unknown (null). Unlike the bridge's cached
// elevenLabsCredits, a failed read never falls back to an older number (3.1: unknown or stale refuses).
export async function freshElevenLabsCredits({ key, fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  if (!key) return null;
  try {
    const r = await fetchImpl('https://api.elevenlabs.io/v1/user/subscription', { headers: { 'xi-api-key': key }, signal: AbortSignal.timeout(timeoutMs) });
    if (!r?.ok) return null;
    const d = await r.json();
    const limit = Number(d?.character_limit), used = Number(d?.character_count);
    if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(used) || limit < 0 || used < 0) return null;
    return { remaining: Math.max(0, limit - used), limit, used, resetsAt: d.next_character_count_reset_unix ? new Date(d.next_character_count_reset_unix * 1000).toISOString() : null };
  } catch { return null; }
}

function pythonVoiceCheck(root) {
  return (request) => new Promise((resolve) => {
    const venv = path.join(root, '.venv', 'bin', 'python');
    const py = spawn(fs.existsSync(venv) ? venv : 'python3', ['-m', 'renderer.motion_voice'], { cwd: root });
    let out = '', err = '';
    py.stdout.on('data', (d) => { out += d; });
    py.stderr.on('data', (d) => { err += d; });
    py.on('error', (e) => resolve({ ok: false, error: e.message }));
    py.on('close', () => { try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch { resolve({ ok: false, error: err.trim().split('\n').pop() || 'The narration check returned nothing.' }); } });
    py.stdin.end(JSON.stringify(request));
  });
}

export function createMotionStudio(deps) {
  const { REPO_ROOT, enabled = () => true, classicRenderRunning = () => false, buildSpecFor = buildSpecForVideo, adopt = adoptAssets, exec } = deps;
  const voiceCheck = deps.voiceCheck || pythonVoiceCheck(REPO_ROOT);
  const spawnRender = deps.spawnRender || ((file, maxCharacters) => spawn(process.execPath, [path.join(REPO_ROOT, 'tools', 'motion-render.mjs'), file, '--max-characters', String(maxCharacters)], { cwd: REPO_ROOT }));
  const nowMs = deps.now || Date.now;
  const D = deps.drafts || {};
  // 3.3: a draft id opens out/_motion/_drafts/<id>/, a saved name out/_motion/<name>/; anything else throws.
  const dirOf = (id) => {
    if (!validId(id)) throw new Error('No video was opened: the project id is invalid.');
    return DRAFT_ID.test(id) ? path.join(draftsDir(REPO_ROOT), id) : path.join(REPO_ROOT, 'out', '_motion', id);
  };
  const specFile = (id) => path.join(dirOf(id), 'spec.json');
  const abs = (p) => (path.isAbsolute(p) ? p : path.resolve(REPO_ROOT, p));
  const inside = (p, base = REPO_ROOT) => { const r = path.relative(base, p); return !r.startsWith('..') && !path.isAbsolute(r); };
  // The preview's music bed: only the shared repo track or a file inside the project's own folder, else null.
  const musicOf = (id, spec) => {
    const m = typeof spec?.music === 'string' && !path.isAbsolute(spec.music) ? abs(spec.music) : null;
    return m && (m === abs(SHARED_MUSIC) || inside(m, dirOf(id))) && fs.existsSync(m) && fs.statSync(m).isFile() ? m : null;
  };
  // A project is valid when its spec parses, has scenes, and every asset it names stays in the repo; a draft's assets
  // (made only by the builder) stay inside the draft, apart from the shared music bed.
  function validProject(id, spec) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec) || !Array.isArray(spec.scenes) || spec.scenes.some((s) => !s || typeof s !== 'object')) return false;
    const refs = [...spec.scenes.flatMap((s) => [s.image, s.audio]), ...(spec.bumpers?.pre || []), ...(spec.bumpers?.post || [])].filter((r) => r != null);
    if (spec.music != null) { if (typeof spec.music !== 'string' || !inside(abs(spec.music))) return false; if (DRAFT_ID.test(id) && spec.music !== SHARED_MUSIC) return false; }
    return refs.every((r) => typeof r === 'string' && !path.isAbsolute(r) && inside(abs(r)) && (!DRAFT_ID.test(id) || inside(abs(r), dirOf(id))));
  }
  // null when the project has no spec.json; a spec that is there but unreadable or invalid is damage (409), never "none".
  function readSpec(id) {
    if (!validId(id)) return null;
    let text;
    try { text = fs.readFileSync(specFile(id), 'utf8'); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw damaged('No video was opened: its Motion project could not be read.'); }
    let spec;
    try { spec = JSON.parse(text); } catch { spec = null; }
    if (!validProject(id, spec)) throw damaged('No video was opened: its Motion project is damaged. Restore it before converting or rebuilding.');
    return { text, spec, version: specVersion(text) };
  }
  const read = readSpec;
  // The committed ledger (3.6), read without changing it: null only for a project that has none; unreadable refuses.
  function readCosts(id) {
    const file = path.join(dirOf(id), 'costs.json');
    if (!fs.existsSync(file)) return null;
    try { const c = JSON.parse(fs.readFileSync(file, 'utf8')); if (c && Number.isSafeInteger(c.characters) && Array.isArray(c.entries)) return c; } catch { /* below */ }
    throw damaged('No video was opened: its narration costs could not be read. Check costs.json before using it.');
  }
  // main plan 10.1 item 2: the monotonic project revision lives in review.json (M3 writes it); none before the review has one.
  function readRevision(id) {
    const file = path.join(dirOf(id), 'review.json');
    if (!fs.existsSync(file)) return null;
    try { const r = JSON.parse(fs.readFileSync(file, 'utf8')); if (Number.isSafeInteger(r?.revision) && r.revision >= 0) return r.revision; } catch { /* below */ }
    throw damaged('No video was opened: its review history could not be read.');
  }

  // ---- the per-project gate ----
  const holders = new Map();   // name -> live reservation object
  function reserve(name, kind) {
    if (!validId(name)) throw Object.assign(new Error('That is not a video name Studio uses.'), { code: 'BAD_NAME' });
    const cur = holders.get(name);
    if (cur) throw Object.assign(new Error(`This video is busy (${cur.owner}). Try again when that finishes.`), { code: 'BUSY', held: cur.owner });
    const r = Object.freeze({ id: name, owner: String(kind), release: () => { if (holders.get(name) === r) holders.delete(name); } });
    holders.set(name, r);
    return r;
  }
  const held = (name) => holders.get(name)?.owner ?? null;
  const live = (r) => !!r && holders.get(r.id) === r;
  // Atomic low-level spec write. Only the live reservation for the project may call it; returns the new version.
  function persistSpec(reservation, spec) {
    if (!live(reservation)) throw new Error('This write has no live reservation for the video, so nothing was written.');
    const text = JSON.stringify(spec, null, 1), p = specFile(reservation.id);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(`${p}.tmp`, text); fs.renameSync(`${p}.tmp`, p);
    return specVersion(text);
  }
  // The low-level store write (3.8's writeSpec), gated: the reservation must be live and for this same project.
  function writeSpec(id, spec, reservation) {
    if (!live(reservation) || reservation.id !== id) throw new Error('This write has no live reservation for the video, so nothing was written.');
    return persistSpec(reservation, spec);
  }
  const withReservation = (name, kind, fn) => { const r = reserve(name, kind); try { return fn(r); } finally { r.release(); } };

  // The renderer names its output after the video (spec.name), which for a draft is not the folder name (M2 section 8
  // item 2). A name that is not a plain file name is never followed out of the project folder.
  const mp4Of = (id, spec) => { const n = spec?.name ?? id; return safeName(n) ? path.join(dirOf(id), `${n}.motion.mp4`) : null; };
  const renderInfo = (id, cur) => {
    try {
      const mp4 = mp4Of(id, cur.spec);
      if (!mp4 || !fs.existsSync(mp4)) return null;
      const r = JSON.parse(fs.readFileSync(path.join(dirOf(id), 'render.json'), 'utf8'));
      return { ...r, stale: r.specVersion !== cur.version };
    } catch { return null; }
  };
  const statusCache = new Map();
  const classicStatus = (name) => {
    let stamp = 0;
    try { stamp = fs.statSync(path.join(REPO_ROOT, 'out', name, 'assembly.json')).mtimeMs; } catch { return null; }
    const hit = statusCache.get(name);
    if (hit && hit.stamp === stamp) return hit.value;
    const value = videoStatus(REPO_ROOT, name);
    statusCache.set(name, { stamp, value });
    return value;
  };
  // 3.3: a project exists when it has a valid spec.json (draft or saved); a classic video can be converted when it has an
  // assembly.json. An id that is neither is unknown (null). A damaged project throws 409.
  function lookup(id) {
    if (!validId(id)) return null;
    const draft = DRAFT_ID.test(id), cur = readSpec(id);
    const classic = draft ? null : classicStatus(id);
    if (!cur && !classic) return null;
    return { cur, classic, video: {
      id, name: cur?.spec.name || id, kind: !cur ? 'classic' : draft ? 'draft' : 'motion',
      title: cur?.spec.scenes.find((s) => s.type === 'title')?.title || classic?.title || id.replace(/-/g, ' '),
      module: cur?.spec.module ?? classic?.module ?? '', language: cur?.spec.language || 'en',
      steps: cur ? cur.spec.scenes.filter((s) => s.type === 'step').length : classic.steps,
      eligible: !!classic?.eligible, convertible: !!classic?.eligible, reason: classic?.reason || null } };
  }

  // The base project view GET /motion/:id answers (M3's review extends it), or null when the id is not a project. A draft
  // still building, or a classic video with no project, is left to this module's own route.
  function view(name) {
    const found = lookup(name);
    if (!found?.cur) return null;
    const { cur, video } = found;
    return { ok: true, id: name, video, spec: cur.spec, version: cur.version, revision: readRevision(name), held: held(name),
      render: renderInfo(name, cur), job: publicJob(name), build: publicBuild(builds.get(name) || null), costs: readCosts(name) };
  }

  // ---- one render at a time, holding its project's reservation until it ends ----
  let job = { name: null, status: 'idle' }, child = null;
  const publicJob = (name) => (name && job.name !== name ? { name, status: 'idle' } : { name: job.name, status: job.status, phase: job.phase || null, frames: job.frames || null, startedAt: job.startedAt || null, finishedAt: job.finishedAt || null, error: job.error || null });
  const rendering = (id) => job.status === 'rendering' && (!id || job.name === id);

  // keep: the caller (the review's Save) owns the reservation and releases it itself after the child has exited.
  // Resolves { code, status, error } once the child has closed (or failed to start).
  function start(reservation, maxCharacters, { keep = false } = {}) {
    const name = reservation.id;
    job = { name, status: 'rendering', phase: 'Starting', frames: null, startedAt: Date.now(), finishedAt: null, error: null, log: [] };
    let settle;
    const done = new Promise((r) => { settle = r; });
    try { child = spawnRender(specFile(name), maxCharacters); } catch (e) { if (!keep) reservation.release(); job.status = 'failed'; job.error = String(e?.message || e); throw e; }
    child.on('error', (e) => { if (job.name === name && job.status === 'rendering') { job.status = 'failed'; job.error = String(e?.message || e); } child = null; job.finishedAt = Date.now(); if (!keep) reservation.release(); settle({ code: null, status: 'failed', error: job.error }); });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => {
      for (const line of String(d).split('\n').filter(Boolean)) {
        job.log = [...job.log, line].slice(-20);
        const frames = parseProgress(line), phase = /\[motion\] phase: (.+)/.exec(line);
        if (frames) job.frames = frames;
        if (phase) job.phase = phase[1].trim();
      }
    });
    child.on('close', (code) => {
      child = null; job.finishedAt = Date.now(); if (!keep) reservation.release();
      if (job.status === 'cancelled') return;
      if (code === 0) { job.status = 'done'; job.phase = 'Done'; return; }
      job.status = 'failed';
      job.error = job.log.filter((l) => !l.startsWith('[motion]')).pop() || `The render stopped (exit ${code}).`;
    });
    child.on('close', () => settle({ code: job.status === 'done' ? 0 : null, status: job.status, error: job.error }));   // after the status above is set
    return done;
  }
  // A render for a caller that already holds this project's live reservation (the review's Save). Refuses while any other
  // render or build runs; the reservation stays held through the child's exit and is released by the caller.
  function renderWith(reservation) {
    if (!live(reservation)) throw new Error('This render has no live reservation for the video, so nothing was rendered.');
    if (rendering() || classicRenderRunning() || running) throw Object.assign(new Error('Studio is rendering or building another video. Nothing was rendered; try again when it finishes.'), { code: 'BUSY' });
    return start(reservation, 0, { keep: true });
  }

  // ---- drafts: one build at a time. Progress lives in memory; the folder appears only when the build has finished. ----
  // Nothing touches disk at construction (the flag may be off). The first enabled request recovers stopped work folders
  // (recoverStaging keeps any whose accounting is unresolved or unreadable); each build does the same for its recording.
  const builds = new Map();
  const ops = new Map();                                                    // operationId -> { hash, id, pending }
  const opsDir = path.join(REPO_ROOT, 'out', '_motion', '_operations');
  let running = null, recovered = false;
  const building = (id) => !!running && running.status === 'building' && (!id || running.id === id);
  const busy = () => rendering() || building();
  const publicBuild = (b) => (b && b.id && b.status !== 'checking' ? { id: b.id, status: b.status, phase: b.phase, slides: b.slides, lines: b.lines, characters: b.characters, creditsLeft: b.creditsLeft,
    spent: b.spent, unresolvedCharges: b.unresolvedCharges, notices: b.notices, error: b.error, startedAt: b.startedAt, finishedAt: b.finishedAt } : null);
  const prune = () => { for (const [k, b] of builds) if (b.finishedAt && nowMs() - b.finishedAt > KEEP_BUILD_MS) builds.delete(k); };
  function recoverOnce() {
    if (recovered) return;
    recovered = true;
    try { recoverStaging(REPO_ROOT, D.alive ? { alive: D.alive } : {}); } catch (e) { console.warn(`[motion] stopped builds were not recovered: ${e.message}`); }
  }
  // The build request id is persisted before a worker starts, so a retry after a bridge restart finds the same draft
  // id instead of paying for a second build.
  const opFile = (opId) => path.join(opsDir, `${opId}.json`);
  function readOp(opId) {
    if (ops.has(opId)) return ops.get(opId);
    if (!fs.existsSync(opFile(opId))) return null;
    try {
      const r = JSON.parse(fs.readFileSync(opFile(opId), 'utf8'));
      if (r?.operationId === opId && typeof r.hash === 'string' && DRAFT_ID.test(r.id)) { const op = { hash: r.hash, id: r.id, pending: null }; ops.set(opId, op); return op; }
    } catch { /* below */ }
    throw damaged('No draft was made: the record of that build request could not be read.');
  }
  function writeOp(opId, record) {
    fs.mkdirSync(opsDir, { recursive: true });
    if (fs.existsSync(opFile(opId))) throw new Error('that build request is already recorded');
    const tmp = `${opFile(opId)}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try { fs.writeFileSync(tmp, JSON.stringify(record, null, 1), { flag: 'wx' }); fs.renameSync(tmp, opFile(opId)); } finally { fs.rmSync(tmp, { force: true }); }
  }
  function cancel(id) {
    const b = builds.get(id);
    if (b?.status === 'building') { b.abort.abort(); return true; }       // status stays 'building' until the worker has stopped
    if (rendering(id) && child) { job.status = 'cancelled'; job.phase = 'Cancelled'; child.kill('SIGTERM'); return true; }
    return !!b;
  }

  // The build entry shared by POST /motion/drafts and M5's approved chat (startDraft): resolves { code, body } as the
  // route answers it, plus `done` (resolves { status, error, notices, spent } when the worker stops) when a build started.
  // extra (M5 only, server-side): onProgress(p) also observes this build; signal cancels it like POST /motion/:id/cancel;
  // preparedDrawn (Map stepKey -> drawn record) lets M2 build Studio's own drawn screens (tools/motion-build.mjs Task 12).
  async function beginBuild(body, extra = {}) {
    const no = (code, error) => ({ code, body: { ok: false, error } });
    if (!body || typeof body !== 'object' || Array.isArray(body)) return no(400, 'No draft was made: the request is not a build request.');
    const unknown = Object.keys(body).filter((k) => !BUILD_FIELDS.has(k));
    if (unknown.length) return no(400, `No draft was made: the request has fields Studio does not use (${unknown.join(', ')}).`);
    try { validateBuildRequest(body); } catch (e) { return no(400, e.message); }
    const opId = body.operationId.toLowerCase(), hash = hashOf({ ...body, operationId: opId });
    let prior;
    try { prior = readOp(opId); } catch (e) { return no(409, e.message); }
    if (prior) {
      if (prior.hash !== hash) return no(409, 'No draft was made: that build request id was already used for a different request.');
      if (prior.pending) { const r = await prior.pending; return { code: r.code, body: r.code === 200 ? { ...r.body, build: publicBuild(builds.get(r.body.id)) } : r.body, replayed: true }; }
      return { code: 200, body: { ok: true, id: prior.id, build: publicBuild(builds.get(prior.id)) }, replayed: true };
    }
    if (running) return no(409, 'Another video is being built. No draft was made; try again when that one is ready.');
    const renderBusy = () => rendering() || classicRenderRunning();
    if (renderBusy()) return no(409, 'No draft was made: Studio is rendering a video. Try again when it finishes.');

    let id = newDraftId();
    while (fs.existsSync(path.join(draftsDir(REPO_ROOT), id)) || fs.existsSync(path.join(draftsDir(REPO_ROOT), `.${id}.building`)) || builds.has(id)) id = newDraftId();
    let settle;
    const op = { hash, id, pending: new Promise((r) => { settle = r; }) };
    ops.set(opId, op);
    running = { id, status: 'checking' };                                     // claimed before the first await: two requests cannot both start
    const refuse = (code, error) => { ops.delete(opId); running = null; const out = { ok: false, error }; settle({ code, body: out }); return { code, body: out }; };
    try {
      if (!D.hasElevenLabsKey?.()) return refuse(400, 'No draft was made: this Mac has no ElevenLabs key (ELEVENLABS_API_KEY in .env), and Motion videos are narrated by ElevenLabs only.');
      const asked = body.voice ?? D.defaultVoice?.();
      const pickVoice = 'No draft was made: pick an ElevenLabs voice. Motion videos are not narrated by any other voice.';
      let voice = '';
      try { voice = String((await D.acceptVoice?.(asked)) || ''); } catch { voice = ''; }
      if (!EL_VOICE.test(voice) || voice !== asked) return refuse(400, pickVoice);   // the chosen voice, exactly; never a substitute
      let known;
      try { known = await D.lookupVoice(voice.slice(3)); } catch (e) { return refuse(400, `No draft was made: the voice could not be checked with ElevenLabs (${String(e?.message || e).slice(0, 200)}).`); }
      if (known?.error) return refuse(400, `No draft was made: ${known.error}`);
      if (!known || typeof known !== 'object') return refuse(400, 'No draft was made: the voice could not be checked with ElevenLabs.');
      let module = '';
      if (body.module !== undefined && body.module.trim()) {
        module = D.pickedModule ? D.pickedModule(body.module) : null;
        if (!module) return refuse(400, 'No draft was made: that module is not one Studio uses. Pick one from the list, or leave it empty.');
      }
      let credits = null;
      try { credits = await D.credits?.(); } catch { credits = null; }
      if (!credits || !Number.isSafeInteger(credits.remaining) || credits.remaining < 0) return refuse(409, 'No draft was made: the ElevenLabs balance could not be checked. Try again when it can be read.');
      if (credits.remaining === 0) return refuse(409, 'No draft was made: ElevenLabs has no characters left this month, so the narration cannot be voiced.');
      if (!enabled()) return refuse(409, 'No draft was made: the video builder was switched off.');
      if (renderBusy()) return refuse(409, 'No draft was made: Studio is rendering a video. Try again when it finishes.');
      try { writeOp(opId, { operationId: opId, hash, id, at: new Date(nowMs()).toISOString() }); }
      catch (e) { return refuse(500, `No draft was made: the build request could not be recorded (${e.message}).`); }

      const abort = new AbortController();
      const b = { id, status: 'building', phase: 'Starting', slides: null, lines: null, characters: null, creditsLeft: credits.remaining, spent: 0, unresolvedCharges: 0, notices: [], error: null,
        startedAt: nowMs(), finishedAt: null, abort };
      let reservation = null;
      try { reservation = reserve(id, 'build'); } catch { /* a fresh id is never held */ }
      prune(); running = b; builds.set(id, b);
      const out = { ok: true, id, build: publicBuild(b) };
      settle({ code: 200, body: out }); op.pending = null;
      const progress = (p) => {
        if (b.status !== 'building' || !p || typeof p !== 'object') return;
        for (const k of ['phase', 'slides', 'lines', 'characters', 'creditsLeft', 'spent', 'unresolvedCharges']) if (k in p) b[k] = p[k];
        try { D.onProgress?.(id, p); } catch { /* an observer cannot stop a build */ }
        try { extra.onProgress?.(p); } catch { /* an observer cannot stop a build */ }
      };
      if (extra.signal) { if (extra.signal.aborted) abort.abort(); else extra.signal.addEventListener('abort', () => abort.abort(), { once: true }); }
      const done = (async () => {
        try {
          const r = await buildDraft({ script: body.script, voice, language: body.language, output: body.output, module, narrate: body.narrate, operationId: body.operationId },
            { root: REPO_ROOT, id, signal: abort.signal, onProgress: progress, narrate: D.narrate, claude: D.claude, fetchRecording: D.fetchRecording, resolveModule: D.resolveModule,
              safeName: D.safeName, formatHumanTitle: D.formatHumanTitle, runPython: D.runPython, ...(D.alive ? { alive: D.alive } : {}),
              ...(extra.preparedDrawn instanceof Map ? { preparedDrawn: extra.preparedDrawn } : {}) });   // M5's drawn screens: server-side only
          // Promotion is the atomic rename inside buildDraft: once it resolved, the draft is ready even if a cancel came late.
          Object.assign(b, { status: 'ready', phase: 'Ready', spent: r.costs.characters, unresolvedCharges: 0, notices: r.notices, error: null });
        } catch (e) {
          Object.assign(b, { status: e?.cancelled || abort.signal.aborted ? 'cancelled' : 'failed', phase: null, error: String(e?.message || e),
            ...(e?.unresolved ? { unresolvedCharges: Math.max(1, b.unresolvedCharges || 0) } : {}) });
        } finally {
          b.finishedAt = nowMs(); reservation?.release();
          if (running === b) running = null;
        }
        return { id, status: b.status, error: b.error, notices: b.notices, spent: b.spent, unresolvedCharges: b.unresolvedCharges };
      })();
      return { code: 200, body: out, done };
    } catch (e) { return refuse(500, `No draft was made: ${String(e?.message || e)}`); }
  }
  async function startBuild(body, res) {
    const r = await beginBuild(body);
    return send(res, r.code, r.body);
  }
  // M5 (tools/motion-chat.mjs): the same build, queue and checks as POST /motion/drafts, called in-process with a request
  // the bridge made (never a panel body). Resolves beginBuild's { code, body, done }.
  async function startDraft(body, { onProgress, signal, preparedDrawn } = {}) {
    if (!enabled()) return { code: 409, body: { ok: false, error: 'No draft was made: the video builder is switched off.' } };
    recoverOnce(); prune();
    return beginBuild(body, { onProgress, signal, preparedDrawn });
  }

  async function handle(req, res, u) {
    try {
      if (!enabled()) return send(res, 200, { ok: true, enabled: false, items: [] });
      recoverOnce(); prune();
      const parts = u.pathname.replace(/\/+$/, '').split('/').slice(2).map((p) => decodeURIComponent(p));
      if (req.method === 'GET' && !parts.length) {
        const names = (dir) => { try { return fs.readdirSync(dir).filter((d) => validId(d) && !DRAFT_ID.test(d)); } catch { return []; } };
        const saved = [...new Set([...names(path.join(REPO_ROOT, 'out')), ...names(path.join(REPO_ROOT, 'out', '_motion'))])].sort();
        const row = (id) => {
          try { const f = lookup(id); return f && { ...f.video, hasSpec: !!f.cur, render: f.cur ? renderInfo(id, f.cur) : null }; }
          catch (e) { return { id, name: id, kind: 'motion', damaged: true, title: id.replace(/-/g, ' '), module: '', language: 'en', steps: 0, eligible: false, convertible: false, reason: e.message, hasSpec: true, render: null }; }
        };
        let draftIds = [];
        try { draftIds = fs.readdirSync(draftsDir(REPO_ROOT)).filter((d) => DRAFT_ID.test(d)).sort(); } catch { /* none yet */ }
        return send(res, 200, { ok: true, enabled: true, items: saved.map(row).filter(Boolean), drafts: draftIds.map(row).filter(Boolean), job: publicJob(), build: publicBuild(building() ? running : null) });
      }
      if (req.method === 'GET' && parts[0] === 'fonts') {
        if (parts.length !== 2 || !FONT.test(parts[1])) return send(res, 404, { ok: false, error: 'not found' });
        return sendFile(req, res, path.join(REPO_ROOT, 'assets', 'fonts', parts[1]), 'font/otf');
      }
      const [name, action = '', arg = ''] = parts;
      if (name === 'drafts') {
        if (req.method !== 'POST' || action) return send(res, 404, { ok: false, error: 'not found' });
        let body;
        try { body = await readBody(req); } catch { return send(res, 400, { ok: false, error: 'No draft was made: the request is not valid JSON.' }); }
        return startBuild(body, res);
      }
      const build = builds.get(name) || null;
      const pending = { ok: true, id: name, video: null, spec: null, version: null, revision: null, render: null, costs: null, job: publicJob(name), build: publicBuild(build) };
      if (build?.status === 'building') {
        // A draft still being built has no folder yet: only its progress can be read, or the build cancelled.
        if (req.method === 'GET' && !action) return send(res, 200, pending);
        if (req.method === 'POST' && action === 'cancel') { cancel(name); return send(res, 200, { ok: true }); }
        return send(res, 409, { ok: false, error: 'This video is still being built. Try again when it is ready.' });
      }
      const found = lookup(name);
      if (!found) {
        if (build && req.method === 'GET' && !action) return send(res, 200, pending);   // a build that stopped: its record, for 30 minutes
        if (build && req.method === 'POST' && action === 'cancel') return send(res, 200, { ok: true });
        return send(res, 404, { ok: false, error: DRAFT_ID.test(String(name)) ? 'There is no draft with that id on this Mac. It may have been dismissed, or its build did not finish.' : 'No rendered video with that name on this Mac.' });
      }
      const { cur, classic, video } = found;
      const busyError = (e) => { if (e?.code !== 'BUSY') return false; send(res, 409, { ok: false, busy: e.held, error: e.message }); return true; };

      if (req.method === 'GET' && !action) {
        return send(res, 200, { ok: true, id: name, video, spec: cur?.spec || null, version: cur?.version || null, revision: cur ? readRevision(name) : null, held: held(name),
          render: cur ? renderInfo(name, cur) : null, job: publicJob(name), build: publicBuild(build), costs: cur ? readCosts(name) : null });
      }

      if (req.method === 'POST' && !action) {
        let b = {};
        try { b = await readBody(req); } catch { b = {}; }
        // Conversion is idempotent: an existing project is never rebuilt implicitly, and a draft or a Motion-only project
        // is never rebuilt here at all. M1's explicit rebuild stays only for a version 1 project made from a classic render.
        if (cur && (!b.rebuild || !classic || DRAFT_ID.test(name))) return send(res, 200, { ok: true, version: cur.version, created: false });
        if (!video.eligible) return send(res, 409, { ok: false, error: video.reason });
        if (cur && isV2(cur.spec)) return send(res, 409, { ok: false, error: 'This video is edited in the review, so it cannot be rebuilt from its old render here.' });
        const spec = buildSpecFor(name);
        if (!spec) return send(res, 404, { ok: false, error: 'This video has not been rendered on this Mac.' });
        try {
          return withReservation(name, 'create', (r) => {
            fs.mkdirSync(dirOf(name), { recursive: true });
            if (cur) fs.writeFileSync(path.join(dirOf(name), 'spec.before-rebuild.json'), cur.text);
            return send(res, 200, { ok: true, version: persistSpec(r, adopt(spec, dirOf(name))), created: true });
          });
        } catch (e) { if (!busyError(e)) throw e; return undefined; }
      }
      if (!cur) return send(res, 404, { ok: false, error: 'There is no Motion version of this video yet.' });
      if (build && req.method === 'POST' && action === 'cancel' && !rendering(name)) return send(res, 200, { ok: true });   // a cancel after ready changes nothing

      if (req.method === 'POST' && action === 'spec') {
        if (isV2(cur.spec)) return send(res, 409, { ok: false, error: 'This video is edited in the review. Nothing was saved here.' });
        const b = await readBody(req);
        try {
          return withReservation(name, 'edit', (r) => {
            const now = readSpec(name);   // re-read under the reservation: the version check and the write see the same file
            if (b.version !== now?.version) return send(res, 409, { ok: false, conflict: true, error: 'This video was changed somewhere else. Reload it to see the latest version.' });
            const v = validateSpecEdit(now.spec, b.spec);
            if (!v.ok) return send(res, 400, { ok: false, error: v.error });
            return send(res, 200, { ok: true, version: persistSpec(r, v.spec) });
          });
        } catch (e) { if (!busyError(e)) throw e; return undefined; }
      }
      if (req.method === 'GET' && action === 'preview') {
        const base = `/motion/${encodeURIComponent(name)}`;
        // Takes and the music bed play in sync in the preview. A take whose line was edited but not voiced yet is left
        // out, so old audio never plays under new wording. ?v= keeps a browser from reusing a replaced take.
        const v = `?v=${encodeURIComponent(cur.version)}`, voiced = (s) => typeof s.audioText !== 'string' || (s.narration || '').trim() === s.audioText.trim();
        const page = await buildPageSpec(cur.spec, { abs, imageUrl: (s) => `${base}/img/${s.id}`, audioUrl: (s) => (voiced(s) ? `${base}/take/${encodeURIComponent(s.id)}${v}` : null),
          musicUrl: musicOf(name, cur.spec) ? `${base}/music${v}` : null, ...(exec ? { exec } : {}) });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(playerHtml(fs.readFileSync(path.join(REPO_ROOT, 'renderer', 'motion', 'player.html'), 'utf8'), page, '/motion'));
      }
      if (req.method === 'GET' && (action === 'img' || action === 'take')) {
        const scene = cur.spec.scenes.find((s) => s.id === arg), ref = scene && (action === 'img' ? scene.image : scene.audio);
        if (!ref || !inside(abs(ref))) return send(res, 404, { ok: false, error: 'not found' });
        return sendFile(req, res, abs(ref), action === 'img' ? 'image/png' : 'audio/mpeg');
      }
      if (req.method === 'GET' && action === 'music' && !arg) { const m = musicOf(name, cur.spec); return m ? sendFile(req, res, m, m.endsWith('.mp3') ? 'audio/mpeg' : 'audio/wav') : send(res, 404, { ok: false, error: 'not found' }); }
      if (req.method === 'GET' && action === 'video.mp4') { const mp4 = mp4Of(name, cur.spec); return mp4 ? sendFile(req, res, mp4, 'video/mp4') : send(res, 404, { ok: false, error: 'not found' }); }

      const edits = narrationEdits(cur.spec);
      const unvoiced = isV2(cur.spec) && (edits.revoice.length || edits.drop.length);
      const check = () => voiceCheck({ voice: cur.spec.voice, dir: dirOf(name), lines: edits.revoice, reference: edits.reference, dry: true });
      if (req.method === 'GET' && action === 'narration') {
        if (isV2(cur.spec)) return send(res, 200, { ok: true, editable: false, reason: 'Lines of this video are voiced in the review.', voice: cur.spec.voice || null, lines: edits.revoice.map((l) => l.id), dropped: edits.drop, characters: 0, creditsLeft: null });
        const c = await check(), lines = edits.revoice.map((l) => l.id);
        return send(res, 200, c.ok ? { ok: true, editable: true, voice: cur.spec.voice, lines, dropped: edits.drop, characters: c.need, creditsLeft: c.creditsLeft ?? null }
          : { ok: true, editable: false, reason: c.error, voice: cur.spec.voice || null, lines, dropped: edits.drop, characters: 0, creditsLeft: null });
      }
      if (req.method === 'POST' && action === 'render') {
        if (rendering()) return send(res, 409, { ok: false, error: `A Motion render of ${job.name} is already running.` });
        if (classicRenderRunning()) return send(res, 409, { ok: false, error: 'Studio is rendering another video. Try again when it finishes.' });
        if (running) return send(res, 409, { ok: false, error: 'A video is being built. Nothing was rendered; try again when the build is ready.' });
        const b = await readBody(req);
        if (b.version !== cur.version) return send(res, 409, { ok: false, conflict: true, error: 'This video was changed after you opened it. Reload it and try again.' });
        if (unvoiced) return send(res, 409, { ok: false, error: 'Some edited lines of this video have not been voiced in the review yet, so nothing was rendered.' });
        let need = 0;
        if (!isV2(cur.spec) && edits.revoice.length) {
          const c = await check();
          if (!c.ok) return send(res, 400, { ok: false, error: c.error });
          need = c.need;
          if (b.confirmCharacters !== need) return send(res, 400, { ok: false, error: `This render voices ${edits.revoice.length} edited line(s) again and uses ${need} ElevenLabs characters. Confirm that number to continue.` });
        }
        let r;
        try { r = reserve(name, 'render'); } catch (e) { if (!busyError(e)) throw e; return undefined; }
        // Checked again with the reservation held: another render or build may have started during the awaits above.
        if (rendering() || classicRenderRunning() || running) { r.release(); return send(res, 409, { ok: false, error: 'Studio is rendering or building another video. Nothing was rendered; try again when it finishes.' }); }
        if (readSpec(name)?.version !== cur.version) { r.release(); return send(res, 409, { ok: false, conflict: true, error: 'This video was changed after you opened it. Reload it and try again.' }); }
        start(r, need);
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && action === 'cancel') {
        cancel(name);
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { ok: false, error: 'not found' });
    } catch (e) {
      return send(res, e?.statusCode || 500, { ok: false, error: String(e?.message || e) });
    }
  }
  return {
    handle, reserve, held, persistSpec, read, readSpec, writeSpec, dirOf, lookup, rendering, building, busy, cancel, startDraft,
    holds: live, renderWith, view, classicRendering: () => !!classicRenderRunning(),
    store: { dir: dirOf, read: readSpec, write: writeSpec },
  };
}
