// M7 P6: the independent Motion repair certificate (exact policy, owner decision 2026-12-03).
//
// certifyMotionResult never trusts the render stage's conclusions. From the retained files it:
//   - rehashes the published inputs (snapshot), the control/candidate MP4s and every evidence file;
//   - decodes the published and candidate MP4s AGAIN (its own decode) and cross-checks the render-stage evidence;
//   - requires the per-job control to reproduce the published MP4 exactly (frames, native PTS, audio packets, PCM);
//   - re-binds the approved changes, re-derives the candidate spec and checks only approved image/box fields changed;
//   - rebuilds both player pages with the frozen renderer, traces them and DERIVES the scope (motion-scope.mjs);
//   - compares EVERY protected frame of the candidate with the published MP4 exactly, and the full soundtrack;
//   - proves the approved image was adopted (the dirty region really differs from the published video).
// Any missing/mismatched evidence is a named MotionHold; `ok:true` is only written by a passing run, and the result is
// validated by motion-contracts.validateMotionCertificate before it is written.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { hold, MotionHold, canon, sha256, SHA256, MOTION_WORKERS, validateMotionCertificate, validateMotionRelease, assertNoCallerScope } from './motion-contracts.mjs';
import { resolvePublishedSnapshot } from './motion-inputs.mjs';
import { loadEvidence, compareEvidence, statTree, diffTrees } from './motion-probe.mjs';
import { validateMotionPatch, assertOnlyApprovedSpecChanges } from './motion-patch.mjs';
import { deriveMotionScope, encoderGuardProfile, runsToFrames, frameRuns } from './motion-scope.mjs';
import { rendererIdentity, assetHashes } from '../motion-publish.mjs';
import { specVersion } from '../motion-spec.mjs';

const check = (ok, code, detail) => { if (!ok) hold(code, detail); };
const hashFile = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

// ------------------------------------------------------------------------------------------- pure gate (plan P6.5)
export function checkProtectedEvidence({ base, next, protectedFrames, policy, audio }) {
  const fail = (code) => hold(code);
  if (!Array.isArray(base) || !base.length || !Array.isArray(next) || base.length !== next.length) fail('motion_frame_coverage_missing');
  if (!Array.isArray(protectedFrames) || !protectedFrames.length) fail('motion_no_protected_frames');
  if (!policy || !['exact', 'similarity'].includes(policy.mode)) fail('motion_policy_unapproved');
  if (policy.mode === 'similarity' && (!policy.approved || !Number.isFinite(policy.minPsnr)
      || !Number.isFinite(policy.minSsim) || !policy.evidenceSha256)) fail('motion_floor_unapproved');
  if (policy.mode !== 'exact') fail('motion_policy_unapproved');            // owner decision: exact only
  const unique = new Set(protectedFrames);
  if (unique.size !== protectedFrames.length) fail('motion_duplicate_frame_evidence');
  for (let i = 0; i < base.length; i++) {
    if (base[i]?.index !== i || next[i]?.index !== i || base[i].pts !== next[i].pts
        || base[i].timeBase !== next[i].timeBase || !base[i].hash || !next[i].hash) fail('motion_frame_or_timing_evidence_invalid');
  }
  let mismatches = 0;
  for (const i of protectedFrames) {
    if (!Number.isSafeInteger(i) || i < 0 || i >= base.length) fail('motion_scope_out_of_bounds');
    if (base[i].hash !== next[i].hash) mismatches++;
  }
  if (mismatches) hold('motion_protected_frame_changed', `${mismatches} protected frame(s) differ from the published video`);
  if (audio?.packetPayloadEqual !== true || audio?.packetTimingEqual !== true || audio?.primingEqual !== true
      || audio?.pcmEqual !== true || audio?.complete !== true) fail('motion_soundtrack_changed_or_unproved');
  return { protectedFrames: protectedFrames.length, frames: base.length, mode: policy.mode, mismatches };
}
export const frameRows = (ev) => ev.frames.map((f) => ({ index: f.index, pts: f.pts, timeBase: ev.summary.video.timeBase, hash: f.sha256, key: f.key }));
/** The protected frames whose decoded hash differs (diagnostic list for a failing certificate). */
export function protectedMismatches(base, next, protectedRuns) { return frameRuns(runsToFrames(protectedRuns).filter((i) => base[i]?.hash !== next[i]?.hash)); }

const STREAM_KEYS = ['codec_name', 'profile', 'width', 'height', 'pix_fmt', 'color_range', 'color_space', 'color_transfer', 'color_primaries', 'time_base', 'sample_rate', 'channels', 'channel_layout', 'sample_fmt', 'initial_padding'];
function sameStreams(a, b) {
  for (const kind of ['video', 'audio']) for (const k of STREAM_KEYS) {
    const x = a.summary.metadata?.[kind]?.[k], y = b.summary.metadata?.[kind]?.[k];
    check(canon(x ?? null) === canon(y ?? null), 'motion_frame_or_timing_evidence_invalid', `${kind}.${k}: ${x} != ${y}`);
  }
}
function keyframesOf(ev, what) {
  check(ev.frames.every((f) => typeof f.key === 'boolean'), 'motion_encoder_guard_unmeasured', `${what} evidence has no keyframe flags`);
  return ev.frames.filter((f) => f.key).map((f) => f.index);
}

/**
 * Independent certification of one retained repair directory (written by motion-render-repairs.mjs).
 * deps: {decode(mp4, dir), trace({previewPath, spec, root}), preview({root, specPath}) -> previewPath, duration(file) -> seconds,
 *        environment()}. All local; tests inject fakes.
 */
export async function certifyMotionResult({ repo, name, out, release = null }, deps) {
  const repairPath = path.join(out, 'repair.json');
  const repairBytes = fs.readFileSync(repairPath);
  const repair = JSON.parse(repairBytes.toString('utf8'));
  assertNoCallerScope(repair, 'repair');
  // A same-intent narration repair has its own (scene-aligned) certificate: motion-narration.mjs (P9).
  if (repair.mode === 'structure') return (await import('./motion-structure.mjs')).certifyMotionStructureResult({ repo, name, out, release }, deps);
  if (repair.mode === 'same-intent') return (await import('./motion-narration.mjs')).certifyMotionNarrationResult({ repo, name, out, release }, deps);
  check(repair.mode === undefined, 'motion_certificate_evidence_missing', `repair.json mode ${String(repair.mode)}`);
  check(repair.schema === 1 && repair.kind === 'motion-repair' && repair.name === name, 'motion_certificate_evidence_missing', 'repair.json');
  check(repair.workers === MOTION_WORKERS, 'motion_workers_unpinned', `workers=${repair.workers}`);
  const cdir = path.join(out, 'certify');
  check(!fs.existsSync(cdir), 'motion_output_exists', cdir);
  fs.mkdirSync(cdir);
  const evidenceFiles = [];
  const keep = (abs) => { const rel = path.relative(out, abs); evidenceFiles.push({ path: rel, sha256: hashFile(abs), bytes: fs.statSync(abs).size }); return abs; };

  // 1. published inputs: the frozen snapshot still verifies, and the published project was not touched.
  const snap = await resolvePublishedSnapshot({ repo, name });
  check(snap.baselineSha256 === repair.baselineSha256, 'motion_input_hash_mismatch', 'baseline.json changed since the repair');
  const touched = diffTrees(repair.sourceBefore, statTree(snap.projectDir));
  check(touched.length === 0, 'motion_render_source_changed', `published project changed: ${touched.slice(0, 5).join(', ')}`);
  // 2. artifacts rehashed
  const control = path.join(out, 'control.mp4'), candidate = path.join(out, 'candidate.mp4');
  check(hashFile(control) === repair.control.sha256, 'motion_certificate_evidence_missing', 'control.mp4 changed');
  check(hashFile(candidate) === repair.candidate.sha256, 'motion_certificate_evidence_missing', 'candidate.mp4 changed');
  // 3. own decode of published + candidate; render-stage evidence must agree; control evidence reread + rehashed
  await deps.decode(snap.mp4Path, path.join(cdir, 'evidence-published'));
  await deps.decode(candidate, path.join(cdir, 'evidence-candidate'));
  const pub = loadEvidence(path.join(cdir, 'evidence-published')), cand = loadEvidence(path.join(cdir, 'evidence-candidate'));
  const ctl = loadEvidence(path.join(out, 'evidence', 'control'));
  const stageCand = loadEvidence(path.join(out, 'evidence', 'candidate'));
  check(pub.summary.file.sha256 === snap.baseline.mp4.sha256, 'motion_certificate_evidence_missing', 'decoded published file is not the baseline MP4');
  check(cand.summary.file.sha256 === repair.candidate.sha256 && stageCand.summary.file.sha256 === repair.candidate.sha256, 'motion_certificate_evidence_missing', 'candidate evidence is not the candidate MP4');
  check(ctl.summary.file.sha256 === repair.control.sha256, 'motion_certificate_evidence_missing', 'control evidence is not the control MP4');
  check(stageCand.summary.video.framesSha256 === cand.summary.video.framesSha256 && stageCand.summary.audio.pcm.sha256 === cand.summary.audio.pcm.sha256,
    'motion_certificate_inconsistent', 'render-stage candidate evidence disagrees with the certifier\'s own decode');
  for (const d of ['evidence-published', 'evidence-candidate']) for (const f of ['evidence.json', 'video-frames.jsonl', 'audio-packets.jsonl']) keep(path.join(cdir, d, f));
  for (const f of ['evidence.json', 'video-frames.jsonl', 'audio-packets.jsonl']) keep(path.join(out, 'evidence', 'control', f));
  // 4. control: exact reproduction of the published MP4 (owner decision 1)
  const controlCmp = compareEvidence(ctl, pub);
  check(controlCmp.decodedEqual, 'motion_control_not_baseline', `control differs from the published MP4 (${controlCmp.video.differingFrames} frames, pcm ${controlCmp.audio.pcmEqual})`);
  sameStreams(cand, pub);
  // 5. re-bind the approved changes; the candidate spec/script are exactly baseline + approved image/box
  const bound = validateMotionPatch({ baselineSpec: snap.spec, baselineScript: snap.script, scenes: snap.scenes, changes: repair.changes });
  const candRoot = path.join(out, 'roots', 'candidate'), ctlRoot = path.join(out, 'roots', 'control');
  const candProject = path.join(candRoot, 'out', '_motion', name);
  const candSpecPath = path.join(candProject, 'spec.json'), candScriptPath = path.join(candProject, 'script.json');
  const candSpec = JSON.parse(fs.readFileSync(candSpecPath, 'utf8')), candScript = JSON.parse(fs.readFileSync(candScriptPath, 'utf8'));
  const changed = bound.map((b) => b.sceneId);
  assertOnlyApprovedSpecChanges({ baselineSpec: snap.spec, candidateSpec: candSpec, changed });
  for (const row of repair.fit.rows) {
    const scene = candSpec.scenes.find((s) => s.id === row.sceneId);
    check(scene && hashFile(path.join(candRoot, scene.image)) === row.fittedSha256, 'motion_candidate_not_adopted', `${row.sceneId}: candidate image is not the fitted recapture`);
    check(canon(scene.target ?? null) === canon(row.target ?? null), 'motion_candidate_not_adopted', `${row.sceneId}: candidate box is not the fitted box`);
    const b = bound.find((x) => x.sceneId === row.sceneId);
    check(row.rawSha256 === b.raw.sha256, 'motion_capture_geometry_unverified', `${row.sceneId}: fitted from another capture`);
    const st = candScript.steps[b.scriptIndex];
    check(hashFile(path.join(candProject, st.motionCapture)) === b.raw.sha256, 'motion_candidate_not_adopted', `${row.sceneId}: script capture is not the recapture`);
  }
  for (const id of changed) check(repair.fit.rows.some((r) => r.sceneId === id), 'motion_candidate_not_adopted', `${id} was not fitted`);
  // Non-changed referenced assets in the candidate root are byte-identical to the published ones.
  for (const a of snap.assets) {
    const owned = candSpec.scenes.some((s) => changed.includes(s.id) && s.image === a.path);
    if (!owned && fs.existsSync(path.join(candRoot, a.path))) check(hashFile(path.join(candRoot, a.path)) === a.sha256, 'motion_render_source_changed', `candidate root ${a.path}`);
  }
  check(rendererIdentity(candRoot) === snap.baseline.renderer.sha256 && rendererIdentity(ctlRoot) === snap.baseline.renderer.sha256, 'motion_render_source_changed', 'a render root does not hold the published renderer');
  // 6. scope: rebuild both pages with the frozen renderer, trace, derive
  const basePage = await deps.preview({ root: ctlRoot, specPath: path.join(ctlRoot, 'out', '_motion', name, 'spec.json') });
  const nextPage = await deps.preview({ root: candRoot, specPath: candSpecPath });
  check(hashFile(basePage) === repair.control.previewSha256 && hashFile(nextPage) === repair.candidate.previewSha256, 'motion_trace_invalid', 'a rebuilt player page differs from the page the frames were drawn from');
  const baseTrace = await deps.trace({ previewPath: basePage, spec: snap.spec, root: ctlRoot });
  const nextTrace = await deps.trace({ previewPath: nextPage, spec: candSpec, root: candRoot });
  fs.writeFileSync(path.join(cdir, 'trace-control.json'), JSON.stringify(baseTrace)); keep(path.join(cdir, 'trace-control.json'));
  fs.writeFileSync(path.join(cdir, 'trace-candidate.json'), JSON.stringify(nextTrace)); keep(path.join(cdir, 'trace-candidate.json'));
  const encoder = encoderGuardProfile(fs.readFileSync(path.join(candRoot, 'tools', 'motion-render.mjs'), 'utf8'));
  let contentOffset = 0;
  for (const b of snap.spec.bumpers?.pre || []) contentOffset += (await deps.duration(path.join(candRoot, b))) - encoder.bumperXfade.seconds;
  const scope = deriveMotionScope({ baseTrace, nextTrace, baseSpec: snap.spec, nextSpec: candSpec, changed, encoder, finalFrames: pub.frames.length,
    keyframes: { published: keyframesOf(pub, 'published'), candidate: keyframesOf(cand, 'candidate') }, contentOffset, workers: repair.workers });
  fs.writeFileSync(path.join(cdir, 'scope.json'), JSON.stringify(scope, null, 1)); keep(path.join(cdir, 'scope.json'));
  // 7. protected frames + soundtrack: candidate vs PUBLISHED, every protected frame, exact
  const base = frameRows(pub), next = frameRows(cand);
  const candCmp = compareEvidence(cand, pub);
  let gate;
  try {
    gate = checkProtectedEvidence({ base, next, protectedFrames: runsToFrames(scope.protected), policy: { mode: 'exact' }, audio: candCmp.audio });
  } catch (e) {
    if (e instanceof MotionHold && e.code === 'motion_protected_frame_changed') e.mismatchRuns = protectedMismatches(base, next, scope.protected);
    throw e;
  }
  // 8. adoption: the approved change is actually visible (decoded frames differ) inside the dirty region
  const differing = base.map((f, i) => (f.hash !== next[i].hash ? i : -1)).filter((i) => i >= 0);
  check(differing.length > 0, 'motion_candidate_not_adopted', 'the candidate video is frame-identical to the published one');
  const dirtyFrames = new Set(runsToFrames(scope.dirty));
  check(differing.every((i) => dirtyFrames.has(i)), 'motion_protected_frame_changed', 'a differing frame lies outside the derived scope');
  // 9. profile + binding + certificate
  const env = deps.environment ? await deps.environment() : null;
  const currentRenderer = (() => { try { return rendererIdentity(repo); } catch { return null; } })();
  const profile = { schema: 1, kind: 'motion-render-profile', workers: MOTION_WORKERS, policy: 'exact', renderer: { published: snap.baseline.renderer.sha256, current: currentRenderer, files: snap.baseline.renderer.files },
    encoder: { sha256: encoder.sha256, stage1: encoder.stage1, stage2: encoder.stage2 }, page: { viewport: [snap.spec.width || 1920, snap.spec.height || 1080], deviceScaleFactor: 1, fps: snap.spec.fps || 30 },
    fonts: snap.fonts.map((f) => [f.path, f.sha256]), environment: env };
  const profileBytes = JSON.stringify(profile, null, 1) + '\n';
  fs.writeFileSync(path.join(cdir, 'profile.json'), profileBytes); keep(path.join(cdir, 'profile.json'));
  const certInputHash = sha256(canon(snap.assets.map((a) => [a.path, a.sha256])));
  let bindingBytes;
  if (release) {
    // P8: the real release (plan 3.3). Approval binds these exact BYTES: candidate video, spec, script, every asset,
    // profile, Drive/Pylon base state and the exact article patch. Visual-only (narration repair is deferred).
    const candText = fs.readFileSync(candSpecPath, 'utf8');
    const rel = { schema: 1, engine: 'motion', name, language: candSpec.language, output: release.pylon ? 'video+article' : 'video', module: candSpec.module || 'Other',
      baselineSha256: snap.baselineSha256, inputHash: certInputHash, selectionInputHash: release.selectionInputHash, preparationHash: release.preparationHash,
      sharedFingerprint: release.sharedFingerprint, localScriptSha256: release.localScriptSha256 ?? sha256(snap.scriptBytes), proposedScriptSha256: hashFile(candScriptPath),
      spec: { sha256: sha256(candText), version: specVersion(candText) },
      assets: assetHashes(candRoot, candSpec, candScript, candProject).map((a) => ({ path: a.path, sha256: a.sha256, bytes: a.bytes, role: a.role, ...(a.scene ? { scene: a.scene } : {}), ...(a.shared ? { shared: true } : {}) })),
      profileSha256: sha256(profileBytes), candidateSha256: repair.candidate.sha256, drive: release.drive, pylon: release.pylon ?? null, narration: { mode: 'visual-only' } };
    validateMotionRelease(rel);
    bindingBytes = JSON.stringify(rel, null, 1) + '\n';
    fs.writeFileSync(path.join(cdir, 'release.json'), bindingBytes, { flag: 'wx' }); keep(path.join(cdir, 'release.json'));
  } else {
    // Dry-run tool only (no release context): a pre-release binding of everything this certificate is about.
    const binding = { schema: 1, kind: 'motion-repair-binding', name, baselineSha256: snap.baselineSha256, publishId: snap.baseline.publishId, specSha256: snap.baseline.spec.sha256,
      candidateSha256: repair.candidate.sha256, candidateSpecSha256: hashFile(candSpecPath), candidateScriptSha256: hashFile(candScriptPath), repairSha256: sha256(repairBytes),
      changes: repair.changes.map((c) => ({ sceneId: c.sceneId, rawSha256: c.raw.sha256 })), profileSha256: sha256(profileBytes), scopePolicyHash: scope.policyHash, narration: { mode: 'visual-only' } };
    bindingBytes = JSON.stringify(binding, null, 1) + '\n';
    fs.writeFileSync(path.join(cdir, 'repair-binding.json'), bindingBytes); keep(path.join(cdir, 'repair-binding.json'));
  }
  const after = statTree(snap.projectDir);
  const cert = {
    schema: 1, kind: 'motion-drift-certificate', engine: 'motion', ok: true, dry_run: false, noop: false, source_unchanged: diffTrees(repair.sourceBefore, after).length === 0,
    candidate, candidate_sha256: repair.candidate.sha256, candidate_script: candScriptPath, baseline_sha256: snap.baselineSha256,
    release_sha256: sha256(bindingBytes), profile_sha256: sha256(profileBytes),
    inputs: { inputHash: certInputHash, files: snap.assets.map((a) => ({ path: a.path, sha256: a.sha256, bytes: a.bytes, role: a.role })) },
    scope: { frames: scope.frames, dirty: scope.dirty, protected: scope.protected, policyHash: scope.policyHash, body: scope.body, policy: scope.policy },
    control: { policy: 'exact', workers: repair.workers, framesCompared: pub.frames.length, framesEqual: pub.frames.length - controlCmp.video.differingFrames,
      timestampsEqual: controlCmp.video.ptsEqual, audioEqual: controlCmp.audio.pcmEqual && controlCmp.audio.packetPayloadEqual && controlCmp.audio.packetTimingEqual && controlCmp.audio.primingEqual,
      fileEqual: controlCmp.fileEqual, sha256: repair.control.sha256,
      renderer: { published: snap.baseline.renderer.sha256, current: currentRenderer, changed: currentRenderer !== snap.baseline.renderer.sha256, requalifiedByControl: currentRenderer !== snap.baseline.renderer.sha256 } },
    video: { frames: pub.frames.length, protectedCompared: gate.protectedFrames, protectedMismatches: gate.mismatches, ptsEqual: candCmp.video.ptsEqual,
      differingFrames: frameRuns(differing), dirtyFrameCount: scope.final.dirtyCount, keyframes: keyframesOf(pub, 'published'),
      adopted: repair.fit.rows.map((r) => ({ sceneId: r.sceneId, fittedSha256: r.fittedSha256, rawSha256: r.rawSha256, target: r.target })) },
    audio: { packetPayloadEqual: candCmp.audio.packetPayloadEqual, packetTimingEqual: candCmp.audio.packetTimingEqual, primingEqual: candCmp.audio.primingEqual,
      pcmEqual: candCmp.audio.pcmEqual, complete: candCmp.audio.complete, soundtrackIdentical: true },
    transcript: null,
    evidence: evidenceFiles,
    sources: { publishedProject: path.relative(repo, snap.projectDir), before: sha256(canon(repair.sourceBefore)), after: sha256(canon(after)) },
  };
  validateMotionCertificate(cert);
  fs.writeFileSync(path.join(out, 'verification.json'), JSON.stringify(cert, null, 1) + '\n', { flag: 'wx' });
  return cert;
}

export { MotionHold };
