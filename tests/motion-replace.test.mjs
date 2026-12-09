// "Replace lesson" helpers (tools/motion-replace.mjs): reading a lesson's ids from its script, the suggestion, the link file.
// Pure / temp-dir only; no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lessonFromScript, lessonLinks, resolveLesson, suggestLesson, readReplaces, replacesRecord, replacesSummary, localLessons, isLessonName, ownMotionLesson, reshootSentence, REPLACES_FILE } from '../tools/motion-replace.mjs';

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

test('a Motion lesson links only with its own published project here: ids from the shared script (repointed article), engine motion in the record', () => {
  const motion = { ok: true, motion: { publishId: 'p1', driveFileId: SCRIPT.driveVideoId, driveMd5: 'm', articleId: 'old-article', bundleSha256: null } };
  const script = { ...SCRIPT, engine: 'motion', pylonArticleId: 'e20affa9-183f-4916-b2c5-74fd064e62b0' };
  assert.equal(lessonFromScript('X', script).code, 'lesson_is_motion');
  const l = lessonFromScript('X', script, { motion });
  assert.equal(l.ok, true); assert.deepEqual([l.lesson.engine, l.lesson.pylonArticleId, l.lesson.motion.publishId], ['motion', 'e20affa9-183f-4916-b2c5-74fd064e62b0', 'p1']);
  const rec = replacesRecord(l.lesson, { at: 'now' });
  assert.equal(rec.engine, 'motion'); assert.deepEqual(replacesSummary(rec), { name: 'X', title: SCRIPT.title, driveVideoId: SCRIPT.driveVideoId, pylonArticleId: 'e20affa9-183f-4916-b2c5-74fd064e62b0', engine: 'motion', publishId: 'p1' });
  assert.equal(replacesRecord(lessonFromScript('X', SCRIPT).lesson, { at: 'now' }).engine, 'classic');
  assert.equal(lessonFromScript('X', script, { motion: { ok: false, code: 'unpublished_edits', message: 'ben changed "<title>".' } }).message, `ben changed "${SCRIPT.title}".`);
  assert.equal(lessonFromScript('X', script, { motion: { ok: true, motion: { ...motion.motion, driveFileId: 'other' } } }).code, 'lesson_moved');
  assert.equal(reshootSentence('Launching a Certification Campaign'), 'This re-shoot replaces the current Motion video of "Launching a Certification Campaign" (the current version is kept aside and can be restored).');
  const list = [{ name: 'Demo', title: 'Demo lesson', engine: 'motion' }];
  assert.equal(suggestLesson({ name: 'Demo' }, list), null, 'never without the motion check');
  assert.deepEqual(suggestLesson({ name: 'Demo' }, list, { motionOk: () => true }), { name: 'Demo', title: 'Demo lesson', why: 'same name', engine: 'motion' });
});

test('ownMotionLesson: only a live published project here; teammate edits since the publish and unfinished publishes refuse; own edits are noted', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'own-motion-'));
  try {
    const dir = path.join(root, 'out/_motion/Demo'), w = (p, d) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), typeof d === 'string' ? d : JSON.stringify(d)); };
    assert.equal(ownMotionLesson(root, 'Demo'), null);
    w('spec.json', 'SPEC');
    assert.equal(ownMotionLesson(root, 'Demo'), null, 'no baseline: not published');
    const sha = (await import('node:crypto')).createHash('sha256').update('SPEC').digest('hex');
    w('baseline.json', { schema: 1, engine: 'motion', status: 'live', publishId: 'p1', publishedAt: '2026-12-01T09:00:00Z', drive: { fileId: 'F', md5: 'M' }, pylon: { articleId: 'A' }, spec: { sha256: sha, version: sha.slice(0, 16) } });
    w('bundle.json', { contentSha256: 'B' });
    let o = ownMotionLesson(root, 'Demo', { whoami: 'stephen' });
    assert.deepEqual([o.ok, o.motion.publishId, o.motion.driveMd5, o.motion.articleId, o.motion.bundleSha256, o.motion.localEdits], [true, 'p1', 'M', 'A', 'B', false]);
    w('spec.json', 'SPEC edited here');
    assert.equal(ownMotionLesson(root, 'Demo', { whoami: 'stephen' }).motion.localEdits, true);
    w('review.json', { operations: { a: { kind: 'edit', at: '2026-11-30T00:00:00Z', by: 'ben' }, b: { kind: 'edit', at: '2026-12-02T00:00:00Z', by: 'stephen' } } });
    assert.equal(ownMotionLesson(root, 'Demo', { whoami: 'stephen' }).ok, true, 'ben\'s edit is older than the publish; mine do not count');
    w('review.json', { operations: { a: { kind: 'edit', at: '2026-12-02T00:00:00Z', by: 'ben' } } });
    o = ownMotionLesson(root, 'Demo', { whoami: 'stephen' });
    assert.deepEqual([o.ok, o.code], [false, 'unpublished_edits']);
    w('review.json', { operations: {} });
    w('publish/11111111-1111-4111-8111-111111111111/journal.json', { startedAt: '2026-12-01T09:00:00Z' });
    assert.equal(ownMotionLesson(root, 'Demo').code, 'recovery_required');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the bridge gives the review the publisher\'s read-only lesson checks, lazily (source pin)', () => {
  const src = fs.readFileSync(new URL('../tools/ai-bridge.mjs', import.meta.url), 'utf8');
  assert.match(src, /checkMotionLesson: \(name, lesson\) => motionPublish\.checkMotionLesson\(name, lesson\),/);
  assert.ok(src.indexOf('checkMotionLesson: (name, lesson)') < src.indexOf('const motionPublish = createMotionPublisher('), 'read only per request, after motionPublish exists');
});

test('the suggestion carries the lesson\'s published video and article URLs when its script proves them (none invented)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'replace-links-'));
  try {
    fs.mkdirSync(path.join(root, 'scripts'));
    const write = (n, o) => fs.writeFileSync(path.join(root, 'scripts', `${n}.script.json`), JSON.stringify({ steps: [], ...o }));
    write('Full', { title: 'Full lesson', driveVideoId: 'drv1', driveVideoUrl: 'https://drive.google.com/file/d/drv1/view?usp=x', pylonArticleId: 'art-1', pylonArticleUrl: 'https://app.usepylon.com/kb/x/articles/art-1' });
    write('Drive-only', { title: 'Drive only', driveVideoId: 'drv2' });
    write('Bare', { title: 'Bare', pylonArticleUrl: 'https://app.usepylon.com/kb/x/articles/no-id' });
    write('Bad', { title: 'Bad', driveVideoId: '../x', pylonArticleId: 'art-9', pylonArticleUrl: 'javascript:alert(1)' });
    const list = localLessons(root);
    const s = (title) => suggestLesson({ title, name: 'x' }, list);
    assert.deepEqual(s('Full lesson'), { name: 'Full', title: 'Full lesson', why: 'same title', driveVideoUrl: 'https://drive.google.com/file/d/drv1/view?usp=x', pylonArticleUrl: 'https://app.usepylon.com/kb/x/articles/art-1' });
    assert.deepEqual(s('Drive only'), { name: 'Drive-only', title: 'Drive only', why: 'same title', driveVideoUrl: 'https://drive.google.com/file/d/drv2/view' }, 'a Drive URL is built from the id; no article URL without an article id');
    assert.deepEqual(s('Bare'), { name: 'Bare', title: 'Bare', why: 'same title' });
    assert.deepEqual(s('Bad'), { name: 'Bad', title: 'Bad', why: 'same title' }, 'a bad id or a non-https URL is never shown');
    // the same URLs a link records for that lesson
    const linked = lessonFromScript('Full', JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'Full.script.json'), 'utf8'))).lesson;
    assert.deepEqual(lessonLinks(JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'Full.script.json'), 'utf8'))), { driveVideoUrl: linked.driveVideoUrl, pylonArticleUrl: linked.pylonArticleUrl });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
