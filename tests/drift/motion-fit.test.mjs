// M7 P4 (Node side): bind approved recaptures to the frozen published project, M2 geometry control, candidate spec/script
// that change ONLY the approved slides' image/box. Synthetic project and an injected fit (renderer/motion_drift.py is
// covered by tests/renderer/test_motion_drift.py, including real M2 geometry on synthetic PNGs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { validateMotionPatch, fitRecaptures, buildCandidateSpec, buildCandidateScript, assertOnlyApprovedSpecChanges, fitRequest, recordedGeometry } from '../../tools/drift/motion-patch.mjs';
import { resolvePublishedSnapshot } from '../../tools/drift/motion-inputs.mjs';
import { MotionHold, sha256 } from '../../tools/drift/motion-contracts.mjs';
import { makeRepairRepo, fakeDeps, recapture } from './motion-repair-fakes.mjs';
import { NAME } from './motion-fixture.mjs';

const holds = (fn, code) => assert.throws(fn, (e) => e instanceof MotionHold && e.code === code, code);
const rejectsHold = (p, code) => assert.rejects(p, (e) => e instanceof MotionHold && e.code === code, code);
const dirOf = (fx, tag) => path.join(path.dirname(fx.repo), `${path.basename(fx.repo)}-${tag}-${Math.random().toString(16).slice(2)}`);

async function world() {
  const fx = makeRepairRepo();
  const snap = await resolvePublishedSnapshot({ repo: fx.repo, name: NAME });
  return { fx, snap, bind: (changes) => validateMotionPatch({ baselineSpec: snap.spec, baselineScript: snap.script, scenes: snap.scenes, changes }) };
}
/** A targeted step (AI recorder geometry: target.bbox/viewport) so box rules can be exercised. */
function targeted(snap) {
  const script = structuredClone(snap.script);
  script.steps[1].target = { name: 'Save', role: 'button', bbox: { x: 100, y: 50, w: 40, h: 20 }, viewport: { w: 2000, h: 1125 } };
  return script;
}

test('binding: approved recaptures only; caller scope, unknown fields, drawn slides, stale bytes, post-action and target changes hold', async () => {
  const { fx, snap, bind } = await world();
  const ok = recapture(fx, dirOf(fx, 'rc'));
  const [b] = bind([ok]);
  assert.equal(b.sceneId, 's01'); assert.equal(b.scriptIndex, 1, 'joined by motionSceneId, not position');
  assert.equal(b.published.rawSha256, snap.scenes.find((r) => r.sceneId === 's01').rawSha256);
  holds(() => bind([{ ...ok, allowedScenes: ['s01'] }]), 'motion_caller_scope_forbidden');
  holds(() => bind([{ ...ok, geometryVerified: true }]), 'motion_unknown_field');
  holds(() => bind([{ ...ok, sceneId: 's03' }]), 'motion_drawn_change_unproved');
  holds(() => bind([ok, ok]), 'motion_invalid_geometry_changes');
  holds(() => bind([]), 'motion_noop');
  holds(() => bind([{ ...ok, phase: 'post' }]), 'motion_capture_geometry_unverified');
  fs.appendFileSync(ok.raw.path, 'x');
  holds(() => bind([ok]), 'motion_capture_geometry_unverified');                     // stale screenshot hash
  holds(() => bind([{ ...recapture(fx, dirOf(fx, 'rc2')), target: { name: 'X', role: 'button' } }]), 'motion_patch_invalid');
  // targeted step: semantic target change rejects; a moved box needs an independently accepted geometry-only proof
  const script = targeted(snap);
  const bindT = (c) => validateMotionPatch({ baselineSpec: snap.spec, baselineScript: script, scenes: snap.scenes, changes: [c] });
  const t = { ...recapture(fx, dirOf(fx, 'rc3')), target: { name: 'Save', role: 'button' }, bbox: { x: 100, y: 50, w: 40, h: 20 }, viewport: { w: 2000, h: 1125 } };
  assert.equal(bindT(t)[0].moved, false);
  holds(() => bindT({ ...t, target: { name: 'Save changes', role: 'button' } }), 'motion_patch_invalid');
  holds(() => bindT({ ...t, bbox: { x: 140, y: 50, w: 40, h: 20 } }), 'motion_capture_geometry_unverified');
  assert.equal(bindT({ ...t, bbox: { x: 140, y: 50, w: 40, h: 20 }, moveProofSha256: sha256('accepted geometry-only review') })[0].moved, true);
  holds(() => bindT({ ...t, bbox: null }), 'motion_capture_geometry_unverified');
  assert.deepEqual(recordedGeometry(script.steps[1]), { bbox: { x: 100, y: 50, w: 40, h: 20 }, viewport: { w: 2000, h: 1125 } });
  assert.deepEqual(recordedGeometry({ target: { hint: { bbox: { x: 1 }, viewport: { w: 2 } }, bbox: { x: 9 } } }), { bbox: { x: 1 }, viewport: { w: 2 } }, 'hint wins over a stale target.bbox');
});

test('fit: the original capture must reproduce the published slide (geometry control) before a recapture is adopted', async () => {
  const { fx, snap, bind } = await world();
  const deps = fakeDeps();
  const bound = bind([recapture(fx, dirOf(fx, 'rc'))]);
  const proj = path.join(snap.snapshotRoot, 'out', '_motion', NAME);
  const r = await fitRecaptures({ bound, publishedProjectDir: proj, baselineSpec: snap.spec, workDir: dirOf(fx, 'fit'), fit: deps.fit });
  assert.equal(r.control[0].fittedSha256, snap.scenes.find((x) => x.sceneId === 's01').fittedSha256);
  assert.notEqual(r.rows[0].fittedSha256, r.control[0].fittedSha256);
  assert.match(r.rows[0].rawMedia, /^step_[a-f0-9]{12}\.png$/);
  // a slide edited in Studio (published slide is not M2's fit of its own capture) cannot be replaced from a capture
  const edited = async (req) => { const res = await deps.fit(req); if (req.changes[0].rawMedia.startsWith('orig_')) fs.writeFileSync(res.rows[0].fittedPath, 'studio-edit'), res.rows[0].fittedSha256 = sha256(Buffer.from('studio-edit')); return res; };
  await rejectsHold(fitRecaptures({ bound, publishedProjectDir: proj, baselineSpec: snap.spec, workDir: dirOf(fx, 'fit2'), fit: edited }), 'motion_capture_geometry_unverified');
  // the fit itself refusing (e.g. unreadable PNG) is a named hold, and a recapture identical to the original is a no-op
  await rejectsHold(fitRecaptures({ bound, publishedProjectDir: proj, baselineSpec: snap.spec, workDir: dirOf(fx, 'fit3'), fit: async () => ({ ok: false, code: 'motion_capture_geometry_unverified', error: 'unreadable' }) }), 'motion_capture_geometry_unverified');
  const same = bind([recapture(fx, dirOf(fx, 'rc4'), { bytes: 'raw-a' })]);
  await rejectsHold(fitRecaptures({ bound: same, publishedProjectDir: proj, baselineSpec: snap.spec, workDir: dirOf(fx, 'fit4'), fit: deps.fit }), 'motion_noop');
  const req = fitRequest({ bound, recordingDir: '/r', outDir: '/o', captionsFromNarration: true });
  assert.deepEqual(Object.keys(req.changes[0]).sort(), ['bbox', 'boundStep', 'phase', 'rawMedia', 'rawSha256', 'sceneId', 'viewport'], 'no proof Boolean crosses to the fitter');
});

test('candidate spec/script change only the approved slides\' fitted image/box and motionCapture', async () => {
  const { fx, snap, bind } = await world();
  const bound = bind([recapture(fx, dirOf(fx, 'rc'))]);
  const rows = [{ sceneId: 's01', fittedSha256: 'f'.repeat(64), target: null, rawMedia: 'step_aaaaaaaaaaaa.png', rawSha256: bound[0].raw.sha256 }];
  const spec = buildCandidateSpec({ baselineSpec: snap.spec, name: NAME, rows });
  assert.equal(spec.scenes[1].image, `out/_motion/${NAME}/assets/slides/s01-ffffffffffff.png`);
  assert.deepEqual(spec.scenes.filter((s) => s.id !== 's01'), snap.spec.scenes.filter((s) => s.id !== 's01'));
  const script = buildCandidateScript({ baselineScript: snap.script, rows, bound });
  assert.equal(script.steps[1].motionCapture, 'assets/captures/step_aaaaaaaaaaaa.png');
  assert.deepEqual(script.steps[1].media, snap.script.steps[1].media, 'replay fields untouched');
  for (const mutate of [(s) => { s.scenes[0].title = 'Other'; }, (s) => { s.voice = 'x'; }, (s) => { s.music = 'x'; }, (s) => { s.scenes[1].dur = 9; },
    (s) => { s.scenes[1].overlays = [{}]; }, (s) => { s.scenes[2].image = 'x.png'; }, (s) => { s.scenes.reverse(); }, (s) => { s.scenes[1].narration = 'new words'; }]) {
    const t = structuredClone(spec); mutate(t);
    holds(() => assertOnlyApprovedSpecChanges({ baselineSpec: snap.spec, candidateSpec: t, changed: ['s01'] }), 'motion_candidate_spec_tampered');
  }
  holds(() => buildCandidateSpec({ baselineSpec: snap.spec, name: NAME, rows: [{ ...rows[0], sceneId: 's03' }] }), 'motion_geometry_mapping_conflict');
});
