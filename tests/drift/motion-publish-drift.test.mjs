// M7 P8/P10/P11: a Motion repair produced by the real automation flows through the real submitter (prepareSubmissions ->
// strict Motion job), a service JSON round trip, the Motion live check, the strict preview resolver, the executor's engine
// branch, M6's journaled certified publisher (fake Drive/Pylon/library/bundle; real M1 studio + M3 review), the one final
// promotion point, and Undo. Synthetic bytes only; no render, model, network, Slack or service.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { join } from 'node:path';
import { blocksToText } from '../../tools/drift/weekly-submit.mjs';
import { previewBaseIsLive } from '../../tools/drift/live-check.mjs';
import { executeJob, rollbackJob, localJobState } from '../../tools/drift/executor.mjs';
import { validateMotionJob } from '../../tools/drift/motion-contracts.mjs';
import { resolveMotionPreviewFile } from '../../tools/drift/motion-approval.mjs';
import { buildDriftMessage } from '../../tools/drift/slack.mjs';
import { readMotionBaseline, readMotionLive } from '../../tools/motion-publish.mjs';
import { resolvePublishedSnapshot } from '../../tools/drift/motion-inputs.mjs';
import { runBatch, nextRun, read, sha, md5, certifiedJob, fakeJobsService, execDeps } from './motion-world.mjs';
import { NAME } from './motion-fixture.mjs';

test('submit: the Motion row becomes a strict auto_update bound to the certified video AND release; Slack text shows the release and partial coverage', async (t) => {
  const x = await certifiedJob(t);
  assert.equal(x.row.decision, 'post', JSON.stringify({ reason: x.row.reason, automation: x.row.automation }));
  assert.equal(x.row.kind, 'auto_update');
  validateMotionJob(x.job, { checkFiles: true });
  const ar = x.job.details.execution.automaticResult;
  assert.equal(x.job.details.preview.releaseSha256, ar.releaseSha256);
  assert.equal(sha(fs.readFileSync(ar.release)), ar.releaseSha256);
  const text = blocksToText(buildDriftMessage({ id: 'DRY', ...x.job }));
  assert.match(text, new RegExp(`Motion release\\* \`${ar.releaseSha256.slice(0, 12)}`));
  assert.match(text, /No Pylon article text changes/);
  assert.match(text, /1 drawn, not checked \(partial coverage\)/);
  // A classic job's message has no Motion section (unchanged builder output for classic).
  const classic = x.rows.find((r) => r.name === 'Classic-video');
  assert.doesNotMatch(blocksToText(buildDriftMessage({ id: 'DRY', ...classic.payload })), /Motion release/);
  assert.equal(classic.payload.details.execution?.engine, undefined);
});

test('live check + preview resolver: built on exactly the live video; MP4 only, bound to the release, no disguised PNG or link', async (t) => {
  const x = await certifiedJob(t);
  const live = await previewBaseIsLive(x.job, { repo: x.b.root, drive: x.w.drive, readScript: () => null });
  assert.deepEqual([live.ok, live.engine], [true, 'motion'], JSON.stringify(live));
  const roots = [join(x.b.root, '.drift-cache')];
  // The fixture "MP4" is synthetic JSON: the resolver demands a real MP4 container signature.
  assert.equal(resolveMotionPreviewFile(x.job, { roots }), null);
  const ar = x.job.details.execution.automaticResult;
  const real = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(12)]);
  fs.writeFileSync(ar.candidate, real);
  const j2 = structuredClone(x.job); j2.details.preview.sha256 = j2.details.execution.automaticResult.sha256 = sha(real);
  assert.equal(resolveMotionPreviewFile(j2, { roots }).file, ar.candidate);
  assert.equal(resolveMotionPreviewFile(j2, { roots: [join(x.b.root, 'elsewhere')] }), null, 'outside the retained roots');
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
  fs.writeFileSync(ar.candidate, png);
  const j3 = structuredClone(j2); j3.details.preview.sha256 = j3.details.execution.automaticResult.sha256 = sha(png);
  assert.equal(resolveMotionPreviewFile(j3, { roots }), null, 'a PNG renamed .mp4 is refused');
  fs.writeFileSync(ar.candidate, real); fs.appendFileSync(ar.release, ' ');
  assert.equal(resolveMotionPreviewFile(j2, { roots }), null, 'a changed release unbinds the preview');
  // Drive moved on since certification: the update is not offered.
  const x2 = await certifiedJob(t);
  x2.w.put(x2.w.baseline.drive.fileId, 'someone replaced it');
  const stale = await previewBaseIsLive(x2.job, { repo: x2.b.root, drive: x2.w.drive, readScript: () => null });
  assert.equal(stale.ok, false); assert.equal(stale.reason, 'live_video_differs_from_preview_base');
});

test('execute: the approved Motion job publishes exactly the certified bytes through M6, promotes the baseline once, and Undo restores everything', async (t) => {
  const x = await certifiedJob(t), svc = fakeJobsService(x.job);
  const ar = x.job.details.execution.automaticResult;
  const before = { baseline: fs.readFileSync(join(x.b.fx.projectDir, 'baseline.json')), live: fs.readFileSync(join(x.b.fx.projectDir, 'drive-live.json')), spec: fs.readFileSync(join(x.b.fx.projectDir, 'spec.json')),
    lib: structuredClone(x.w.lib.get(NAME)), driveMd5: (await x.w.drive.getFile(x.w.baseline.drive.fileId)).md5Checksum };
  const res = await executeJob(x.job, execDeps(x, svc));
  assert.equal(res.status, 'published', JSON.stringify({ res, notes: svc.notes }));
  assert.equal(res.engine, 'motion'); assert.equal(res.promotion.status, 'promoted', JSON.stringify(res.promotion));
  const candMd5 = md5(fs.readFileSync(ar.candidate));
  const onDrive = await x.w.drive.getFile(x.w.baseline.drive.fileId);
  assert.equal(onDrive.md5Checksum, candMd5, 'Drive holds exactly the approved bytes (same file id)');
  assert.equal(x.w.files.get(x.w.baseline.drive.fileId).revisions[0].keepForever, true, 'previous revision kept forever');
  assert.equal(x.w.calls.driveUploads, 1);
  const b = readMotionBaseline(x.b.root, NAME);
  assert.equal(b.mp4.sha256, ar.sha256); assert.equal(readMotionLive(x.b.root, NAME).driveMd5, candMd5);
  assert.equal(x.w.lib.get(NAME).motionPublish.publishId, b.publishId);
  // The promoted state is the next drift baseline: the published snapshot resolves and verifies.
  const snap = await resolvePublishedSnapshot({ repo: x.b.root, name: NAME });
  assert.equal(snap.baseline.publishId, b.publishId); assert.equal(snap.baseline.mp4.sha256, ar.sha256);
  const candSpec = read(join(ar.projectDir, 'spec.json'));
  assert.equal(snap.spec.scenes.find((s) => s.id === 's01').image, candSpec.scenes.find((s) => s.id === 's01').image, 'the promoted spec carries the repaired slide');
  assert.ok(snap.assets.some((a) => a.path === candSpec.scenes.find((s) => s.id === 's01').image), 'its fitted image is pinned in the new baseline');
  assert.ok(svc.progress.some((p) => p.status === 'published'));
  assert.ok(svc.notes.some((n) => /now the Motion baseline/.test(n)));
  // Undo restores the previous baseline, Drive revision, shared script and project exactly.
  const st = localJobState(x.job.id, join(x.b.root, '.drift-cache', 'exec'));
  assert.equal(st.canRollback, true);
  const undo = await rollbackJob(x.job.id, execDeps(x, svc));
  assert.equal(undo.ok, true, JSON.stringify(undo.steps));
  assert.ok(fs.readFileSync(join(x.b.fx.projectDir, 'baseline.json')).equals(before.baseline), 'baseline.json bytes restored');
  assert.ok(fs.readFileSync(join(x.b.fx.projectDir, 'drive-live.json')).equals(before.live), 'drive-live.json bytes restored');
  assert.equal((await x.w.drive.getFile(x.w.baseline.drive.fileId)).md5Checksum, before.driveMd5, 'Drive back to the previous video, same id');
  assert.deepEqual(x.w.lib.get(NAME), before.lib, 'shared script restored');
  assert.equal(JSON.parse(fs.readFileSync(join(x.b.fx.projectDir, 'spec.json'), 'utf8')).scenes.find((s) => s.id === 's01').image, JSON.parse(before.spec).scenes.find((s) => s.id === 's01').image, 'project spec back');
  assert.equal(localJobState(x.job.id, join(x.b.root, '.drift-cache', 'exec')).canRollback, false);
});

test('refusals before any outside write: Drive moved, release tampered, candidate replaced, project edited, flag off', async (t) => {
  const cases = [
    ['motion_release_stale', (x) => x.w.put(x.w.baseline.drive.fileId, 'replaced since certification')],
    ['motion_release_invalid', (x) => fs.appendFileSync(x.job.details.execution.automaticResult.release, '\n')],
    ['motion_result_invalid', (x) => fs.appendFileSync(x.job.details.execution.automaticResult.candidate, 'x')],
    ['motion_project_edited', (x) => fs.appendFileSync(join(x.b.fx.projectDir, 'spec.json'), '\n')],
    ['motion_drift_disabled', (x, d) => { delete d.motion; }],
  ];
  for (const [code, mutate] of cases) {
    const x = await certifiedJob(t), svc = fakeJobsService(x.job), deps = execDeps(x, svc);
    const drive0 = x.w.calls.driveUploads, puts0 = x.w.calls.libraryPuts;
    mutate(x, deps);
    const uploadsAfterMutation = x.w.calls.driveUploads;
    const res = await executeJob(x.job, deps);
    assert.equal(res.status, 'failed', code); assert.equal(res.reason, code, JSON.stringify(res));
    assert.equal(x.w.calls.driveUploads, uploadsAfterMutation, `${code}: nothing uploaded`); assert.equal(x.w.calls.libraryPuts, puts0);
    assert.equal(drive0, 0);
    assert.ok(svc.notes.some((n) => /not published/.test(n)));
    assert.ok(!fs.existsSync(join(x.b.fx.projectDir, 'publish')) || !fs.readdirSync(join(x.b.fx.projectDir, 'publish')).some((d) => fs.existsSync(join(x.b.fx.projectDir, 'publish', d, 'journal.json')) && read(join(x.b.fx.projectDir, 'publish', d, 'journal.json')).drive), `${code}: no M6 Drive stage`);
  }
});

test('published but promotion failed: stays published, the prior baseline stays active, and the next repair of the video holds', async (t) => {
  const x = await certifiedJob(t), svc = fakeJobsService(x.job);
  const old = readMotionBaseline(x.b.root, NAME).publishId;
  const motion = { ...x.w.motion, publisher: { ...x.w.publisher, promoteCertified: async () => { throw new Error('install failed (injected)'); } } };
  const res = await executeJob(x.job, execDeps(x, svc, { motion }));
  assert.equal(res.status, 'published'); assert.equal(res.promotion.status, 'failed');
  assert.equal(readMotionBaseline(x.b.root, NAME).publishId, old, 'prior baseline still active');
  assert.ok(svc.notes.some((n) => /could not be made the new drift baseline/.test(n)));
  // Next weekly run: the shared library names the new publication, this Mac's baseline the old one -> hold, not classic.
  const again = await runBatch(nextRun(x.b), { deps: { sharedScript: async () => structuredClone(x.w.lib.get(NAME)) } });
  const row = again.rows.find((r) => r.name === NAME);
  assert.deepEqual([row.status, row.reason], ['setup_required', 'motion_baseline_stale']);
  assert.equal(again.humanQueue.length, 0);
});

test('article videos: the release binds the exact article patch (one video src); without the article state it holds; an edited article refuses', async (t) => {
  const { fakePylon, ARTICLE_BODY } = await import('./publish-fakes.mjs');
  const { certifiedArticleBinding } = await import('../../tools/motion-publish.mjs');
  const { motionBatch } = await import('./motion-world.mjs');
  const held = motionBatch(t, { article: 'ART1' });
  const r = await runBatch(held);
  assert.equal(r.rows.find((x) => x.name === NAME).reason, 'motion_article_state_unavailable');
  const reader = fakePylon();
  const articleState = async (id) => certifiedArticleBinding(await reader.getArticle(id), 'drive-file-0123456789');
  const x = await certifiedJob(t, { batch: { article: 'ART1' }, motionDeps: { articleState } });
  const release = read(x.job.details.execution.automaticResult.release);
  assert.equal(release.output, 'video+article'); assert.equal(release.pylon.articleId, 'ART1');
  assert.equal(release.pylon.baseBodySha256, sha(ARTICLE_BODY));
  assert.match(blocksToText((await import('../../tools/drift/slack.mjs')).buildDriftMessage({ id: 'DRY', ...x.job })), /no article text changes/);
  // Someone edits the article text after certification: refused before any write.
  const svc = fakeJobsService(x.job);
  x.w.pylon.article.current_published_content_html = x.w.pylon.article.current_draft_content_html = ARTICLE_BODY.replace('Intro', 'Edited intro');
  const refused = await executeJob(x.job, execDeps(x, svc));
  assert.deepEqual([refused.status, refused.reason], ['failed', 'motion_release_stale']);
  assert.equal(x.w.calls.driveUploads, 0); assert.equal(x.w.calls.pylonUpdates, 0);
  // Unedited: published, and only the video src of the article changed.
  const y = await certifiedJob(t, { batch: { article: 'ART1' }, motionDeps: { articleState } });
  const ok = await executeJob(y.job, execDeps(y, fakeJobsService(y.job)));
  assert.equal(ok.status, 'published', JSON.stringify(ok));
  const after = y.w.pylon.patches.at(-1).bodyHtml;
  assert.notEqual(after, ARTICLE_BODY);
  const strip = (h) => h.replace(/<video[^>]*src="[^"]*"/, '<video src=""');
  assert.equal(strip(after), strip(ARTICLE_BODY), 'no article text changes');
});
