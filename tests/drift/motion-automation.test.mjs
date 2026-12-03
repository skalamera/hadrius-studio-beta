// M7 P7: the Motion engine adapter inside the weekly local repair automation. Synthetic world only: the classic stages
// are the injected automation-wiring fakes, the Motion renderer/decoder/trace/fit are motion-repair-fakes (no Chromium,
// ffmpeg, Python, TTS, model, Drive, Pylon, library or Slack).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { join, dirname } from 'node:path';
import { runRepairAutomation } from '../../tools/drift/automation.mjs';
import { validateMotionAutomaticResult, validateMotionRelease, validateMotionCertificate } from '../../tools/drift/motion-contracts.mjs';
import { motionDriftEnabled } from '../../tools/drift/motion-setting.mjs';
import { motionHoldMessage } from '../../tools/drift/motion-holds.mjs';
import { fakeDeps } from './motion-repair-fakes.mjs';
import { motionBatch } from './motion-world.mjs';
import { NAME } from './motion-fixture.mjs';

const write = (p, v) => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v)); };
const read = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

const run = (b, over = {}) => runRepairAutomation({ jobs: b.jobs, summary: b.summary, outDir: b.out, repo: b.root, selection: b.selection, settings: { ...b.settings, ...(over.settings || {}) }, deps: { ...b.deps, ...(over.deps || {}) } });

test('the setting is off unless KBS_DRIFT_MOTION=1 and KBS_STUDIO_V2=1 (env first, then the repo .env)', () => {
  const none = () => { throw new Error('no .env'); };
  assert.equal(motionDriftEnabled({ env: {}, readFile: none }), false);
  assert.equal(motionDriftEnabled({ env: { KBS_DRIFT_MOTION: '1' }, readFile: none }), true, 'M8: Motion Studio is on by default');
  assert.equal(motionDriftEnabled({ env: { KBS_DRIFT_MOTION: '1', KBS_STUDIO_V2: '0' }, readFile: none }), false);
  assert.equal(motionDriftEnabled({ env: { KBS_DRIFT_MOTION: '1', KBS_STUDIO_V2: 'off' }, readFile: none }), false);
  assert.equal(motionDriftEnabled({ env: { KBS_STUDIO_V2: '1' }, readFile: none }), false);
  assert.equal(motionDriftEnabled({ env: { KBS_DRIFT_MOTION: '1', KBS_STUDIO_V2: '1' }, readFile: none }), true);
  assert.equal(motionDriftEnabled({ env: {}, readFile: () => 'KBS_STUDIO_V2=1\nKBS_DRIFT_MOTION="1"\n' }), true);
  assert.equal(motionDriftEnabled({ env: {}, readFile: () => 'KBS_STUDIO_V2=1\nKBS_DRIFT_MOTION=0\n' }), false);
});

test('flag on: classic video takes the unchanged classic path; the Motion video is repaired, certified with a release and retained; resume reuses it', async (t) => {
  const b = motionBatch(t);
  const r = await run(b);
  const classic = r.rows.find((x) => x.name === 'Classic-video'), motion = r.rows.find((x) => x.name === NAME);
  assert.equal(r.rows.length, 2, 'complete inventory');
  assert.equal(classic.status, 'automatically_repaired'); assert.equal(classic.engine, undefined);
  assert.deepEqual(b.calls.classicBaseline, ['Classic-video'], 'the Motion video never touches the classic baseline registry');
  assert.deepEqual(b.calls.classicRender, ['Classic-video']); assert.equal(b.calls.classicQa, 1);
  assert.equal(motion.status, 'automatically_repaired', JSON.stringify(motion));
  assert.equal(motion.engine, 'motion');
  validateMotionAutomaticResult(motion.result, { checkFiles: true });
  assert.ok(motion.result.candidate.startsWith(join(b.root, '.drift-cache', 'automation', 'results')), 'retained under the drift cache, not scratch');
  const release = validateMotionRelease(read(motion.result.release));
  assert.equal(release.candidateSha256, motion.result.sha256);
  assert.equal(release.narration.mode, 'visual-only'); assert.equal(release.pylon, null); assert.equal(release.drive.baseRevisionId, 'rev-1');
  const cert = validateMotionCertificate(read(motion.result.verification));
  assert.equal(cert.release_sha256, motion.result.releaseSha256);
  assert.match(motion.coverage.text, /2 captured slides checked; 1 drawn, not checked \(partial coverage\)/);
  assert.equal(r.humanQueue.length, 0); assert.equal(r.posts, 0); assert.equal(r.uploads, 0);
  assert.deepEqual(r.motion, { enabled: true, setting: 'KBS_DRIFT_MOTION' });
  const renders = b.motionFakes.calls.render.length;
  const again = await run(b);
  const m2 = again.rows.find((x) => x.name === NAME);
  assert.equal(m2.reused, true); assert.equal(b.motionFakes.calls.render.length, renders, 'resume: zero renders');
  assert.equal(m2.result.releaseSha256, motion.result.releaseSha256);
  // A mutated retained byte is never reused: it renders and certifies again before anything can be approved.
  fs.appendFileSync(motion.result.candidate, 'x');
  const third = await run(b);
  const m3 = third.rows.find((x) => x.name === NAME);
  assert.equal(m3.status, 'automatically_repaired'); assert.equal(m3.reused, false);
  assert.ok(b.motionFakes.calls.render.length > renders);
  assert.notEqual(m3.result.candidate, motion.result.candidate);
});

test('flag off: no Motion code path runs, every video goes the classic way exactly as before', async (t) => {
  const b = motionBatch(t);
  const r = await run(b, { settings: { motionDrift: false } });
  assert.equal(r.motion, undefined);
  assert.deepEqual(b.calls.classicBaseline, ['Classic-video'], 'classic baseline as before');
  const demo = r.rows.find((x) => x.name === NAME);
  assert.deepEqual([demo.status, demo.reason], ['setup_required', 'automatic_candidate_missing'], 'today\'s classic outcome for a video with no classic candidate');
  assert.equal(b.motionFakes.calls.render.length, 0);
  for (const row of r.rows) assert.equal(row.engine, undefined);
});

test('holds stay out of the human queue and never touch classic stages: library unavailable, narration change, drawn slide, moved highlight, failed control, structure', async (t) => {
  const cases = [
    { over: { deps: { sharedScript: () => null } }, code: 'motion_library_unavailable', status: 'setup_required' },
    // P9: a narration rewrite goes to the narration repair, which holds without the independent same-intent proof.
    { batch: { motionActions: [{ index: 0, action: 'replace_screenshot', newNarration: 'New words.' }] }, code: 'motion_narration_review_unverified', status: 'evidence_pending' },
    { batch: { motionActions: [{ index: 2, action: 'replace_screenshot' }] }, code: 'motion_drawn_change_unproved', status: 'evidence_pending' },
    { batch: { motionActions: [{ index: 1, action: 'replace_screenshot_and_move_highlight' }] }, code: 'motion_target_move_unsupported', status: 'evidence_pending' },
    { renderDeps: { controlLeak: [5] }, code: 'motion_control_not_baseline', status: 'evidence_pending' },
  ];
  for (const c of cases) {
    const b = motionBatch(null, c.batch);
    try {
      if (c.renderDeps) b.deps.motion = { renderDeps: fakeDeps(c.renderDeps) };
      const r = await run(b, c.over || {});
      const row = r.rows.find((x) => x.name === NAME);
      assert.equal(row.reason, c.code, JSON.stringify(row)); assert.equal(row.status, c.status); assert.equal(row.engine, 'motion');
      assert.ok(row.message && !/motion_/.test(row.message), 'plain English message');
      assert.equal(r.humanQueue.length, 0);
      assert.deepEqual(b.calls.classicBaseline, ['Classic-video']);
      assert.equal(r.rows.length, 2);
    } finally { fs.rmSync(b.root, { recursive: true, force: true }); }
  }
  // Structure: the replayed script is not the published script (a step was removed locally) -> held before routing.
  const b = motionBatch(t, { editLocal: (s) => ({ ...s, steps: s.steps.map((st) => (st.index === 0 ? { ...st, url: 'https://app.hadrius.com/other?company_id=1150' } : st)) }) });
  const r = await run(b);
  const row = r.rows.find((x) => x.name === NAME);
  assert.equal(row.reason, 'motion_structure_mismatch'); assert.ok(!b.calls.route.includes(NAME), 'held before routing');
});

test('the employee video\'s replay preflight hold reads as plain English naming the slide', () => {
  const msg = motionHoldMessage('motion_replay_prerequisite_unverified', 'step 7 (slide s10) is replayed after step 6, which was recorded later (reordered slides lose the state they showed)');
  assert.match(msg, /copied or moved/); assert.match(msg, /\(slide s10\)/); assert.match(msg, /Nothing was changed/);
  assert.doesNotMatch(msg, /motion_|prerequisite/);
});
