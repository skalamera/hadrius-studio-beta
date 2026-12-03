#!/usr/bin/env node
// Hadrius Studio Motion: build a draft project straight from a recording, with no classic render.
//
//   node tools/motion-build.mjs scripts/<name>.script.json [--voice el:<id>] [--language es] [--output video+article]
//
// The bridge calls buildDraft() for POST /motion/drafts (tools/motion-studio.mjs). It checks the recording, has the
// narration written and (for Spanish) translated, then hands the steps to renderer/motion_build.py, which fits the
// screenshots, makes the cards and voices every line in the chosen ElevenLabs voice. The project is put together in a
// hidden folder beside the drafts and renamed into place as the last step, so a build that stops leaves no published draft
// (hidden unresolved-accounting evidence may remain). Every paid ElevenLabs attempt is journaled by the Python child in
// out/_motion/_spend/<recordingId>.json; costs.json is made from confirmed journal receipts only, and an unresolved charge
// blocks the next build of that recording. Each step's original, unpadded screenshot is copied into the project at
// assets/captures/<stepId> and the script step records it as motionCapture (main plan 10.1 item 1).
// The command line form is for a script whose narration is already written: it never calls Claude.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildSpec } from './motion-spec.mjs';
import { assertRecordingIntegrity } from './recording-integrity.mjs';
import { normalizeLanguage, stepKey, buildLocalizedScript, localizedName, translationRequest, buildTranslationPrompt, parseTranslationReply, applyTranslation } from './translation.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DRAFT_ID = /^d[0-9a-f]{12}$/;
export const newDraftId = () => `d${crypto.randomBytes(6).toString('hex')}`;
export const draftsDir = (root) => path.join(root, 'out', '_motion', '_drafts');
const stagingOf = (root, id) => path.join(draftsDir(root), `.${id}.building`);
const carryFile = (root, recordingId) => path.join(root, 'out', '_motion', '_spend', `${recordingId}.json`);
const readRequiredJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));   // malformed accounting is never read as empty
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EL_VOICE = /^el:[A-Za-z0-9]{20}$/;
const RECORDING_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const part = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try { fs.writeFileSync(part, JSON.stringify(value, null, 1), { flag: 'wx' }); fs.renameSync(part, file); } finally { fs.rmSync(part, { force: true }); }
};
const safe = (name) => String(name || 'untitled').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'untitled';   // the bridge's safeName, for the command line
const refuse = (message) => Object.assign(new Error(message), { refusal: true });

// One slide per captured step, in script order. A slide's id is never reused; stepId is the step's screenshot name,
// which survives reordering and deleting steps (the key translations already use).
export function planSlides(script) {
  return (script.steps || []).filter((s) => s && s.capture !== false && s.media?.pre).map((step, i) => ({ id: `s${String(i + 1).padStart(2, '0')}`, stepId: stepKey(step), step }));
}

// M5 Task 12 (trusted drawn seam): a drawn step is in the script as { action:'view', capture:false, drawn:true,
// drawnReason, captureId:'drawn_<sha16>' } and becomes a slide ONLY when the server-made manifest (the internal
// `preparedDrawn` dependency, never a request field) has a matching record for its key. Captured steps are planned
// exactly as planSlides does; slide ids follow the final order once. A drawn step without a record fails, never drops.
export const DRAWN_KEY = /^step_drawn_[0-9a-f]{16}\.png$/;
export function planChatSlides(script, preparedDrawn) {
  if (!(preparedDrawn instanceof Map) || !preparedDrawn.size) return planSlides(script);
  const out = [];
  for (const step of script.steps || []) {
    if (!step) continue;
    if (step.drawn === true) {
      const key = stepKey(step);
      if (step.capture !== false || !DRAWN_KEY.test(key) || !preparedDrawn.has(key)) throw refuse('No draft was made: a drawn screen in this recording was not drawn by Studio for this build.');
      out.push({ stepId: key, step, drawn: preparedDrawn.get(key) });
    } else if (step.capture !== false && step.media?.pre) out.push({ stepId: stepKey(step), step });
  }
  const keys = new Set(out.filter((p) => p.drawn).map((p) => p.stepId));
  for (const key of preparedDrawn.keys()) if (!keys.has(key)) throw refuse('No draft was made: a drawn screen Studio made is not in the recording.');
  return out.map((p, i) => ({ ...p, id: `s${String(i + 1).padStart(2, '0')}` }));
}

// The checks a manifest record must pass before its PNG is written into the draft (Task 9's output, re-proven here).
const PNG_HEX = /^[0-9a-f]{64}$/;
export function checkDrawnRecord(key, rec) {
  const bad = (why) => refuse(`No draft was made: the drawn screen for ${key} is not usable (${why}).`);
  if (!rec || typeof rec !== 'object' || !Buffer.isBuffer(rec.png) || !rec.png.subarray(0, 8).equals(PNG_SIGNATURE)) throw bad('no PNG');
  if (!PNG_HEX.test(String(rec.sha256)) || crypto.createHash('sha256').update(rec.png).digest('hex') !== rec.sha256) throw bad('its hash does not match');
  if (`step_drawn_${rec.sha256.slice(0, 16)}.png` !== key) throw bad('its key does not match its hash');
  const w = rec.png.readUInt32BE(16), h = rec.png.readUInt32BE(20), v = rec.viewport || {}, t = rec.target || {};
  if (w !== v.width || h !== v.height) throw bad('its size does not match');
  if (![t.x, t.y, t.width, t.height].every(Number.isFinite) || t.x < 0 || t.y < 0 || t.width < 4 || t.height < 4 || t.x + t.width > w || t.y + t.height > h) throw bad('its highlight is outside the image');
  if (typeof rec.html !== 'string' || !rec.html || typeof rec.reason !== 'string' || !rec.reason || !Array.isArray(rec.references)) throw bad('its provenance is missing');
  return rec;
}

// The version 2 spec for what renderer/motion_build.py made. buildSpec stays the one place that knows the title badge
// rule, unmeasured boxes and typed values; this adds what a project without a classic render needs.
export function specFromBuild({ id, name, title, module, language, output, voice, script, plan, built, drawnMeta = null }) {
  const dir = ['out', '_motion', '_drafts', id].join('/'), at = (p) => `${dir}/${p}`;
  const made = new Map(built.slides.map((s) => [s.id, s]));
  const assembly = { slides: plan.map((p, i) => {
    const b = made.get(p.id);
    return { slide: i + 1, step: p.step.index, file: path.basename(b.image), action: p.step.action || null, sdur: b.dur, adur: b.audioDur, narration: b.narration, caption: b.caption,
      target: b.target, route: b.route, audio: b.audio ? at(b.audio) : null, audio_filter: built.voiceFilter || '' };
  }) };
  const { version, notes, ...v1 } = buildSpec({ name, assembly, report: { title, module }, script: { ...script, voice }, outDir: at('assets') });
  const stepIds = new Map(plan.map((p) => [p.id, p.stepId]));
  // drawnMeta (Task 12): sceneId -> { html, reason, references, label, image } for proven drawn slides only.
  const drawnOf = (sid) => (drawnMeta instanceof Map ? drawnMeta.get(sid) : null);
  const scenes = v1.scenes.map((s) => (s.type === 'step' ? { ...s, image: at(made.get(s.id).image), audio: made.get(s.id).audio ? at(made.get(s.id).audio) : null, viewport: made.get(s.id).viewport,
    source: drawnOf(s.id) ? 'drawn' : 'capture', stepId: stepIds.get(s.id) ?? null, overlays: [],
    ...(drawnOf(s.id) ? { drawn: { html: drawnOf(s.id).html, reason: drawnOf(s.id).reason, references: drawnOf(s.id).references, label: drawnOf(s.id).label, image: at(drawnOf(s.id).image) } } : {}) }
    : { ...s, ...(built.moduleLabel && s.kicker !== 'Hadrius Academy' ? { kicker: built.moduleLabel } : {}) }));   // the module in the video's language
  return { version: 2, engine: 'motion', language, output, module: module || '', ...v1, bumpers: { pre: [at(built.cards.logo)], post: [at(built.cards.support), at(built.cards.logo)] }, scenes };
}

// costs.json: every confirmed ElevenLabs charge for this project, and the running total the review shows. A paid entry
// carries the journal's operation id; a take copied straight from the TTS cache costs nothing and gets the
// deterministic id cache:<buildId>:<sceneId>. Nothing here invents a charge from a line's length.
export const spendEntries = (built, at, by = 'build', buildId = null) => built.slides.filter((s) => s.audio)
  .map((s) => ({ operationId: s.operationId || `cache:${buildId}:${s.id}`, at, by, sceneId: s.id, voice: built.voice, model: built.model, characters: s.characters || 0, cached: !!s.cached }));

// Idempotent by operationId: an identical receipt seen again is skipped, a different payload under the same id refuses.
export function addSpend(costs, entries) {
  const all = [...(costs?.entries || [])], seen = new Map();
  const key = (e) => JSON.stringify(Object.fromEntries(Object.entries(e).sort(([a], [b]) => a.localeCompare(b))));
  for (const e of all) if (e.operationId) {
    if (seen.has(e.operationId) && seen.get(e.operationId) !== key(e)) throw refuse('No draft was made: narration receipts conflict.');
    seen.set(e.operationId, key(e));
  }
  for (const e of entries) {
    if (!Number.isSafeInteger(e.characters) || e.characters < 0) throw refuse('No draft was made: a narration charge is unknown.');
    if (!e.operationId) throw refuse('No draft was made: a new narration receipt has no operation id.');
    if (seen.has(e.operationId)) {
      if (seen.get(e.operationId) !== key(e)) throw refuse('No draft was made: narration receipts conflict.');
      continue;
    }
    seen.set(e.operationId, key(e)); all.push(e);
  }
  return { version: 1, provider: 'elevenlabs', characters: all.reduce((n, e) => n + (Number.isSafeInteger(e.characters) ? e.characters : 0), 0), entries: all };
}

// For later milestones appending to a saved project's ledger (they hold the project's write lock).
export function recordSpend(projectDir, entries) {
  const file = path.join(projectDir, 'costs.json');
  const costs = addSpend(fs.existsSync(file) ? readRequiredJson(file) : null, entries);
  writeJson(file, costs);
  return costs;
}

// Confirmed journal receipts for a recording that no project's costs.json has claimed yet. A pending or uncertain
// attempt, or a journal that cannot be read, refuses: an unknown charge is never treated as zero.
export function unclaimedSpend(root, recordingId) {
  const file = carryFile(root, recordingId);
  if (!fs.existsSync(file)) return [];
  let doc;
  try { doc = readRequiredJson(file); } catch { throw refuse('No draft was made: the narration spend journal could not be read. Check it before building again.'); }
  if (doc?.version !== 1 || doc.recordingId !== recordingId || !Array.isArray(doc.entries)) throw refuse('No draft was made: the narration spend journal is invalid.');
  if (doc.entries.some((e) => e?.status !== 'committed')) throw refuse('No draft was made: an earlier narration charge is unresolved. Check it before building again.');
  const claimed = new Set();
  for (const base of [path.join(root, 'out', '_motion'), draftsDir(root)]) {
    if (!fs.existsSync(base)) continue;
    for (const ent of fs.readdirSync(base, { withFileTypes: true })) {
      if (!ent.isDirectory() || /^[._]/.test(ent.name)) continue;
      const project = path.join(base, ent.name);
      if (!fs.existsSync(path.join(project, 'spec.json'))) continue;
      const costs = path.join(project, 'costs.json');
      if (!fs.existsSync(costs)) continue; // legacy project, never claims a new operation id
      let ledger;
      try { ledger = readRequiredJson(costs); } catch { throw refuse(`No draft was made: the costs of ${ent.name} could not be read, so earlier narration charges cannot be matched.`); }
      for (const e of ledger?.entries || []) if (e?.operationId) claimed.add(e.operationId);
    }
  }
  return doc.entries.filter((e) => !claimed.has(e.operationId)).map((e) => {
    const { status, expectedCharacters, buildId, ...receipt } = e;
    return receipt;
  });
}
// The journal entries one build made (any status), or null when the journal cannot be read.
function journalFor(root, recordingId, buildId) {
  const file = carryFile(root, recordingId);
  if (!fs.existsSync(file)) return [];
  try {
    const doc = readRequiredJson(file);
    if (doc?.recordingId !== recordingId || !Array.isArray(doc.entries)) return null;
    return doc.entries.filter((e) => e?.buildId === buildId);
  } catch { return null; }
}

const processAlive = (pid, group = false) => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(group ? -pid : pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
};
// A bridge that stopped mid-build leaves its hidden work folder behind. One is removed only when no owner or worker
// is alive and its recording's journal has nothing unresolved; anything else is held for inspection, never guessed safe.
export function recoverStaging(root, { alive = processAlive } = {}) {
  const result = { removed: [], held: [] };
  if (!fs.existsSync(draftsDir(root))) return result;
  for (const name of fs.readdirSync(draftsDir(root))) {
    if (!/^\.d[0-9a-f]{12}\.building$/.test(name)) continue;
    const dir = path.join(draftsDir(root), name);
    try {
      const meta = readRequiredJson(path.join(dir, 'build.json'));
      const worker = fs.existsSync(path.join(dir, 'worker.json')) ? readRequiredJson(path.join(dir, 'worker.json')) : null;
      if (alive(meta.ownerPid) || (worker && alive(worker.pid, true))) { result.held.push(name); continue; }
      // Validate/retain external accounting first. Unknown or corrupt charge keeps staging for inspection.
      if (typeof meta.recordingId !== 'string' || !RECORDING_ID.test(meta.recordingId)) throw new Error('no recording');
      unclaimedSpend(root, meta.recordingId);
      fs.rmSync(dir, { recursive: true }); result.removed.push(name);
    } catch { result.held.push(name); }
  }
  return result;
}
export function sweepStaging(root, opts) { return recoverStaging(root, opts).removed.length; }

// ---------- validation (Task 6.3): refuse malformed input as it is, never repair an identifier into another one ----------

export function validateBuildRequest(req) {
  if (typeof req?.operationId !== 'string' || !UUID.test(req.operationId)) throw refuse('No draft was made: the build request id is invalid.');
  if (!req.script || !Array.isArray(req.script.steps) || !req.script.steps.length) throw refuse('No draft was made: the recording has no steps.');
  if (req.language !== undefined && !['en', 'es'].includes(req.language)) throw refuse('No draft was made: choose English or Spanish.');
  if (req.output !== undefined && !['video', 'video+article'].includes(req.output)) throw refuse('No draft was made: choose a supported video output.');
  if (req.narrate !== undefined && typeof req.narrate !== 'boolean') throw refuse('No draft was made: the narration option is invalid.');
  if (req.voice !== undefined && (typeof req.voice !== 'string' || !EL_VOICE.test(req.voice))) throw refuse('No draft was made: pick an ElevenLabs voice. Motion videos are not narrated by any other voice.');
  if (req.module !== undefined && typeof req.module !== 'string') throw refuse('No draft was made: the module is invalid.');
  const rid = req.script.recording?.id;
  if (typeof rid !== 'string' || !RECORDING_ID.test(rid)) throw refuse('No draft was made: the recording id is invalid.');
  const captures = req.script.steps.filter((s) => s && s.capture !== false);
  if (!captures.length) throw refuse('No draft was made: the recording has no captured slides.');
  for (const s of captures) {
    const pre = s.media?.pre;
    if (typeof pre !== 'string' || !/^[A-Za-z0-9_-]+\.png$/.test(pre)) throw refuse('No draft was made: a screenshot reference is invalid.');
  }
  const keys = captures.map((s) => stepKey(s));
  if (keys.some((k) => !/^[A-Za-z0-9_-]+\.png$/.test(k))) throw refuse('No draft was made: a screenshot reference is invalid.');
  if (new Set(keys).size !== keys.length) throw refuse('No draft was made: the recording repeats a capture key.');
  return req;
}

export function validateBuiltAssets(staging, plan, built, expectedVoice) {
  if (built.voice !== expectedVoice || !EL_VOICE.test(built.voice) || typeof built.model !== 'string' || !built.model) throw refuse('No draft was made: the returned narration voice does not match the chosen voice.');
  if (!Array.isArray(built.slides) || built.slides.length !== plan.length) throw refuse('No draft was made: the built slides do not match the recording.');
  const ids = new Set();
  const asset = (ref) => {
    if (typeof ref !== 'string' || !ref.startsWith('assets/') || path.isAbsolute(ref) || ref.split(/[\\/]/).some((v) => v === '..' || v === '.' || !v)) throw refuse('No draft was made: a built asset path is invalid.');
    try {
      const abs = path.resolve(staging, ref), real = fs.realpathSync(abs), root = fs.realpathSync(staging), relTo = path.relative(root, real);
      if (relTo.startsWith('..') || path.isAbsolute(relTo) || fs.lstatSync(abs).isSymbolicLink() || !fs.statSync(real).isFile() || !fs.statSync(real).size) throw new Error('outside');
    } catch { throw refuse('No draft was made: a built asset is missing or outside the draft.'); }
  };
  for (const [i, s] of built.slides.entries()) {
    if (s?.id !== plan[i].id || ids.has(s.id)) throw refuse('No draft was made: built slide ids do not match the recording.');
    ids.add(s.id); asset(s.image); if (s.audio) asset(s.audio);
    if (!s.viewport || !Number.isSafeInteger(s.viewport.width) || !Number.isSafeInteger(s.viewport.height) || s.viewport.width <= 0 || s.viewport.height <= 0) throw refuse('No draft was made: a built slide has no image dimensions.');
    if (!Number.isFinite(s.dur) || s.dur <= 0 || !Number.isFinite(s.audioDur) || s.audioDur < 0) throw refuse('No draft was made: a built slide has invalid timing.');
  }
  asset(built.cards?.logo); asset(built.cards?.support);
  return built;
}

// Every take that cost (or could have cost) characters must be a committed journal receipt of this build, for this
// scene, voice and model, with the same character count. A direct cache hit has no receipt and must be free.
function matchReceipts(built, journal, buildId) {
  const byOp = new Map((journal || []).map((e) => [e.operationId, e]));
  for (const s of built.slides) {
    if (!s.audio) continue;
    if (!s.operationId) {
      if (!s.cached || s.characters !== 0) throw refuse(`No draft was made: the narration for ${s.id} has no confirmed charge.`);
      continue;
    }
    const e = byOp.get(s.operationId);
    if (!e || e.status !== 'committed' || e.buildId !== buildId || e.sceneId !== s.id || e.voice !== built.voice || e.model !== built.model || e.characters !== s.characters) {
      throw refuse(`No draft was made: the narration charge for ${s.id} does not match its receipt.`);
    }
  }
}

// The same loop as the bridge's POST /translate: only missing or stale lines, 25 a call so each reply stays clean JSON.
export async function translateMissing(script, language, run, { signal } = {}) {
  const ask = translationRequest(script, language, { only: 'missing' });
  let translation = script.translations?.[language] || {}, work = script;
  for (let i = 0; i < Math.max(1, ask.items.length); i += 25) {
    if (signal?.aborted) throw Object.assign(new Error('The build was cancelled. No draft was made.'), { cancelled: true });
    const part = { title: ask.title && i === 0, items: ask.items.slice(i, i + 25) };
    if (!part.title && !part.items.length) break;
    translation = applyTranslation(work, language, part, parseTranslationReply(await run(buildTranslationPrompt(work, part, language), { signal })));
    work = { ...work, translations: { ...(work.translations || {}), [language]: translation } };
  }
  return translation;
}

function parseSpendLine(line) {
  const m = /^\[build\] spent (\d+) unresolved (\d+)$/.exec(String(line).trim());
  return m ? { spent: Number(m[1]), unresolvedCharges: Number(m[2]) } : null;
}

export function parseBuildLine(line) {
  const spend = parseSpendLine(line);
  if (spend) return spend;
  const m = /^\[build\] (?:phase: (.+)|(slides|lines) (\d+)\/(\d+)|need (\d+)(?: left (\d+))?)$/.exec(String(line).trim());
  if (!m) return null;
  if (m[1]) return { phase: m[1] };
  if (m[2]) return { [m[2]]: { done: Number(m[3]), total: Number(m[4]) } };
  return { characters: Number(m[5]), creditsLeft: m[6] === undefined ? null : Number(m[6]) };
}

// renderer/motion_build.py as a child: request on stdin, "[build] ..." progress on stderr, one JSON line on stdout.
// tts.py reads the ElevenLabs key from .env itself; the two variables here pick the voice and forbid any other.
export function pythonBuild(root, env = () => process.env) {
  return (request, { onLine = () => {}, signal } = {}) => new Promise((resolve) => {
    if (signal?.aborted) return resolve({ ok: false, cancelled: true, error: 'The build was cancelled.' });
    const venv = path.join(root, '.venv', 'bin', 'python');
    const py = spawn(fs.existsSync(venv) ? venv : 'python3', ['-m', 'renderer.motion_build'], {
      cwd: root, detached: true, env: { ...env(), NARRATION_VOICE: request.voice, NARRATION_STRICT: '1' },
    });
    let out = '', pending = '', last = '', killTimer = null;
    const killGroup = (sig) => { try { if (py.pid) process.kill(-py.pid, sig); } catch (e) { if (e.code !== 'ESRCH') last = e.message; } };
    const stop = () => {
      killGroup('SIGTERM');
      if (!killTimer) { killTimer = setTimeout(() => killGroup('SIGKILL'), 3000); killTimer.unref?.(); }
    };
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop(); // covers abort between the initial check and listener installation
    py.stdout.on('data', (d) => { out += d; });
    py.stderr.on('data', (d) => {
      pending += String(d);
      const lines = pending.split('\n'); pending = lines.pop();
      for (const line of lines) { if (line) { last = line; onLine(line); } }
    });
    py.stdin.on('error', (e) => { last = e.message; }); // EPIPE is a failed result, not an unhandled event
    py.on('error', (e) => { last = e.message; });
    py.on('close', (code) => {
      if (pending) { last = pending; onLine(pending); }
      if (signal?.aborted || code !== 0) killGroup('SIGKILL'); // do not clear the escalation while a descendant survives
      clearTimeout(killTimer); signal?.removeEventListener('abort', stop);
      if (signal?.aborted) return resolve({ ok: false, cancelled: true, error: 'The build was cancelled.' });
      try {
        const result = JSON.parse(out.trim().split('\n').pop());
        resolve(code === 0 && result.ok ? result : { ...result, ok: false, error: result.error || `the builder exited ${code}` });
      } catch { resolve({ ok: false, error: last || 'the build stopped without saying why' }); }
    });
    py.stdin.end(JSON.stringify(request));
  });
}

// req: { script, voice, language, output, module, narrate, operationId }. deps: everything that reaches outside this file.
// Resolves { id, name, dir, spec, script, costs, notices }, or rejects with an Error whose message says what was not done
// (.refusal is true for a refusal, .cancelled for a cancel). Either way no partial published project is left; a work folder
// whose narration charges are unresolved is kept hidden as recovery evidence, with the journal.
export async function buildDraft(req, deps = {}) {
  const { root = ROOT, id = newDraftId(), narrate = null, claude = null, fetchRecording = async () => 0, resolveModule = async () => '', safeName = safe,
    formatHumanTitle = (t) => String(t).replace(/\s+/g, ' ').trim(), onProgress = () => {}, now = () => new Date().toISOString(), signal = null, alive = processAlive,
    preparedDrawn = null } = deps;   // M5 only (server-side): stepKey -> drawn record (checkDrawnRecord); never from a request body
  const runPython = deps.runPython || pythonBuild(root);
  const cancelled = () => Object.assign(refuse('The build was cancelled. No draft was made.'), { cancelled: true });
  const halt = () => { if (signal?.aborted) throw cancelled(); };
  halt();
  validateBuildRequest(req);
  const voice = String(req.voice || '');
  if (!EL_VOICE.test(voice)) throw refuse('No draft was made: pick an ElevenLabs voice. Motion videos are not narrated by any other voice.');
  if (typeof id !== 'string' || !DRAFT_ID.test(id)) throw refuse('No draft was made: that draft id cannot be used.');
  const final = path.join(draftsDir(root), id), staging = stagingOf(root, id);
  if (fs.existsSync(final) || fs.existsSync(staging)) throw refuse('No draft was made: that draft id cannot be used.');
  const language = normalizeLanguage(req.language), script = structuredClone(req.script);
  const drawnRecords = preparedDrawn instanceof Map && preparedDrawn.size ? preparedDrawn : null;
  // A drawn step only ever comes from Studio's own drawing (preparedDrawn); a request that merely claims one is refused.
  if (!drawnRecords && script.steps.some((s) => s?.drawn === true)) throw refuse('No draft was made: this recording has a drawn screen, and drawn screens are only built from Studio\'s own drawing in Record with Claude.');
  if (drawnRecords) {
    for (const [key, rec] of drawnRecords) checkDrawnRecord(key, rec);
    if (normalizeLanguage(req.language) !== 'en') throw refuse('No draft was made: a video with a drawn screen is English only for now.');
  }
  const wantsArticle = req.output === 'video+article';
  const output = wantsArticle && language === 'en' ? 'video+article' : 'video';
  const notices = wantsArticle && language !== 'en' ? ['Spanish videos are video only, so no Pylon article will be made for this one.'] : [];

  onProgress({ phase: 'Checking the recording' });
  const recordingId = script.recording.id;
  // An earlier build of this recording that is still running, or that left unresolved work behind, comes first.
  const recovered = recoverStaging(root, { alive });
  for (const name of recovered.held) {
    let meta = null;
    try { meta = readRequiredJson(path.join(draftsDir(root), name, 'build.json')); } catch { /* held for inspection; the journal check below still applies */ }
    if (meta?.recordingId === recordingId) throw refuse('No draft was made: an earlier build of this recording is still running or stopped with unresolved work. Your recording is saved.');
  }
  unclaimedSpend(root, recordingId);   // refuses a corrupt journal or an unresolved earlier charge before anything is asked or paid
  halt();
  const recordingDir = path.join(root, 'out', '_recordings', recordingId);
  try { await fetchRecording(script); } catch { /* the check below names whatever is still missing */ }
  try { assertRecordingIntegrity(script, recordingDir); } catch (e) { throw refuse(`No draft was made: ${e.message}`); }

  const captured = script.steps.filter((s) => s && s.capture !== false && s.media?.pre);
  if (req.narrate ?? !captured.some((s) => (s.narration || '').trim())) {
    onProgress({ phase: 'Writing narration' });
    let lines;
    try { if (!narrate) throw new Error('the narration writer is not available here'); lines = await narrate(script, { signal }); }
    catch (e) {
      if (signal?.aborted) throw cancelled();
      throw refuse(`No draft was made: the narration could not be written (${String(e?.message || e).slice(0, 300)}). Your recording is saved.`);
    }
    if (!Array.isArray(lines)) throw refuse('No draft was made: the narration could not be written (no lines came back). Your recording is saved.');
    // As the panel does after "Stop & draft narration": a written line becomes the step's narration and its caption;
    // a step the writer left silent keeps what it had.
    script.steps.forEach((s, i) => { const line = String(lines[i] || '').trim(); if (line) { s.narration = line; s.caption = line; } });
    halt();
  }

  const title = formatHumanTitle(script.title || script.name || 'Untitled walkthrough'), baseName = safeName(title);
  const module = req.module || (await resolveModule(baseName, script)) || '';
  halt();
  let source = script;                                                        // the script whose words the slides carry
  if (language !== 'en') {
    onProgress({ phase: 'Translating to Spanish' });
    try {
      const translation = await translateMissing(script, language, claude || (async () => { throw new Error('the translator is not available here'); }), { signal });
      script.translations = { ...(script.translations || {}), [language]: { ...translation, voice } };
      source = buildLocalizedScript(script, language);                         // throws, naming the lines, when any is untranslated
    } catch (e) {
      if (signal?.aborted || e?.cancelled) throw cancelled();
      throw refuse(`No draft was made: the Spanish version is not complete (${String(e?.message || e).slice(0, 300)}).`);
    }
    halt();
  }
  // script.json is the regular (English) script. Extra FX is a classic-render switch; Motion has no such setting.
  Object.assign(script, { name: baseName, title, module, engine: 'motion', updatedAt: now(), ...(language === 'en' ? { voice } : {}) });
  delete script.fx;

  const plan = drawnRecords ? planChatSlides(source, drawnRecords) : planSlides(source);
  if (!plan.length || new Set(plan.map((p) => p.stepId)).size !== plan.length) throw refuse('No draft was made: the recording has no captured slides or repeats a capture key.');
  if (!plan.some((p) => !p.drawn)) throw refuse('No draft was made: every slide would be drawn; at least one real capture is needed.');
  const scriptByCapture = new Map(script.steps.filter((s) => s && ((s.capture !== false && s.media?.pre) || s.drawn === true)).map((step) => [stepKey(step), step]));
  for (const p of plan) {
    const step = scriptByCapture.get(p.stepId);
    if (!step) throw refuse(`No draft was made: slide ${p.id} has no matching script step.`);
    step.motionSceneId = p.id;
    if (p.drawn) { step.motionSource = 'drawn'; delete step.motionCapture; continue; }
    step.motionCapture = `assets/captures/${p.stepId}`;                       // project-relative: the original, unpadded screenshot
  }
  halt();
  fs.mkdirSync(draftsDir(root), { recursive: true });
  try { fs.mkdirSync(staging); } catch { throw refuse('No draft was made: that draft id cannot be used.'); }
  let carried = 0, workerRan = false;
  try {
    writeJson(path.join(staging, 'build.json'), { recordingId, buildId: id, ownerPid: process.pid });
    fs.mkdirSync(path.join(staging, 'assets', 'captures'), { recursive: true });
    // Drawn screens: the server's PNG (hash re-checked above) into assets/drawn/<sha>.png; the builder fits it from there.
    const drawnSources = {}, drawnMeta = new Map();
    for (const p of plan.filter((x) => x.drawn)) {
      const rel = `assets/drawn/${p.drawn.sha256}.png`;
      fs.mkdirSync(path.join(staging, 'assets', 'drawn'), { recursive: true });
      if (!fs.existsSync(path.join(staging, rel))) fs.writeFileSync(path.join(staging, rel), p.drawn.png, { flag: 'wx' });
      drawnSources[p.id] = rel;
      drawnMeta.set(p.id, { html: p.drawn.html, reason: p.drawn.reason, references: p.drawn.references, label: p.drawn.label || 'Drawn, not captured', image: rel });
    }
    for (const p of plan) {
      if (p.drawn) continue;
      const sourcePng = path.join(recordingDir, path.basename(p.step.media.pre)), targetPng = path.join(staging, 'assets', 'captures', p.stepId);
      const unsafe = () => refuse(`No draft was made: the original screenshot for ${p.id} could not be copied safely.`);
      try {
        if (fs.lstatSync(sourcePng).isSymbolicLink()) throw unsafe();
        fs.copyFileSync(sourcePng, targetPng, fs.constants.COPYFILE_EXCL);
        const head = Buffer.alloc(8), fd = fs.openSync(targetPng, 'r');
        try { fs.readSync(fd, head, 0, 8, 0); } finally { fs.closeSync(fd); }
        if (!head.equals(PNG_SIGNATURE)) throw unsafe();
      } catch { throw unsafe(); }
    }
    halt();
    carried = unclaimedSpend(root, recordingId).reduce((n, e) => n + e.characters, 0);   // earlier builds' confirmed, unclaimed charges
    onProgress({ spent: carried, unresolvedCharges: 0 });
    workerRan = true;
    // A drawn step reaches the builder with its measured box in the drawing's own pixels and its file named by
    // drawnSources (relative to the draft); a captured step can never carry a drawn source.
    const pySteps = plan.map((p) => (p.drawn
      ? { ...p.step, id: p.id, media: { pre: path.basename(drawnSources[p.id]) }, target: { bbox: { x: p.drawn.target.x, y: p.drawn.target.y, w: p.drawn.target.width, h: p.drawn.target.height }, viewport: { w: p.drawn.viewport.width, h: p.drawn.viewport.height } } }
      : { ...p.step, id: p.id }));
    const built = await runPython({ dir: staging, recordingDir, recordingId, buildId: id, spendFile: carryFile(root, recordingId), voice, language, module,
      captionsFromNarration: !!source.captionsFromNarration, steps: pySteps, ...(Object.keys(drawnSources).length ? { drawnSources } : {}) },
    { onLine: (line) => { const p = parseBuildLine(line); if (p) onProgress('spent' in p ? { ...p, spent: carried + p.spent } : p); }, signal });
    if (!built?.ok) throw built?.cancelled || signal?.aborted ? cancelled() : refuse(`No draft was made: ${built?.error || 'the build stopped without saying why'}`);
    halt();
    validateBuiltAssets(staging, plan, built, voice);
    const journal = journalFor(root, recordingId, id);
    if (journal === null) throw refuse('No draft was made: the narration spend journal could not be read.');
    matchReceipts(built, journal, id);
    onProgress({ phase: 'Putting the video together' });
    const name = localizedName(baseName, language);
    const spec = specFromBuild({ id, name, title: language === 'en' ? title : source.title, module, language, output, voice, script, plan, built, drawnMeta });
    const cacheOnly = spendEntries(built, now(), 'build', id).filter((e) => e.operationId.startsWith('cache:'));
    const unclaimed = unclaimedSpend(root, recordingId);
    const earlier = unclaimed.filter((e) => !journal.some((j) => j.operationId === e.operationId));
    if (earlier.length) notices.push(`${earlier.reduce((n, e) => n + e.characters, 0)} ElevenLabs characters from an earlier build of this recording that did not finish are counted in this draft's costs.`);
    const costs = addSpend(null, [...unclaimed, ...cacheOnly]);
    fs.rmSync(path.join(staging, 'build.json'), { force: true });
    fs.rmSync(path.join(staging, 'worker.json'), { force: true });
    writeJson(path.join(staging, 'spec.json'), spec);
    writeJson(path.join(staging, 'script.json'), script);
    writeJson(path.join(staging, 'costs.json'), costs);
    halt();
    fs.renameSync(staging, final);                                            // the draft exists from here, whole
    // Nothing after this line may fail the build: the journal is kept on purpose (costs.json claims its receipts).
    try { onProgress({ spent: costs.characters, unresolvedCharges: 0 }); } catch { /* reporting only */ }
    return { id, name, dir: final, spec, script, costs, notices };
  } catch (e) {
    let err = e instanceof Error ? e : new Error(String(e));
    if (!err.refusal) err = Object.assign(refuse(`No draft was made: ${err.message}`), { cancelled: !!err.cancelled });
    if (!fs.existsSync(staging)) throw err;                                   // nothing of this build is left to account for
    const mine = journalFor(root, recordingId, id);
    const unresolved = mine === null ? null : mine.filter((x) => x.status !== 'committed').length;
    const paid = (mine || []).filter((x) => x.status === 'committed').reduce((n, x) => n + x.characters, 0);
    try { onProgress({ spent: carried + paid, unresolvedCharges: unresolved ?? 1 }); } catch { /* reporting only */ }
    let worker = null;
    try { worker = fs.existsSync(path.join(staging, 'worker.json')) ? readRequiredJson(path.join(staging, 'worker.json')) : null; } catch { worker = { pid: -1, unreadable: true }; }
    const workerStopped = !worker || (!worker.unreadable && !alive(worker.pid, true));
    if (unresolved === 0 && workerStopped) fs.rmSync(staging, { recursive: true, force: true });
    else {
      // Keep the hidden work folder and the journal: a charge may have been made that no receipt confirms.
      throw Object.assign(refuse('No draft was made: a narration charge is unresolved. Your recording is saved.'), { cancelled: !!err.cancelled, unresolved: true });
    }
    if (paid && workerRan) err.message += ` ${paid} ElevenLabs characters were used before it stopped. Those lines are kept on this Mac, so building again does not pay for them twice.`;
    throw err;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), opt = (flag, dflt) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : dflt);
  const file = args.find((a) => a.endsWith('.json'));
  if (!file) { console.error('usage: node tools/motion-build.mjs scripts/<name>.script.json [--voice el:<id>] [--language es] [--output video+article]'); process.exit(2); }
  const script = JSON.parse(fs.readFileSync(file, 'utf8'));
  try {
    const r = await buildDraft({ script, voice: opt('--voice', script.voice), language: opt('--language', 'en'), output: opt('--output', 'video'), module: script.module || '', narrate: false, operationId: crypto.randomUUID() },
      { onProgress: (p) => console.error(`[build] ${JSON.stringify(p)}`) });
    console.log(JSON.stringify({ id: r.id, dir: path.relative(ROOT, r.dir), name: r.name, characters: r.costs.characters, notices: r.notices }));
  } catch (e) { console.error(e.message); process.exit(e.refusal ? 2 : 1); }
}
