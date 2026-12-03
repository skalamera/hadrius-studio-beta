// M7 P5: source-derived dependency trace and protected frame ranges for a visual-only Motion repair.
//
// Nothing here accepts caller ranges. The dirty set is DERIVED:
//   1. visual: the pinned (frozen published) player is stepped frame by frame for the baseline page and the candidate
//      page, and its complete resolved on-screen state is compared (every inline style/text/visibility under #stage,
//      with each <img> replaced by the sha256 of the file it shows). No second animation formula: the player's own
//      code computes camera, cursor, dimming, captions, transitions; we only read what it set.
//   2. policy: every visually dirty frame must belong to an approved changed scene's own on-screen interval, or to an
//      explicit chain effect of it (next scene's transition when its transition changed; next step's camera handoff
//      and the next highlighted step's cursor path when the approved box moved). Anything else, a drawn scene, the
//      title or a bumper: motion_scope_expansion_required. Any timing change: motion_retime_scope_unproved.
//   3. encoder: the renderer encodes body chunks (libx264 veryfast, one encoder per worker chunk) and then re-encodes
//      the whole video with the bumpers (libx264 medium). A changed frame can alter later frames of its GOP and
//      earlier frames within the encoder lookahead. The guard is derived from the frozen renderer's pinned encoder
//      arguments (source-checked) and the measured keyframes of BOTH the published and candidate MP4s; an
//      unrecognized encoder configuration holds (motion_encoder_guard_unmeasured).
// The independent decoded comparison (motion-qa.mjs) still checks every protected frame exactly.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { hold, canon, sha256, MOTION_WORKERS } from './motion-contracts.mjs';

const check = (ok, code, detail) => { if (!ok) hold(code, detail); };
const hashFile = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

// ------------------------------------------------------------------------------------------- range kernel (plan P5.5)
export function frameRuns(indices) {
  const sorted = [...new Set(indices)].sort((a, b) => a - b);
  const runs = [];
  for (const n of sorted) {
    if (!Number.isSafeInteger(n) || n < 0) hold('motion_scope_out_of_bounds', `frame ${n}`);
    const last = runs.at(-1);
    if (last && last[1] === n) last[1] = n + 1;
    else runs.push([n, n + 1]);
  }
  return runs;
}
export function partitionFrames(total, dependencyFrames) {
  if (!Number.isSafeInteger(total) || total <= 0) hold('motion_frame_coverage_missing', 'motion_invalid_coverage');
  const dirty = new Set(dependencyFrames);
  if ([...dirty].some((n) => !Number.isSafeInteger(n) || n < 0 || n >= total)) hold('motion_scope_out_of_bounds', 'a dependency frame is outside the video');
  const protectedFrames = Array.from({ length: total }, (_, i) => i).filter((i) => !dirty.has(i));
  if (!protectedFrames.length) hold('motion_no_protected_frames', 'every frame would be exempt');
  return { dirty: frameRuns(dirty), protected: frameRuns(protectedFrames) };
}
export const runsToFrames = (runs) => runs.flatMap(([a, b]) => Array.from({ length: b - a }, (_, i) => a + i));
const countRuns = (runs) => runs.reduce((n, [a, b]) => n + b - a, 0);

// ------------------------------------------------------------------------------------------- player state trace
/** In-page: the complete resolved state of #stage at each frame time (hidden subtrees pruned: they draw nothing). */
const TRACE_FN = ({ frames, fps, images }) => {
  const ser = (el) => {
    if (el.nodeType === 3) return el.textContent;
    if (el.nodeType !== 1) return null;
    if (el.style && el.style.visibility === 'hidden') return [el.id || el.getAttribute('class') || el.tagName, 'hidden'];
    return [el.tagName, el.id || '', el.getAttribute('class') || '', el.getAttribute('style') || '', el.tagName === 'IMG' ? (images[el.src] || `unmapped:${el.src}`) : null,
      [...el.childNodes].map(ser)];
  };
  const stage = document.getElementById('stage'), layers = [...document.querySelectorAll('#layers > .layer')];
  const ids = window.motion.timeline.scenes.map((s) => s.id);
  const out = [];
  for (let f = 0; f < frames; f++) {
    window.motion.seek(f / fps);
    out.push([JSON.stringify(ser(stage)), layers.map((l, k) => (l.style.visibility === 'hidden' ? null : ids[k])).filter(Boolean)]);
  }
  return out;
};

/**
 * Trace one render-root's page. `page` must be the renderer's own preview.html for that root (rebuilt by the caller with
 * the frozen renderer, never supplied by a request). `browserOpen` is injectable (tests use a fake).
 */
export async function playerStateTrace({ previewPath, spec, root, browserOpen = defaultBrowser }) {
  const fps = spec.fps || 30;
  const images = {};
  for (const s of spec.scenes) if (s.type === 'step') images[pathToFileURL(path.resolve(root, s.image)).href] = hashFile(path.resolve(root, s.image));
  const { page, close } = await browserOpen({ width: spec.width || 1920, height: spec.height || 1080 });
  try {
    await page.goto(`${pathToFileURL(previewPath).href}?render=1`);
    await page.evaluate(() => window.motion.ready);
    const timeline = await page.evaluate(() => window.motion.timeline);
    const frames = Math.ceil(timeline.total * fps);
    const rows = await page.evaluate(TRACE_FN, { frames, fps, images });
    check(Array.isArray(rows) && rows.length === frames, 'motion_trace_invalid', 'trace frame count');
    for (const [, vis] of rows) for (const v of vis) check(typeof v === 'string', 'motion_trace_invalid', 'visible layer id');
    for (const [state] of rows) check(!state.includes('"unmapped:'), 'motion_trace_invalid', 'a frame shows an image the spec does not name');
    return { schema: 1, kind: 'motion-player-trace', fps, frames, timeline, pageSha256: hashFile(previewPath),
      states: rows.map(([s]) => sha256(s)), visible: rows.map(([, v]) => v) };
  } finally { await close(); }
}
async function defaultBrowser(viewport) {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
  return { page, close: () => browser.close() };
}

// ------------------------------------------------------------------------------------------- encoder guard profile
/** Pinned to the frozen renderer's exact encoder arguments. A different encode graph is unmeasured: hold. */
export const ENCODER_GUARDS = Object.freeze({
  schema: 1,
  // tools/motion-render.mjs section 2 (per-worker body chunks) and section 4 (bumper crossfade re-encode).
  stage1: { pin: "'-c:v', 'libx264', '-preset', 'veryfast', '-crf', '15'", preset: 'veryfast', lookahead: 10, bframes: 3, chunkIsIdr: true },
  stage2: { pin: "'-c:v', 'libx264', '-preset', 'medium', '-crf', '18'", preset: 'medium', lookahead: 40, bframes: 3 },
  bumperXfade: { pin: 'const VOICE_LUFS = -16, BUMPER_XF = 0.65;', seconds: 0.65 },
  chunks: { pin: 'const per = Math.ceil(frames / n);' },
  frameMapSlack: 1,
  // Evidence: synthetic s05 change on Adding-Tests-to-the-Compliance-Calendar (2026-12-03): decoded differences began 36
  // frames before the first visually changed frame and ended exactly at the next keyframe (991).
  measured: 'out/drift-runs/motion-repair-dryrun-*/scope.json',
});
export function encoderGuardProfile(rendererSource) {
  for (const k of ['stage1', 'stage2', 'bumperXfade', 'chunks']) {
    check(typeof rendererSource === 'string' && rendererSource.includes(ENCODER_GUARDS[k].pin), 'motion_encoder_guard_unmeasured',
      `the frozen renderer's ${k} encoder arguments are not the measured profile`);
  }
  return { ...ENCODER_GUARDS, sha256: sha256(canon(ENCODER_GUARDS)) };
}

// ------------------------------------------------------------------------------------------- scope derivation
const TIMING = ['id', 'type', 'start', 'end', 'out', 'voiceAt', 'audio', 'audioDur'];
const hasBox = (s) => !!(s && s.target && s.target.width >= 4 && s.target.height >= 4);   // the player's own fit() condition
/** [start, end) seconds a scene is on screen: from its start until the next scene has fully replaced it. */
function onScreen(timeline, k) {
  const s = timeline.scenes[k], n = timeline.scenes[k + 1];
  return [s.start, n ? n.start + n.transitionDur : timeline.total];
}
const framesIn = ([a, b], fps, total) => { const out = []; for (let f = Math.max(0, Math.floor(a * fps) - 1); f < Math.min(total, Math.ceil(b * fps) + 1); f++) out.push(f); return out; };

/**
 * Derive scope from two traces (baseline page, candidate page), the approved changed scene ids, both specs, the
 * renderer's encoder profile, the published/candidate keyframes and the content offset. Returns body (visual) and final
 * (encoded) frame partitions plus the attribution of every visually dirty frame.
 */
export function deriveMotionScope({ baseTrace, nextTrace, baseSpec, nextSpec, changed, encoder, finalFrames, keyframes, contentOffset, workers = MOTION_WORKERS }) {
  check(workers === MOTION_WORKERS, 'motion_workers_unpinned', `workers=${workers}`);
  check(Array.isArray(changed) && changed.length > 0, 'motion_noop', 'no approved changed scene');
  for (const t of [baseTrace, nextTrace]) check(t && t.kind === 'motion-player-trace' && t.states.length === t.frames && t.visible.length === t.frames, 'motion_trace_invalid', 'trace');
  check(baseTrace.fps === nextTrace.fps && baseTrace.frames === nextTrace.frames, 'motion_retime_scope_unproved', 'frame count or fps changed');
  const fps = baseTrace.fps, total = baseTrace.frames;
  const bt = baseTrace.timeline, nt = nextTrace.timeline;
  check(bt.scenes.length === nt.scenes.length && bt.total === nt.total, 'motion_retime_scope_unproved', 'timeline length changed');
  const idx = new Map(bt.scenes.map((s, k) => [s.id, k]));
  bt.scenes.forEach((s, k) => check(canon(TIMING.map((f) => s[f])) === canon(TIMING.map((f) => nt.scenes[k][f])), 'motion_retime_scope_unproved', `${s.id} timing changed in a visual-only repair`));
  for (const id of changed) check(idx.has(id) && bt.scenes[idx.get(id)].type === 'step', 'motion_scope_expansion_required', `unknown changed scene ${id}`);
  const specScene = (spec, id) => spec.scenes.find((s) => s.id === id);
  // Allowed windows (seconds), each with its reason.
  const windows = [];
  const add = (k, reason) => { for (const t of [bt, nt]) windows.push({ scene: t.scenes[k].id, reason, range: onScreen(t, k) }); };
  for (const id of changed) {
    const k = idx.get(id);
    add(k, 'approved scene');
    const geometryChanged = canon(specScene(baseSpec, id).target ?? null) !== canon(specScene(nextSpec, id).target ?? null);
    const next = k + 1 < bt.scenes.length ? k + 1 : null;
    if (next !== null && (bt.scenes[next].transition !== nt.scenes[next].transition || bt.scenes[next].transitionDur !== nt.scenes[next].transitionDur)) add(next, `transition into ${bt.scenes[next].id} re-chosen by the changed screenshot`);
    if (geometryChanged) {
      const nextStep = bt.scenes.findIndex((s, j) => j > k && s.type === 'step');
      if (nextStep >= 0) add(nextStep, `camera hand-off from ${id}`);
      const nextBoxed = bt.scenes.findIndex((s, j) => j > k && s.type === 'step' && hasBox(specScene(baseSpec, s.id)));
      if (nextBoxed >= 0) add(nextBoxed, `pointer path from ${id}`);
    }
  }
  // Every other transition must be unchanged.
  const allowedTransition = new Set(windows.map((w) => w.scene));
  bt.scenes.forEach((s, k) => { if (s.transition !== nt.scenes[k].transition || s.transitionDur !== nt.scenes[k].transitionDur) check(allowedTransition.has(s.id), 'motion_scope_expansion_required', `transition of ${s.id} changed`); });
  // Drawn scenes, the title and non-step scenes are never an allowed dependency window.
  for (const w of windows) {
    const sc = specScene(baseSpec, w.scene);
    check(sc.type === 'step' && sc.source === 'capture', 'motion_scope_expansion_required', `${w.scene} (${sc.source || sc.type}) would change: ${w.reason}`);
  }
  const allowed = new Map();
  for (const w of windows) for (const f of framesIn(w.range, fps, total)) if (!allowed.has(f)) allowed.set(f, `${w.scene}: ${w.reason}`);
  // Visual dirty frames, attributed.
  const visual = [];
  for (let f = 0; f < total; f++) if (baseTrace.states[f] !== nextTrace.states[f]) visual.push(f);
  check(visual.length > 0, 'motion_noop', 'the candidate page draws every frame exactly as the published one');
  const unexplained = visual.filter((f) => !allowed.has(f) || ![...baseTrace.visible[f], ...nextTrace.visible[f]].some((id) => windows.some((w) => w.scene === id)));
  check(!unexplained.length, 'motion_scope_expansion_required', `frames ${frameRuns(unexplained).slice(0, 5).map((r) => r.join('-')).join(', ')} change outside the approved scenes and their chain effects`);
  const attribution = {};
  for (const f of visual) { const why = allowed.get(f); (attribution[why] ??= []).push(f); }
  // Encoder guard: stage 1 (body chunks), body -> final map, stage 2 (whole re-encode).
  check(encoder && encoder.stage1 && encoder.stage2, 'motion_encoder_guard_unmeasured', 'no encoder profile');
  const n = Math.min(workers, total), per = Math.ceil(total / n);
  const stage1 = new Set();
  for (const [a, b] of frameRuns(visual)) {
    const chunkStart = Math.floor(a / per) * per, lastChunkEnd = Math.min(total, (Math.floor((b - 1) / per) + 1) * per);
    for (let f = Math.max(chunkStart, a - encoder.stage1.lookahead - encoder.stage1.bframes); f < lastChunkEnd; f++) stage1.add(f);
  }
  check(Number.isFinite(contentOffset) && contentOffset >= 0, 'motion_encoder_guard_unmeasured', 'content offset');
  check(Number.isSafeInteger(finalFrames) && finalFrames > total, 'motion_frame_coverage_missing', 'final frame count');
  const off = contentOffset * fps, slack = encoder.frameMapSlack;
  const mapped = new Set();
  for (const b of stage1) for (let j = Math.floor(b + off) - slack; j <= Math.ceil(b + off) + slack; j++) if (j >= 0 && j < finalFrames) mapped.add(j);
  check(Array.isArray(keyframes?.published) && Array.isArray(keyframes?.candidate), 'motion_encoder_guard_unmeasured', 'keyframes');
  const final = new Set();
  const kfs = [...new Set([...keyframes.published, ...keyframes.candidate])].sort((a, b) => a - b);
  for (const [a, b] of frameRuns([...mapped])) {
    const end = kfs.find((k) => k >= b && keyframes.published.includes(k) && keyframes.candidate.includes(k)) ?? finalFrames;
    for (let f = Math.max(0, a - encoder.stage2.lookahead - encoder.stage2.bframes); f < end; f++) final.add(f);
  }
  // Keyframes must agree outside the dirty region (a moved GOP boundary elsewhere is an unexplained encode change).
  const pub = new Set(keyframes.published), cand = new Set(keyframes.candidate);
  for (const k of kfs) if (!final.has(k)) check(pub.has(k) && cand.has(k), 'motion_scope_expansion_required', `keyframe ${k} moved outside the dirty region`);
  const parts = partitionFrames(finalFrames, [...final]);
  const policy = { schema: 1, kind: 'motion-scope-policy', changed: [...changed].sort(), windows: windows.map((w) => ({ scene: w.scene, reason: w.reason, range: w.range })),
    encoder: encoder.sha256 ?? sha256(canon(encoder)), contentOffset, workers, fps };
  return {
    frames: finalFrames, dirty: parts.dirty, protected: parts.protected, policyHash: sha256(canon(policy)), policy,
    body: { frames: total, visualDirty: frameRuns(visual), stage1Dirty: frameRuns([...stage1]), attribution: Object.fromEntries(Object.entries(attribution).map(([k, v]) => [k, frameRuns(v)])) },
    final: { mappedDirty: frameRuns([...mapped]), dirtyCount: countRuns(parts.dirty), protectedCount: countRuns(parts.protected) },
  };
}
