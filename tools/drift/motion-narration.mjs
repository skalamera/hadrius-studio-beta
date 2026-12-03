// M7 P9: automatic Motion NARRATION repair (same-intent rewrite of the drifted lines), voiced in the video's own voice,
// retimed, and separately certified. Reached only through renderMotionRepair/certifyMotionResult when the reviewed,
// prepared selection carries an approved narration rewrite, i.e. only behind KBS_DRIFT_MOTION=1 + KBS_STUDIO_V2=1.
//
//   renderMotionNarrationRepair({repo, name, changes, narration, out, voiceCharacters, voiceJournal}, deps)
//   certifyMotionNarrationResult({repo, name, out, release}, deps)
//
// Inputs. `narration` = [{sceneId, old, new, proof:{review, verification, bindingDigest?}}]: the classic drift narration
// review's rewrite (the same independent author + current-image verifier and budget classic narration repairs use;
// no new model call happens here), joined to a slide by motionSceneId. `old` must be the published spoken line exactly.
// `changes` = optional approved recaptures (combined visual + narration repair in one job).
//
// Render. Exact control first (the frozen published project must reproduce the published MP4). Then ONLY the changed
// lines are voiced (renderer/motion_voice_drift.py: the published spec's voice, proven by every frozen take; balance and
// allowance checked before any spend; journaled paid calls); unchanged takes stay the frozen bytes. A changed scene's
// length changes by the take's length difference rounded UP to whole 0.1 s steps (3 frames at 30 fps; exact in the
// spec's 3-decimal grid), so every later scene moves by a whole number of frames. Nothing else in the spec changes.
//
// Certify (scene-aligned; exact wherever exactness is possible; never a similarity floor; never caller ranges):
//   - control decodes equal to the published MP4 (frames, PTS, audio packets, PCM);
//   - candidate spec/script = published + exactly the approved lines/takes/derived lengths (+ approved images);
//   - retime map derived from the two frozen player timelines: every unchanged scene keeps its own timing and moves by
//     a whole number of frames (0 before the first changed scene);
//   - PICTURE: every frame of every unchanged scene is drawn pixel-identically by the frozen player at its derived
//     offset (lossless screenshots, same capture regime as the renderer, identical relative page partitions);
//     the candidate's decoded frames equal the published ones exactly for the derived stable prefix (before the first
//     changed scene / moved worker boundary minus the pinned encoder lookahead); and the candidate MP4 is exactly what
//     the pinned renderer makes from the certified project (an independent re-render decodes equal: frames, PTS, audio)
//     so the next weekly control can reproduce it. The decoded frames of shifted scenes are NOT equal to the published
//     ones at the offset and cannot be with this renderer (x264 places GOPs at fixed frame positions and the worker
//     page partition moves); that is measured and recorded, not hidden.
//   - SOUND (renderer/motion_drift_qa.py audio): control-style reproduction of the published AND candidate soundtracks
//     bit for bit, music bed same source/positions, voice stem equal per unchanged line at its offset, unchanged takes
//     byte-identical, new takes same format and loudness range as the neighbours;
//   - WORDS (renderer/motion_drift_qa.py transcript): candidate-bound offline ASR; old-only words or low recall hold.
// Any unproven part is a named MotionHold with a plain-English reason (motion-holds.mjs).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { MotionHold, hold, canon, sha256, MOTION_WORKERS, assertNoCallerScope, assertLanguage, strictKeys, validateMotionCertificate,
  validateMotionRelease, validateNarrationTextReplacements } from './motion-contracts.mjs';
import { resolvePublishedSnapshot } from './motion-inputs.mjs';
import { buildRenderRoot, verifyRenderRoot, loadEvidence, compareEvidence, statTree, diffTrees } from './motion-probe.mjs';
import { validateMotionPatch, fitRecaptures, buildCandidateSpec, buildCandidateScript, stageCandidate } from './motion-patch.mjs';
import { encoderGuardProfile, frameRuns, runsToFrames } from './motion-scope.mjs';
import { renderOnce } from './motion-render-repairs.mjs';
import { rendererIdentity, assetHashes } from '../motion-publish.mjs';
import { narrationEdits, specVersion } from '../motion-spec.mjs';
import { recordSpend } from '../motion-build.mjs';

const check = (ok, code, detail) => { if (!ok) hold(code, detail); };
const hashFile = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const textSha = (s) => sha256(Buffer.from(String(s), 'utf8'));
const round3 = (n) => Math.round(n * 1000) / 1000;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export const NARRATION_MODE = 'same-intent';
/** Retime quantum: 0.1 s. At 30 fps that is 3 whole frames and it is exact in the spec's millisecond grid. */
export const RETIME_STEP_MS = 100;
export const NARRATION_FPS = 30;
const MIN_SCENE = 1.9;   // motion-spec applyTake's floor (HOLD_NO_NARRATION)

// ------------------------------------------------------------------------------------------- binding the approved lines
/** The classic narration review's same-intent proof (render-repairs.mjs independently_verified_narration_required). */
export function sameIntentProofOk(proof, text) {
  return isObj(proof) && proof.review?.narration?.status === 'rewrite' && proof.review.narration.suggestedNarration === text
    && proof.verification?.narration?.text === text && proof.verification.narration.preservesIntent === true;
}

/**
 * Bind approved narration rewrites to the frozen published video. Holds before any render or spend:
 * no independent author+verifier proof, unknown/drawn slide, silent<->spoken, the old text is not the published spoken
 * line (in spec AND shared script), a distinct on-screen caption, duplicate slides, non-English.
 */
export function validateNarrationChanges({ snap, narration }) {
  assertNoCallerScope(narration, 'narration');
  check(Array.isArray(narration) && narration.length > 0, 'motion_noop', 'no narration change');
  assertLanguage(snap.spec.language, 'spec.language');
  check(typeof snap.spec.voice === 'string' && snap.spec.voice.length > 0, 'motion_voice_unproven', 'the published spec names no voice');
  check((snap.spec.fps || NARRATION_FPS) === NARRATION_FPS, 'motion_retime_scope_unproved', `fps ${snap.spec.fps}: the retime step is only whole frames at ${NARRATION_FPS} fps`);
  const captionsMirror = (snap.spec.captions || 'narration') === 'narration';
  const seen = new Set();
  return narration.map((c, i) => {
    strictKeys(c, ['sceneId', 'old', 'new', 'proof'], [], `narration[${i}]`);
    check(typeof c.sceneId === 'string' && !seen.has(c.sceneId), 'motion_narration_mapping_invalid', `slide ${c.sceneId} changed twice`); seen.add(c.sceneId);
    const scene = snap.spec.scenes.find((s) => s.id === c.sceneId);
    check(scene && scene.type === 'step', 'motion_narration_mapping_invalid', `slide ${c.sceneId} is not a slide of the published video`);
    const row = snap.scenes.find((r) => r.sceneId === c.sceneId);
    check(row && row.source === 'capture', 'motion_drawn_change_unproved', `slide ${c.sceneId} is drawn`);
    check(typeof c.old === 'string' && typeof c.new === 'string', 'motion_narration_mapping_invalid', `slide ${c.sceneId}: text`);
    const spoken = String(scene.narration || '');
    check(!!scene.audio && spoken.trim().length > 0 && spoken.trim() === String(scene.audioText || '').trim(), 'motion_narration_mapping_invalid',
      `slide ${c.sceneId}: the published slide has no voiced line (adding narration is not a same-intent repair)`);
    check(c.new.trim().length > 0, 'motion_narration_mapping_invalid', `slide ${c.sceneId}: removing narration is not a same-intent repair`);
    check(c.old === spoken, 'motion_narration_mapping_invalid', `slide ${c.sceneId}: the reviewed line is not the published spoken line`);
    check(c.new !== c.old && c.new.trim() !== c.old.trim(), 'motion_noop', `slide ${c.sceneId}: the new line is the old line`);
    const step = snap.script.steps[row.scriptIndex];
    if (step && Object.hasOwn(step, 'narration')) check(step.narration === c.old, 'motion_narration_mapping_invalid', `slide ${c.sceneId}: the script and the video speak different lines`);
    if (!captionsMirror && scene.caption) check(scene.caption === c.old, 'motion_narration_mapping_invalid', `slide ${c.sceneId}: its on-screen caption is its own text and needs its own approved replacement`);
    check(sameIntentProofOk(c.proof, c.new), 'motion_narration_review_unverified', `slide ${c.sceneId}`);
    return { sceneId: c.sceneId, scriptIndex: row.scriptIndex, old: c.old, new: c.new, oldSha256: textSha(c.old), newSha256: textSha(c.new),
      proofSha256: sha256(canon(c.proof)), captionFollows: !captionsMirror && !!scene.caption };
  });
}

/** The prepared (reviewed) selection -> approved narration rewrites, joined by motionSceneId. Visual-only actions -> []. */
export function narrationFromPrepared({ job, repair, snap, detection = null }) {
  check(repair && Array.isArray(repair.actions), 'motion_result_invalid', 'prepared repair has no actions');
  return repair.actions.filter((a) => a.newNarration != null || a.narrationChange).map((a) => {
    const nc = a.narrationChange;
    check(isObj(nc) && typeof nc.oldText === 'string' && typeof nc.newText === 'string' && nc.newText === a.newNarration, 'motion_narration_review_unverified', `step ${a.index + 1}`);
    const replayed = (detection || snap.script).steps.find((s) => s.index === a.index);
    check(replayed && typeof replayed.motionSceneId === 'string', 'motion_scene_mapping_invalid', `step ${a.index + 1} has no slide`);
    const st = job?.steps?.find((s) => s.index === a.index)?.semanticRepair;
    const proof = { review: st?.review ?? null, verification: st?.verification ?? null, ...(nc.bindingDigest ? { bindingDigest: nc.bindingDigest } : {}) };
    return { sceneId: replayed.motionSceneId, old: nc.oldText, new: nc.newText, proof };
  });
}

/** New scene length: old length + the take-length difference rounded UP to whole 0.1 s steps. */
export function retimedDuration({ dur, audioDur, newAudioDur }) {
  for (const v of [dur, audioDur, newAudioDur]) check(Number.isFinite(v) && v > 0, 'motion_retime_scope_unproved', 'take/scene length');
  const steps = Math.ceil(Math.round((newAudioDur - audioDur) * 1000) / RETIME_STEP_MS);
  const next = Math.round(dur * 1000 + steps * RETIME_STEP_MS) / 1000;
  check(next >= MIN_SCENE, 'motion_retime_scope_unproved', `the scene would be shorter than ${MIN_SCENE}s`);
  return { dur: next, shiftSeconds: (steps * RETIME_STEP_MS) / 1000, shiftFrames: Math.round(steps * RETIME_STEP_MS * NARRATION_FPS / 1000) };
}

/** Published spec + exactly the approved lines, their new takes and derived lengths (+ caption when it is the line). */
export function applyNarration({ spec, bound, takes }) {
  const out = structuredClone(spec);
  for (const b of bound) {
    const s = out.scenes.find((x) => x.id === b.sceneId), t = takes[b.sceneId];
    check(s && t && typeof t.audio === 'string' && Number.isFinite(t.audioDur), 'motion_narration_mapping_invalid', `slide ${b.sceneId}: no new take`);
    const r = retimedDuration({ dur: s.dur, audioDur: s.audioDur, newAudioDur: round3(t.audioDur) });
    Object.assign(s, { narration: b.new, audioText: b.new.trim(), audio: t.audio, audioDur: round3(t.audioDur), dur: r.dur });
    if (b.captionFollows) s.caption = b.new;
  }
  return out;
}
const NARRATION_FIELDS = ['narration', 'audioText', 'audio', 'audioDur', 'dur', 'caption'];
/** Full normalized comparison: only the approved scenes' narration fields (and approved images/boxes) differ. */
export function assertOnlyNarrationChanges({ baselineSpec, candidateSpec, narrationScenes, imageScenes = [] }) {
  const strip = (spec) => ({ ...spec, scenes: spec.scenes.map((s) => Object.fromEntries(Object.entries(s).filter(([k]) =>
    !(narrationScenes.includes(s.id) && NARRATION_FIELDS.includes(k)) && !(imageScenes.includes(s.id) && ['image', 'target'].includes(k))))) });
  check(canon(strip(baselineSpec)) === canon(strip(candidateSpec)), 'motion_candidate_spec_tampered', 'the candidate spec changes more than the approved slides\' narration/take/length (and image)');
  check(candidateSpec.scenes.map((s) => s.id).join() === baselineSpec.scenes.map((s) => s.id).join(), 'motion_candidate_spec_tampered', 'scene order');
  return true;
}
export function applyNarrationToScript({ script, bound }) {
  const out = structuredClone(script);
  for (const b of bound) { const st = out.steps[b.scriptIndex]; if (st && Object.hasOwn(st, 'narration')) st.narration = b.new; }
  return out;
}

// ------------------------------------------------------------------------------------------- retime map (pure)
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;
/**
 * The frozen player's camera hand-off, pinned to its exact source lines (renderer/motion/player.html): the next step's
 * camera sets off from the PREVIOUS step's end view, which includes that step's slow drift, and the drift depends on the
 * step's length. So a retimed step changes the next step's first camera move [start, start + move) -- a chain effect of
 * the approved change, exactly like the visual-only scope's camera hand-off. Any other player is unmeasured: hold.
 */
export const PLAYER_HANDOFF_PINS = Object.freeze([
  "const CAM = { maxZoom: 1.6, drift: 0.025, driftRate: 0.006, move: 1.1, ...(spec.camera || {}) };",
  "s.move = Math.min(s.move ?? CAM.move, (s.out - s.start) * 0.6);",
  "s.m0 = s.start; s.m1 = s.m0 + s.move;",
  "s.drift = Math.min(CAM.drift, CAM.driftRate * Math.max(0, s.out - s.m1));",
  "const endView = (s) => clampView({ ...s.view, z: s.view.z * (1 + s.drift) });",
  "const from = s.prevStep ? endView(s.prevStep) : wide;",
  "const p = ease(ramp(t, s.m0, s.m1));",
]);
export function cameraHandoffRule(playerSource, spec) {
  for (const pin of PLAYER_HANDOFF_PINS) check(typeof playerSource === 'string' && playerSource.includes(pin), 'motion_retime_scope_unproved', 'the frozen player\'s camera hand-off is not the measured one');
  const cam = { maxZoom: 1.6, drift: 0.025, driftRate: 0.006, move: 1.1, ...(spec.camera || {}) };
  return { cam, moves: Object.fromEntries(spec.scenes.filter((s) => s.move != null).map((s) => [s.id, s.move])) };
}
const camMove = (rule, s) => Math.min(rule.moves[s.id] ?? rule.cam.move, (s.out - s.start) * 0.6);
const camDrift = (rule, s) => Math.min(rule.cam.drift, rule.cam.driftRate * Math.max(0, s.out - (s.start + camMove(rule, s))));
/**
 * Derive the scene-aligned frame map from the two frozen player timelines. Unchanged scenes must keep their own timing
 * and move by a whole number of frames; frames showing a changed scene (from its fade-in until the next scene has fully
 * replaced it, plus one guard frame) are the changed region; every other frame maps one-to-one. Nothing is supplied by a
 * caller.
 */
export function deriveRetime({ base, next, changed, fps = NARRATION_FPS, handoff = null }) {
  const ch = new Set(changed);
  check(ch.size > 0, 'motion_noop', 'no changed scene');
  check(base && next && Array.isArray(base.scenes) && Array.isArray(next.scenes), 'motion_trace_invalid', 'timeline');
  check(base.scenes.map((s) => s.id).join() === next.scenes.map((s) => s.id).join(), 'motion_retime_scope_unproved', 'the scenes or their order changed');
  for (const id of ch) check(base.scenes.some((s) => s.id === id), 'motion_retime_scope_unproved', `unknown changed scene ${id}`);
  const shift = {}, shiftFrames = {};
  let seenChanged = false, carried = 0;
  base.scenes.forEach((b, k) => {
    const n = next.scenes[k], s = n.start - b.start, d = s * fps;
    check(near(d, Math.round(d)), 'motion_retime_scope_unproved', `slide ${b.id} would move by a fraction of a frame (${s.toFixed(6)}s)`);
    if (!seenChanged) check(near(s, 0, 1e-9), 'motion_retime_scope_unproved', `slide ${b.id} moved although no changed slide plays before it`);
    else check(near(s, carried), 'motion_retime_scope_unproved', `slide ${b.id} moved by ${s.toFixed(3)}s, not by the changed lines' ${carried.toFixed(3)}s`);
    shift[b.id] = s; shiftFrames[b.id] = Math.round(d);
    if (ch.has(b.id)) {
      check(b.type === n.type && b.type === 'step', 'motion_retime_scope_unproved', `slide ${b.id}`);
      seenChanged = true; carried = (n.end - b.end);
      return;
    }
    const own = (x) => [x.end - x.start, x.out - x.start, x.voiceAt == null ? null : x.voiceAt - x.start];
    const [eb, ob, vb] = own(b), [en, on, vn] = own(n);
    check(near(eb, en) && near(ob, on) && (vb === null ? vn === null : near(vb, vn)) && (b.audio ?? null) === (n.audio ?? null) && (b.audioDur ?? 0) === (n.audioDur ?? 0)
      && b.type === n.type && b.transition === n.transition && near(b.transitionDur ?? 0, n.transitionDur ?? 0), 'motion_retime_scope_unproved',
    `slide ${b.id} changed its own timing, take or transition`);
  });
  const nb = Math.ceil(base.total * fps), nn = Math.ceil(next.total * fps);   // the renderer's own frame count rule
  const tailShift = Math.round((next.total - base.total) * fps);
  // ceil() of two float totals may differ from the whole-frame shift by one frame at the very end: that last frame (on
  // the longer side) has no counterpart and is reported as tail rounding, never compared against a neighbour.
  check(Math.abs((nn - nb) - tailShift) <= 1, 'motion_retime_scope_unproved', 'frame counts do not follow the retime');
  // The camera hand-off from each changed step to the next step, when the changed step's drift actually changed.
  const handed = new Set();
  base.scenes.forEach((b, k) => {
    if (!ch.has(b.id) || b.type !== 'step') return;
    const n = next.scenes[k];
    if (handoff ? near(camDrift(handoff, b), camDrift(handoff, n), 1e-12) : near(b.end - b.start, n.end - n.start, 1e-9)) return;
    check(handoff, 'motion_retime_scope_unproved', `slide ${b.id}: the camera hand-off rule of the frozen player is not available`);
    const j = base.scenes.findIndex((s, i) => i > k && s.type === 'step');
    if (j >= 0) handed.add(base.scenes[j].id);
  });
  const windows = (t) => {
    const out = [];
    t.scenes.forEach((s, k) => {
      if (ch.has(s.id)) {
        const nx = t.scenes[k + 1];
        out.push({ scene: s.id, reason: 'changed narration', range: [s.start, nx ? nx.start + (nx.transitionDur || 0) : t.total] });
      }
      if (handed.has(s.id)) out.push({ scene: s.id, reason: 'camera hand-off from the retimed slide before it', range: [s.start, s.start + camMove(handoff, s)] });
    });
    return out;
  };
  const changedSet = (t, total) => {
    const set = new Set();
    for (const w of windows(t)) for (let f = Math.max(0, Math.floor(w.range[0] * fps) - 1); f < Math.min(total, Math.ceil(w.range[1] * fps) + 1); f++) set.add(f);
    return set;
  };
  const cb = changedSet(base, nb), cn = changedSet(next, nn);
  for (let f = Math.max(0, nn - tailShift); f < nb; f++) cb.add(f);        // tail rounding (at most one frame)
  for (let g = Math.max(0, nb + tailShift); g < nn; g++) cn.add(g);
  const owner = (t, f) => t.scenes.findLast((s) => s.start <= f / fps + 1e-9) || t.scenes[0];
  const pairs = [];
  for (let f = 0; f < nb; f++) {
    if (cb.has(f)) continue;
    const k = owner(base, f), d = shiftFrames[k.id], g = f + d;
    check(!ch.has(k.id) && g >= 0 && g < nn && !cn.has(g), 'motion_retime_scope_unproved', `frame ${f} of slide ${k.id} has no unchanged counterpart`);
    pairs.push([f, g, k.id]);
  }
  const mapped = new Set(pairs.map(([, g]) => g));
  check(mapped.size === pairs.length, 'motion_retime_scope_unproved', 'two published frames map to one candidate frame');
  for (let g = 0; g < nn; g++) if (!cn.has(g)) check(mapped.has(g), 'motion_retime_scope_unproved', `candidate frame ${g} is outside every changed slide but has no published counterpart`);
  check(pairs.length > 0, 'motion_no_protected_frames', 'every frame shows a changed slide');
  const runs = [];
  for (const [f, g] of pairs) {
    const last = runs.at(-1);
    if (last && last.base[1] === f && last.next[1] === g) { last.base[1] = f + 1; last.next[1] = g + 1; } else runs.push({ base: [f, f + 1], next: [g, g + 1], shiftFrames: g - f });
  }
  const sceneFrames = {};
  for (const [, , id] of pairs) sceneFrames[id] = (sceneFrames[id] || 0) + 1;
  for (const s of base.scenes) if (!ch.has(s.id) && s.end - s.start > 2 / fps) check(sceneFrames[s.id] > 0, 'motion_retime_scope_unproved', `slide ${s.id} has no frame outside a changed slide's transition`);
  return { fps, frames: { base: nb, next: nn }, changed: [...ch].sort(), shift, shiftFrames, windows: { base: windows(base), next: windows(next) },
    changedFrames: { base: frameRuns([...cb]), next: frameRuns([...cn]) }, runs, protectedFrames: pairs.length, sceneFrames };
}

/** Body frame where the candidate's decoded frames may start to differ (derived from the pinned renderer, not measured). */
export function decodedPrefixEnd({ retime, encoder, contentOffset, workers = MOTION_WORKERS }) {
  check(workers === MOTION_WORKERS, 'motion_workers_unpinned', `workers=${workers}`);
  const { base: nb, next: nn } = retime.frames;
  let first = Math.min(retime.changedFrames.base[0]?.[0] ?? nb, retime.changedFrames.next[0]?.[0] ?? nn);
  const per = (n) => Math.ceil(n / Math.min(workers, n));
  for (let k = 1; k < workers; k++) if (k * per(nb) !== k * per(nn)) { first = Math.min(first, k * per(nb), k * per(nn)); break; }
  const body = first - encoder.stage1.lookahead - encoder.stage1.bframes;
  const fin = Math.floor(body + contentOffset * retime.fps) - encoder.frameMapSlack - encoder.stage2.lookahead - encoder.stage2.bframes;
  return { bodyFirstAffected: first, finalEnd: Math.max(0, fin) };
}

/** Final-frame bookkeeping of a body run (conservative: one frame trimmed at each edge for the bumper cross-fade map). */
const finalRun = ([a, b], off, total) => [Math.max(0, Math.ceil(a + off) + 1), Math.min(total, Math.floor(b + off) - 1)];

// ------------------------------------------------------------------------------------------- default local deps
const PY = (repo) => (fs.existsSync(path.join(repo, '.venv', 'bin', 'python')) ? path.join(repo, '.venv', 'bin', 'python') : 'python3');
function pyJson(repo, args, input, { timeoutMs = 30 * 60_000, env = {} } = {}) {
  return new Promise((resolve) => {
    const p = spawn(PY(repo), args, { cwd: repo, env: { PATH: process.env.PATH, HOME: process.env.HOME, PYTHONDONTWRITEBYTECODE: '1', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    p.on('close', () => { clearTimeout(t); try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch { resolve({ ok: false, code: 'motion_result_invalid', error: err.trim().split('\n').pop() || 'no result' }); } });
    p.stdin.end(JSON.stringify(input));
  });
}
const asHold = (r, fallback) => { if (!r?.ok) hold(typeof r?.code === 'string' && /^motion_/.test(r.code) ? r.code : fallback, r?.detail || r?.error || 'failed'); return r; };
/** Real voice: renderer/motion_voice_drift.py (ElevenLabs only; balance + allowance before any spend; journaled). */
export async function pythonVoice({ repo, request }) { return asHold(await pyJson(repo, ['-m', 'renderer.motion_voice_drift'], request), 'motion_voice_spend_unresolved'); }
export async function pythonAudioQa({ repo, request }) { return asHold(await pyJson(repo, ['-m', 'renderer.motion_drift_qa', 'audio'], request), 'motion_narration_audio_unproved'); }
export async function pythonTranscript({ repo, request }) { return asHold(await pyJson(repo, ['-m', 'renderer.motion_drift_qa', 'transcript'], request, { env: { HF_HUB_OFFLINE: '1' } }), 'motion_asr_unavailable'); }

async function defaultBrowser() { const { chromium } = await import('playwright'); return chromium.launch(); }
/** The frozen player's own timeline (window.motion.timeline) for a render root's page. */
export async function playerTimeline({ previewPath, spec, launch = defaultBrowser }) {
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: spec.width || 1920, height: spec.height || 1080 }, deviceScaleFactor: 1 });
    await page.goto(`${pathToFileURL(previewPath).href}?render=1`);
    await page.evaluate(() => window.motion.ready);
    return await page.evaluate(() => window.motion.timeline);
  } finally { await browser.close(); }
}
/**
 * Lossless frames of the frozen player exactly as the renderer takes them (seek(f/fps) then a CDP PNG screenshot, same
 * viewport/scale), sha256 of each PNG. Each task runs on its OWN fresh page, so a run and its shifted counterpart are
 * drawn with identical page histories (the renderer's pictures depend on which worker page drew them).
 */
export async function captureFrames({ previewPath, spec, tasks, launch = defaultBrowser, parallel = MOTION_WORKERS }) {
  const fps = spec.fps || NARRATION_FPS, out = new Map();
  const browser = await launch();
  try {
    let next = 0;
    const work = async () => {
      while (next < tasks.length) {
        const [a, b] = tasks[next++];
        const page = await browser.newPage({ viewport: { width: spec.width || 1920, height: spec.height || 1080 }, deviceScaleFactor: 1 });
        try {
          await page.goto(`${pathToFileURL(previewPath).href}?render=1`);
          await page.evaluate(() => window.motion.ready);
          const cdp = await page.context().newCDPSession(page);
          for (let f = a; f < b; f++) {
            await page.evaluate((t) => window.motion.seek(t), f / fps);
            const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true });
            out.set(f, crypto.createHash('sha256').update(Buffer.from(data, 'base64')).digest('hex'));
          }
        } finally { await page.close(); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(parallel, tasks.length) }, work));
  } finally { await browser.close(); }
  return out;
}
/** Split every run into up to `parts` aligned pieces (same relative split points on both sides). */
export function captureTasks(runs, parts = MOTION_WORKERS) {
  const base = [], next = [];
  for (const r of runs) {
    const len = r.base[1] - r.base[0], step = Math.ceil(len / parts);
    for (let a = 0; a < len; a += step) {
      const b = Math.min(len, a + step);
      base.push([r.base[0] + a, r.base[0] + b]); next.push([r.next[0] + a, r.next[0] + b]);
    }
  }
  return { base, next };
}
export const narrationDefaultDeps = (repo) => ({
  voice: (a) => pythonVoice({ repo, ...a }), audioQa: (a) => pythonAudioQa({ repo, ...a }), transcript: (a) => pythonTranscript({ repo, ...a }),
  timeline: (a) => playerTimeline(a), capture: (a) => captureFrames(a),
});

// ------------------------------------------------------------------------------------------- render
export function copyCandidateProject(snap, from, dest, { repo }) {
  // A fresh render root of the frozen inputs, then the candidate's own project files on top (new takes/slides/captures,
  // spec, script, costs); nothing outside the project differs.
  const root = buildRenderRoot(snap, dest, { repo });
  const fromProject = path.join(from, 'out', '_motion', snap.name), toProject = path.join(root.root, 'out', '_motion', snap.name);
  const walk = (dir, rel = '') => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (['_build'].includes(e.name) ? [] : walk(path.join(dir, e.name), `${rel}${e.name}/`)) : [`${rel}${e.name}`]));
  for (const rel of walk(fromProject)) {
    if (rel === 'preview.html' || rel === 'render.json' || rel.endsWith('.motion.mp4')) continue;
    const to = path.join(toProject, rel);
    if (fs.existsSync(to) && hashFile(to) === hashFile(path.join(fromProject, rel))) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(fromProject, rel), to);
  }
  return root;
}

/**
 * narration: [{sceneId, old, new, proof}] (approved), changes: approved recaptures (optional, combined repair).
 * voiceCharacters: the confirmed ElevenLabs allowance for this repair (0 = only cached takes); voiceJournal: durable spend
 * journal for this video (kept across retries; an unresolved charge refuses further voicing).
 */
export async function renderMotionNarrationRepair({ repo, name, changes = [], narration, out, workers = MOTION_WORKERS, voiceCharacters = 0, voiceJournal = null }, deps) {
  const log = deps.log || (() => {});
  check(workers === MOTION_WORKERS, 'motion_workers_unpinned', `workers=${workers}`);
  assertNoCallerScope({ changes, narration }, 'request');
  check(typeof out === 'string' && path.isAbsolute(out), 'motion_unsafe_path', 'out must be absolute');
  check(!fs.existsSync(out), 'motion_output_exists', out);
  check(!path.resolve(out).startsWith(path.join(fs.realpathSync(repo), 'out', '_motion') + path.sep), 'motion_unsafe_path', 'out may not be inside a Motion project');
  for (const k of ['voice', 'duration', 'render', 'decode']) check(typeof deps[k] === 'function', 'motion_result_invalid', `narration repair needs deps.${k}`);
  fs.mkdirSync(out, { recursive: true });
  const result = { schema: 1, kind: 'motion-repair', mode: NARRATION_MODE, name, workers, startedAt: new Date().toISOString(), status: 'running',
    costs: { elevenLabsCharacters: 0, modelCalls: 0, networkCalls: 0 } };
  const write = () => fs.writeFileSync(path.join(out, 'repair.json'), JSON.stringify(result, null, 1) + '\n');
  try {
    const snap = await resolvePublishedSnapshot({ repo, name });
    result.baselineSha256 = snap.baselineSha256; result.publishId = snap.baseline.publishId; result.published = { mp4: snap.baseline.mp4.sha256, spec: snap.baseline.spec.sha256, renderer: snap.renderer };
    const edits = narrationEdits(structuredClone(snap.spec));
    check(edits.revoice.length === 0 && edits.drop.length === 0, 'motion_probe_revoice_required', 'the published narration does not match its takes');
    result.sourceBefore = statTree(snap.projectDir);
    // Bind everything BEFORE any render or spend.
    const bound = validateNarrationChanges({ snap, narration });
    const visual = changes.length ? validateMotionPatch({ baselineSpec: snap.spec, baselineScript: snap.script, scenes: snap.scenes, changes }) : [];
    result.changes = changes;
    result.narrationInput = narration;
    result.narration = { mode: NARRATION_MODE, changes: bound.map((b) => ({ sceneId: b.sceneId, oldSha256: b.oldSha256, newSha256: b.newSha256, proofSha256: b.proofSha256 })),
      textReplacements: validateNarrationTextReplacements(bound.map((b) => ({ sceneId: b.sceneId, old: b.old, new: b.new })), 'narration') };
    write();
    // ---- 1. control ----
    const ctlRoot = buildRenderRoot(snap, path.join(out, 'roots', 'control'), { repo });
    const ctl = await renderOnce({ id: 'control', root: ctlRoot.root, specPath: ctlRoot.specPath, out, render: deps.render, workers, log });
    verifyRenderRoot(snap, ctlRoot.root);
    await deps.decode(snap.mp4Path, path.join(out, 'evidence', 'published'));
    await deps.decode(ctl.mp4, path.join(out, 'evidence', 'control'));
    const pubEv = loadEvidence(path.join(out, 'evidence', 'published')), ctlEv = loadEvidence(path.join(out, 'evidence', 'control'));
    check(pubEv.summary.file.sha256 === snap.baseline.mp4.sha256, 'motion_probe_evidence_invalid', 'decoded published file is not the baseline MP4');
    const cmp = compareEvidence(ctlEv, pubEv);
    result.control = { sha256: ctl.sha256, bytes: ctl.bytes, wallMs: ctl.wallMs, previewSha256: ctl.previewSha256, line: ctl.line, decodedEqual: cmp.decodedEqual, fileEqual: cmp.fileEqual,
      differingFrames: cmp.video.differingFrames, audio: cmp.audio };
    write();
    check(cmp.decodedEqual, 'motion_control_not_baseline', `the unchanged control differs from the published MP4 (${cmp.video.differingFrames} frames; pcm ${cmp.audio.pcmEqual}); nothing voiced or rendered`);
    // ---- 2. approved recaptures (combined repair) ----
    let rows = [];
    if (visual.length) {
      try {
        const fit = await fitRecaptures({ bound: visual, publishedProjectDir: path.join(snap.snapshotRoot, 'out', '_motion', name), baselineSpec: snap.spec, workDir: path.join(out, 'fit'), fit: deps.fit });
        rows = fit.rows;
        result.fit = { control: fit.control.map((r) => ({ sceneId: r.sceneId, fittedSha256: r.fittedSha256, target: r.target })),
          rows: rows.map((r) => ({ sceneId: r.sceneId, image: r.image, fittedSha256: r.fittedSha256, target: r.target, viewport: r.viewport, rawMedia: r.rawMedia, rawSha256: r.rawSha256, input: r.input, source: r.source })) };
      } catch (e) {
        if (!(e instanceof MotionHold) || e.code !== 'motion_noop') throw e;
        result.fit = { control: [], rows: [], noop: true };     // the screenshots fit to the published slides: narration only
      }
      write();
    }
    // ---- 3. voice ONLY the changed lines, in the published voice ----
    const changedIds = new Set(bound.map((b) => b.sceneId));
    const snapProject = path.join(snap.snapshotRoot, 'out', '_motion', name);
    const reference = snap.spec.scenes.filter((s) => s.audio && !changedIds.has(s.id)).map((s) => ({ id: s.id, text: String(s.narration || '').trim(), audio: path.join(snap.snapshotRoot, s.audio) }));
    const operationId = crypto.randomUUID();
    const request = { voice: snap.spec.voice, dir: path.join(out, 'voice'), lines: bound.map((b) => ({ id: b.sceneId, text: b.new.trim() })), reference,
      maxCharacters: voiceCharacters, journal: voiceJournal || path.join(out, 'voice', 'voice-journal.json'), operationId, recordingId: `drift-motion:${name}` };
    const voiced = await deps.voice({ request });
    check(voiced && Array.isArray(voiced.takes) && voiced.takes.length === bound.length, 'motion_voice_unproven', 'the voicer did not return one take per changed line');
    result.voice = { voice: voiced.voice, model: voiced.model, operationId, spent: voiced.spent || 0, need: voiced.need ?? null, creditsBefore: voiced.creditsBefore ?? null, takes: [] };
    result.costs.elevenLabsCharacters = voiced.spent || 0;
    check(voiced.voice === snap.spec.voice, 'motion_voice_unproven', 'the takes were voiced in another voice');
    // ---- 4. candidate root: frozen inputs + new takes + derived lengths (+ fitted slides) ----
    const candRoot = buildRenderRoot(snap, path.join(out, 'roots', 'candidate'), { repo });
    const project = path.join(candRoot.root, 'out', '_motion', name);
    const takes = {};
    for (const b of bound) {
      const t = voiced.takes.find((x) => x.id === b.sceneId);
      check(t && fs.existsSync(t.path) && !fs.lstatSync(t.path).isSymbolicLink() && hashFile(t.path) === t.sha256, 'motion_voice_unproven', `slide ${b.sceneId}: take file`);
      const file = path.basename(t.path);
      check(file.startsWith(`${b.sceneId}-`) && file.endsWith('.mp3'), 'motion_voice_unproven', `slide ${b.sceneId}: take name ${file}`);
      const dest = path.join(project, 'assets', 'takes', file);
      fs.copyFileSync(t.path, dest, fs.constants.COPYFILE_EXCL);
      const audioDur = await deps.duration(dest);
      takes[b.sceneId] = { audio: `out/_motion/${name}/assets/takes/${file}`, audioDur, sha256: t.sha256 };
      result.voice.takes.push({ sceneId: b.sceneId, file, sha256: t.sha256, cached: !!t.cached, characters: t.characters || 0, operationId: t.operationId || null, audioDur: round3(audioDur) });
    }
    let candSpec = rows.length ? buildCandidateSpec({ baselineSpec: snap.spec, name, rows }) : structuredClone(snap.spec);
    candSpec = applyNarration({ spec: candSpec, bound, takes });
    assertOnlyNarrationChanges({ baselineSpec: snap.spec, candidateSpec: candSpec, narrationScenes: [...changedIds], imageScenes: rows.map((r) => r.sceneId) });
    let candScript = rows.length ? buildCandidateScript({ baselineScript: snap.script, rows, bound: visual }) : structuredClone(snap.script);
    candScript = applyNarrationToScript({ script: candScript, bound });
    const staged = stageCandidate({ root: candRoot.root, name, rows, spec: candSpec, script: candScript });
    // The project's ElevenLabs ledger (M2 costs.json format) gets this repair's takes, by:'drift' (cached ones at 0).
    const at = new Date().toISOString();
    recordSpend(project, result.voice.takes.map((t) => ({ operationId: t.operationId || `cache:drift-${operationId}:${t.sceneId}`, at, by: 'drift', sceneId: t.sceneId,
      voice: voiced.voice, model: voiced.model, characters: t.characters, cached: t.cached })));
    result.timing = bound.map((b) => { const o = snap.spec.scenes.find((s) => s.id === b.sceneId), n = candSpec.scenes.find((s) => s.id === b.sceneId);
      return { sceneId: b.sceneId, dur: [o.dur, n.dur], audioDur: [o.audioDur, n.audioDur], shiftSeconds: round3(n.dur - o.dur), shiftFrames: Math.round((n.dur - o.dur) * NARRATION_FPS) }; });
    write();
    // ---- 5. candidate render ----
    const cand = await renderOnce({ id: 'candidate', root: candRoot.root, specPath: staged.specPath, out, render: deps.render, workers, log });
    check(canon(JSON.parse(fs.readFileSync(staged.specPath, 'utf8'))) === canon(candSpec), 'motion_render_source_changed', 'the render rewrote the candidate spec');
    await deps.decode(cand.mp4, path.join(out, 'evidence', 'candidate'));
    const candEv = loadEvidence(path.join(out, 'evidence', 'candidate'));
    result.candidate = { sha256: cand.sha256, bytes: cand.bytes, wallMs: cand.wallMs, previewSha256: cand.previewSha256, line: cand.line, specSha256: hashFile(staged.specPath),
      scriptSha256: hashFile(staged.scriptPath), frames: candEv.frames.length };
    const touched = diffTrees(result.sourceBefore, statTree(snap.projectDir));
    check(touched.length === 0, 'motion_render_source_changed', touched.slice(0, 5).join(', '));
    result.status = 'rendered';
  } catch (e) {
    if (!(e instanceof MotionHold)) throw e;
    result.status = 'held'; result.holdCode = e.code; result.holdDetail = e.detail;
  }
  result.finishedAt = new Date().toISOString();
  write();
  return result;
}

// ------------------------------------------------------------------------------------------- certify
/**
 * Independent certificate of a retained narration repair directory. deps: {decode, preview, duration, render, timeline,
 * capture, audioQa, transcript, environment?, fit?}. All local; tests and the dry run inject fakes (ASR included).
 */
export async function certifyMotionNarrationResult({ repo, name, out, release = null }, deps) {
  const repairBytes = fs.readFileSync(path.join(out, 'repair.json'));
  const repair = JSON.parse(repairBytes.toString('utf8'));
  check(repair.schema === 1 && repair.kind === 'motion-repair' && repair.mode === NARRATION_MODE && repair.name === name && repair.status === 'rendered', 'motion_certificate_evidence_missing', 'repair.json');
  check(repair.workers === MOTION_WORKERS, 'motion_workers_unpinned', `workers=${repair.workers}`);
  for (const k of ['decode', 'preview', 'duration', 'render', 'timeline', 'capture', 'audioQa', 'transcript']) check(typeof deps[k] === 'function', 'motion_result_invalid', `certifier needs deps.${k}`);
  const cdir = path.join(out, 'certify');
  check(!fs.existsSync(cdir), 'motion_output_exists', cdir);
  fs.mkdirSync(cdir);
  const evidenceFiles = [];
  const keep = (abs) => { evidenceFiles.push({ path: path.relative(out, abs), sha256: hashFile(abs), bytes: fs.statSync(abs).size }); return abs; };
  const writeKeep = (file, value) => { fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 1) + '\n'); return keep(file); };

  // 1. published inputs + artifacts
  const snap = await resolvePublishedSnapshot({ repo, name });
  check(snap.baselineSha256 === repair.baselineSha256, 'motion_input_hash_mismatch', 'baseline.json changed since the repair');
  check(diffTrees(repair.sourceBefore, statTree(snap.projectDir)).length === 0, 'motion_render_source_changed', 'the published project changed');
  const control = path.join(out, 'control.mp4'), candidate = path.join(out, 'candidate.mp4');
  check(hashFile(control) === repair.control.sha256, 'motion_certificate_evidence_missing', 'control.mp4 changed');
  check(hashFile(candidate) === repair.candidate.sha256, 'motion_certificate_evidence_missing', 'candidate.mp4 changed');
  // 2. own decode; control exact
  await deps.decode(snap.mp4Path, path.join(cdir, 'evidence-published'));
  await deps.decode(candidate, path.join(cdir, 'evidence-candidate'));
  const pub = loadEvidence(path.join(cdir, 'evidence-published')), cand = loadEvidence(path.join(cdir, 'evidence-candidate'));
  const ctl = loadEvidence(path.join(out, 'evidence', 'control')), stageCand = loadEvidence(path.join(out, 'evidence', 'candidate'));
  check(pub.summary.file.sha256 === snap.baseline.mp4.sha256, 'motion_certificate_evidence_missing', 'decoded published file is not the baseline MP4');
  check(cand.summary.file.sha256 === repair.candidate.sha256 && stageCand.summary.file.sha256 === repair.candidate.sha256, 'motion_certificate_evidence_missing', 'candidate evidence');
  check(ctl.summary.file.sha256 === repair.control.sha256, 'motion_certificate_evidence_missing', 'control evidence');
  check(stageCand.summary.video.framesSha256 === cand.summary.video.framesSha256 && stageCand.summary.audio.pcm.sha256 === cand.summary.audio.pcm.sha256, 'motion_certificate_inconsistent', 'render-stage candidate evidence disagrees with the certifier\'s own decode');
  for (const d of ['evidence-published', 'evidence-candidate']) for (const f of ['evidence.json', 'video-frames.jsonl', 'audio-packets.jsonl']) keep(path.join(cdir, d, f));
  for (const f of ['evidence.json', 'video-frames.jsonl', 'audio-packets.jsonl']) keep(path.join(out, 'evidence', 'control', f));
  const controlCmp = compareEvidence(ctl, pub);
  check(controlCmp.decodedEqual, 'motion_control_not_baseline', `control differs from the published MP4 (${controlCmp.video.differingFrames} frames, pcm ${controlCmp.audio.pcmEqual})`);
  // 3. re-bind; the candidate spec/script are exactly published + approved lines/takes/lengths (+ approved images)
  const bound = validateNarrationChanges({ snap, narration: repair.narrationInput });
  check(canon(bound.map((b) => ({ sceneId: b.sceneId, oldSha256: b.oldSha256, newSha256: b.newSha256, proofSha256: b.proofSha256 }))) === canon(repair.narration.changes), 'motion_certificate_inconsistent', 'narration changes');
  const visual = repair.changes?.length ? validateMotionPatch({ baselineSpec: snap.spec, baselineScript: snap.script, scenes: snap.scenes, changes: repair.changes }) : [];
  const rows = repair.fit?.rows || [];
  const candRoot = path.join(out, 'roots', 'candidate'), ctlRoot = path.join(out, 'roots', 'control');
  const candProject = path.join(candRoot, 'out', '_motion', name);
  const candSpecPath = path.join(candProject, 'spec.json'), candScriptPath = path.join(candProject, 'script.json');
  const candSpec = JSON.parse(fs.readFileSync(candSpecPath, 'utf8')), candScript = JSON.parse(fs.readFileSync(candScriptPath, 'utf8'));
  check(hashFile(candSpecPath) === repair.candidate.specSha256 && hashFile(candScriptPath) === repair.candidate.scriptSha256, 'motion_render_source_changed', 'candidate spec/script changed after the render');
  const takes = {};
  for (const b of bound) {
    const t = repair.voice.takes.find((x) => x.sceneId === b.sceneId);
    const file = path.join(candProject, 'assets', 'takes', t?.file || '-');
    check(t && fs.existsSync(file) && hashFile(file) === t.sha256, 'motion_voice_unproven', `slide ${b.sceneId}: the new take is not the voiced take`);
    takes[b.sceneId] = { audio: `out/_motion/${name}/assets/takes/${t.file}`, audioDur: await deps.duration(file) };
  }
  let expected = rows.length ? buildCandidateSpec({ baselineSpec: snap.spec, name, rows }) : structuredClone(snap.spec);
  expected = applyNarration({ spec: expected, bound, takes });
  check(canon(expected) === canon(candSpec), 'motion_candidate_spec_tampered', 'the candidate spec is not the published spec plus exactly the approved narration, takes and derived lengths');
  for (const row of rows) {
    const scene = candSpec.scenes.find((s) => s.id === row.sceneId);
    check(scene && hashFile(path.join(candRoot, scene.image)) === row.fittedSha256, 'motion_candidate_not_adopted', `${row.sceneId}: candidate image is not the fitted recapture`);
    check(row.rawSha256 === visual.find((x) => x.sceneId === row.sceneId)?.raw.sha256, 'motion_capture_geometry_unverified', `${row.sceneId}: fitted from another capture`);
  }
  let expScript = rows.length ? buildCandidateScript({ baselineScript: snap.script, rows, bound: visual }) : structuredClone(snap.script);
  expScript = applyNarrationToScript({ script: expScript, bound });
  check(canon(expScript) === canon(candScript), 'motion_candidate_spec_tampered', 'the candidate script changes more than the approved lines (and captures)');
  const changedIds = [...new Set([...bound.map((b) => b.sceneId), ...rows.map((r) => r.sceneId)])];
  const newAssets = new Set([...Object.values(takes).map((t) => t.audio), ...candSpec.scenes.filter((s) => rows.some((r) => r.sceneId === s.id)).map((s) => s.image),
    ...rows.map((r) => `out/_motion/${name}/assets/captures/${r.rawMedia}`)]);
  const pubAssets = new Map(snap.assets.map((a) => [a.path, a]));
  const candAssets = assetHashes(candRoot, candSpec, candScript, candProject);
  for (const a of candAssets) if (!newAssets.has(a.path)) check(pubAssets.get(a.path)?.sha256 === a.sha256, 'motion_render_source_changed', `candidate asset ${a.path} is not the published file`);
  check(rendererIdentity(candRoot) === snap.baseline.renderer.sha256 && rendererIdentity(ctlRoot) === snap.baseline.renderer.sha256, 'motion_render_source_changed', 'a render root does not hold the published renderer');
  // 4. the frozen player's pages and timelines; the derived retime map
  const basePage = await deps.preview({ root: ctlRoot, specPath: path.join(ctlRoot, 'out', '_motion', name, 'spec.json') });
  const nextPage = await deps.preview({ root: candRoot, specPath: candSpecPath });
  check(hashFile(basePage) === repair.control.previewSha256 && hashFile(nextPage) === repair.candidate.previewSha256, 'motion_trace_invalid', 'a rebuilt player page differs from the page the frames were drawn from');
  const tlBase = await deps.timeline({ previewPath: basePage, spec: snap.spec, root: ctlRoot });
  const tlNext = await deps.timeline({ previewPath: nextPage, spec: candSpec, root: candRoot });
  writeKeep(path.join(cdir, 'timeline-control.json'), tlBase); writeKeep(path.join(cdir, 'timeline-candidate.json'), tlNext);
  const handoff = cameraHandoffRule(fs.readFileSync(path.join(candRoot, 'renderer', 'motion', 'player.html'), 'utf8'), snap.spec);
  check(canon(handoff) === canon(cameraHandoffRule(fs.readFileSync(path.join(candRoot, 'renderer', 'motion', 'player.html'), 'utf8'), candSpec)), 'motion_retime_scope_unproved', 'camera settings changed');
  const retime = deriveRetime({ base: tlBase, next: tlNext, changed: changedIds, fps: snap.spec.fps || NARRATION_FPS, handoff });
  for (const b of bound) { const tm = repair.timing.find((t) => t.sceneId === b.sceneId); check(tm, 'motion_certificate_evidence_missing', `timing of ${b.sceneId}`); }
  // 5. PICTURE (a): lossless scene-aligned equality of every unchanged frame
  const tasks = captureTasks(retime.runs);
  const lb = await deps.capture({ previewPath: basePage, spec: snap.spec, root: ctlRoot, tasks: tasks.base });
  const ln = await deps.capture({ previewPath: nextPage, spec: candSpec, root: candRoot, tasks: tasks.next });
  const lossless = { compared: 0, mismatches: [] };
  for (const r of retime.runs) for (let i = 0; i < r.base[1] - r.base[0]; i++) {
    const f = r.base[0] + i, g = r.next[0] + i, a = lb.get(f), b = ln.get(g);
    check(typeof a === 'string' && typeof b === 'string', 'motion_frame_coverage_missing', `lossless frame ${f}/${g} was not captured`);
    lossless.compared++;
    if (a !== b) lossless.mismatches.push([f, g]);
  }
  writeKeep(path.join(cdir, 'lossless.json'), { schema: 1, runs: retime.runs, base: Object.fromEntries(lb), next: Object.fromEntries(ln) });
  if (lossless.mismatches.length) {
    const sc = (f) => tlBase.scenes.findLast((s) => s.start <= f / retime.fps + 1e-9)?.id;
    const scenes = [...new Set(lossless.mismatches.map(([f]) => sc(f)))];
    hold('motion_protected_frame_changed', `slide ${scenes.join(', slide ')}: ${lossless.mismatches.length} unchanged frame(s) are drawn differently at their new position`);
  }
  // 5. PICTURE (b): the decoded stable prefix is exact
  const encoder = encoderGuardProfile(fs.readFileSync(path.join(candRoot, 'tools', 'motion-render.mjs'), 'utf8'));
  let contentOffset = 0;
  for (const bp of snap.spec.bumpers?.pre || []) contentOffset += (await deps.duration(path.join(candRoot, bp))) - encoder.bumperXfade.seconds;
  const prefix = decodedPrefixEnd({ retime, encoder, contentOffset });
  for (let i = 0; i < prefix.finalEnd; i++) {
    const a = pub.frames[i], b = cand.frames[i];
    check(a && b && a.sha256 === b.sha256 && a.pts === b.pts, 'motion_protected_frame_changed', `decoded frame ${i}, before any changed slide, differs from the published video`);
  }
  // Measured, informational: decoded equality of the shifted frames at the offset (the pinned encoder is not shift-invariant).
  const off = contentOffset * retime.fps;
  let atOffset = 0, shiftedCompared = 0;
  for (const r of retime.runs) if (r.shiftFrames !== 0) for (let f = r.base[0]; f < r.base[1]; f++) {
    const j = Math.round(f + off), k = j + r.shiftFrames;
    if (pub.frames[j] && cand.frames[k]) { shiftedCompared++; if (pub.frames[j].sha256 === cand.frames[k].sha256) atOffset++; }
  }
  // 6. SOUND: control-style reproduction, stems, takes
  const published = Object.fromEntries(snap.spec.scenes.filter((s) => s.audio).map((s) => [s.id, pubAssets.get(s.audio)?.sha256 ?? null]));
  const audio = await deps.audioQa({ request: {
    out: path.join(cdir, 'audio'), mixProfileSource: fs.readFileSync(path.join(candRoot, 'tools', 'motion-render.mjs'), 'utf8'), changed: bound.map((b) => b.sceneId),
    shift: retime.shift, takes: { published },
    base: { timeline: tlBase, spec: snap.spec, root: ctlRoot, mp4: snap.mp4Path }, next: { timeline: tlNext, spec: candSpec, root: candRoot, mp4: candidate } } });
  if (fs.existsSync(path.join(cdir, 'audio', 'audio-report.json'))) keep(path.join(cdir, 'audio', 'audio-report.json'));
  // 7. WORDS: candidate-bound offline ASR (injected in tests and the dry run)
  const lines = tlNext.scenes.filter((s) => s.audio).map((s) => ({ id: s.id, text: String(candSpec.scenes.find((x) => x.id === s.id).narration).trim(),
    start: s.voiceAt + contentOffset, end: s.voiceAt + contentOffset + s.audioDur }));
  const transcript = await deps.transcript({ request: { out: path.join(cdir, 'transcript'), candidate, candidateSha256: repair.candidate.sha256, lines,
    changed: bound.map((b) => ({ sceneId: b.sceneId, old: b.old, new: b.new })) } });
  check(transcript?.ok === true && typeof transcript.sha256 === 'string', 'motion_transcript_failed', 'no passing transcript');
  if (fs.existsSync(path.join(cdir, 'transcript', 'transcript-report.json'))) {
    keep(path.join(cdir, 'transcript', 'transcript-report.json'));
    check(hashFile(path.join(cdir, 'transcript', 'transcript-report.json')) === transcript.sha256, 'motion_certificate_inconsistent', 'transcript report');
  }
  // 8. PICTURE (c): the candidate MP4 is exactly the pinned renderer's output for the certified project
  const repro = copyCandidateProject(snap, candRoot, path.join(out, 'roots', 'reproduce'), { repo });
  check(hashFile(path.join(repro.root, 'out', '_motion', name, 'spec.json')) === repair.candidate.specSha256, 'motion_render_source_changed', 'reproduction spec');
  const rr = await renderOnce({ id: 'reproduce', root: repro.root, specPath: repro.specPath, out, render: deps.render, workers: repair.workers, log: deps.log || (() => {}) });
  await deps.decode(rr.mp4, path.join(cdir, 'evidence-reproduce'));
  const rep = loadEvidence(path.join(cdir, 'evidence-reproduce'));
  for (const f of ['evidence.json', 'video-frames.jsonl', 'audio-packets.jsonl']) keep(path.join(cdir, 'evidence-reproduce', f));
  const repCmp = compareEvidence(rep, cand);
  check(repCmp.decodedEqual, 'motion_candidate_not_reproducible', `rendering the certified project again gives a different video (${repCmp.video.differingFrames} frames, sound ${repCmp.audio.pcmEqual ? 'equal' : 'different'})`);
  // 9. scope bookkeeping in CANDIDATE final frames: decoded-exact prefix + scene-aligned lossless frames
  const total = cand.frames.length;
  const prot = new Set(Array.from({ length: Math.min(prefix.finalEnd, total) }, (_, i) => i));
  for (const r of retime.runs) { const [a, b] = finalRun(r.next, off, total); for (let j = a; j < b; j++) prot.add(j); }
  const protectedRuns = frameRuns([...prot]);
  const dirtyRuns = frameRuns(Array.from({ length: total }, (_, i) => i).filter((i) => !prot.has(i)));
  check(dirtyRuns.length > 0 && protectedRuns.length > 0, 'motion_certificate_inconsistent', 'scope');
  const scopePolicy = { schema: 1, kind: 'motion-narration-scope', changed: changedIds.sort(), shiftFrames: retime.shiftFrames, windows: retime.windows, encoder: encoder.sha256, contentOffset,
    workers: repair.workers, fps: retime.fps, prefix };
  writeKeep(path.join(cdir, 'scope.json'), { ...scopePolicy, runs: retime.runs, protected: protectedRuns, dirty: dirtyRuns });
  // 10. profile + binding + certificate
  const env = deps.environment ? await deps.environment() : null;
  const currentRenderer = (() => { try { return rendererIdentity(repo); } catch { return null; } })();
  const profile = { schema: 1, kind: 'motion-render-profile', workers: MOTION_WORKERS, policy: 'exact', mode: NARRATION_MODE,
    renderer: { published: snap.baseline.renderer.sha256, current: currentRenderer, files: snap.baseline.renderer.files },
    encoder: { sha256: encoder.sha256, stage1: encoder.stage1, stage2: encoder.stage2 }, mix: { sha256: audio.mixProfileSha256 }, retimeStepMs: RETIME_STEP_MS,
    takeLoudnessToleranceLu: 2.0, page: { viewport: [snap.spec.width || 1920, snap.spec.height || 1080], deviceScaleFactor: 1, fps: snap.spec.fps || 30 },
    fonts: snap.fonts.map((f) => [f.path, f.sha256]), environment: env };
  const profileBytes = JSON.stringify(profile, null, 1) + '\n';
  writeKeep(path.join(cdir, 'profile.json'), profileBytes);
  const certInputHash = sha256(canon(snap.assets.map((a) => [a.path, a.sha256])));
  const narrationRelease = { mode: NARRATION_MODE, changes: repair.narration.changes, textReplacements: repair.narration.textReplacements };
  let bindingBytes;
  if (release) {
    const candText = fs.readFileSync(candSpecPath, 'utf8');
    const rel = { schema: 1, engine: 'motion', name, language: candSpec.language, output: release.pylon ? 'video+article' : 'video', module: candSpec.module || 'Other',
      baselineSha256: snap.baselineSha256, inputHash: certInputHash, selectionInputHash: release.selectionInputHash, preparationHash: release.preparationHash,
      sharedFingerprint: release.sharedFingerprint, localScriptSha256: release.localScriptSha256 ?? sha256(snap.scriptBytes), proposedScriptSha256: hashFile(candScriptPath),
      spec: { sha256: sha256(candText), version: specVersion(candText) },
      assets: candAssets.map((a) => ({ path: a.path, sha256: a.sha256, bytes: a.bytes, role: a.role, ...(a.scene ? { scene: a.scene } : {}), ...(a.shared ? { shared: true } : {}) })),
      profileSha256: sha256(profileBytes), candidateSha256: repair.candidate.sha256, drive: release.drive, pylon: release.pylon ?? null, narration: narrationRelease };
    validateMotionRelease(rel);
    bindingBytes = JSON.stringify(rel, null, 1) + '\n';
    fs.writeFileSync(path.join(cdir, 'release.json'), bindingBytes, { flag: 'wx' }); keep(path.join(cdir, 'release.json'));
  } else {
    const binding = { schema: 1, kind: 'motion-repair-binding', name, baselineSha256: snap.baselineSha256, publishId: snap.baseline.publishId, specSha256: snap.baseline.spec.sha256,
      candidateSha256: repair.candidate.sha256, candidateSpecSha256: hashFile(candSpecPath), candidateScriptSha256: hashFile(candScriptPath), repairSha256: sha256(repairBytes),
      changes: (repair.changes || []).map((c) => ({ sceneId: c.sceneId, rawSha256: c.raw.sha256 })), profileSha256: sha256(profileBytes), scopePolicyHash: sha256(canon(scopePolicy)), narration: narrationRelease };
    bindingBytes = JSON.stringify(binding, null, 1) + '\n';
    fs.writeFileSync(path.join(cdir, 'repair-binding.json'), bindingBytes); keep(path.join(cdir, 'repair-binding.json'));
  }
  const after = statTree(snap.projectDir);
  const cert = {
    schema: 1, kind: 'motion-drift-certificate', engine: 'motion', ok: true, dry_run: false, noop: false, source_unchanged: diffTrees(repair.sourceBefore, after).length === 0,
    candidate, candidate_sha256: repair.candidate.sha256, candidate_script: candScriptPath, baseline_sha256: snap.baselineSha256,
    release_sha256: sha256(bindingBytes), profile_sha256: sha256(profileBytes),
    inputs: { inputHash: certInputHash, files: snap.assets.map((a) => ({ path: a.path, sha256: a.sha256, bytes: a.bytes, role: a.role })) },
    scope: { frames: total, dirty: dirtyRuns, protected: protectedRuns, policyHash: sha256(canon(scopePolicy)), policy: scopePolicy, retime: { runs: retime.runs, frames: retime.frames, shift: retime.shift, changedFrames: retime.changedFrames } },
    control: { policy: 'exact', workers: repair.workers, framesCompared: pub.frames.length, framesEqual: pub.frames.length - controlCmp.video.differingFrames,
      timestampsEqual: controlCmp.video.ptsEqual, audioEqual: controlCmp.audio.pcmEqual && controlCmp.audio.packetPayloadEqual && controlCmp.audio.packetTimingEqual && controlCmp.audio.primingEqual,
      fileEqual: controlCmp.fileEqual, sha256: repair.control.sha256,
      renderer: { published: snap.baseline.renderer.sha256, current: currentRenderer, changed: currentRenderer !== snap.baseline.renderer.sha256, requalifiedByControl: currentRenderer !== snap.baseline.renderer.sha256 } },
    video: { frames: total, protectedCompared: prot.size, protectedMismatches: 0, ptsEqual: repCmp.video.ptsEqual,
      decodedExactPrefix: prefix.finalEnd, losslessSceneAligned: { compared: lossless.compared, mismatches: 0, runs: retime.runs.length },
      reproduction: { sha256: rr.sha256, decodedEqual: true, fileEqual: repCmp.fileEqual },
      shiftedDecodedAtOffset: { compared: shiftedCompared, equal: atOffset, note: 'measured only: the pinned x264 encode is not shift-invariant, so shifted frames are proven losslessly and by exact reproduction' },
      adopted: rows.map((r) => ({ sceneId: r.sceneId, fittedSha256: r.fittedSha256, rawSha256: r.rawSha256, target: r.target })) },
    audio: { soundtrackIdentical: false, packetPayloadEqual: false, pcmEqual: false, complete: true, mixProfileSha256: audio.mixProfileSha256,
      reproduction: audio.reproduction, music: audio.music ?? null, voice: audio.voice, unchangedTakes: audio.unchangedTakes, changedTakes: audio.changedTakes,
      neighbourTakes: audio.neighbourTakes, elevenLabsCharacters: repair.costs.elevenLabsCharacters },
    transcript: { sha256: transcript.sha256, ok: true, lines: Object.keys(transcript.lines || {}).length, replaced: transcript.replaced, threshold: transcript.threshold },
    evidence: evidenceFiles,
    sources: { publishedProject: path.relative(repo, snap.projectDir), before: sha256(canon(repair.sourceBefore)), after: sha256(canon(after)) },
  };
  validateMotionCertificate(cert, { mode: NARRATION_MODE });
  fs.writeFileSync(path.join(out, 'verification.json'), JSON.stringify(cert, null, 1) + '\n', { flag: 'wx' });
  return cert;
}

export { MotionHold };
