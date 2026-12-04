// "Replace lesson" helpers (tools/motion-replace.mjs): reading a lesson's ids from its script, the suggestion, the link file.
// Pure / temp-dir only; no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lessonFromScript, resolveLesson, suggestLesson, readReplaces, replacesRecord, localLessons, isLessonName, REPLACES_FILE } from '../tools/motion-replace.mjs';

const SCRIPT = { name: 'How-to-raise-a-corrective-action-during-test-review', title: 'How to raise a corrective action during test review', module: 'Testing program', voice: 'el:ZoiZ8fuDWInAcwPXaVeq',
  driveVideoId: '1jXXKANxlDi4LwTcUyX1C-NPOC_lFMgy1', driveVideoUrl: 'https://drive.google.com/file/d/1vydUwJTkm20BBr4aHUWCZq35HiM5hjDQ/view?usp=drivesdk',
  pylonArticleId: 'cf708ef6-c07a-4d3f-9c54-412983b8d250', pylonArticleUrl: 'https://app.usepylon.com/kb/K/articles/cf708ef6-c07a-4d3f-9c54-412983b8d250', steps: [{ index: 0 }] };

test('a lesson\'s ids come only from its script; a Drive link to another file is not trusted (the id wins)', () => {
  const r = lessonFromScript(SCRIPT.name, SCRIPT);
  assert.equal(r.ok, true);
  assert.deepEqual((({ name, title, module, driveVideoId, driveVideoUrl, pylonArticleId, voice }) => ({ name, title, module, driveVideoId, driveVideoUrl, pylonArticleId, voice }))(r.lesson), {
    name: SCRIPT.name, title: SCRIPT.title, module: 'Testing program', driveVideoId: SCRIPT.driveVideoId, driveVideoUrl: `https://drive.google.com/file/d/${SCRIPT.driveVideoId}/view`,
    pylonArticleId: SCRIPT.pylonArticleId, voice: SCRIPT.voice });
  assert.match(r.lesson.sharedFingerprint, /^[0-9a-f]{64}$/);
  assert.equal(lessonFromScript('X', { ...SCRIPT, driveVideoUrl: `https://drive.google.com/file/d/${SCRIPT.driveVideoId}/view?usp=x` }).lesson.driveVideoUrl, `https://drive.google.com/file/d/${SCRIPT.driveVideoId}/view?usp=x`);
  assert.equal(lessonFromScript('X', { ...SCRIPT, pylonArticleId: undefined }).lesson.pylonArticleId, null);
  assert.equal(lessonFromScript('X', { ...SCRIPT, driveVideoId: 'bad id!' }).code, 'lesson_no_drive_video');
  assert.equal(lessonFromScript('X', { ...SCRIPT, engine: 'motion' }).code, 'lesson_is_motion');
  assert.equal(lessonFromScript('X', null).code, 'lesson_not_found');
  for (const bad of ['', '../x', 'd0123456789ab', 'Demo__es', '.x']) assert.equal(isLessonName(bad), false, bad);
});

test('resolveLesson turns a read error into a sentence, never a link', async () => {
  assert.equal((await resolveLesson('Demo', { getScript: async () => { throw new Error('library returned HTTP 503'); } })).code, 'lesson_unreadable');
  assert.equal((await resolveLesson('Demo', { getScript: async () => SCRIPT })).ok, true);
});

test('the suggestion: same name, else the same title (How to / case / punctuation ignored); never ambiguous, never a Motion lesson', () => {
  const lessons = [{ name: SCRIPT.name, title: SCRIPT.title, engine: 'classic' }, { name: 'Add-a-user', title: 'Add a user', engine: 'classic' }, { name: 'Motion-one', title: 'Motion one', engine: 'motion' }];
  assert.equal(suggestLesson({ title: 'whatever', name: SCRIPT.name.toLowerCase() }, lessons).name, SCRIPT.name);
  assert.equal(suggestLesson({ title: 'Raise a corrective action during test review!', name: 'Raise-a-corrective-action' }, lessons).why, 'same title');
  assert.equal(suggestLesson({ title: 'Motion one', name: 'Motion-one' }, lessons), null);
  assert.equal(suggestLesson({ title: 'Add a user', name: 'x' }, [...lessons, { name: 'Add-a-user-2', title: 'Add a user', engine: 'classic' }]), null);
  assert.equal(suggestLesson({ title: '', name: '' }, lessons), null);
});

test('the link file counts only for the name it was made for; local lessons list reads scripts/ only', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'replace-'));
  try {
    const dir = path.join(root, 'p'); fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, REPLACES_FILE), JSON.stringify(replacesRecord(lessonFromScript('Demo', SCRIPT).lesson, { at: 'now', by: 'me' })));
    assert.equal(readReplaces(dir, 'Demo').linkedBy, 'me'); assert.equal(readReplaces(dir, 'Other'), null); assert.equal(readReplaces(dir).name, 'Demo');
    fs.writeFileSync(path.join(dir, REPLACES_FILE), JSON.stringify({ schema: 1, name: 'Demo' }));
    assert.equal(readReplaces(dir, 'Demo'), null, 'no Drive id: not a link');
    fs.mkdirSync(path.join(root, 'scripts'));
    fs.writeFileSync(path.join(root, 'scripts', 'A.script.json'), JSON.stringify({ title: 'A', steps: [] }));
    fs.writeFileSync(path.join(root, 'scripts', 'B.script.json'), JSON.stringify({ title: 'B', engine: 'motion', steps: [] }));
    fs.writeFileSync(path.join(root, 'scripts', 'C.script.json'), '{not json');
    assert.deepEqual(localLessons(root).sort((a, b) => a.name.localeCompare(b.name)), [{ name: 'A', title: 'A', engine: 'classic' }, { name: 'B', title: 'B', engine: 'motion' }]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the bridge wires the lesson reader and the suggestion into the review (source pin; the bridge is never imported)', () => {
  const src = fs.readFileSync(new URL('../tools/ai-bridge.mjs', import.meta.url), 'utf8');
  assert.match(src, /import \{ localLessons \} from '\.\/motion-replace\.mjs';/);
  assert.match(src, /getLesson: async \(name\) => \(await motionLibraryGet\(name\)\)\?\.script \|\| motionSavedScript\(name\),/);
  assert.match(src, /lessons: \(\) => localLessons\(REPO_ROOT\),/);
  assert.match(src, /^const motionLibraryGet = async/m);
  assert.match(src, /^async function motionSavedScript\(/m);
});
