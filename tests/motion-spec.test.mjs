// Motion spec: built from what a rendered walkthrough already saved, with no guessed targets.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSpec, usableTarget, narrationEdits, applyTake, splitCaption, captionCues, validateSpecEdit, specVersion, adoptAssets, buildSpecForVideo } from '../tools/motion-spec.mjs';

const slide = (n, over = {}) => ({ slide: n, step: n - 1, file: `slide_0${n}.png`, action: 'click', sdur: 4.826, adur: 2.9257, caption: `Caption ${n}`, narration: `Line ${n}`,
  audio: `/elsewhere/tts/${n}.mp3`, target: { x: 100, y: 200, width: 72, height: 72 }, route: '/testing-program/risks', ...over });

test('a zero-size recorded box is not a target', () => {
  assert.equal(usableTarget({ x: 515, y: 0, width: 0, height: 0 }), null);
  assert.equal(usableTarget(null), null);
  assert.deepEqual(usableTarget({ x: 1, y: 2, width: 72, height: 72, extra: true }), { x: 1, y: 2, width: 72, height: 72 });
});

test('scenes carry the recording data, opening on a title scene', () => {
  const spec = buildSpec({
    name: 'Assigning-a-Risk-Score', outDir: 'out/Assigning-a-Risk-Score',
    report: { title: 'Assigning a Risk Score', module: 'Testing program' },
    assembly: { slides: [slide(1, { action: 'navigate', target: null }), slide(2), slide(3, { action: 'type', target: { x: 515, y: 0, width: 0, height: 0 } }), slide(4, { action: 'type', audio: null, adur: 0, narration: '' })] },
    script: { voice: 'el:ZoiZ8fuDWInAcwPXaVeq', steps: [{ index: 2, action: 'type', value: '4' }, { index: 3, action: 'type', value: 'Updated risk' }] },
  });
  const [title, s1, s2, s3, s4] = spec.scenes;
  assert.deepEqual([title.type, title.title, title.kicker], ['title', 'Assigning a Risk Score', 'Testing program']);
  assert.equal(s1.target, null);
  assert.equal(s1.targetMissing, undefined);
  assert.equal(s2.image, 'out/Assigning-a-Risk-Score/slides/slide_02.png');
  assert.deepEqual(s2.target, { x: 100, y: 200, width: 72, height: 72 });
  assert.deepEqual([s2.dur, s2.audioDur, s2.caption], [4.826, 2.926, 'Caption 2']);
  // The unmeasured field gets no highlight and no typed chip, and says why.
  assert.deepEqual([s3.target, s3.targetMissing, s3.typed], [null, true, undefined]);
  assert.deepEqual([s4.typed, s4.audio, s4.audioDur], ['Updated risk', null, 0]);
  // Each take is tied to the text and the voice it was made from.
  assert.equal(spec.voice, 'el:ZoiZ8fuDWInAcwPXaVeq');
  assert.deepEqual([s2.audioText, s4.audioText], ['Line 2', '']);
  assert.deepEqual(narrationEdits(spec), { revoice: [], drop: [], reference: [1, 2, 3].map((n) => ({ id: `s0${n}`, text: `Line ${n}`, audio: `/elsewhere/tts/${n}.mp3` })) });
});

test('a video with no module, or "Other", gets the Academy badge above its title', () => {
  const kicker = (report, script = null) => buildSpec({ name: 'Getting-Started', outDir: 'out/Getting-Started', report, script, assembly: { slides: [] } }).scenes[0].kicker;
  assert.equal(kicker({ title: 'Getting Started', module: 'Other' }), 'Hadrius Academy');
  assert.equal(kicker({ title: 'Getting Started', module: ' other ' }), 'Hadrius Academy');
  assert.equal(kicker({ title: 'Getting Started' }), 'Hadrius Academy');
  assert.equal(kicker({ title: 'Getting Started' }, { module: 'Marketing' }), 'Marketing');
});

test('an edited line is voiced again, a deleted one drops its take, the rest are the reference', () => {
  const scene = (id, narration, audioText, audio = `tts/${id}.mp3`) => ({ id, type: 'step', dur: 4.826, narration, audio, audioDur: audio ? 2.926 : 0, audioText });
  const spec = { scenes: [{ id: 'title', type: 'title', dur: 3.4 }, scene('s01', 'Same line. ', 'Same line.'), scene('s02', 'New words.', 'Old words.'), scene('s03', '', 'Was here.'),
    scene('s04', 'Brand new line.', '', null), scene('s05', 'Older spec, no audioText.', undefined)] };
  assert.deepEqual(narrationEdits(spec), {
    revoice: [{ id: 's02', text: 'New words.' }, { id: 's04', text: 'Brand new line.' }, { id: 's05', text: 'Older spec, no audioText.' }],
    drop: ['s03'],
    reference: [{ id: 's01', text: 'Same line.', audio: 'tts/s01.mp3' }],
  });
});

test('a new take moves the scene length by the difference between the takes', () => {
  const s = { id: 's02', dur: 4.826, narration: ' New words. ', audio: 'tts/old.mp3', audioDur: 2.926, audioText: 'Old words.' };
  applyTake(s, { audio: 'out/_motion/x/takes/s02-el-new.mp3', audioDur: 4.0261 });
  assert.deepEqual(s, { id: 's02', dur: 5.926, narration: ' New words. ', audio: 'out/_motion/x/takes/s02-el-new.mp3', audioDur: 4.026, audioText: 'New words.' });
  assert.deepEqual(narrationEdits({ scenes: [s] }).revoice, []);
  applyTake(s, null);
  assert.deepEqual([s.dur, s.audio, s.audioDur, s.audioText], [1.9, null, 0, '']);
  const silent = applyTake({ id: 's08', dur: 1.9, narration: 'Now it speaks.', audio: null, audioDur: 0, audioText: '' }, { audio: 'a.mp3', audioDur: 3 });
  assert.equal(silent.dur, 4.9);
});

// The first line of "Assigning a Risk Score": four sentences, 25 s, with the pauses ffmpeg finds in its real take.
const LONG = "in the testing program module, risk scores are a manual 1\u20135 rating set on each risk in the Risk Register. We'll start in the Risk Register, where every risk scenario and its impact score is tracked. Each risk carries two scores: Inherent risk (required when you create the risk) and Residual risk (optional, set after controls are mapped). Scores are entered directly by a Firm Oversight admin when creating or editing the risk.";
const PAUSES = [[0, 0.504], [0.512, 0.638], [6.215, 6.845], [11.094, 11.624], [13.172, 13.709], [14.648, 14.875], [17.568, 17.726], [18.218, 18.43], [19.924, 20.334], [24.74, 25.078]].map(([start, end]) => ({ start, end }));

test('a line that fits the caption box is one caption, as it always was', () => {
  for (const line of ["Let's open an existing risk so we can review and score it.",
    'We will give the test a name. The due date fills in for the day we picked, but we can change it.',
    "We'll start in marketing settings, where submission questionnaires shape what reviewers learn about each project."]) assert.deepEqual(splitCaption(line), [line]);
  assert.deepEqual(splitCaption('Done.  Now save.'), ['Done. Now save.']);
  assert.deepEqual(splitCaption(''), []);
});

test('a longer line is cut into captions that say every word, at sentence ends where it can', () => {
  // Four sentences, none of which fits beside its neighbour: one caption each, the 140-character one whole.
  const pieces = splitCaption(LONG);
  assert.equal(pieces.join(' '), LONG);
  assert.deepEqual(pieces.map((p) => p.length), [105, 92, 140, 88]);
  assert.equal(pieces[2], 'Each risk carries two scores: Inherent risk (required when you create the risk) and Residual risk (optional, set after controls are mapped).');
  // Whole sentences share a caption for as long as they fit.
  const three = ['First, we pick the reviewers who sign off on each submission.', 'Then we choose how many of them have to approve it.', 'Last, we set what happens when one of them rejects it.'];
  assert.deepEqual(splitCaption(three.join(' ')), [`${three[0]} ${three[1]}`, three[2]]);
  // One sentence too long for the box breaks at a clause; with no punctuation at all, on a word near the middle.
  assert.deepEqual(splitCaption('Next comes the enforcement mode: running in sandbox lets the rule surface violations without taking live action, so we can validate it safely before going fully active.'),
    ['Next comes the enforcement mode: running in sandbox lets the rule surface violations without taking live action,', 'so we can validate it safely before going fully active.']);
  const run = splitCaption(Array(40).fill('word').join(' '));
  assert.ok(run.length === 2 && run.join(' ').split(' ').length === 40 && Math.abs(run[0].length - run[1].length) < 12);
  // A piece never runs past what the box holds, even when the only clause break is beyond it.
  const late = `${Array(33).fill('word').join(' ')}, ${Array(25).fill('word').join(' ')}`;
  assert.ok(splitCaption(late).every((p) => p.length <= 150), JSON.stringify(splitCaption(late).map((p) => p.length)));
});

test('each caption piece starts as the voice starts it, on the pause before it', () => {
  const cues = captionCues(LONG, 25.078, PAUSES);
  assert.deepEqual(cues.map((c) => c.text), splitCaption(LONG));
  // Each sentence appears a tenth of a second before the voice picks up after the pause that ends the one before.
  assert.deepEqual(cues.map((c) => c.at), [0, 6.745, 11.524, 20.234]);
  // Cut smaller, the third sentence breaks where the voice does not pause: that piece lands between the pauses either side.
  const fine = captionCues(LONG, 25.078, PAUSES, 110).map((c) => c.at);
  assert.deepEqual([fine[0], fine[1], fine[2], fine[4]], [0, 6.745, 11.524, 20.234]);
  assert.ok(fine.length === 5 && fine[3] > 14.875 && fine[3] < 17.568, JSON.stringify(fine));
});

test('with no pauses to go by, pieces are spread by how much of the line they are', () => {
  const cues = captionCues(LONG, 25.078, []);
  const at = cues.map((c) => c.at);
  assert.ok(at.length === 4 && at.every((t, i) => !i || t > at[i - 1] + 0.5) && at[3] < 25.078);
  assert.ok(Math.abs(at[1] - 6.1) < 0.4 && Math.abs(at[3] - 19.7) < 0.4, JSON.stringify(at));
  assert.deepEqual(captionCues('One short line.', 2, []), [{ at: 0, text: 'One short line.' }]);
});

const editable = () => ({ version: 1, name: 'X', captions: 'narration', voice: 'el:abc', music: 'assets/music_upbeat.wav', bumpers: { pre: [], post: [] },
  scenes: [{ id: 'title', type: 'title', dur: 3.4, kicker: 'Marketing', title: 'X' },
    { id: 's01', type: 'step', action: 'click', image: 'out/X/slides/slide_01.png', dur: 4.8, target: { x: 10, y: 20, width: 72, height: 72 }, caption: 'Cap', narration: 'Line', audio: 'out/_cache/tts/el-1.mp3', audioDur: 2.9, audioText: 'Line', route: '/x' }] });

test('an edit may change wording, timing and the highlight, and nothing else', () => {
  const next = editable(); next.scenes[0].title = 'New title'; next.scenes[1].narration = 'New line'; next.scenes[1].dur = 6; next.scenes[1].target = null; next.scenes[1].zoom = 1.3; next.captions = 'caption';
  const r = validateSpecEdit(editable(), next);
  assert.equal(r.ok, true);
  assert.deepEqual([r.spec.scenes[0].title, r.spec.scenes[1].narration, r.spec.scenes[1].dur, r.spec.scenes[1].target, r.spec.scenes[1].zoom, r.spec.captions], ['New title', 'New line', 6, null, 1.3, 'caption']);
  // The take still belongs to the old text, which is what makes the renderer voice the line again.
  assert.deepEqual([r.spec.scenes[1].audio, r.spec.scenes[1].audioText], ['out/_cache/tts/el-1.mp3', 'Line']);
});

test('an edit cannot repoint files, change the voice, or invent a slide', () => {
  for (const tamper of [(s) => { s.scenes[1].image = '/etc/passwd'; }, (s) => { s.scenes[1].audio = 'out/_cache/tts/other.mp3'; }, (s) => { s.scenes[1].audioText = 'New line'; },
    (s) => { s.voice = 'el:other'; }, (s) => { s.music = '/tmp/x.wav'; }, (s) => { s.bumpers.pre.push('/tmp/x.mp4'); }]) {
    const next = editable(); tamper(next);
    const r = validateSpecEdit(editable(), next);
    assert.equal(r.ok, true); assert.deepEqual(r.spec, editable());   // ignored: the saved spec keeps its own values
  }
  for (const tamper of [(s) => { s.scenes.pop(); }, (s) => { s.scenes.push({ ...s.scenes[1], id: 's02' }); }, (s) => { s.scenes[1].id = 's09'; }]) {
    const next = editable(); tamper(next);
    assert.equal(validateSpecEdit(editable(), next).ok, false);
  }
});

test('slides can be removed and reordered, the title stays first, and one slide always remains', () => {
  const three = () => { const s = editable(); s.scenes.push({ ...s.scenes[1], id: 's02', narration: 'Two' }, { ...s.scenes[1], id: 's03', narration: 'Three' }); return s; };
  const order = (ids) => { const s = three(); s.scenes = ids.map((id) => s.scenes.find((x) => x.id === id)); return s; };
  const r = validateSpecEdit(three(), order(['title', 's03', 's01']));
  assert.equal(r.ok, true);
  assert.deepEqual(r.spec.scenes.map((s) => s.id), ['title', 's03', 's01']);
  assert.equal(r.spec.scenes[1].narration, 'Three');
  for (const ids of [['s01', 'title', 's02', 's03'], ['s01', 's02', 's03'], ['title', 's01', 's01'], ['title']]) assert.equal(validateSpecEdit(three(), order(ids)).ok, false, ids.join());
});

test('out-of-range values are refused with the field named', () => {
  const bad = [[(s) => { s.scenes[1].dur = 0; }, /s01.*length/], [(s) => { s.scenes[1].zoom = 9; }, /s01.*zoom/], [(s) => { s.scenes[1].target = { x: 1, y: 1, width: 0, height: 5 }; }, /s01.*highlight/],
    [(s) => { s.scenes[1].narration = 'x'.repeat(1201); }, /s01.*narration/], [(s) => { s.captions = 'both'; }, /captions/], [(s) => { s.scenes[1].transition = 'wipe'; }, /s01.*transition/]];
  for (const [tamper, why] of bad) { const next = editable(); tamper(next); const r = validateSpecEdit(editable(), next); assert.equal(r.ok, false); assert.match(r.error, why); }
});

test('highlight and typed text are separate: typedTarget is a box like the highlight, typed may be removed', () => {
  const typing = () => { const s = editable(); s.scenes[1].typed = 'alex.rivera@example.com'; return s; };
  // A typing box is checked like the highlight, and named as the typing box.
  for (const bad of [{ x: 1, y: 1, width: 3, height: 9 }, { x: -1, y: 1, width: 9, height: 9 }, { x: 1, y: 1, width: 9 }, 'box'])
    { const next = typing(); next.scenes[1].typedTarget = bad; const r = validateSpecEdit(typing(), next); assert.equal(r.ok, false); assert.match(r.error, /s01: typing box must be a box/); }
  // Removing the highlight while moving the typing onto its old box: one edit, both fields explicit.
  let next = typing(); next.scenes[1].typedTarget = { x: 10, y: 20, width: 72, height: 72, extra: 1 }; next.scenes[1].target = null;
  let r = validateSpecEdit(typing(), next);
  assert.equal(r.ok, true, r.error);
  assert.deepEqual([r.spec.scenes[1].target, r.spec.scenes[1].typedTarget, r.spec.scenes[1].typed], [null, { x: 10, y: 20, width: 72, height: 72 }, 'alex.rivera@example.com']);
  // Remove typing: typed null (or empty) and typedTarget null leave neither key behind; the highlight is untouched.
  for (const gone of [null, '']) {
    const prev = r.spec; next = structuredClone(prev); next.scenes[1].typed = gone; next.scenes[1].typedTarget = null; next.scenes[1].target = { x: 1, y: 2, width: 30, height: 40 };
    const r2 = validateSpecEdit(prev, next);
    assert.equal(r2.ok, true, r2.error);
    assert.equal('typed' in r2.spec.scenes[1], false); assert.equal('typedTarget' in r2.spec.scenes[1], false);
    assert.deepEqual(r2.spec.scenes[1].target, { x: 1, y: 2, width: 30, height: 40 });
  }
  // Narration and caption still refuse a missing value (only the typed text may be removed this way).
  next = typing(); next.scenes[1].narration = null; assert.equal(validateSpecEdit(typing(), next).ok, false);
  // A title has no typing box.
  next = typing(); next.scenes[0].typedTarget = { x: 1, y: 1, width: 9, height: 9 }; r = validateSpecEdit(typing(), next);
  assert.equal(r.ok, true); assert.equal('typedTarget' in r.spec.scenes[0], false);
});

test('the version changes with any change to the spec text', () => {
  assert.match(specVersion('{"a":1}'), /^[0-9a-f]{16}$/);
  assert.notEqual(specVersion('{"a":1}'), specVersion('{"a":2}'));
});

test('adopting assets copies every file into the Motion folder once, byte for byte, keeping take names', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-adopt-'));
  const put = (rel, bytes) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), bytes); return rel; };
  const png = put('out/X/slides/slide_01.png', Buffer.from('png-bytes')), take = put('out/_cache/tts/el-abc123.mp3', Buffer.from('mp3-bytes')), card = put('assets/cards/logo.mp4', Buffer.from('mp4-bytes'));
  const spec = { name: 'X', bumpers: { pre: [card], post: [] }, scenes: [{ id: 'title', type: 'title' }, { id: 's01', type: 'step', image: png, audio: take }] };
  const dir = path.join(root, 'out', '_motion', 'X');
  adoptAssets(spec, dir, { root });
  const s = spec.scenes[1];
  for (const p of [s.image, s.audio, spec.bumpers.pre[0]]) assert.ok(p.startsWith('out/_motion/X/assets/'), p);
  assert.equal(path.basename(s.audio), 'el-abc123.mp3');
  assert.equal(fs.readFileSync(path.join(root, s.image), 'utf8'), 'png-bytes');
  assert.equal(fs.readFileSync(path.join(root, s.audio), 'utf8'), 'mp3-bytes');
  assert.equal(fs.readFileSync(path.join(root, spec.bumpers.pre[0]), 'utf8'), 'mp4-bytes');
  const before = JSON.stringify(spec), mtime = fs.statSync(path.join(root, s.image)).mtimeMs;
  adoptAssets(spec, dir, { root });
  assert.equal(JSON.stringify(spec), before);
  assert.equal(fs.statSync(path.join(root, s.image)).mtimeMs, mtime);
  assert.equal(fs.readdirSync(path.join(dir, 'assets', 'slides')).length, 1);
  fs.rmSync(root, { recursive: true, force: true });
});

test('adopting refuses to keep a stale copy when the source file changed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-adopt-'));
  const put = (rel, bytes) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), bytes); return rel; };
  const dir = path.join(root, 'out', '_motion', 'X');
  put('out/_motion/X/assets/slides/slide_01.png', 'old-bytes');
  const spec = { name: 'X', bumpers: { pre: [], post: [] }, scenes: [{ id: 's01', type: 'step', image: put('out/X/slides/slide_01.png', 'new-bytes') }] };
  assert.throws(() => adoptAssets(spec, dir, { root }), /already holds a different file/);
  assert.equal(fs.readFileSync(path.join(dir, 'assets/slides/slide_01.png'), 'utf8'), 'old-bytes');
  fs.rmSync(root, { recursive: true, force: true });
});

test('M4: buildSpecForVideo takes the saved (library) script when given one, and the local file otherwise; it writes nothing', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-spec-lib-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const w = (rel, v) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), typeof v === 'string' ? v : JSON.stringify(v)); };
  w('out/Demo/assembly.json', { slides: [slide(1, { action: 'type', step: 0 })] });
  w('out/Demo/report.json', { title: 'Demo' });
  const list = () => fs.readdirSync(root, { recursive: true }).sort().join('|');
  const before = list();
  const library = { voice: 'el:ZoiZ8fuDWInAcwPXaVeq', steps: [{ index: 0, action: 'type', value: 'from the library' }] };
  const lib = buildSpecForVideo('Demo', { root, script: library });
  assert.deepEqual([lib.voice, lib.scenes[1].typed], ['el:ZoiZ8fuDWInAcwPXaVeq', 'from the library']);
  assert.equal(buildSpecForVideo('Demo', { root }).voice, null, 'no local script, none given: no voice');
  w('scripts/Demo.script.json', { voice: 'el:vTckqxNLVCsRq5sZsOrw', steps: [] });
  assert.equal(buildSpecForVideo('Demo', { root }).voice, 'el:vTckqxNLVCsRq5sZsOrw', 'omitted: the local file, as before');
  assert.equal(buildSpecForVideo('Demo', { root, script: null }).voice, null, 'an explicit null is not replaced by the local file');
  assert.equal(buildSpecForVideo('Nope', { root, script: library }), null);
  fs.rmSync(path.join(root, 'scripts'), { recursive: true });
  assert.equal(list(), before);
});
