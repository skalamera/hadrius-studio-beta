// M7 P10/P11: execute a preview-bound, APPROVED Motion drift job through M6's journaled publisher, then promote the
// verified publication to the next drift baseline (one final promotion point), and Undo it.
//
// Called only from executor.mjs's engine branch (before classic resolveInputs) for jobs whose
// details.execution.engine === 'motion', with deps.motion wired by the bridge only when KBS_DRIFT_MOTION=1. The caller
// holds the drift executor lease; this module separately takes the M1 per-project reservation and passes ONLY that
// reservation to M6 (publishCertified / promoteCertified / undoCertified). It never renders, revoices or calls a model:
// the approved bytes are re-verified and published as they are, or nothing is published.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { hold, MotionHold, canon, validateMotionJob } from './motion-contracts.mjs';
import { verifyCertifiedMotion } from './motion-approval.mjs';
import { motionHoldSentence } from './motion-holds.mjs';
import { sharedFingerprint } from '../motion-script.mjs';
import { readMotionBaseline, readMotionLive } from '../motion-publish.mjs';
import { articleBindingDiffers } from './motion-article.mjs';
import { specVersion } from '../motion-spec.mjs';

const check = (ok, code, detail) => { if (!ok) hold(code, detail); };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const SKIP = /^(preview\.html|_build|.*\.mp4|manifest\.json)$/;

/** Is the world still exactly what the release was certified on? Refuses (motion_release_stale) on any difference. */
export async function assertReleaseCurrent({ name, release, repo, readShared, drive, pylon }) {
  const bFile = path.join(repo, 'out', '_motion', name, 'baseline.json');
  check(fs.existsSync(bFile) && sha(fs.readFileSync(bFile)) === release.baselineSha256, 'motion_release_stale', 'the active Motion baseline changed since certification');
  const baseline = readMotionBaseline(repo, name), live = readMotionLive(repo, name);
  check(live?.jobId === baseline.publishId && live.driveMd5 === release.drive.baseMd5, 'motion_release_stale', 'drive-live.json');
  const specFile = path.join(repo, 'out', '_motion', name, 'spec.json');
  check(fs.existsSync(specFile) && sha(fs.readFileSync(specFile)) === baseline.spec.sha256, 'motion_project_edited', 'the project spec differs from the published spec');
  const shared = await readShared(name);
  check(shared && sharedFingerprint(shared) === release.sharedFingerprint && shared.motionPublish?.publishId === baseline.publishId, 'motion_release_stale', 'the shared script changed');
  const f = await drive.getFile(release.drive.fileId);
  check(f && !f.trashed && f.md5Checksum === release.drive.baseMd5 && (!f.headRevisionId || f.headRevisionId === release.drive.baseRevisionId), 'motion_release_stale', 'the video on Drive changed');
  if (release.pylon) {
    // The certified article (baseline.pylon.articleId, linked by the shared script), unchanged body and live/draft state.
    check(String(baseline.pylon?.articleId ?? '') === String(release.pylon.articleId) && String(shared.pylonArticleId ?? '') === String(release.pylon.articleId),
      'motion_article_mismatch', 'the video is linked to another Pylon article now');
    check(pylon?.getArticle, 'motion_article_state_unavailable', 'Pylon is not wired for the executor');
    let a;
    try { a = await pylon.getArticle(release.pylon.articleId); } catch (e) { hold('motion_article_state_unavailable', String(e?.message || e).slice(0, 200)); }
    check(a, 'motion_article_state_unavailable', 'the Pylon article is gone');
    const differs = articleBindingDiffers(a, release);
    if (differs) hold(differs.code, differs.detail);
  }
  return { baseline, shared };
}

/** Copy the certified candidate project into out/_motion/<name>/publish/<publishId>/candidate/ (new files only). */
export function stageCertifiedCandidate({ repo, name, publishId, ar, release }) {
  const cdir = path.join(repo, 'out', '_motion', name, 'publish', publishId, 'candidate');
  const manifestFile = path.join(cdir, 'manifest.json');
  if (fs.existsSync(manifestFile)) {
    const m = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    check(m.publishId === publishId && m.releaseSha256 === ar.releaseSha256 && sha(fs.readFileSync(path.join(cdir, `${name}.motion.mp4`))) === ar.sha256, 'motion_release_invalid', 'a different candidate is staged for this publish');
    return cdir;
  }
  check(!fs.existsSync(cdir), 'motion_output_exists', cdir);
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(ar.projectDir, rel), { withFileTypes: true })) {
      if (SKIP.test(e.name) && !rel) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      check(!e.isSymbolicLink(), 'motion_symlink_forbidden', r);
      if (e.isDirectory()) walk(r);
      else { fs.mkdirSync(path.dirname(path.join(cdir, r)), { recursive: true }); fs.copyFileSync(path.join(ar.projectDir, r), path.join(cdir, r), fs.constants.COPYFILE_EXCL); }
    }
  };
  walk('');
  fs.copyFileSync(ar.candidate, path.join(cdir, `${name}.motion.mp4`), fs.constants.COPYFILE_EXCL);
  const specText = fs.readFileSync(path.join(cdir, 'spec.json'), 'utf8');
  check(sha(specText) === release.spec.sha256 && sha(fs.readFileSync(path.join(cdir, 'script.json'))) === release.proposedScriptSha256, 'motion_release_invalid', 'staged spec/script');
  if (!fs.existsSync(path.join(cdir, 'render.json'))) fs.writeFileSync(path.join(cdir, 'render.json'), JSON.stringify({ specVersion: specVersion(specText), duration: null, by: 'drift' }));
  fs.writeFileSync(manifestFile, JSON.stringify({ publishId, releaseSha256: ar.releaseSha256, files: { 'spec.json': sha(specText), 'script.json': sha(fs.readFileSync(path.join(cdir, 'script.json'))) } }));
  return cdir;
}

const m6Journal = (repo, name, publishId) => { try { return JSON.parse(fs.readFileSync(path.join(repo, 'out', '_motion', name, 'publish', publishId, 'journal.json'), 'utf8')); } catch { return null; } };

/**
 * deps.motion: {repo, publisher, studio, readShared(name), drive, pylon?, projectState(name)->{revision,version}, uuid?, log?}
 * journal: the executor attempt journal (tools/drift/publish.mjs openJournal). -> {links, publishId, promotion}
 */
export async function executeCertifiedMotion({ job, journal, deps }) {
  const m = deps.motion;
  check(m && m.publisher && m.studio, 'motion_drift_disabled', 'Motion drift execution is not wired on this Mac');
  validateMotionJob(job, { checkFiles: true });
  const name = job.video_name, ar = job.details.execution.automaticResult, repo = m.repo;
  check(job.details.preview.sha256 === ar.sha256 && job.details.preview.releaseSha256 === ar.releaseSha256, 'motion_preview_unbound', 'preview/release');
  journal.set('engine', 'motion');
  const { release, candidateMd5 } = verifyCertifiedMotion(ar);                  // rehash every approved byte; never re-render
  journal.merge('motion', { name, releaseSha256: ar.releaseSha256, candidateSha256: ar.sha256, baselineSha256: ar.baselineSha256 });
  const publishId = journal.get('motion').publishId || journal.merge('motion', { publishId: (m.uuid || crypto.randomUUID)() }).publishId;
  const prior = m6Journal(repo, name, publishId)?.finished?.status || null;
  const reservation = m.studio.reserve(name, 'drift-publish');
  try {
    let published = journal.get('motion').published || null;
    if (!published && prior !== 'awaiting_promotion' && prior !== 'published' && prior !== 'published-but-unpromoted') {
      await assertReleaseCurrent({ name, release, repo, readShared: m.readShared, drive: m.drive, pylon: m.pylon });
      const inputsRoot = path.resolve(ar.projectDir, '..', '..', '..');
      stageCertifiedCandidate({ repo, name, publishId, ar, release });
      const state = m.projectState(name);
      const out = await m.publisher.publishCertified({ name, jobId: job.id, publishId, reservation, release: { sha256: ar.releaseSha256 }, inputsRoot,
        control: { sha256: ar.sha256, specVersion: release.spec.version },
        expected: { revision: state.revision, version: state.version, driveMd5: release.drive.baseMd5, driveRevisionId: release.drive.baseRevisionId,
          sharedFingerprint: release.sharedFingerprint, article: release.pylon, assets: release.assets } });
      check(out.status === 'awaiting_promotion' && out.driveReadback.md5 === candidateMd5 && out.driveReadback.fileId === release.drive.fileId, 'motion_publish_failed', 'Drive readback is not the certified video');
      const mj = m6Journal(repo, name, publishId);
      check(canon(mj?.certified?.assets?.map((a) => [a.path, a.sha256])) === canon(release.assets.map((a) => [a.path, a.sha256])), 'motion_publish_failed', 'published files are not the released files');
      published = journal.merge('motion', { published: { at: new Date().toISOString(), links: out.links, artifactId: out.artifactId, driveReadback: out.driveReadback, libraryReadback: out.libraryReadback, bundleReadback: out.bundleReadback } }).published;
    } else if (!published) {
      const mj = m6Journal(repo, name, publishId);
      published = journal.merge('motion', { published: { at: mj?.finished?.at || null, links: { drive: mj?.drive?.url || null, pylon: mj?.pylon?.url || null }, artifactId: mj?.artifactId, recovered: true } }).published;
    }
    // P11: one final promotion point, after the readbacks. A failure leaves the publication published and the prior
    // baseline active; the next repair of this video is then held (motion_baseline_stale) until it is resolved.
    let promotion = journal.get('promotion');
    if (promotion?.status !== 'promoted') {
      try {
        const done = m6Journal(repo, name, publishId)?.finished?.status === 'published' ? { status: 'promoted', recovered: true }
          : await m.publisher.promoteCertified({ name, publishId, artifactId: published.artifactId, reservation, expected: { sha256: ar.sha256, driveMd5: candidateMd5 } });
        const b = readMotionBaseline(repo, name), live = readMotionLive(repo, name);
        check(b?.publishId === publishId && b.mp4?.sha256 === ar.sha256 && b.mp4.md5 === candidateMd5 && live?.jobId === publishId && live.driveMd5 === candidateMd5, 'motion_promotion_failed', 'the new baseline did not read back');
        const f = await m.drive.getFile(release.drive.fileId);
        check(f && f.md5Checksum === candidateMd5, 'motion_promotion_failed', 'Drive does not hold the promoted video');
        promotion = journal.set('promotion', { status: 'promoted', engine: 'motion', publishId, baselineSha256: sha(fs.readFileSync(path.join(repo, 'out', '_motion', name, 'baseline.json'))), at: new Date().toISOString(), ...(done.recovered ? { recovered: true } : {}) });
      } catch (e) {
        promotion = journal.set('promotion', { status: 'failed', engine: 'motion', reason: e?.code || 'motion_promotion_failed', detail: String(e?.message || e).slice(0, 500), at: new Date().toISOString() });
      }
    }
    return { links: published.links || {}, publishId, promotion };
  } finally { reservation.release(); }
}

/** Undo of a published Motion drift job (executor rollback dispatch by journal engine, never by caller payload). */
export async function rollbackCertifiedMotion({ journal, deps, reason }) {
  const m = deps.motion;
  check(m && m.publisher && m.studio, 'motion_drift_disabled', 'Motion drift execution is not wired on this Mac');
  const { name, publishId } = journal.get('motion') || {};
  check(name && publishId, 'motion_result_invalid', 'this job has no Motion publication record');
  const reservation = m.studio.reserve(name, 'drift-undo');
  try {
    const r = await m.publisher.undoCertified({ name, publishId, reservation });
    journal.set('rollback', { ok: !!r.ok, reason, at: new Date().toISOString(), steps: r.steps, engine: 'motion' });
    return { ok: !!r.ok, steps: r.steps };
  } finally { reservation.release(); }
}

export const motionFailureText = (e) => `${e instanceof MotionHold ? motionHoldSentence(e.code, e.detail) : String(e?.message || e).slice(0, 400)} Nothing was published.`;
