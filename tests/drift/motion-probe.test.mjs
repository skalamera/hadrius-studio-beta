// M7 P1: probe orchestration with a fake renderer and a fake decoder (synthetic fixture; no real render/decoder/service).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runMotionProbe, statTree, compareEvidence, loadEvidence, OWNER_POLICY_DECISION } from '../../tools/drift/motion-probe.mjs';
import { makeMotionRepo, fakeVideo, fakeDecode, NAME } from './motion-fixture.mjs';

const env = async () => ({ node: 'fake', ffmpeg: 'fake' });

/** A fake renderer: records every call and writes `outputs[k]` (or the published bytes) where motion-render would. */
function fakeRender(fx, { outputs = {}, fail = null, revoiced = [], touch = null } = {}) {
  const calls = [];
  const render = async ({ root, specPath, workers }) => {
    const k = calls.length + 1;
    calls.push({ root, specPath, workers, files: fs.readdirSync(root).sort(), hasRenderer: fs.existsSync(path.join(root, 'tools/motion-render.mjs')),
      hasSpec: fs.existsSync(specPath), hasFont: fs.existsSync(path.join(root, 'assets/fonts/Satoshi-Regular.otf')) });
    if (fail === k) return { code: 1, stdout: '', stderr: 'Motion render failed: boom', wallMs: 5 };
    if (touch) touch(root, k);
    const video = path.join(path.dirname(specPath), `${NAME}.motion.mp4`);
    fs.writeFileSync(video, outputs[k] || fx.mp4);
    return { code: 0, wallMs: 10, stderr: '[motion] phase: Drawing frames\n',
      stdout: `${JSON.stringify({ video, duration: 1, frames: 6, frameSeconds: 1, renderSeconds: 1, warnings: [], revoiced: k === 2 ? revoiced : [] })}\n` };
  };
  return { render, calls };
}

async function probe(fx, opts = {}, deps = {}) {
  const out = path.join(fx.repo, 'out', 'drift-runs', `motion-probe-${Math.random().toString(16).slice(2)}`);
  const measured = [];
  const r = await runMotionProbe({ repo: fx.repo, name: NAME, out, workers: 4, ...opts },
    { decode: fakeDecode(), environment: env, measure: async (a, b) => { measured.push([a, b]); return { psnr: [[3, 40]], ssim: [[3, 0.99]] }; }, ...deps });
  return { r, out, measured };
}

test('three independent complete copies at a fixed worker count, exact and reproducing the published file -> ready/exact', async () => {
  const fx = makeMotionRepo();
  const before = statTree(fx.projectDir);
  const fr = fakeRender(fx);
  const { r, out } = await probe(fx, {}, { render: fr.render });
  assert.equal(r.status, 'ready'); assert.equal(r.policy, 'exact'); assert.equal(r.holdCode, null);
  assert.equal(fr.calls.length, 3);
  assert.equal(new Set(fr.calls.map((c) => c.root)).size, 3, 'three distinct roots');
  for (const c of fr.calls) { assert.equal(c.workers, 4); assert.ok(c.hasRenderer && c.hasSpec && c.hasFont); assert.ok(c.root.startsWith(out)); }
  assert.deepEqual(Object.keys(r.comparisons).sort(), ['r1~published', 'r1~r2', 'r1~r3', 'r2~published', 'r2~r3', 'r3~published']);
  assert.ok(Object.values(r.comparisons).every((c) => c.decodedEqual && c.fileEqual));
  assert.equal(r.sourceUnchanged, true);
  assert.deepEqual(statTree(fx.projectDir), before, 'no source file (or mtime) changed');
  assert.deepEqual(r.costs, { elevenLabsCharacters: 0, modelCalls: 0, networkCalls: 0 });
  const policy = JSON.parse(fs.readFileSync(path.join(out, 'policy.json'), 'utf8'));
  assert.equal(policy.selectedPolicy, 'exact'); assert.equal(policy.consistentWithOwnerDecision, true); assert.equal(policy.profileApproval, null);
  assert.deepEqual(policy.ownerDecision, { ...OWNER_POLICY_DECISION });
  assert.match(policy.profileSha256, /^[a-f0-9]{64}$/);
  assert.ok(!fs.existsSync(path.join(out, 'roots')), 'render roots are cleaned');
  for (const id of ['r1', 'r2', 'r3']) assert.ok(fs.existsSync(path.join(out, 'renders', `${id}.mp4`)));
});

test('one changed frame in one render -> not repeatable; differences are measured, no floor is selected', async () => {
  const fx = makeMotionRepo();
  const { r, measured } = await probe(fx, {}, { render: fakeRender(fx, { outputs: { 2: fakeVideo({ change: { frame: 3 } }) } }).render });
  assert.equal(r.status, 'held'); assert.equal(r.holdCode, 'motion_probe_not_repeatable'); assert.equal(r.policy, null);
  assert.deepEqual(r.comparisons['r1~r2'].video.differing, [3]);
  assert.ok(measured.length >= 1);
  assert.ok(r.comparisons['r1~r2'].video.metrics.psnr);
});

test('renders agree with each other but not with the published MP4 -> motion_control_not_baseline', async () => {
  const fx = makeMotionRepo();
  const other = fakeVideo({ change: { frame: 0 } });
  const { r } = await probe(fx, {}, { render: fakeRender(fx, { outputs: { 1: other, 2: other, 3: other } }).render });
  assert.equal(r.holdCode, 'motion_control_not_baseline'); assert.equal(r.repeatable, true); assert.equal(r.reproducesPublished, false);
});

test('one altered PCM sample is not repeatable even with identical frames', async () => {
  const fx = makeMotionRepo();
  const { r } = await probe(fx, {}, { render: fakeRender(fx, { outputs: { 3: fakeVideo({ change: { pcm: true } }) } }).render });
  assert.equal(r.holdCode, 'motion_probe_not_repeatable');
  assert.equal(r.comparisons['r1~r3'].audio.pcmEqual, false); assert.equal(r.comparisons['r1~r3'].video.differingFrames, 0);
});

test('noncontiguous PTS, missing audio packet metadata and truncated evidence are evidence holds, never ready', async () => {
  for (const change of [{ gapAt: 4 }, { noDts: 2 }]) {
    const fx = makeMotionRepo();
    const { r } = await probe(fx, {}, { render: fakeRender(fx, { outputs: { 1: fakeVideo({ change }) } }).render });
    assert.equal(r.status, 'held'); assert.equal(r.holdCode, 'motion_probe_evidence_invalid', JSON.stringify(change));
  }
  const fx = makeMotionRepo();
  const { r } = await probe(fx, {}, { render: fakeRender(fx).render, decode: fakeDecode({ truncate: true }) });
  assert.equal(r.holdCode, 'motion_probe_evidence_invalid');
});

test('process failure stops the probe; no further renders', async () => {
  const fx = makeMotionRepo();
  const fr = fakeRender(fx, { fail: 1 });
  const { r } = await probe(fx, {}, { render: fr.render });
  assert.equal(r.holdCode, 'motion_probe_render_failed'); assert.equal(fr.calls.length, 1); assert.equal(r.sourceUnchanged, true);
});

test('text that would need a voice holds before any render; a renderer that revoiced anything holds', async () => {
  const fx = makeMotionRepo({ narrationMismatch: true });
  const fr = fakeRender(fx);
  const { r } = await probe(fx, {}, { render: fr.render });
  assert.equal(r.holdCode, 'motion_probe_revoice_required'); assert.equal(fr.calls.length, 0);
  const fx2 = makeMotionRepo();
  const { r: r2 } = await probe(fx2, {}, { render: fakeRender(fx2, { revoiced: [{ id: 's01' }] }).render });
  assert.equal(r2.holdCode, 'motion_probe_revoice_required');
});

test('a render that edits its inputs or touches the live project holds', async () => {
  const fx = makeMotionRepo();
  const { r } = await probe(fx, {}, { render: fakeRender(fx, { touch: (root) => fs.appendFileSync(path.join(root, 'out/_motion', NAME, 'assets/takes/s01.mp3'), 'x') }).render });
  assert.equal(r.holdCode, 'motion_render_source_changed');
  const fx2 = makeMotionRepo();
  const { r: r2 } = await probe(fx2, {}, { render: fakeRender(fx2, { touch: (_root, k) => { if (k === 3) fs.utimesSync(path.join(fx2.projectDir, 'spec.json'), new Date(1), new Date(1)); } }).render });
  assert.equal(r2.holdCode, 'motion_render_source_changed'); assert.equal(r2.sourceUnchanged, false);
});

test('a missing frozen snapshot holds before rendering; an existing output directory is refused', async () => {
  const fx = makeMotionRepo();
  fs.rmSync(path.join(fx.projectDir, 'publish'), { recursive: true });
  const fr = fakeRender(fx);
  const { r } = await probe(fx, {}, { render: fr.render });
  assert.equal(r.holdCode, 'motion_published_inputs_missing'); assert.equal(fr.calls.length, 0);
  const out = path.join(fx.repo, 'exists'); fs.mkdirSync(out);
  await assert.rejects(runMotionProbe({ repo: fx.repo, name: NAME, out }, { render: fr.render }), /motion_output_exists/);
});

test('compareEvidence keeps metadata-only differences out of the decoded verdict', async () => {
  const fx = makeMotionRepo();
  const dir = fs.mkdtempSync(path.join(fx.repo, 'ev-'));
  await fakeDecode()(fx.mp4Path, path.join(dir, 'a')); await fakeDecode()(fx.mp4Path, path.join(dir, 'b'));
  const a = loadEvidence(path.join(dir, 'a')), b = loadEvidence(path.join(dir, 'b'));
  b.summary.metadataSha256 = 'f'.repeat(64);
  const c = compareEvidence(a, b);
  assert.equal(c.decodedEqual, true); assert.equal(c.metadataEqual, false);
});
