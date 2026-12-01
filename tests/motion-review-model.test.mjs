// M3 review model: script synchronization, id allocation and path rebasing (pure functions).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncScript, allocateScene, rebaseOwned, rebaseSpecPaths, pngSize } from '../tools/motion-review.mjs';

const fixture = () => ({
  spec: { version: 2, engine: 'motion', language: 'en', voice: 'el:abcdefghijklmnopqrst', module: 'Branches', name: 'Demo',
    scenes: [{ id: 'title', type: 'title', title: 'Demo' },
      { id: 's01', type: 'step', stepId: 'step_a.png', source: 'capture', narration: 'One.', caption: 'A', dur: 4 },
      { id: 's02', type: 'step', stepId: 'step_b.png', source: 'capture', narration: 'Two.', caption: 'B', dur: 4 }] },
  script: { name: 'Demo', title: 'Demo', recording: { id: 'rec' }, fx: true, steps: [
    { index: 0, action: 'navigate', media: { pre: 'step_a.png' }, narration: 'Old one.', caption: 'Old A', capture: true },
    { index: 1, action: 'click', media: { pre: 'step_b.png' }, narration: 'Old two.', caption: 'Old B', capture: true }] },
});

test('sync orders and removes by stable step keys, preserving recording metadata', () => {
  const { spec, script } = fixture(); spec.scenes = [spec.scenes[0], spec.scenes[2]];
  const out = syncScript(spec, script);
  assert.deepEqual(out.steps.map((s) => [s.index, s.media.pre, s.narration, s.motionSceneId]), [[0, 'step_b.png', 'Two.', 's02']]);
  assert.equal(out.recording.id, 'rec'); assert.equal(out.engine, 'motion'); assert.equal(out.fx, undefined);
  assert.equal(script.steps.length, 2, 'the input is not changed');
});

test('sync joins by motionSceneId first, so a renamed capture key still maps', () => {
  const { spec, script } = fixture();
  script.steps[0].motionSceneId = 's01'; script.steps[0].media.pre = 'renamed.png';
  const out = syncScript(spec, script);
  assert.deepEqual(out.steps.map((s) => [s.motionSceneId, s.narration]), [['s01', 'One.'], ['s02', 'Two.']]);
});

test('sync refuses a slide with no script step instead of inventing one', () => {
  const { spec, script } = fixture(); spec.scenes[2].stepId = 'missing.png';
  assert.throws(() => syncScript(spec, script), /s02 has no matching step/);
});

test('Spanish changes translations only and preserves English hashes', () => {
  const { spec, script } = fixture(); spec.language = 'es'; spec.name = 'Demo__es'; spec.scenes[0].title = 'Demostración';
  spec.scenes[1].narration = 'Uno.';
  const out = syncScript(spec, script);
  assert.equal(out.steps[0].narration, 'Old one.');
  assert.equal(out.translations.es.steps['step_a.png'].narration, 'Uno.');
  assert.ok(out.translations.es.steps['step_a.png'].sourceHash);
  assert.equal(out.name, 'Demo'); assert.equal(out.title, 'Demo'); assert.equal(out.translations.es.title, 'Demostración');
});

test('English edits leave existing Spanish entries and hashes untouched', () => {
  const { spec, script } = fixture();
  script.translations = { es: { title: 'X', steps: { 'step_a.png': { narration: 'Uno.', sourceHash: 'h0' } } } };
  spec.scenes[1].narration = 'New one.';
  const out = syncScript(spec, script);
  assert.deepEqual(out.translations, script.translations);
  assert.equal(out.steps[0].narration, 'New one.');
});

test('noncaptured replay actions travel with their next capture', () => {
  const { spec, script } = fixture(); script.steps.splice(1, 0, { action: 'wait', capture: false, value: 1 });
  script.steps.push({ action: 'wait', capture: false, value: 2 });
  spec.scenes = [spec.scenes[0], spec.scenes[2], spec.scenes[1]];
  assert.deepEqual(syncScript(spec, script).steps.map((s) => `${s.action}${s.value ?? ''}`), ['wait1', 'click', 'navigate', 'wait2']);
});

test('a server-created drawn step syncs by scene id, twice', () => {
  const { spec, script } = fixture();
  spec.scenes.push({ id: 's05', type: 'step', source: 'drawn', stepId: null, narration: 'Drawn.', caption: '' });
  script.steps.push({ action: 'note', capture: false, motionSource: 'drawn', motionSceneId: 's05' });
  const once = syncScript(spec, script), twice = syncScript(spec, once);
  assert.deepEqual(twice.steps.map((s) => [s.motionSceneId, s.capture, s.narration]), [['s01', true, 'One.'], ['s02', true, 'Two.'], ['s05', false, 'Drawn.']]);
});

test('allocate never reuses ids and rebase moves only owned paths', () => {
  const a = allocateScene({ nextScene: 9 }), b = allocateScene(a.meta);
  assert.deepEqual([a.id, b.id, b.meta.nextScene], ['s09', 's10', 11]);
  assert.equal(rebaseOwned('out/_motion/_drafts/d1/assets/x.png', 'out/_motion/_drafts/d1', 'out/_motion/Demo'), 'out/_motion/Demo/assets/x.png');
  assert.equal(rebaseOwned('out/_motion/_drafts/d10/x', 'out/_motion/_drafts/d1', 'out/_motion/Demo'), 'out/_motion/_drafts/d10/x');
  const from = 'out/_motion/_drafts/d0123456789ab', to = 'out/_motion/Demo';
  const spec = { music: 'assets/music_upbeat.wav', bumpers: { pre: [`${from}/assets/cards/a.mp4`], post: [] },
    scenes: [{ id: 's01', image: `${from}/assets/slides/s01.png`, audio: null, narration: `See ${from}/assets/slides/s01.png` }] };
  const out = rebaseSpecPaths(spec, from, to);
  assert.equal(out.scenes[0].image, `${to}/assets/slides/s01.png`);
  assert.equal(out.scenes[0].narration, spec.scenes[0].narration, 'narration text that looks like a path is never rewritten');
  assert.equal(out.bumpers.pre[0], `${to}/assets/cards/a.mp4`); assert.equal(out.music, 'assets/music_upbeat.wav');
});

test('pngSize reads the header only and refuses non-PNG bytes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-png-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  fs.writeFileSync(path.join(dir, 'a.png'), png); fs.writeFileSync(path.join(dir, 'b.png'), 'fake');
  assert.deepEqual(pngSize(path.join(dir, 'a.png')), { width: 1, height: 1 });
  assert.equal(pngSize(path.join(dir, 'b.png')), null);
});
