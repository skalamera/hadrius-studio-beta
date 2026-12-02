// M6 Phase 2: the content-addressed project bundle (tools/motion-bundle.mjs) against an in-memory store.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildManifest, bundlePaths, uploadBundle, downloadBundle, recoverBundleInstall, validManifest, createMotionBundleAdapter } from '../tools/motion-bundle.mjs';
import { memoryStore } from './motion-publish-fakes.mjs';

const P = 'out/_motion/Demo/';
const SPEC = (extra = {}) => JSON.stringify({ version: 2, engine: 'motion', name: 'Demo', music: 'assets/music_upbeat.wav', scenes: [{ id: 'title', type: 'title' }, { id: 's01', type: 'step', image: `${P}assets/slides/s01.png`, audio: `${P}assets/takes/el-aaa.mp3` }], ...extra });
const SCRIPT = JSON.stringify({ name: 'Demo', steps: [{ index: 0, motionSceneId: 's01', motionCapture: 'assets/captures/step_a.png', media: { pre: 'step_a.png' } }] });
const FULL = { 'spec.json': SPEC(), 'script.json': SCRIPT, 'costs.json': '{"characters":120}', 'render.json': '{"specVersion":"x"}', 'review.json': '{"schema":1,"revision":1,"nextScene":2,"history":["1.json"],"operations":{}}',
  'assets/slides/s01.png': 'PNG-1', 'assets/captures/step_a.png': 'RAW-1', 'assets/takes/el-aaa.mp3': 'ID3-1', 'Demo.motion.mp4': 'MP4', 'history/1.json': '{"spec":{},"script":{}}', 'chat.json': '{}', 'publish/p1/journal.json': '{}', 'bundle.json': '{}', 'origin.json': '{}', '_build/f.png': 'x', 'assets/takes/.x.tmp': 'temp', 'voice-journal.json': '{}' };
function mac(t, files = FULL) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-bundle-')), dir = path.join(root, 'out/_motion/Demo');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const w = (rel, data) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };
  for (const [rel, data] of Object.entries(files)) w(rel, data);
  return { root, dir, w, read: (rel) => fs.readFileSync(path.join(dir, rel), 'utf8') };
}
const up = (m, store, by, extra = {}) => uploadBundle({ dir: m.dir, name: 'Demo', store, by, now: () => '2026-12-01T12:00:00.000Z', ...extra });
const down = (m, store, extra = {}) => downloadBundle({ dir: m.dir, name: 'Demo', store, ...extra });

test('a bundle carries spec, script, costs, render, review/history and project assets; never the MP4, chat, journals or temp files', (t) => {
  const m = mac(t);
  assert.deepEqual(bundlePaths(m.dir), ['assets/captures/step_a.png', 'assets/slides/s01.png', 'assets/takes/el-aaa.mp3', 'costs.json', 'history/1.json', 'render.json', 'review.json', 'script.json', 'spec.json']);
  const a = buildManifest(m.dir, { name: 'Demo', by: 'stephen' }), b = buildManifest(m.dir, { name: 'Demo', by: 'ben' });
  assert.match(a.files[0].sha256, /^[0-9a-f]{64}$/);
  assert.equal(a.contentSha256, b.contentSha256);
  assert.equal(validManifest(a, 'Demo'), true);
  for (const bad of [{ ...a, contentSha256: '0'.repeat(64) }, { ...a, name: 'Other' }, { ...a, files: [...a.files, a.files[0]] }, { ...a, files: a.files.map((f, i) => (i ? f : { ...f, bytes: -1 })) }]) assert.equal(validManifest(bad, 'Demo'), false);
});

test('an upload sends only what Drive does not have, then replaces the manifest', async (t) => {
  const m = mac(t), store = memoryStore(), first = await up(m, store, 'stephen');
  assert.deepEqual([first.ok, first.uploaded, first.skipped], [true, 9, 0]);
  assert.equal((await up(m, store, 'stephen')).unchanged, true);
  m.w('assets/takes/el-aaa.mp3', 'ID3-2'); m.w('spec.json', SPEC({ edited: true }));
  const second = await up(m, store, 'stephen');
  assert.deepEqual([second.uploaded, second.skipped, second.previousRevisionId], [2, 7, 'r1']);
  assert.equal((await store.head('Demo')).manifest.base, first.contentSha256);
  const ro = memoryStore({ canWrite: () => false });
  await assert.rejects(() => up(m, ro, 'stephen'), /not the Motion publisher/);
});

test('a download checks every file against the manifest before it installs anything', async (t) => {
  const a = mac(t), b = mac(t, {}), c = mac(t, {}), store = memoryStore();
  await up(a, store, 'stephen');
  const got = await down(b, store);
  assert.deepEqual([got.ok, got.installed, got.savedBy], [true, 9, 'stephen']);
  assert.deepEqual([b.read('spec.json'), b.read('assets/takes/el-aaa.mp3'), b.read('review.json'), b.read('history/1.json')], [a.read('spec.json'), 'ID3-1', a.read('review.json'), a.read('history/1.json')]);
  assert.equal(JSON.parse(b.read('bundle.json')).specVersion, (await store.head('Demo')).manifest.specVersion);
  assert.equal((await down(b, store)).upToDate, true);
  const blobs = store.folders.get('Demo').blobs, png = [...blobs.keys()].find((k) => k.endsWith('.png'));
  blobs.set(png, Buffer.from('tampered'));
  const bad = await down(c, store);
  assert.equal(bad.ok, false); assert.match(bad.error, /did not arrive intact/);
  assert.equal(fs.existsSync(path.join(c.dir, 'spec.json')), false);
});

test('two people saved different versions: the second upload is refused, names who saved, and can be forced only over the exact head', async (t) => {
  const stephen = mac(t), ben = mac(t, {}), store = memoryStore();
  await up(stephen, store, 'stephen'); await down(ben, store);
  ben.w('spec.json', SPEC({ by: 'ben' })); await up(ben, store, 'ben');
  stephen.w('spec.json', SPEC({ by: 'stephen' }));
  const refused = await up(stephen, store, 'stephen');
  assert.deepEqual([refused.ok, refused.conflict, refused.theirs.savedBy], [false, true, 'ben']);
  assert.match(refused.error, /ben saved a different version.*Nothing was uploaded/s);
  assert.equal((await up(stephen, store, 'stephen', { force: true, expectedHead: 'f'.repeat(64) })).ok, false);
  const forced = await up(stephen, store, 'stephen', { force: true, expectedHead: (await store.head('Demo')).manifest.contentSha256 });
  assert.deepEqual([forced.ok, forced.previousRevisionId], [true, 'r2']);
});

test('a download over local edits is refused, or keeps mine as a copy; journals and the stale MP4 are handled', async (t) => {
  const stephen = mac(t), ben = mac(t, {}), store = memoryStore();
  await up(stephen, store, 'stephen'); await down(ben, store);
  ben.w('spec.json', SPEC({ by: 'ben' })); await up(ben, store, 'ben');
  const newer = await down(stephen, store);
  assert.equal(newer.ok, true, newer.error);
  assert.equal(fs.existsSync(path.join(stephen.dir, 'Demo.motion.mp4')), false);   // that render belonged to the old version
  stephen.w('spec.json', SPEC({ by: 'stephen' }));
  ben.w('costs.json', '{"characters":300}'); await up(ben, store, 'ben');
  const refused = await down(stephen, store);
  assert.deepEqual([refused.ok, refused.conflict], [false, true]);
  const kept = await down(stephen, store, { keepMine: true });
  assert.equal(kept.ok, true, kept.error);
  assert.equal(JSON.parse(fs.readFileSync(path.join(kept.keptMineAt, 'spec.json'), 'utf8')).by, 'stephen');
  assert.equal(JSON.parse(stephen.read('spec.json')).by, 'ben');
  assert.ok(fs.existsSync(path.join(stephen.dir, 'publish/p1/journal.json')));
});

test('a manifest naming a file outside the project, or a spec naming a file outside the bundle, is refused', async (t) => {
  const a = mac(t), b = mac(t, {}), c = mac(t, {}), store = memoryStore();
  await up(a, store, 'stephen');
  const f = store.folders.get('Demo'), bad = JSON.parse(f.revisions.at(-1));
  bad.files.push({ path: '../../scripts/x.json', sha256: 'a'.repeat(64), bytes: 1 }); f.revisions.push(JSON.stringify(bad));
  const r = await down(b, store);
  assert.equal(r.ok, false); assert.match(r.error, /not a bundle this Studio understands/);
  const s2 = memoryStore(); a.w('spec.json', SPEC({ scenes: [{ id: 's01', type: 'step', image: 'out/_motion/Other/assets/x.png' }] }));
  await up(a, s2, 'stephen');
  const r2 = await down(c, s2);
  assert.equal(r2.ok, false); assert.match(r2.error, /outside the bundle/);
});

test('an interrupted install is put back from its recovery record', (t) => {
  const m = mac(t), backup = `${m.dir}.install-backup-abc`;
  fs.mkdirSync(backup, { recursive: true }); fs.renameSync(path.join(m.dir, 'spec.json'), path.join(backup, 'spec.json'));
  fs.writeFileSync(path.join(m.dir, 'bundle-install.json'), JSON.stringify({ schema: 1, status: 'installing', stage: 'x', backup, members: [], moved: ['spec.json'], installed: [] }));
  assert.equal(recoverBundleInstall({ dir: m.dir, name: 'Demo' }).recovered, true);
  assert.equal(m.read('spec.json'), SPEC());
  fs.writeFileSync(path.join(m.dir, 'bundle-install.json'), JSON.stringify({ schema: 1, status: 'installing', backup: '/etc', moved: ['spec.json'], installed: [] }));
  assert.throws(() => recoverBundleInstall({ dir: m.dir, name: 'Demo' }), /invalid/);
});

test('the M4 adapter: info names the published version, download fills an empty stage, base reads this Mac\'s sync record', async (t) => {
  const a = mac(t), b = mac(t, {}), store = memoryStore(), adapter = createMotionBundleAdapter({ store });
  assert.equal(await adapter.info('Demo'), null);
  await up(a, store, 'stephen');
  const info = await adapter.info('Demo');
  assert.deepEqual([info.publishedBy, info.publishedAt, info.specVersion], ['stephen', '2026-12-01T12:00:00.000Z', (await store.head('Demo')).manifest.specVersion]);
  const stage = path.join(b.root, 'out/_motion/_incoming/Demo.x');
  await adapter.download('Demo', stage);
  assert.equal(adapter.base('Demo', stage).specVersion, info.specVersion);
  await assert.rejects(() => adapter.download('Demo', stage), /not empty/);
  assert.equal(await createMotionBundleAdapter({ store, configured: () => false }).info('Demo'), null);
  store.folders.get('Demo').blobs.clear();
  await assert.rejects(() => adapter.download('Demo', path.join(b.root, 'out/_motion/_incoming/Demo.y')), /missing/);
});
