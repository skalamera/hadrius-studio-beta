// M6 Phase 1: the regular script a published Motion video keeps (tools/motion-script.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { libraryScriptFor, scriptProblems, sharedFingerprint, classicRenderRefusal, drawnSlides, DRIFT_SCRIPT_FIELDS } from '../tools/motion-script.mjs';

const step = (i, id, over = {}) => ({ index: i, action: 'click', url: `https://app.hadrius.com/p${i}?company_id=1150`, route: `/p${i}?company_id=1150`, capture: true, captureId: id, motionSceneId: id === 'c1' ? 's01' : 's02', media: { pre: `step_${id}.png` }, motionCapture: `assets/captures/step_${id}.png`, dpr: 2,
  target: { name: `Button ${i}`, css: 'button', role: 'button', hint: { bbox: { x: 1, y: 2, w: 30, h: 20 }, viewport: { w: 1600, h: 900 } } }, narration: `Old ${i}.`, caption: `Old ${i}`, ...over });
const script = () => ({ name: 'Demo', title: 'Demo', version: 1, recording: { id: 'rec-1' }, environment: { startUrl: 'https://app.hadrius.com/p0?company_id=1150' }, module: 'Marketing', voice: 'el:abc', driveVideoId: 'FILE1', engine: 'motion',
  steps: [step(0, 'c1'), { index: 1, action: 'click', url: 'https://app.hadrius.com/p1?company_id=1150', route: '/p1?company_id=1150', capture: false, target: { name: 'Open menu' } }, step(2, 'c3', { action: 'type', value: 'hello' })] });
const scene = (id, stepId, over = {}) => ({ id, type: 'step', source: 'capture', stepId, image: `out/_motion/Demo/assets/slides/${id}.png`, dur: 4, narration: `New ${id}.`, caption: `New ${id}`, overlays: [], ...over });
const spec = () => ({ version: 2, engine: 'motion', name: 'Demo', language: 'en', output: 'video', module: 'Marketing', voice: 'el:abc', captions: 'narration',
  scenes: [{ id: 'title', type: 'title', dur: 3.4, kicker: 'Marketing', title: 'Demo, renamed' }, scene('s01', 'step_c1.png'),
    scene('s04', null, { source: 'drawn', drawn: { html: '<p>x</p>', reason: 'The export dialog needs a real file.', references: ['s01'] } }), scene('s02', 'step_c3.png')] });

test('a Motion script is a regular script in slide order, marked with its engine, without project-only fields', () => {
  const r = libraryScriptFor(spec(), script());
  assert.equal(r.ok, true);
  assert.deepEqual(r.script.steps.map((s) => [s.index, s.captureId || (s.drawn ? 'drawn' : 'action')]), [[0, 'c1'], [1, 'drawn'], [2, 'action'], [3, 'c3']]);
  assert.deepEqual([r.script.engine, r.script.title, r.script.captionsFromNarration, r.script.driveVideoId], ['motion', 'Demo, renamed', true, 'FILE1']);
  assert.deepEqual([r.script.steps[0].narration, r.script.steps[3].caption, r.script.steps[3].value], ['New s01.', 'New s02', 'hello']);
  assert.equal(r.script.steps.some((s) => 'motionCapture' in s || 'motionSource' in s), false);
  for (const k of DRIFT_SCRIPT_FIELDS.top) assert.ok(k in r.script, k);
  const before = script().steps[2], after = r.script.steps[3];
  for (const k of DRIFT_SCRIPT_FIELDS.step) if (k in before && !['index', 'narration'].includes(k)) assert.deepEqual(after[k], before[k], k);
});

test('a drawn slide becomes a step the replay only looks at, labeled and never a refusal', () => {
  const drawn = libraryScriptFor(spec(), script()).script.steps[1];
  assert.deepEqual(drawn, { index: 1, action: 'view', url: 'https://app.hadrius.com/p0?company_id=1150', route: '/p0?company_id=1150', capture: false, drawn: true,
    drawnReason: 'The export dialog needs a real file.', motionSceneId: 's04', narration: 'New s04.', caption: 'New s04' });
  assert.deepEqual(drawnSlides(spec()), [{ slide: 2, sceneId: 's04', label: 'Drawn, not captured', reason: 'The export dialog needs a real file.' }]);
  assert.deepEqual(scriptProblems(spec(), script()), []);
  // M3's own shape for a drawn slide (syncScript keeps its step: capture:false, motionSource:'drawn', no motionCapture)
  const s = spec(), sc = script();
  s.scenes[2].stepId = null; sc.steps.splice(1, 0, { index: 9, action: 'click', url: 'https://app.hadrius.com/px', capture: false, motionSource: 'drawn', motionSceneId: 's04', media: { pre: 'step_old.png' }, target: { name: 'X' } });
  const r = libraryScriptFor(s, sc);
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  const inert = r.script.steps.find((x) => x.motionSceneId === 's04');
  assert.deepEqual([inert.action, inert.capture, inert.drawn, 'media' in inert, 'target' in inert], ['view', false, true, false, false]);
});

test('slides and steps that are out of step are refused in words', () => {
  const unknown = spec(); unknown.scenes[1].id = 'nope';
  assert.match(scriptProblems(unknown, script())[0], /Slide 1 is not tied to exactly one step/);
  const swapped = spec(); swapped.scenes.splice(1, 3, swapped.scenes[3], swapped.scenes[1]);
  assert.match(scriptProblems(swapped, script()).join(' '), /Slide 2 comes before an earlier slide/);
  const removed = spec(); removed.scenes.pop();
  assert.match(scriptProblems(removed, script()).join(' '), /Step 3 of the script has a capture, but no slide uses it/);
  assert.equal(libraryScriptFor(removed, script()).ok, false);
  const noOriginal = script(); delete noOriginal.steps[0].motionCapture;
  assert.match(scriptProblems(spec(), noOriginal).join(' '), /Slide 1 has no original screenshot/);
  assert.deepEqual(scriptProblems(spec(), null), ['This video has no script, so drift could not check it later.']);
});

test('the fingerprint ignores links and timestamps, not wording', () => {
  const a = script(), b = { ...script(), driveVideoId: 'OTHER', pylonArticleId: 'ART9', updatedAt: 'later', translations: { es: {} }, motionPublish: { publishId: 'x' } };
  assert.equal(sharedFingerprint(a), sharedFingerprint(b));
  b.steps[0].narration = 'Changed by a teammate.';
  assert.notEqual(sharedFingerprint(a), sharedFingerprint(b));
  assert.equal(sharedFingerprint(null), null);
});

test('a classic render of a Motion video is refused, a classic one is not', () => {
  assert.match(classicRenderRefusal({ engine: 'motion', title: 'Demo' }), /"Demo" is a Motion video, so the classic render was not started/);
  assert.equal(classicRenderRefusal({ title: 'Demo' }), null);
  assert.equal(classicRenderRefusal(null), null);
});

// The owner's real saved project (copied read-only; skipped when it is not on this Mac).
const REAL = path.join(process.cwd(), 'out/_motion/Add-a-new-employee-in-the-People-directory');
test('the real saved project (copied slides, clones, view step) derives a valid library script', { skip: !fs.existsSync(path.join(REAL, 'spec.json')) }, () => {
  const s = JSON.parse(fs.readFileSync(path.join(REAL, 'spec.json'), 'utf8')), sc = JSON.parse(fs.readFileSync(path.join(REAL, 'script.json'), 'utf8'));
  const r = libraryScriptFor(s, sc);
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.equal(r.script.steps.length, sc.steps.length);
  assert.deepEqual(r.script.steps.map((x) => x.motionSceneId), s.scenes.filter((x) => x.type === 'step').map((x) => x.id));
  assert.equal(r.script.steps.some((x) => 'motionCapture' in x), false);
});
