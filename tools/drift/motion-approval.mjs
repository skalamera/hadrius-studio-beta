// M7 P8: approval bound to the exact certified candidate video AND its release (text, article patch, destinations).
//
//   bindMotionPayload(payload, automation, name)  weekly-submit: the auto_update job a Motion repair is posted as
//   verifyCertifiedMotion(automaticResult)          rehash + revalidate everything a Motion approval covers
//   motionPreviewBaseIsLive(payload, deps)          pre-post / pre-publish: built on exactly what is live now?
//   resolveMotionPreviewFile(job, {roots})          the strict MP4 resolver behind /drift/jobs/:id/preview (Motion only)
// Import-safe: no I/O at import time, no network except the injected Drive metadata read. Reached only for jobs whose
// details.execution.engine is 'motion', which only exist when KBS_DRIFT_MOTION=1 produced them.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { hold, MotionHold, SHA256, MOTION_WORKERS, validateMotionJob, validateMotionAutomaticResult, validateMotionRelease, validateMotionCertificate,
  canon } from './motion-contracts.mjs';
import { coverageText } from './motion-holds.mjs';
import { articleChangeText, articleBindingDiffers } from './motion-article.mjs';
import { structureSummary } from './motion-holds.mjs';

const check = (ok, code, detail) => { if (!ok) hold(code, detail); };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const md5 = (b) => crypto.createHash('md5').update(b).digest('hex');
const hashFile = (p) => sha(fs.readFileSync(p));
const regular = (p, what) => { let st; try { st = fs.lstatSync(p); } catch { hold('motion_result_invalid', `${what} is missing`); } check(st.isFile() && !st.isSymbolicLink() && fs.realpathSync(p) === p, 'motion_symlink_forbidden', what); return p; };

/**
 * Every byte an approval of a Motion repair covers, re-read and re-validated (never trusts ok:true): candidate MP4,
 * release.json bytes, certificate, automatic QA, candidate spec/script. Returns the parsed release and certificate.
 */
export function verifyCertifiedMotion(ar) {
  validateMotionAutomaticResult(ar, { checkFiles: true });
  const candidate = fs.readFileSync(regular(ar.candidate, 'candidate video'));
  check(sha(candidate) === ar.sha256, 'motion_result_invalid', 'the candidate video is not the certified file');
  const relBytes = fs.readFileSync(regular(ar.release, 'release.json'));
  check(sha(relBytes) === ar.releaseSha256, 'motion_release_invalid', 'release.json is not the approved release');
  let release;
  try { release = JSON.parse(relBytes.toString('utf8')); } catch { hold('motion_release_invalid', 'release.json is not JSON'); }
  validateMotionRelease(release);
  check(release.candidateSha256 === ar.sha256 && release.baselineSha256 === ar.baselineSha256 && release.profileSha256 === ar.profileSha256, 'motion_release_invalid', 'release does not bind this candidate/baseline/profile');
  const cert = validateMotionCertificate(JSON.parse(fs.readFileSync(regular(ar.verification, 'verification.json'), 'utf8')), { mode: release.narration.mode });   // P9: the release says which certificate
  check(cert.candidate_sha256 === ar.sha256 && cert.release_sha256 === ar.releaseSha256 && cert.baseline_sha256 === ar.baselineSha256 && cert.profile_sha256 === ar.profileSha256,
    'motion_result_invalid', 'the certificate does not bind this candidate/release');
  const qa = JSON.parse(fs.readFileSync(regular(ar.automaticQa, 'automatic-qa.json'), 'utf8'));
  check(qa.ok === true && qa.verificationSha256 === hashFile(ar.verification) && qa.releaseSha256 === ar.releaseSha256 && qa.candidateSha256 === ar.sha256,
    'motion_result_invalid', 'automatic QA does not bind this certificate');
  const spec = fs.readFileSync(regular(path.join(ar.projectDir, 'spec.json'), 'candidate spec'));
  check(sha(spec) === release.spec.sha256, 'motion_release_invalid', 'the candidate spec is not the released spec');
  check(hashFile(regular(path.join(ar.projectDir, 'script.json'), 'candidate script')) === release.proposedScriptSha256, 'motion_release_invalid', 'the candidate script is not the released script');
  return { release, releaseBytes: relBytes, cert, candidateMd5: md5(candidate), candidateBytes: candidate.length };
}

/** Turn a posted auto_update payload into the strict Motion job shape (plan 3.3) and bind its fingerprint to the release. */
export function bindMotionPayload(payload, automation, name) {
  const r = automation.result;
  const { release, cert } = verifyCertifiedMotion(r);
  const d = payload.details;
  d.execution = { schema: 1, engine: 'motion', scriptName: name, automaticResult: { ...r } };
  d.preview = { path: r.candidate, sha256: r.sha256, verification: r.verification, releaseSha256: r.releaseSha256 };
  const frames = cert.scope.frames, kept = cert.video.protectedCompared;
  d.untouched = { ...(d.untouched || {}), framesPreservedPct: Math.round((kept / frames) * 1000) / 10 };
  d.elevenLabsChars = release.narration.mode !== 'visual-only' ? (cert.audio.elevenLabsCharacters ?? 0) : 0;   // P9 narration / ext C structure repairs voice new lines
  // Ext C: the drawn / added / cut / moved slides, in plain English, on the Approve card and in Slack.
  const structure = release.narration.mode === 'structure' ? structureSummary(release) : null;
  d.motion = { releaseSha256: r.releaseSha256, policy: 'exact', workers: MOTION_WORKERS, ...(structure ? { structure, drawn: release.narration.structure.drawn } : {}),
    article: articleChangeText(release) + (structure && automation.articleNotes?.length ? ` ${automation.articleNotes.join(' ')}` : ''),
    coverage: automation.coverage?.text ?? coverageText(automation.coverage) ?? null, protectedFrames: kept, frames };
  // New certified bytes or a different release can never inherit an approval of an older one.
  payload.fingerprint = `fp1-${sha(canon({ base: payload.fingerprint, engine: 'motion', releaseSha256: r.releaseSha256, candidateSha256: r.sha256 })).slice(0, 40)}`;
  validateMotionJob(payload);
  return payload;
}

/**
 * Motion live check (dispatched by live-check.previewBaseIsLive for engine 'motion'; never a classic fallback): the
 * bound baseline is this Mac's active M6 baseline, its frozen MP4 is intact, drive-live agrees, and Drive holds exactly
 * that file at the base revision named in the release. -> {ok:true, driveMd5, baselineMd5} | {ok:false, reason, detail?}
 */
export async function motionPreviewBaseIsLive(payload, { repo, drive, readScript = () => null, pylon = null }) {
  try {
    validateMotionJob(payload);
    const name = payload.video_name, ar = payload.details.execution.automaticResult;
    const { release } = verifyCertifiedMotion(ar);
    check(payload.details.preview.releaseSha256 === ar.releaseSha256, 'motion_preview_unbound', 'preview release');
    const dir = path.join(repo, 'out', '_motion', name);
    const bBytes = fs.readFileSync(regular(path.join(dir, 'baseline.json'), 'baseline.json'));
    check(sha(bBytes) === ar.baselineSha256, 'motion_release_stale', 'the active Motion baseline is not the one this update was built on');
    const b = JSON.parse(bBytes.toString('utf8'));
    const mp4 = fs.readFileSync(regular(path.join(repo, b.mp4.file), 'published MP4'));
    check(sha(mp4) === b.mp4.sha256 && md5(mp4) === b.mp4.md5, 'motion_input_hash_mismatch', 'the frozen published MP4');
    const live = JSON.parse(fs.readFileSync(regular(path.join(dir, 'drive-live.json'), 'drive-live.json'), 'utf8'));
    check(live.jobId === b.publishId && live.driveMd5 === b.mp4.md5 && live.driveFileId === release.drive.fileId, 'motion_live_record_mismatch', 'drive-live.json');
    const local = readScript(name);
    if (local?.driveVideoId) check(local.driveVideoId === release.drive.fileId, 'motion_release_stale', 'the script names another Drive file');
    let f;
    try { f = await drive.getFile(release.drive.fileId); } catch (e) { return { ok: false, reason: 'drive_unreadable', detail: String(e?.message || e).slice(0, 200) }; }
    if (!f || f.id !== release.drive.fileId || f.trashed) return { ok: false, reason: 'drive_file_missing_or_trashed' };
    if (f.md5Checksum !== release.drive.baseMd5 || (f.headRevisionId && f.headRevisionId !== release.drive.baseRevisionId)) {
      return { ok: false, reason: 'live_video_differs_from_preview_base', detail: { drive: f.md5Checksum, baseline: release.drive.baseMd5, revision: f.headRevisionId ?? null } };
    }
    // The bound Pylon article (live or draft) must still be exactly the one certified, in the same state.
    let article = null;
    if (release.pylon) {
      check(String(b.pylon?.articleId ?? '') === String(release.pylon.articleId), 'motion_article_mismatch', 'the published video names another Pylon article');
      if (!pylon?.getArticle) return { ok: false, reason: 'motion_article_state_unavailable', detail: 'Pylon is not wired for the live check' };
      let a;
      try { a = await pylon.getArticle(release.pylon.articleId); } catch (e) { return { ok: false, reason: 'motion_article_state_unavailable', detail: String(e?.message || e).slice(0, 200) }; }
      if (!a) return { ok: false, reason: 'motion_article_state_unavailable', detail: 'the Pylon article is gone' };
      const differs = articleBindingDiffers(a, release);
      if (differs) return { ok: false, reason: differs.code, detail: differs.detail };
      article = { articleId: String(release.pylon.articleId), published: release.pylon.published, textChanges: (release.pylon.textChanges || []).length };
    }
    return { ok: true, driveMd5: f.md5Checksum, baselineMd5: release.drive.baseMd5, engine: 'motion', ...(article ? { article } : {}) };
  } catch (e) {
    if (e instanceof MotionHold) return { ok: false, reason: e.code, detail: e.detail };
    return { ok: false, reason: 'motion_live_check_failed', detail: String(e?.message || e).slice(0, 200) };
  }
}

/**
 * Strict MP4 resolver for a Motion job's preview (plan P8.4): MP4 only, a real regular file (no link anywhere), inside an
 * allowed retained root, MP4 container signature (a PNG or anything else renamed .mp4 is refused), bytes hashing to the
 * previewed SHA-256, and the bound release still the approved bytes. -> {file, size, sha256} | null.
 */
export function resolveMotionPreviewFile(job, { roots }) {
  try {
    validateMotionJob(job);
    const p = job.details.preview;
    if (typeof p.path !== 'string' || !/\.mp4$/i.test(p.path)) return null;
    const st = fs.lstatSync(p.path);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const real = fs.realpathSync(p.path);
    if (real !== p.path) return null;
    if (!roots.some((r) => { try { return real.startsWith(fs.realpathSync(r) + path.sep); } catch { return false; } })) return null;
    const bytes = fs.readFileSync(real);
    if (bytes.length < 12 || bytes.subarray(4, 8).toString('latin1') !== 'ftyp') return null;
    if (sha(bytes) !== p.sha256) return null;
    const ar = job.details.execution.automaticResult;
    if (!SHA256.test(p.releaseSha256 || '') || hashFile(regular(ar.release, 'release.json')) !== p.releaseSha256) return null;
    return { file: real, size: bytes.length, sha256: p.sha256 };
  } catch { return null; }
}

export const releaseSummary = (release) => canon({ name: release.name, candidate: release.candidateSha256, article: release.pylon ? 'video-src-only' : 'none' });
