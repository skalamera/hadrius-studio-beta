// M7 P6: control -> candidate -> independent certificate (exact policy), synthetic world only (fake renderer/decoder/
// trace/fit; no Chromium, ffmpeg, Python, TTS, model or network).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { renderMotionRepair } from '../../tools/drift/motion-render-repairs.mjs';
import { certifyMotionResult, checkProtectedEvidence } from '../../tools/drift/motion-qa.mjs';
import { MotionHold, validateMotionCertificate } from '../../tools/drift/motion-contracts.mjs';
import { statTree } from '../../tools/drift/motion-probe.mjs';
import { makeRepairRepo, fakeDeps, recapture } from './motion-repair-fakes.mjs';
import { NAME } from './motion-fixture.mjs';

const outOf = (fx, tag) => path.join(path.dirname(fx.repo), `${path.basename(fx.repo)}-${tag}`);
const rejectsHold = (p, code) => assert.rejects(p, (e) => e instanceof MotionHold && e.code === code, code);

async function repaired(opts = {}, changeOpts = {}) {
  const fx = makeRepairRepo(), deps = fakeDeps(opts), out = outOf(fx, 'repair');
  const before = statTree(fx.repo);
  const change = recapture(fx, outOf(fx, 'recaptures'), changeOpts);
  const r = await renderMotionRepair({ repo: fx.repo, name: NAME, changes: [change], out }, deps);
  return { fx, deps, out, r, before };
}

test('control reproduces the published MP4, candidate changes only s01 (+ derived encoder guard), certificate passes', async () => {
  const { fx, deps, out, r, before } = await repaired();
  assert.equal(r.status, 'rendered', r.holdDetail);
  assert.equal(r.control.decodedEqual, true);
  assert.deepEqual(deps.calls.render.map((c) => [c.candidate, c.workers]), [[false, 4], [true, 4]], 'control first, then candidate, 4 workers each');
  const cert = await certifyMotionResult({ repo: fx.repo, name: NAME, out }, deps);
  assert.equal(validateMotionCertificate(cert), cert);
  // body: s01 on screen 2s..5s = frames 60..149; chunk 0/1 of 83 -> [47,166); +30 offset +/-1; medium lookahead 43; next keyframe 210
  assert.deepEqual(cert.scope.body.visualDirty, [[60, 150]]);
  assert.deepEqual(cert.scope.dirty, [[33, 210]]);
  assert.deepEqual(cert.scope.protected, [[0, 33], [210, 390]]);
  assert.deepEqual(cert.video.differingFrames, [[90, 180]]);
  assert.equal(cert.video.protectedCompared, 213); assert.equal(cert.video.protectedMismatches, 0);
  assert.equal(cert.audio.pcmEqual, true); assert.equal(cert.control.framesEqual, 390);
  assert.equal(cert.control.renderer.changed, false);
  assert.ok(fs.existsSync(path.join(out, 'verification.json')));
  assert.deepEqual(statTree(fx.repo), before, 'nothing in the repo (published project, scripts) was written');
});

test('a failed control prevents the candidate render (owner decision 1)', async () => {
  const { deps, r } = await repaired({ controlLeak: [5] });
  assert.equal(r.status, 'held'); assert.equal(r.holdCode, 'motion_control_not_baseline');
  assert.equal(deps.calls.render.length, 1); assert.equal(deps.calls.fit, 0);
});

test('a candidate whose change leaks into a protected frame fails the certificate', async () => {
  const { fx, deps, out, r } = await repaired({ leakBodyFrames: [300] });
  assert.equal(r.status, 'rendered');
  await assert.rejects(certifyMotionResult({ repo: fx.repo, name: NAME, out }, deps), (e) => e.code === 'motion_protected_frame_changed' && e.mismatchRuns[0][0] === 330);
  assert.ok(!fs.existsSync(path.join(out, 'verification.json')), 'no certificate is written');
});

test('changed soundtrack, moved keyframe, mutated retained artifact and stale page all fail', async () => {
  let x = await repaired({ candidatePcm: 'pcm-changed' });
  await rejectsHold(certifyMotionResult({ repo: x.fx.repo, name: NAME, out: x.out }, x.deps), 'motion_soundtrack_changed_or_unproved');
  x = await repaired({ keyShift: 301 });
  await rejectsHold(certifyMotionResult({ repo: x.fx.repo, name: NAME, out: x.out }, x.deps), 'motion_scope_expansion_required');
  x = await repaired();
  fs.appendFileSync(path.join(x.out, 'candidate.mp4'), ' ');
  await rejectsHold(certifyMotionResult({ repo: x.fx.repo, name: NAME, out: x.out }, x.deps), 'motion_certificate_evidence_missing');
  x = await repaired();
  const preview = path.join(x.out, 'roots', 'candidate', 'out', '_motion', NAME, 'preview.html');
  await rejectsHold(certifyMotionResult({ repo: x.fx.repo, name: NAME, out: x.out }, { ...x.deps, preview: async () => { fs.writeFileSync(preview, 'other'); return preview; } }), 'motion_trace_invalid');
  // the published project changing after the repair invalidates it
  x = await repaired();
  fs.appendFileSync(path.join(x.fx.projectDir, 'review.json'), ' ');
  await rejectsHold(certifyMotionResult({ repo: x.fx.repo, name: NAME, out: x.out }, x.deps), 'motion_render_source_changed');
  // tampered candidate spec (title) after rendering
  x = await repaired();
  const sp = path.join(x.out, 'roots', 'candidate', 'out', '_motion', NAME, 'spec.json');
  const spec = JSON.parse(fs.readFileSync(sp, 'utf8')); spec.scenes[0].title = 'Hacked'; fs.writeFileSync(sp, JSON.stringify(spec));
  await rejectsHold(certifyMotionResult({ repo: x.fx.repo, name: NAME, out: x.out }, x.deps), 'motion_candidate_spec_tampered');
});

test('holds before any render: pinned workers, caller scope, drawn slide, stale recapture, no-op', async () => {
  const fx = makeRepairRepo(), deps = fakeDeps();
  const change = recapture(fx, outOf(fx, 'rc'));
  await rejectsHold(renderMotionRepair({ repo: fx.repo, name: NAME, changes: [change], out: outOf(fx, 'w2'), workers: 2 }, deps), 'motion_workers_unpinned');
  await rejectsHold(renderMotionRepair({ repo: fx.repo, name: NAME, changes: [{ ...change, dirtyRanges: [[0, 1]] }], out: outOf(fx, 'cs') }, deps), 'motion_caller_scope_forbidden');
  const drawn = await renderMotionRepair({ repo: fx.repo, name: NAME, changes: [{ ...change, sceneId: 's03' }], out: outOf(fx, 'dr') }, deps);
  assert.equal(drawn.holdCode, 'motion_drawn_change_unproved');
  const stale = await renderMotionRepair({ repo: fx.repo, name: NAME, changes: [{ ...change, raw: { ...change.raw, sha256: 'a'.repeat(64) } }], out: outOf(fx, 'st') }, deps);
  assert.equal(stale.holdCode, 'motion_capture_geometry_unverified');
  assert.equal(deps.calls.render.length, 0, 'no render was spent on an invalid patch');
  const same = await renderMotionRepair({ repo: fx.repo, name: NAME, changes: [recapture(fx, outOf(fx, 'rc2'), { bytes: 'raw-a' })], out: outOf(fx, 'noop') }, deps);
  assert.equal(same.holdCode, 'motion_noop', 'a recapture that fits to the published slide is not a repair');
});

test('checkProtectedEvidence: exact gate rejects every forged or incomplete evidence', () => {
  const f = (n, mut = {}) => Array.from({ length: n }, (_, i) => ({ index: i, pts: i * 512, timeBase: '1/15360', hash: `h${i}`, ...(mut[i] || {}) }));
  const audio = { packetPayloadEqual: true, packetTimingEqual: true, primingEqual: true, pcmEqual: true, complete: true };
  const ok = { base: f(10), next: f(10, { 3: { hash: 'x' } }), protectedFrames: [0, 1, 2, 4, 5, 6, 7, 8, 9], policy: { mode: 'exact' }, audio };
  assert.deepEqual(checkProtectedEvidence(ok), { protectedFrames: 9, frames: 10, mode: 'exact', mismatches: 0 });
  const bad = (over, code) => assert.throws(() => checkProtectedEvidence({ ...ok, ...over }), (e) => e.code === code, code);
  bad({ next: f(10, { 4: { hash: 'noise' } }) }, 'motion_protected_frame_changed');                 // exact-mode noisy frame
  bad({ protectedFrames: [] }, 'motion_no_protected_frames');                                         // forged all-dirty
  bad({ protectedFrames: [0, 0, 1] }, 'motion_duplicate_frame_evidence');
  bad({ protectedFrames: [0, 10] }, 'motion_scope_out_of_bounds');
  bad({ next: f(9) }, 'motion_frame_coverage_missing');                                              // omitted frame
  bad({ next: f(10, { 5: { pts: 1 } }) }, 'motion_frame_or_timing_evidence_invalid');                 // PTS
  bad({ next: f(10, { 5: { hash: '' } }) }, 'motion_frame_or_timing_evidence_invalid');
  bad({ policy: { mode: 'similarity', approved: true, minPsnr: 40 } }, 'motion_floor_unapproved');
  bad({ policy: { mode: 'similarity', approved: true, minPsnr: 40, minSsim: 0.99, evidenceSha256: 'x' } }, 'motion_policy_unapproved');
  bad({ policy: null }, 'motion_policy_unapproved');
  bad({ audio: { ...audio, pcmEqual: 'true' } }, 'motion_soundtrack_changed_or_unproved');            // truncated / forged audio
  bad({ audio: { ...audio, complete: false } }, 'motion_soundtrack_changed_or_unproved');
});
