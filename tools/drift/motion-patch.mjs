// M7 P4: bind approved recaptures to the frozen published project, fit them through M2 geometry
// (renderer/motion_drift.py -> renderer.motion_build.fit_slides), and build a candidate spec/script that changes ONLY the
// evidence-bound captures and boxes of the approved changed scenes. Import-safe; the only process it may start is the
// local M2 fit (injectable). Never reads or writes the editable project: every input comes from the frozen snapshot copy.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hold, canon, SHA256, strictKeys, assertNoCallerScope } from './motion-contracts.mjs';
import { sceneMap } from './motion-inputs.mjs';
import { assertChangesAvoidDrawn } from './motion-detection.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const check = (ok, code, detail) => { if (!ok) hold(code, detail); };
const hashFile = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const regular = (p, code, what) => { let st; try { st = fs.lstatSync(p); } catch { hold(code, `${what} is missing`); } check(!st.isSymbolicLink() && st.isFile(), code, `${what} is not a regular file`); return p; };

/** The CSS box/viewport a step recorded (hint first, else the AI recorder's target.bbox/viewport). */
export function recordedGeometry(step) {
  const t = step?.target;
  if (!t) return { bbox: null, viewport: null };
  const g = t.hint?.bbox ? t.hint : t;
  return { bbox: g.bbox ?? null, viewport: g.viewport ?? null };
}
const sameBox = (a, b) => (a === null && b === null) || (isObj(a) && isObj(b) && ['x', 'y', 'w', 'h'].every((k) => a[k] === b[k]));

/**
 * Validate approved recapture changes against the frozen published spec/script. Each change:
 *   {sceneId, raw: {path, sha256}, phase:'pre', target: {name, role} | null, bbox, viewport, moveProofSha256?}
 * A target whose box moved needs an independently accepted geometry-only proof hash; semantic target changes
 * (name/role) are never adopted here. Returns normalized bound changes (with the bound script step).
 */
export function validateMotionPatch({ baselineSpec, baselineScript, changes, scenes = null }) {
  assertNoCallerScope(changes, 'changes');
  check(Array.isArray(changes) && changes.length > 0, 'motion_noop', 'no approved changes');
  // `scenes`: the verified snapshot's scene map (with pinned raw/fitted hashes); recomputed here for the join itself.
  const rows = sceneMap(baselineSpec, baselineScript);
  if (scenes) check(canon(scenes.map((r) => [r.sceneId, r.scriptIndex, r.source])) === canon(rows.map((r) => [r.sceneId, r.scriptIndex, r.source])), 'motion_scene_mapping_invalid', 'scene map differs from the verified snapshot');
  const pinned = new Map((scenes || []).map((r) => [r.sceneId, r]));
  assertChangesAvoidDrawn({ rows, changes: changes.map((c) => ({ sceneId: c?.sceneId })) });
  const seen = new Set();
  return changes.map((c, i) => {
    strictKeys(c, ['sceneId', 'raw', 'phase', 'target', 'bbox', 'viewport'], ['moveProofSha256'], `changes[${i}]`);
    check(!seen.has(c.sceneId), 'motion_invalid_geometry_changes', `${c.sceneId} changed twice`); seen.add(c.sceneId);
    strictKeys(c.raw, ['path', 'sha256'], [], `changes[${i}].raw`);
    check(path.isAbsolute(c.raw.path) && path.extname(c.raw.path) === '.png', 'motion_patch_invalid', `changes[${i}].raw.path`);
    check(SHA256.test(c.raw.sha256), 'motion_invalid_hash', `changes[${i}].raw.sha256`);
    regular(c.raw.path, 'motion_capture_geometry_unverified', `${c.sceneId} recapture`);
    check(hashFile(c.raw.path) === c.raw.sha256, 'motion_capture_geometry_unverified', `${c.sceneId}: recapture bytes are not the approved recapture`);
    check(c.phase === 'pre', 'motion_capture_geometry_unverified', `${c.sceneId}: only a pre-action capture replaces a slide`);
    const row = rows.find((r) => r.sceneId === c.sceneId);
    const step = baselineScript.steps[row.scriptIndex];
    const rec = recordedGeometry(step);
    // Semantic target identity must be unchanged (route/locator semantics stay under the semantic rules).
    if (step.target) {
      check(isObj(c.target) && c.target.name === (step.target.name ?? null) && c.target.role === (step.target.role ?? null),
        'motion_patch_invalid', `${c.sceneId}: target semantics changed (name/role); not a geometry-only repair`);
      check(isObj(c.bbox) && isObj(c.viewport), 'motion_capture_geometry_unverified', `${c.sceneId}: target box/viewport missing`);
    } else check(c.target === null && c.bbox === null, 'motion_patch_invalid', `${c.sceneId}: untargeted step gained a target`);
    const moved = !sameBox(c.bbox, rec.bbox) || (c.viewport && rec.viewport && (c.viewport.w !== rec.viewport.w || c.viewport.h !== rec.viewport.h));
    if (moved && step.target) check(SHA256.test(c.moveProofSha256 || ''), 'motion_capture_geometry_unverified', `${c.sceneId}: the box moved without an accepted geometry-only proof`);
    return { sceneId: c.sceneId, scriptIndex: row.scriptIndex, boundStep: structuredClone(step), raw: { ...c.raw }, bbox: c.bbox, viewport: c.viewport ?? rec.viewport,
      moved: !!moved, moveProofSha256: c.moveProofSha256 ?? null, published: { image: row.fittedImage, fittedSha256: pinned.get(c.sceneId)?.fittedSha256 ?? null, rawMedia: row.originalMedia, rawSha256: pinned.get(c.sceneId)?.rawSha256 ?? null } };
  });
}

/** The M2 fit request for renderer/motion_drift.py (raw PNGs copied into `recordingDir` by name first). */
export function fitRequest({ bound, recordingDir, outDir, captionsFromNarration }) {
  return { schema: 1, kind: 'motion-fit-request', recordingDir, outDir, captionsFromNarration: !!captionsFromNarration,
    changes: bound.map((b) => ({ sceneId: b.sceneId, boundStep: b.boundStep, rawMedia: b.rawMedia, rawSha256: b.raw.sha256, phase: 'pre', bbox: b.bbox, viewport: b.viewport })) };
}

/** Real fit: the repo's M2 code via `python -m renderer.motion_drift` (local, no network). */
export function pythonFit(request, { repo = REPO, timeoutMs = 120_000 } = {}) {
  const py = fs.existsSync(path.join(repo, '.venv', 'bin', 'python')) ? path.join(repo, '.venv', 'bin', 'python') : 'python3';
  return new Promise((resolve) => {
    const p = spawn(py, ['-m', 'renderer.motion_drift'], { cwd: repo, env: { PATH: process.env.PATH, HOME: process.env.HOME, PYTHONDONTWRITEBYTECODE: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    p.on('close', () => { clearTimeout(t); let r; try { r = JSON.parse(out.trim().split('\n').pop()); } catch { r = { ok: false, code: 'motion_patch_invalid', error: `fit printed no result: ${err.trim().split('\n').pop()}` }; } resolve(r); });
    p.stdin.end(JSON.stringify(request));
  });
}

/**
 * Fit through M2: first the ORIGINAL published raw capture with its original geometry (it must reproduce the published
 * fitted slide byte-for-byte and its box: a slide edited in Studio cannot be replaced from a capture), then the approved
 * recaptures. `fit(request)` -> {ok, rows|code,error}. Writes only under `workDir` (must not exist).
 */
export async function fitRecaptures({ bound, publishedProjectDir, baselineSpec, workDir, fit = pythonFit }) {
  check(!fs.existsSync(workDir), 'motion_output_exists', workDir);
  const captionsFromNarration = (baselineSpec.captions || 'narration') === 'narration';
  const stage = (dir, items) => { fs.mkdirSync(dir, { recursive: true }); for (const [name, src] of items) fs.copyFileSync(src, path.join(dir, name), fs.constants.COPYFILE_EXCL); };
  const call = async (req) => { const r = await fit(req); if (!r?.ok) hold(r?.code && /^motion_/.test(r.code) ? r.code : 'motion_capture_geometry_unverified', r?.error || 'fit failed'); return r.rows; };
  // geometry control (original raw capture -> published fitted slide)
  const origDir = path.join(workDir, 'original');
  const originals = bound.map((b) => ({ ...b, rawMedia: `orig_${b.sceneId}.png`, raw: { path: path.join(publishedProjectDir, b.published.rawMedia), sha256: b.published.rawSha256 },
    bbox: recordedGeometry(b.boundStep).bbox, viewport: recordedGeometry(b.boundStep).viewport ?? b.viewport }));
  for (const o of originals) {
    check(SHA256.test(o.published.rawSha256 || '') && SHA256.test(o.published.fittedSha256 || ''), 'motion_published_inputs_missing', `${o.sceneId}: no pinned published capture/slide hash`);
    check(hashFile(o.raw.path) === o.published.rawSha256, 'motion_input_hash_mismatch', `${o.sceneId}: published raw capture`);
  }
  stage(path.join(origDir, 'rec'), originals.map((o) => [o.rawMedia, o.raw.path]));
  const control = await call(fitRequest({ bound: originals, recordingDir: path.join(origDir, 'rec'), outDir: path.join(origDir, 'fit'), captionsFromNarration }));
  for (const [i, o] of originals.entries()) {
    const scene = baselineSpec.scenes.find((s) => s.id === o.sceneId);
    check(control[i].fittedSha256 === o.published.fittedSha256 && canon(control[i].target ?? null) === canon(scene.target ?? null), 'motion_capture_geometry_unverified',
      `${o.sceneId}: M2 does not reproduce the published slide from its own capture (edited in Studio?); a recapture cannot replace it`);
  }
  // the approved recaptures
  const newDir = path.join(workDir, 'recapture');
  const next = bound.map((b) => ({ ...b, rawMedia: `step_${b.raw.sha256.slice(0, 12)}.png` }));
  stage(path.join(newDir, 'rec'), next.map((b) => [b.rawMedia, b.raw.path]));
  const rows = await call(fitRequest({ bound: next, recordingDir: path.join(newDir, 'rec'), outDir: path.join(newDir, 'fit'), captionsFromNarration }));
  rows.forEach((r, i) => { check(r.sceneId === next[i].sceneId && SHA256.test(r.fittedSha256) && hashFile(r.fittedPath) === r.fittedSha256, 'motion_geometry_mapping_conflict', next[i].sceneId); });
  if (rows.every((r, i) => r.fittedSha256 === bound[i].published.fittedSha256 && canon(r.target ?? null) === canon(baselineSpec.scenes.find((s) => s.id === r.sceneId).target ?? null))) {
    hold('motion_noop', 'every recapture fits to the published slide: nothing to repair');
  }
  return { control, rows: rows.map((r, i) => ({ ...r, rawMedia: next[i].rawMedia, rawPath: path.join(newDir, 'rec', next[i].rawMedia) })) };
}

const ALLOWED_SCENE_FIELDS = ['image', 'target'];
/** Baseline spec + ONLY the fitted image/target of the approved scenes. */
export function buildCandidateSpec({ baselineSpec, name, rows }) {
  const spec = structuredClone(baselineSpec);
  for (const r of rows) {
    const s = spec.scenes.find((x) => x.id === r.sceneId);
    check(s && s.type === 'step' && s.source === 'capture', 'motion_geometry_mapping_conflict', r.sceneId);
    s.image = `out/_motion/${name}/assets/slides/${r.sceneId}-${r.fittedSha256.slice(0, 12)}.png`;
    if (s.target != null || r.target != null) s.target = r.target ?? null;
  }
  assertOnlyApprovedSpecChanges({ baselineSpec, candidateSpec: spec, changed: rows.map((r) => r.sceneId) });
  return spec;
}

/** Full normalized before/after comparison: title, voice, music, timing, overlays, captions, order... all unchanged. */
export function assertOnlyApprovedSpecChanges({ baselineSpec, candidateSpec, changed }) {
  const strip = (spec) => ({ ...spec, scenes: spec.scenes.map((s) => (changed.includes(s.id) ? Object.fromEntries(Object.entries(s).filter(([k]) => !ALLOWED_SCENE_FIELDS.includes(k))) : s)) });
  check(canon(strip(baselineSpec)) === canon(strip(candidateSpec)), 'motion_candidate_spec_tampered', 'the candidate spec changes more than the approved slides\' image/box');
  check(candidateSpec.scenes.map((s) => s.id).join() === baselineSpec.scenes.map((s) => s.id).join(), 'motion_candidate_spec_tampered', 'scene order');
  return true;
}

/** Baseline script + the raw recapture as the changed step's project-relative motionCapture (replay fields untouched). */
export function buildCandidateScript({ baselineScript, rows, bound }) {
  const script = structuredClone(baselineScript);
  for (const r of rows) {
    const b = bound.find((x) => x.sceneId === r.sceneId);
    script.steps[b.scriptIndex].motionCapture = `assets/captures/${r.rawMedia}`;
  }
  const strip = (sc) => ({ ...sc, steps: sc.steps.map((s, i) => (bound.some((b) => b.scriptIndex === i) ? { ...s, motionCapture: null } : s)) });
  check(canon(strip(script)) === canon(strip(baselineScript)), 'motion_candidate_spec_tampered', 'the candidate script changes more than the recaptured motionCapture');
  return script;
}

/** Write the candidate into a render-root copy of the published inputs (new files only; nothing overwritten). */
export function stageCandidate({ root, name, rows, spec, script }) {
  const project = path.join(root, 'out', '_motion', name);
  for (const r of rows) {
    const img = path.join(root, spec.scenes.find((s) => s.id === r.sceneId).image);
    check(!fs.existsSync(img), 'motion_output_exists', img);
    fs.copyFileSync(r.fittedPath, img, fs.constants.COPYFILE_EXCL);
    check(hashFile(img) === r.fittedSha256, 'motion_render_source_changed', img);
    const raw = path.join(project, 'assets', 'captures', r.rawMedia);
    if (!fs.existsSync(raw)) fs.copyFileSync(r.rawPath, raw, fs.constants.COPYFILE_EXCL);
    check(hashFile(raw) === r.rawSha256, 'motion_render_source_changed', raw);
  }
  fs.writeFileSync(path.join(project, 'spec.json'), JSON.stringify(spec, null, 1));
  fs.writeFileSync(path.join(project, 'script.json'), JSON.stringify(script, null, 1));
  return { project, specPath: path.join(project, 'spec.json'), scriptPath: path.join(project, 'script.json') };
}
