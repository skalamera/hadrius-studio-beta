// M7 P2: engine dispatch + immutable published inputs (synthetic filesystem, fake library/Drive only).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveMotionInputs, resolvePublishedSnapshot, verifyMotionInputs, publishedEngine, sceneMap, motionCacheKey } from '../../tools/drift/motion-inputs.mjs';
import { MotionHold } from '../../tools/drift/motion-contracts.mjs';
import { statTree } from '../../tools/drift/motion-probe.mjs';
import { makeMotionRepo, NAME, PUBLISH_ID } from './motion-fixture.mjs';

const holds = async (p, code) => assert.rejects(p, (e) => e instanceof MotionHold && e.code === code, code);
const outOf = (fx, tag = 'run') => path.join(path.dirname(fx.repo), `${path.basename(fx.repo)}-${tag}-${Math.random().toString(16).slice(2)}`);
const resolve = (fx, extra = {}) => resolveMotionInputs({ name: NAME, repo: fx.repo, shared: fx.shared, outDir: outOf(fx), ...extra });

test('Motion resolves from the frozen publish snapshot into a new owned directory and rehashes', async () => {
  const fx = makeMotionRepo();
  const before = statTree(fx.repo);
  const r = await resolve(fx);
  assert.equal(r.engine, 'motion'); assert.match(r.baselineSha256, /^[a-f0-9]{64}$/); assert.match(r.inputHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(statTree(fx.repo), before, 'nothing in the repo (project, scripts, registry) was written');
  assert.ok(fs.existsSync(r.originalVideo) && fs.existsSync(r.specPath) && fs.existsSync(path.join(r.renderRoot, 'tools/motion-render.mjs')));
  assert.equal(fs.readFileSync(path.join(r.baselineDir, 'baseline.json'), 'utf8'), fs.readFileSync(path.join(fx.projectDir, 'baseline.json'), 'utf8'));
  const roles = new Set(JSON.parse(fs.readFileSync(r.inputManifest, 'utf8')).files.map((f) => f.role));
  for (const role of ['baseline', 'live', 'published-mp4', 'spec', 'script', 'renderer', 'font', 'music', 'take', 'capture', 'original-capture', 'drawn', 'card']) assert.ok(roles.has(role), role);
  assert.equal(verifyMotionInputs(r), true);
  // join by motionSceneId, never position; drawn reported, not checked
  assert.deepEqual(r.scenes.map((s) => [s.sceneId, s.scriptIndex, s.source]), [['s01', 1, 'capture'], ['s02', 0, 'capture'], ['s03', 2, 'drawn']]);
  assert.deepEqual(r.drawn, ['s03']);
  assert.equal(r.scenes[0].originalMedia, 'assets/captures/step_a.png'); assert.match(r.scenes[0].rawSha256, /^[a-f0-9]{64}$/);
  // retained bytes mutated / extra file -> hold
  fs.appendFileSync(path.join(r.renderRoot, 'out/_motion', NAME, 'assets/takes/s01.mp3'), 'x');
  assert.throws(() => verifyMotionInputs(r), (e) => e.code === 'motion_input_hash_mismatch');
  const r2 = await resolve(fx);
  fs.writeFileSync(path.join(r2.baselineDir, 'extra.txt'), 'x');
  assert.throws(() => verifyMotionInputs(r2), (e) => e.code === 'motion_input_hash_mismatch');
});

test('dispatch: classic touches nothing; stale local classic mirror cannot demote a shared Motion video', async () => {
  const fx = makeMotionRepo();
  fs.rmSync(path.join(fx.projectDir, 'baseline.json'));
  const outDir = outOf(fx);
  assert.deepEqual(await resolveMotionInputs({ name: NAME, repo: fx.repo, shared: { name: NAME, steps: [] }, outDir }), { engine: 'classic', name: NAME });
  assert.ok(!fs.existsSync(outDir));
  const fx2 = makeMotionRepo();
  assert.equal(JSON.parse(fs.readFileSync(path.join(fx2.repo, 'scripts', `${NAME}.script.json`), 'utf8')).engine, undefined);
  assert.equal((await resolve(fx2)).engine, 'motion');
});

test('engine holds: unbound stamp, stale local Motion vs shared classic, library unavailable, unknown engine', async () => {
  const fx = makeMotionRepo();
  await holds(resolve(fx, { shared: { ...fx.shared, engine: undefined } }), 'motion_engine_unbound');
  await holds(resolve(fx, { shared: { name: NAME, steps: [], engine: 'classic' } }), 'motion_engine_mismatch');
  await holds(resolve(fx, { shared: null }), 'motion_library_unavailable');
  await holds(resolve(fx, { shared: { ...fx.shared, engine: 'remotion' } }), 'motion_unknown_engine');
  assert.throws(() => publishedEngine({ shared: { name: NAME }, repo: fx.repo, name: NAME }), (e) => e.code === 'motion_engine_mismatch');
});

test('publication/script drift holds: other bundle publication, other Drive file, changed shared script', async () => {
  const fx = makeMotionRepo();
  await holds(resolve(fx, { shared: { ...fx.shared, motionPublish: { publishId: '99999999-2222-4333-8444-555555555555' } } }), 'motion_baseline_stale');
  await holds(resolve(fx, { shared: { ...fx.shared, driveVideoId: 'another-drive-file-1' } }), 'motion_baseline_stale');
  await holds(resolve(fx, { shared: { ...fx.shared, title: 'Renamed' } }), 'motion_script_fingerprint_drift');
});

test('local unsaved edits never become proof: the frozen snapshot is used and the editor files stay untouched', async () => {
  const fx = makeMotionRepo();
  const edited = fs.readFileSync(path.join(fx.projectDir, 'spec.json'), 'utf8').replace('Line s01.', 'Line s01 edited.');
  fs.writeFileSync(path.join(fx.projectDir, 'spec.json'), edited);
  const r = await resolve(fx);
  assert.equal(r.localEdited, true);
  assert.ok(fs.readFileSync(r.specPath, 'utf8').includes('"Line s01."'));
  assert.equal(fs.readFileSync(path.join(fx.projectDir, 'spec.json'), 'utf8'), edited);
});

test('missing frozen MP4 holds unless the exact bytes are fetched; wrong bytes hold', async () => {
  const fx = makeMotionRepo();
  const keep = fs.readFileSync(fx.mp4Path); fs.rmSync(fx.mp4Path);
  await holds(resolve(fx), 'motion_published_inputs_missing');
  const fetched = path.join(path.dirname(fx.repo), `${path.basename(fx.repo)}-dl.mp4`);
  const asked = [];
  fs.writeFileSync(fetched, keep);
  const r = await resolve(fx, { fetchPublished: async (q) => { asked.push(q); return fetched; } });
  assert.equal(r.engine, 'motion'); assert.equal(asked[0].fileId, fx.baseline.drive.fileId); assert.equal(asked[0].sha256, fx.baseline.mp4.sha256);
  fs.writeFileSync(fetched, Buffer.concat([keep, Buffer.from('x')]));
  await holds(resolve(fx, { fetchPublished: async () => fetched }), 'motion_input_hash_mismatch');
});

test('missing music/take/card, a symlinked asset, a changed frozen spec or renderer, and a mismatched live record hold', async () => {
  const snapRel = (fx, rel) => path.join(fx.snap, rel);
  for (const rel of ['assets/music_upbeat.wav', `out/_motion/${NAME}/assets/takes/s02.mp3`, `out/_motion/${NAME}/assets/cards/logo.mp4`]) {
    const fx = makeMotionRepo(); fs.rmSync(snapRel(fx, rel));
    await holds(resolve(fx), 'motion_published_inputs_missing');
  }
  let fx = makeMotionRepo();
  const take = snapRel(fx, `out/_motion/${NAME}/assets/takes/s01.mp3`);
  fs.rmSync(take); fs.symlinkSync(path.join(fx.projectDir, 'assets/takes/s01.mp3'), take);
  await holds(resolve(fx), 'motion_symlink_forbidden');
  fx = makeMotionRepo(); fs.appendFileSync(snapRel(fx, `out/_motion/${NAME}/spec.json`), ' ');
  await holds(resolve(fx), 'motion_input_hash_mismatch');
  fx = makeMotionRepo(); fs.appendFileSync(snapRel(fx, 'renderer/motion/player.html'), '<!-- -->');
  await holds(resolve(fx), 'motion_input_hash_mismatch');
  fx = makeMotionRepo(); fs.appendFileSync(snapRel(fx, `out/_motion/${NAME}/assets/slides/s02.png`), 'x');
  await holds(resolve(fx), 'motion_input_hash_mismatch');
  fx = makeMotionRepo();
  const live = JSON.parse(fs.readFileSync(path.join(fx.projectDir, 'drive-live.json'), 'utf8')); live.driveMd5 = '0'.repeat(32);
  fs.writeFileSync(path.join(fx.projectDir, 'drive-live.json'), JSON.stringify(live));
  await holds(resolve(fx), 'motion_live_record_mismatch');
});

test('a changed renderer on this Mac is requalified by the exact control, not held outright (owner decision 3)', async () => {
  const fx = makeMotionRepo();
  fs.appendFileSync(path.join(fx.repo, 'renderer/tts.py'), '# changed\n');
  const r = await resolve(fx);
  assert.equal(r.renderer.changed, true);
  assert.equal(r.renderer.requalification, 'exact_control_required');
  assert.equal(r.renderer.baseline, fx.baseline.renderer.sha256);
  assert.notEqual(r.renderer.current, r.renderer.baseline, 'both identities are recorded');
  const snap = await resolvePublishedSnapshot({ repo: fx.repo, name: NAME });
  assert.equal(snap.renderer.snapshot, fx.baseline.renderer.sha256);
  const same = await resolve(makeMotionRepo());
  assert.equal(same.renderer.requalification, 'unchanged');
});

test('duplicate scene mapping and Spanish baselines hold; the scene map never uses array position', async () => {
  await holds(resolve(makeMotionRepo({ duplicateMapping: true })), 'motion_scene_mapping_invalid');
  await holds(resolve(makeMotionRepo({ language: 'es' })), 'motion_localized_baseline_mapping_required');
  const fx = makeMotionRepo();
  const spec = structuredClone(fx.spec);
  assert.throws(() => sceneMap(spec, { steps: [{ motionSceneId: 's01', motionCapture: 'assets/captures/a.png' }] }), (e) => e.code === 'motion_scene_mapping_invalid');
  assert.throws(() => sceneMap(spec, { steps: [...fx.script.steps, { motionSceneId: 's09' }] }), (e) => e.code === 'motion_scene_mapping_invalid');
  const drawnCapturable = structuredClone(fx.script); drawnCapturable.steps[2].capture = true;
  assert.throws(() => sceneMap(spec, drawnCapturable), (e) => e.code === 'motion_scene_mapping_invalid');
});

test('baseline missing/invalid holds; an existing output directory is refused', async () => {
  let fx = makeMotionRepo();
  fs.rmSync(path.join(fx.projectDir, 'baseline.json'));
  await holds(resolve(fx), 'motion_baseline_missing');
  fx = makeMotionRepo();
  const b = JSON.parse(fs.readFileSync(path.join(fx.projectDir, 'baseline.json'), 'utf8')); b.status = 'unpublished';
  fs.writeFileSync(path.join(fx.projectDir, 'baseline.json'), JSON.stringify(b));
  await holds(resolve(fx), 'motion_baseline_stale');
  fx = makeMotionRepo();
  const outDir = outOf(fx); fs.mkdirSync(outDir);
  await holds(resolveMotionInputs({ name: NAME, repo: fx.repo, shared: fx.shared, outDir }), 'motion_output_exists');
  await holds(resolveMotionInputs({ name: NAME, repo: fx.repo, shared: fx.shared, outDir: path.join(fx.projectDir, 'x') }), 'motion_unsafe_path');
  assert.equal(PUBLISH_ID.length, 36);
});

test('cache key binds engine + every input hash; unknown or missing parts hold', () => {
  const parts = Object.fromEntries(['baselineSha256', 'inputHash', 'selectionHash', 'preparationHash', 'reviewHash', 'repairPlanKey', 'profileSha256', 'qaSourceSha256'].map((k, i) => [k, String(i).repeat(64)]));
  const k = motionCacheKey(parts);
  assert.notEqual(motionCacheKey({ ...parts, profileSha256: 'f'.repeat(64) }), k);
  assert.throws(() => motionCacheKey({ ...parts, engine: 'classic' }), (e) => e.code === 'motion_unknown_field');
  const { inputHash, ...missing } = parts; void inputHash;
  assert.throws(() => motionCacheKey(missing), (e) => e.code === 'motion_invalid_hash');
});
