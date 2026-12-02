// M6 bridge wiring, pinned by source (importing tools/ai-bridge.mjs starts the bridge, so it is never imported).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../tools/ai-bridge.mjs', import.meta.url), 'utf8');
const declared = (name) => new RegExp(`(^(?:async )?function ${name}\\b|^(?:const|let) ${name}\\b|^import [^\\n]*\\b${name}\\b)`, 'm').exec(src);

test('one publisher, mounted after the M4 guard and before the M3 review, over the same studio, review and bundle store', () => {
  assert.equal((src.match(/createMotionPublisher\(/g) || []).length, 1);
  assert.equal((src.match(/googleDriveMotionStore\(/g) || []).length, 1);
  const dispatch = src.slice(src.indexOf("if (u.pathname === '/motion' || u.pathname.startsWith('/motion/')) {"));
  const at = (s) => dispatch.indexOf(s);
  const order = ['motionChat.owns(u)', 'motionOpen.owns(u)', 'motionOpen.guard(req, res, u)', 'motionPublish.owns(u)', 'motionReview.handle(req, res, u)', 'motionStudio.handle(req, res, u)'].map(at);
  assert.ok(order.every((i) => i > 0), JSON.stringify(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  const make = src.indexOf('const motionPublish = createMotionPublisher(');
  const wiring = src.slice(make, src.indexOf('\n});', make));
  assert.match(wiring, /studio: motionStudio, reviewService: motionReview, store: motionBundleStore, enabled: \(\) => repoEnv\('KBS_STUDIO_V2'\) === '1'/);
  for (const name of ['motionStudio', 'motionReview', 'motionBundleStore', 'motionWriterAllowed', 'draftMotionArticle', 'motionLibraryGet', 'driftScriptPath', 'LIBRARY_SECRET', 'WHOAMI', 'repoEnv', 'libraryFetch',
    'acquireDriftLock', 'DRIFT_EXEC_STATE_ROOT', 'createDriftDriveClient', 'googleDriveAuthorizedFetch', 'googleDriveUploadVideo', 'googleDriveFindVideo', 'googleDriveTrashFile', 'createMotionRecordingUploader',
    'googleDriveUploadRecording', 'googleDriveDownloadRecording', 'pylonGetArticle', 'pylonDeleteArticle', 'pylonCreateArticle', 'pylonCollectionForModule', 'recordAcademyVideoLink', 'clearAcademyVideoLink',
    'resolveScriptModule', 'formatHumanTitle', 'driveTitleFor', 'checkGoogleDrive', 'checkPylon']) {
    assert.ok(wiring.includes(name), `${name} is wired`);
    const d = declared(name);
    assert.ok(d && d.index < make, `${name} is declared above the publisher`);
  }
  // render is read lazily (inside classicBusy) because it is declared further down the file.
  assert.match(wiring, /classicBusy: \(name\) => !!render\.running/);
});

test('the article draft is strict claude-opus-5-5 at high effort, with no fallback, and reports the model that answered', () => {
  const fn = src.slice(src.indexOf('async function draftMotionArticle'), src.indexOf('const motionPublish = createMotionPublisher('));
  assert.match(fn, /runClaude\(buildKbArticlePrompt\(/);
  assert.match(fn, /strict: true, model: MOTION_MODEL, effort: MOTION_EFFORT/);
  assert.match(fn, /onMeta: \(m\) => \{ meta = m; \}/);
  assert.match(fn, /model: meta\?\.model \|\| null/);
  assert.doesNotMatch(fn, /fallback|runClaudeCli|runCodex|runAgy|claudeThenCodex/i);
});

test('M4 open gets the real bundle adapter and stamps origin at conversion', () => {
  const block = src.slice(src.indexOf('const motionOpen = createMotionOpen('), src.indexOf('\n});', src.indexOf('const motionOpen = createMotionOpen(')));
  assert.match(block, /bundle: createMotionBundleAdapter\(\{ store: motionBundleStore, configured: googleDriveConfigured \}\)/);
  assert.match(block, /originOf: \(shared\) => originRecord\(shared\)/);
  assert.ok(src.indexOf('const motionBundleStore =') < src.indexOf('const motionOpen = createMotionOpen('));
});

test('a classic render or preview of a Motion video is refused before anything is written, whatever the flag', () => {
  const route = src.slice(src.indexOf("if (req.method === 'POST' && req.url === '/render')"));
  const refuse = route.indexOf('classicRenderRefusal(');
  assert.ok(refuse > 0);
  for (const write of ['saveScript(', 'fs.writeFileSync(scriptPath', 'fs.mkdirSync(recordingDir', 'fetchRecordingFromDrive(']) {
    const i = route.indexOf(write);
    assert.ok(i < 0 || refuse < i, `refused before ${write}`);
  }
  assert.doesNotMatch(route.slice(Math.max(0, refuse - 600), refuse), /KBS_STUDIO_V2/);
  assert.match(src, /const PUBLISH_LINK_FIELDS = \['pylonArticleId', 'pylonArticleUrl', 'driveVideoId', 'driveVideoUrl', 'engine', 'motionPublish'\];/);
});

test('the M6 modules never import the bridge and never call a service directly', () => {
  for (const f of ['motion-publish.mjs', 'motion-bundle.mjs', 'motion-publish-review.mjs', 'motion-journal.mjs', 'motion-script.mjs', 'motion-recording-upload.mjs']) {
    const s = fs.readFileSync(new URL(`../tools/${f}`, import.meta.url), 'utf8');
    assert.doesNotMatch(s, /ai-bridge|\bfetch\(|googleapis|usepylon\.com\/|process\.env/, f);
  }
});
