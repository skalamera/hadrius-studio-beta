// M7 extension A: Motion videos WITH a Pylon article repair automatically. The article patch (whole body + ONE video-src
// hole + exact occurrence-bound narration text replacements), its release contract, the plain-English article diff,
// the bridge's hash-bound shared-library/Pylon feed into the weekly child and automation CLI, the Pylon state checks of
// the live check and executor, and the M6 publisher applying the approved text (keeping live/draft) with an exact Undo.
// Synthetic bytes and in-memory fakes only: no network, Pylon, Drive, library, model, render or Slack.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { motionArticlePatch, articleBindingDiffers, articleChangeText } from '../../tools/drift/motion-article.mjs';
import { validateMotionRelease, MotionHold, articleTextForm, sha256 } from '../../tools/drift/motion-contracts.mjs';
import { buildMotionSharedFeed, writeMotionSharedFeed, loadMotionSharedFeed } from '../../tools/drift/motion-shared-feed.mjs';
import { articleBinding, readBoundArticle } from '../../tools/drift/motion-automation.mjs';
import { parseAutomationArgs } from '../../tools/drift/automation.mjs';
import { createWeeklyRunner, weeklyArgs } from '../../tools/drift/weekly-runner.mjs';
import { verifyCertifiedMotion } from '../../tools/drift/motion-approval.mjs';
import { stageCertifiedCandidate } from '../../tools/drift/motion-execute.mjs';
import { certifiedArticleBinding } from '../../tools/motion-publish.mjs';
import { swapArticleTemplate, VIDEO_TOKEN } from '../../tools/motion-publish-review.mjs';
import { articleState, planVideoReplacement } from '../../tools/drift/publish.mjs';
import { previewBaseIsLive } from '../../tools/drift/live-check.mjs';
import { executeJob } from '../../tools/drift/executor.mjs';
import { fakePylon, ARTICLE_BODY } from './publish-fakes.mjs';
import { certifiedJob, runBatch, motionBatch, fakeJobsService, execDeps, read } from './motion-world.mjs';
import { NAME } from './motion-fixture.mjs';

const DRIVE = 'drive-file-0123456789';
const TEXT_BODY = '<h1>Demo</h1>\n<p>Line s01. Then continue.</p>\n<video src="https://assets.usepylon.com/old.mp4" class="kb-video" controls="true"></video>\n<p>Line s02. Done &amp; dusted.</p>';
const H = (c) => c.repeat(64);
const holds = (fn, code) => assert.throws(fn, (e) => e instanceof MotionHold && e.code === code, `expected ${code}`);
const article = (body = TEXT_BODY, extra = {}) => ({ id: 'ART1', is_published: true, current_published_content_html: body, current_draft_content_html: body, approval_info: null, ...extra });
const tmp = (t) => { const d = fs.mkdtempSync(join(os.tmpdir(), 'motion-article-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('every article hold reads as plain English and is a known code', async () => {
  const { MOTION_HOLD_TEXT, motionHoldMessage } = await import('../../tools/drift/motion-holds.mjs');
  for (const code of ['motion_article_mismatch', 'motion_article_shape', 'motion_article_text_ambiguous', 'motion_article_changed', 'motion_article_state_unavailable']) {
    assert.ok(MOTION_HOLD_TEXT[code] && !/motion_|\$CERT|__MOTION/.test(MOTION_HOLD_TEXT[code]), code);
    assert.ok(new MotionHold(code, 'x').code === code && /checked again next week/.test(motionHoldMessage(code)), code);
  }
});

// ------------------------------------------------------------------------------------------------- the article patch
test('visual-only: the original whole body with exactly one video-src hole; same hash as the M6 one-hole swap template', () => {
  const b = motionArticlePatch(article(ARTICLE_BODY), 'FILE1');
  assert.equal(b.mode, 'video_src'); assert.deepEqual(b.textChanges, []);
  assert.equal(b.templateBody.split(VIDEO_TOKEN).length - 1, 1);
  assert.equal(b.templateBody.replace(VIDEO_TOKEN, 'https://assets.usepylon.com/old%20video.mp4'), ARTICLE_BODY, 'nothing but the src differs');
  const st = articleState(article(ARTICLE_BODY));
  assert.equal(b.patchSha256, sha256(swapArticleTemplate({ article: article(ARTICLE_BODY), state: st, plan: planVideoReplacement(st.body, { driveFileId: 'FILE1' }) }, null).bodyHtml));
  assert.equal(b.bodySha256, sha256(ARTICLE_BODY));
  // Drive-link article (no <video>): nothing in the body changes, no hole.
  const link = motionArticlePatch(article('<p>See <a href="https://drive.google.com/file/d/FILE1/view">it</a></p>'), 'FILE1');
  assert.equal(link.mode, 'drive_link'); assert.equal(link.templateBody, '<p>See <a href="https://drive.google.com/file/d/FILE1/view">it</a></p>');
  holds(() => motionArticlePatch(article('<p>no video</p>'), 'FILE1'), 'motion_article_shape');
  holds(() => motionArticlePatch(article('<video src="a"></video><video src="b"></video>'), 'FILE1'), 'motion_article_shape');
});

test('narration text: applied exactly where the article has the old text once; absent -> unchanged there; twice/markup/video -> hold', () => {
  const reps = [{ sceneId: 's01', old: 'Line s01.', new: 'Line s01 & more.' }, { sceneId: 's03', old: 'Not in the article.', new: 'Still not.' }];
  const b = motionArticlePatch(article(), DRIVE, { textReplacements: reps });
  assert.deepEqual(b.textChanges, [{ sceneId: 's01', at: TEXT_BODY.indexOf('Line s01.'), old: 'Line s01.', new: 'Line s01 &amp; more.' }]);
  assert.deepEqual(b.unmatched, ['s03']);
  assert.equal(b.templateBody, TEXT_BODY.replace('Line s01.', 'Line s01 &amp; more.').replace('https://assets.usepylon.com/old.mp4', VIDEO_TOKEN));
  // The narration's & matches the article's &amp; (its HTML text form), never raw markup.
  const amp = motionArticlePatch(article(), DRIVE, { textReplacements: [{ sceneId: 's02', old: 'Done & dusted.', new: 'Finished.' }] });
  assert.equal(amp.textChanges[0].old, 'Done &amp; dusted.');
  holds(() => motionArticlePatch(article(TEXT_BODY + '<p>Line s01.</p>'), DRIVE, { textReplacements: reps }), 'motion_article_text_ambiguous');
  holds(() => motionArticlePatch(article('<p title="Line s01.">x</p><video src="https://a/b.mp4"></video>'), DRIVE, { textReplacements: reps }), 'motion_article_text_ambiguous');
  holds(() => motionArticlePatch(article(), DRIVE, { textReplacements: [{ sceneId: 's01', old: 'old.mp4', new: 'new.mp4' }] }), 'motion_article_text_ambiguous');
  // Text in a Drive-link article (nothing to swap) is not updated automatically.
  holds(() => motionArticlePatch(article('<p>Line s01.</p><a href="https://drive.google.com/file/d/X1/view">v</a>'), 'X1', { textReplacements: reps }), 'motion_article_shape');
  // Bound replay (publish / live check) reproduces the offsets, or the article changed.
  assert.equal(motionArticlePatch(article(), DRIVE, { textChanges: b.textChanges }).patchSha256, b.patchSha256);
  holds(() => motionArticlePatch(article(TEXT_BODY.replace('Line s01.', 'Line one.')), DRIVE, { textChanges: b.textChanges }), 'motion_article_changed');
  holds(() => motionArticlePatch(article('<p>x</p>' + TEXT_BODY), DRIVE, { textChanges: b.textChanges }), 'motion_article_changed');
});

test('article changed since certification: body, live/draft state, pending edits or review -> motion_article_changed', () => {
  const b = motionArticlePatch(article(), DRIVE);
  const release = { drive: { fileId: DRIVE }, pylon: { articleId: 'ART1', baseBodySha256: b.bodySha256, published: true, pendingReview: false, patchSha256: b.patchSha256, mode: b.mode, textChanges: [] } };
  assert.equal(articleBindingDiffers(article(), release), null);
  assert.equal(articleBindingDiffers(article(TEXT_BODY + ' '), release).code, 'motion_article_changed');
  assert.equal(articleBindingDiffers(article(TEXT_BODY, { is_published: false, current_published_content_html: '' }), release).code, 'motion_article_changed');
  assert.equal(articleBindingDiffers(article(TEXT_BODY, { current_draft_content_html: 'pending' }), release).code, 'motion_article_changed');
  assert.equal(articleBindingDiffers(article(TEXT_BODY, { approval_info: { status: 'needs_review' } }), release).code, 'motion_article_changed');
  assert.equal(articleBindingDiffers({ ...article(), id: 'OTHER' }, release).code, 'motion_article_mismatch');
});

test('automation binding: the article must be the published one (baseline.pylon); pending edits hold; draft recorded', async () => {
  const spec = { output: 'video+article' }, shared = { pylonArticleId: 'ART1' }, baseline = { pylon: { articleId: 'ART1' } };
  assert.equal(await readBoundArticle({ spec: { output: 'video' }, shared, baseline }), null);
  await assert.rejects(readBoundArticle({ spec, shared, baseline }), (e) => e.code === 'motion_article_state_unavailable');
  await assert.rejects(readBoundArticle({ spec, shared, baseline: { pylon: { articleId: 'OLD' } }, articleState: async () => article() }), (e) => e.code === 'motion_article_mismatch');
  await assert.rejects(readBoundArticle({ spec, shared, baseline: { pylon: null }, articleState: async () => article() }), (e) => e.code === 'motion_article_mismatch');
  await assert.rejects(readBoundArticle({ spec, shared, baseline, articleState: async () => null }), (e) => e.code === 'motion_article_state_unavailable');
  await assert.rejects(readBoundArticle({ spec, shared, baseline, articleState: async () => { throw new Error('HTTP 500'); } }), (e) => e.code === 'motion_article_state_unavailable');
  const a = await readBoundArticle({ spec, shared, baseline, articleState: async () => article(TEXT_BODY, { is_published: false, current_published_content_html: '' }) });
  const draft = articleBinding({ article: a, articleId: 'ART1', driveFileId: DRIVE });
  assert.equal(draft.published, false); assert.equal(draft.baseBodySha256, sha256(TEXT_BODY));
  assert.throws(() => articleBinding({ article: article(TEXT_BODY, { current_draft_content_html: 'unpublished edit' }), articleId: 'ART1', driveFileId: DRIVE }), (e) => e.code === 'motion_article_shape');
});

// ------------------------------------------------------------------------------------------------- contract + text
function release({ narration = { mode: 'visual-only' }, textChanges = [] } = {}) {
  return { schema: 1, engine: 'motion', name: 'Demo', language: 'en', output: 'video+article', module: 'Testing program',
    baselineSha256: H('1'), inputHash: H('2'), selectionInputHash: H('3'), preparationHash: H('4'), sharedFingerprint: H('5'),
    localScriptSha256: H('6'), proposedScriptSha256: H('7'), spec: { sha256: '0123456789abcdef' + H('8').slice(16), version: '0123456789abcdef' },
    assets: [{ path: 'out/_motion/Demo/assets/takes/s01.mp3', sha256: H('a'), bytes: 10, role: 'take', scene: 's01' }],
    profileSha256: H('b'), candidateSha256: H('c'), drive: { fileId: '17pWdNaOwP1WyYhp9sgk', baseRevisionId: 'rev1', baseMd5: 'f'.repeat(32) },
    pylon: { articleId: 'ART1', baseBodySha256: H('d'), published: false, pendingReview: false, patchSha256: H('e'), mode: 'video_src', textChanges }, narration };
}
const narr = (reps) => ({ mode: 'same-intent', changes: reps.map((r) => ({ sceneId: r.sceneId, oldSha256: sha256(Buffer.from(r.old)), newSha256: sha256(Buffer.from(r.new)), proofSha256: H('9') })), textReplacements: reps });

test('release contract: textChanges only for an approved narration replacement, bound to the certified text hashes', () => {
  const reps = [{ sceneId: 's01', old: 'Line s01.', new: 'Line s01 & more.' }];
  const tc = [{ sceneId: 's01', at: 10, old: 'Line s01.', new: articleTextForm('Line s01 & more.') }];
  assert.ok(validateMotionRelease(release()));
  assert.ok(validateMotionRelease(release({ narration: narr(reps), textChanges: tc })));
  holds(() => validateMotionRelease(release({ textChanges: tc })), 'motion_job_binding_mismatch');                                   // visual-only + text
  holds(() => validateMotionRelease(release({ narration: narr(reps), textChanges: [{ ...tc[0], new: 'Something else' }] })), 'motion_job_binding_mismatch');
  const forged = narr(reps); forged.textReplacements = [{ sceneId: 's01', old: 'Line s01.', new: 'Unapproved words.' }];
  holds(() => validateMotionRelease(release({ narration: forged })), 'motion_job_binding_mismatch');
  holds(() => validateMotionRelease(release({ narration: narr(reps), textChanges: [{ ...tc[0], extra: 1 }] })), 'motion_unknown_field');
  const badMode = release(); badMode.pylon.mode = 'rewrite'; holds(() => validateMotionRelease(badMode), 'motion_invalid_field');
});

test('approval / Slack text: the exact article diff, or "No article text changes", and whether the article is live or a draft', () => {
  assert.equal(articleChangeText({ pylon: null }), 'No Pylon article text changes (video only).');
  const live = articleChangeText({ pylon: { published: true, mode: 'video_src', textChanges: [] }, narration: { mode: 'visual-only' } });
  assert.match(live, /Only the video inside the published Pylon article \(it stays published\) changes\. No article text changes\./);
  const reps = [{ sceneId: 's01', old: 'Line s01.', new: 'Line s01 & more.' }, { sceneId: 's03', old: 'x', new: 'y' }];
  const diff = articleChangeText({ pylon: { published: false, mode: 'video_src', textChanges: [{ sceneId: 's01', at: 3, old: 'Line s01.', new: 'Line s01 &amp; more.' }] }, narration: narr(reps) });
  assert.match(diff, /draft Pylon article \(it stays a draft/);
  assert.match(diff, /slide s01: − "Line s01\."  \+ "Line s01 & more\."/);
  assert.match(diff, /slide s03 is not word-for-word in the article/);
});

// ------------------------------------------------------------------------------------------------- the shared feed
test('feed: bridge resolves library + Pylon into one hash-bound file; child loads it; tampered/stale/missing -> unavailable', async (t) => {
  const dir = tmp(t), shared = { name: NAME, engine: 'motion', motionPublish: { publishId: 'p' }, pylonArticleId: 'ART1', steps: [] };
  const calls = { lib: [], pylon: [] };
  const feed = await buildMotionSharedFeed({ names: [NAME, 'Classic', 'Broken', '../evil'],
    libraryGet: async (n) => { calls.lib.push(n); if (n === 'Broken') throw new Error('library down'); return n === NAME ? shared : null; },
    getArticle: async (id) => { calls.pylon.push(id); return { ...article(), extra_field: 'dropped' }; }, now: () => new Date('2026-12-03T10:00:00Z') });
  assert.deepEqual(calls, { lib: [NAME, 'Classic', 'Broken'], pylon: ['ART1'] }, 'one Pylon read, only for the Motion article; unsafe names never read');
  assert.equal(feed.articles.ART1.article.extra_field, undefined);
  const ref = writeMotionSharedFeed(feed, dir, { id: 'run1' });
  assert.throws(() => writeMotionSharedFeed(feed, dir, { id: 'run1' }), /EEXIST/, 'never overwritten');
  const at = () => new Date('2026-12-03T12:00:00Z');
  const f = loadMotionSharedFeed(ref, { now: at });
  assert.equal(f.ok, true);
  assert.deepEqual(f.sharedScript(NAME), shared); assert.equal(f.sharedScript('Classic'), null); assert.equal(f.sharedScript('Broken'), undefined); assert.equal(f.sharedScript('Unknown'), undefined);
  assert.equal((await f.articleState('ART1')).current_published_content_html, TEXT_BODY); assert.equal(await f.articleState('ART2'), null);
  assert.equal(loadMotionSharedFeed({ ...ref, sha256: H('0') }, { now: at }).reason, 'feed_hash_mismatch');
  assert.equal(loadMotionSharedFeed({ path: ref.path }, { now: at }).reason, 'feed_unbound');
  assert.equal(loadMotionSharedFeed({ path: join(dir, 'none.json'), sha256: ref.sha256 }, { now: at }).reason, 'feed_missing');
  assert.equal(loadMotionSharedFeed(ref, { now: () => new Date('2026-12-06T10:00:00Z') }).reason, 'feed_stale');
  const stale = loadMotionSharedFeed(ref, { now: () => new Date('2026-12-06T10:00:00Z') });
  assert.equal(stale.sharedScript(NAME), undefined); assert.equal(await stale.articleState('ART1'), null);
  // An entry edited inside a re-hashed file is still refused by its own hash.
  const evil = JSON.parse(fs.readFileSync(ref.path, 'utf8')); evil.scripts[NAME].script.pylonArticleId = 'ART9';
  const evilRef = writeMotionSharedFeed(evil, dir, { id: 'evil' });
  assert.equal(loadMotionSharedFeed(evilRef, { now: at }).sharedScript(NAME), undefined);
});

test('feed wiring: weekly runner resolves it before spawning (only when enabled) and passes it to weekly.mjs; automation CLI flag', async (t) => {
  const ref = { path: '/scratch/motion-shared/motion-shared-x.json', sha256: H('a') };
  assert.deepEqual(weeklyArgs({ weeklyPath: 'w', outDir: '/o', names: ['A'], motionShared: ref }).slice(-4), ['--motion-shared', ref.path, '--motion-shared-sha256', ref.sha256]);
  const spawnCalls = [];
  const spawnImpl = (cmd, args, opts) => { const c = new EventEmitter(); c.pid = 7; c.kill = () => setImmediate(() => c.emit('exit', null, 'SIGTERM')); spawnCalls.push(args); return c; };
  const off = createWeeklyRunner({ repo: '/repo', scratch: tmp(t), logPath: join(tmp(t), 'w.log'), spawnImpl, motionFeed: { enabled: () => false, build: async () => { throw new Error('never'); } } });
  const a = off.start({ names: ['A'] });
  assert.equal(a.run.pid, 7, 'disabled: spawned synchronously, exactly as before');
  assert.equal(spawnCalls[0].includes('--motion-shared'), false);
  let built = null;
  const on = createWeeklyRunner({ repo: '/repo', scratch: tmp(t), logPath: join(tmp(t), 'w.log'), spawnImpl, motionFeed: { enabled: () => true, build: async (x) => { built = x; return ref; } } });
  const b = on.start({ names: ['A', 'B'] });
  assert.equal(b.started, true);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(built.names, ['A', 'B']);
  assert.deepEqual(spawnCalls[1].slice(-4), ['--motion-shared', ref.path, '--motion-shared-sha256', ref.sha256]);
  // A failed feed still runs the week (Motion videos then hold), without the flag.
  const failing = createWeeklyRunner({ repo: '/repo', scratch: tmp(t), logPath: join(tmp(t), 'w.log'), spawnImpl, motionFeed: { enabled: () => true, build: async () => { throw new Error('library down'); } } });
  failing.start({ names: ['A'] });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(spawnCalls[2].includes('--motion-shared'), false);
  assert.deepEqual(parseAutomationArgs(['--run', '/r', '--motion-shared', '/f.json', '--motion-shared-sha256', H('b')]).settings.motionShared, { path: '/f.json', sha256: H('b') });
  assert.throws(() => parseAutomationArgs(['--run', '/r', '--motion-shared', '/f.json']), /motion_shared_needs_path_and_sha256/);
  assert.throws(() => parseAutomationArgs(['--run', '/r', '--motion-shared', '/f.json', '--motion-shared-sha256', 'nothex']), /invalid_motion_shared_sha256/);
});

test('weekly automation with the feed: an article video is repaired (no library hold); without/stale feed it holds', async (t) => {
  const make = async (feedOpts = {}) => {
    const b = motionBatch(t, { article: 'ART1' });
    delete b.deps.sharedScript;
    const reader = fakePylon();
    const feed = await buildMotionSharedFeed({ names: b.summary.names, libraryGet: async (n) => (n === NAME ? structuredClone(b.fx.shared) : null), getArticle: (id) => reader.getArticle(id), ...feedOpts });
    b.settings.motionShared = writeMotionSharedFeed(feed, join(b.root, 'feed'));
    return b;
  };
  const ok = await runBatch(await make());
  const row = ok.rows.find((r) => r.name === NAME);
  assert.equal(row.status, 'automatically_repaired', JSON.stringify(row));
  assert.equal(ok.motion.feed.ok, true);
  const rel = read(row.result.release);
  assert.equal(rel.pylon.articleId, 'ART1'); assert.equal(rel.pylon.published, true); assert.deepEqual(rel.pylon.textChanges, []); assert.equal(rel.pylon.baseBodySha256, sha256(ARTICLE_BODY));
  const stale = await runBatch(await make({ now: () => new Date(Date.now() - 4 * 24 * 3600_000) }));
  assert.deepEqual([stale.rows.find((r) => r.name === NAME).reason, stale.motion.feed.reason], ['motion_library_unavailable', 'feed_stale']);
  const none = motionBatch(t, { article: 'ART1' }); delete none.deps.sharedScript;
  assert.equal((await runBatch(none)).rows.find((r) => r.name === NAME).reason, 'motion_library_unavailable');
  const noArticle = await make({ getArticle: null });
  assert.equal((await runBatch(noArticle)).rows.find((r) => r.name === NAME).reason, 'motion_article_state_unavailable');
});

// ------------------------------------------------------------------------------------------------- publish + Undo
test('publisher: approved narration text goes into the article with the new video, live/draft kept; Undo restores the exact body', async (t) => {
  for (const published of [true, false]) {
    const opts = { body: TEXT_BODY, published };
    const reader = fakePylon(opts);
    const x = await certifiedJob(t, { batch: { article: 'ART1' }, motionDeps: { articleState: (id) => reader.getArticle(id) }, pylon: opts });
    const ar = x.job.details.execution.automaticResult, { release } = verifyCertifiedMotion(ar);
    assert.equal(release.pylon.published, published);
    const reps = [{ sceneId: 's01', old: 'Line s01.', new: 'Line s01 & more.' }];
    const pylon = articleBinding({ article: await x.w.pylon.getArticle('ART1'), articleId: 'ART1', driveFileId: release.drive.fileId, textReplacements: reps });
    assert.equal(pylon.textChanges.length, 1);
    const publishId = crypto.randomUUID();
    stageCertifiedCandidate({ repo: x.b.root, name: NAME, publishId, ar, release });
    const reservation = x.w.studio.reserve(NAME, 'drift-publish');
    try {
      const state = x.w.review.snapshot(NAME);
      const args = { name: NAME, jobId: 'J1', publishId, reservation, release: { sha256: ar.releaseSha256 }, inputsRoot: path.resolve(ar.projectDir, '..', '..', '..'),
        control: { sha256: ar.sha256, specVersion: release.spec.version },
        expected: { revision: state.revision, version: state.version, driveMd5: release.drive.baseMd5, driveRevisionId: release.drive.baseRevisionId, sharedFingerprint: release.sharedFingerprint, article: pylon, assets: release.assets } };
      // A tampered binding (other words than certified) is refused before any write.
      await assert.rejects(x.w.publisher.publishCertified({ ...args, expected: { ...args.expected, article: { ...pylon, patchSha256: H('0') } } }), /not the one the update was certified for/);
      assert.equal(x.w.calls.pylonUpdates, 0); assert.equal(x.w.calls.driveUploads, 0);
      const out = await x.w.publisher.publishCertified(args);
      assert.equal(out.status, 'awaiting_promotion');
      const patch = x.w.pylon.patches.at(-1);
      assert.equal(patch.publish, published, 'a live article stays live, a draft stays a draft');
      const video = /<video src="([^"]*)"/.exec(patch.bodyHtml)[1];
      assert.match(video, /^https:\/\/assets\.usepylon\.com\/new-1\.mp4/);
      assert.equal(patch.bodyHtml, TEXT_BODY.replace('Line s01.', 'Line s01 &amp; more.').replace('https://assets.usepylon.com/old.mp4', video), 'exactly the approved words and the new video');
      assert.equal(x.w.pylon.article.is_published, published);
      const undo = await x.w.publisher.undoCertified({ name: NAME, publishId, reservation });
      assert.equal(undo.ok, true, JSON.stringify(undo.steps));
      assert.equal(articleState(await x.w.pylon.getArticle('ART1')).body, TEXT_BODY, 'Undo restores the previous body byte for byte');
      assert.equal(x.w.pylon.article.is_published, published);
    } finally { reservation.release(); }
  }
});

test('live check + executor: the bound Pylon article is read through the injected client; a change after certification refuses', async (t) => {
  const reader = fakePylon();
  const x = await certifiedJob(t, { batch: { article: 'ART1' }, motionDeps: { articleState: (id) => reader.getArticle(id) } });
  const deps = { repo: x.b.root, drive: x.w.drive, readScript: () => null };
  assert.deepEqual((await previewBaseIsLive(x.job, deps)).reason, 'motion_article_state_unavailable');
  const live = await previewBaseIsLive(x.job, { ...deps, pylon: x.w.pylon });
  assert.equal(live.ok, true, JSON.stringify(live)); assert.deepEqual(live.article, { articleId: 'ART1', published: true, textChanges: 0 });
  x.w.pylon.article.approval_info = { status: 'needs_review' };
  assert.equal((await previewBaseIsLive(x.job, { ...deps, pylon: x.w.pylon })).reason, 'motion_article_changed');
  const refused = await executeJob(x.job, execDeps(x, fakeJobsService(x.job)));
  assert.deepEqual([refused.status, refused.reason], ['failed', 'motion_article_changed']);
  assert.equal(x.w.calls.driveUploads + x.w.calls.pylonUpdates, 0, 'nothing written');
  // The shared script now links another article: refused (motion_article_mismatch), nothing written.
  x.w.pylon.article.approval_info = null;
  x.w.lib.get(NAME).pylonArticleId = 'ART2';
  const other = await executeJob(x.job, execDeps(x, fakeJobsService(x.job)));
  assert.equal(other.status, 'failed');
  assert.equal(x.w.calls.driveUploads + x.w.calls.pylonUpdates, 0);
  assert.equal(typeof certifiedArticleBinding(article(ARTICLE_BODY), 'FILE1').patchSha256, 'string');
});
