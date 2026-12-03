// M7 P7: the Motion engine adapter of the weekly local repair automation (automation.mjs).
//
// Reached ONLY when motion-setting.motionDriftEnabled() (KBS_DRIFT_MOTION=1 and KBS_STUDIO_V2=1); otherwise automation.mjs
// never imports this module and classic weekly behaviour is unchanged. For each video it:
//   1. resolves the ACTUALLY published engine from the fresh shared library script (never a stale local script); a video
//      with no Motion evidence on this Mac and no shared record stays classic exactly as before;
//   2. preflights a Motion video's replay/structure against its own published baseline (holds, never no_change);
//   3. after the unchanged independent review/selection/preparation routed it to automatic_repair, turns the prepared,
//      reviewed selection into recapture changes (visual-only: narration-changing drift holds, P9 is deferred), renders
//      control -> candidate (renderMotionRepair: exact control first, 4 workers), certifies it independently with a real
//      release.json (P8), retains everything under .drift-cache/automation/results/<inputKey>/<name>/motion-<key>/ and
//      returns a row the submitter can post. Every retained byte is rehashed before a cached result is reused.
// It never touches the classic baseline registry, classic render/certifier, Drive, Pylon, the library or Slack.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { MotionHold, hold, canon, sha256, SHA256, MOTION_WORKERS, assertLanguage, validateMotionAutomaticResult, validateMotionCertificate,
  validateMotionRelease } from './motion-contracts.mjs';
import { resolvePublishedSnapshot, publishedEngine, motionCacheKey } from './motion-inputs.mjs';
import { preflightMotionReplay, motionCoverage, replayProjection } from './motion-detection.mjs';
import { validateMotionPatch, recordedGeometry } from './motion-patch.mjs';
import { motionHoldMessage, holdStatus, coverageText } from './motion-holds.mjs';
import { sharedFingerprint, libraryScriptFor } from '../motion-script.mjs';
import { rendererIdentity } from '../motion-publish.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const check = (ok, code, detail) => { if (!ok) hold(code, detail); };
const hashFile = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const writeJson = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 1) + '\n', { flag: 'wx' }); };
export const MOTION_AUTOMATION_VERSION = 'weekly-motion-repairs-v1';
/** The QA/renderer-orchestration sources a retained Motion result was certified by; any change forces a fresh render. */
export const MOTION_QA_FILES = Object.freeze(['motion-qa.mjs', 'motion-scope.mjs', 'motion-contracts.mjs', 'motion-render-repairs.mjs', 'motion-patch.mjs', 'motion-inputs.mjs', 'motion-automation.mjs']);
export const motionQaVersion = () => sha256(canon(MOTION_QA_FILES.map((f) => [f, hashFile(path.join(HERE, f))])));

/** A row for a held Motion video: plain English, never human_required, never no_change. */
export function holdRow(e, extra = {}) {
  const code = e instanceof MotionHold ? e.code : 'motion_result_invalid';
  const detail = e instanceof MotionHold ? e.detail : String(e?.message || e).slice(0, 300);
  return { status: holdStatus(code), reason: code, detail, message: motionHoldMessage(code, detail), engine: 'motion', ...extra };
}

function localMotionEvidence(repo, name) {
  if (fs.existsSync(path.join(repo, 'out', '_motion', name, 'baseline.json'))) return true;
  try { const s = readJson(path.join(repo, 'scripts', `${name}.script.json`)); return s?.engine === 'motion' || !!s?.motionPublish; } catch { return false; }
}

/** 'classic' | 'motion'; holds when Motion is claimed anywhere but cannot be resolved from a fresh shared script. */
export function motionEngineFor({ name, repo, shared }) {
  if (shared === null || shared === undefined) {
    if (!localMotionEvidence(repo, name)) return 'classic';
    hold('motion_library_unavailable', `no fresh shared script for ${name}`);
  }
  return publishedEngine({ shared, repo, name }).engine;
}

/**
 * The reviewed, prepared selection -> approved recapture changes for renderMotionRepair. Visual-only: a narration change
 * holds (P9 deferred); a moved highlight holds (no geometry-only proof producer yet). Joins by motionSceneId.
 */
export function motionChangesFromPrepared({ job, repair, snap, detection = null }) {
  check(repair && Array.isArray(repair.actions), 'motion_result_invalid', 'prepared repair has no actions');
  const narration = repair.actions.filter((a) => a.newNarration != null || a.narrationChange);
  check(!narration.length, 'motion_narration_repair_unsupported', `step(s) ${narration.map((a) => a.index + 1).join(', ')} need new narration`);
  const moved = repair.actions.filter((a) => a.action === 'replace_screenshot_and_move_highlight');
  check(!moved.length, 'motion_target_move_unsupported', `step(s) ${moved.map((a) => a.index + 1).join(', ')}`);
  const indices = [...new Set([...repair.actions.map((a) => a.index), ...(repair.extended || [])])].sort((a, b) => a - b);
  check(indices.length > 0, 'motion_noop', 'no slide selected');
  return indices.map((index) => {
    // The replayed (detection) script may be the shared library form (renumbered, drawn steps inert): join by slide id.
    const replayed = (detection || snap.script).steps.find((s) => s.index === index);
    check(replayed && typeof replayed.motionSceneId === 'string', 'motion_scene_mapping_invalid', `step ${index + 1} has no slide`);
    const step = snap.script.steps.find((s) => s.motionSceneId === replayed.motionSceneId);
    check(step, 'motion_scene_mapping_invalid', `slide ${replayed.motionSceneId} is not in the published script`);
    const row = snap.scenes.find((r) => r.sceneId === step.motionSceneId);
    check(row, 'motion_scene_mapping_invalid', `step ${index + 1} (slide ${step.motionSceneId})`);
    check(row.source === 'capture', 'motion_drawn_change_unproved', `slide ${row.sceneId} is drawn`);
    const today = job?.steps?.find((s) => s.index === index)?.evidence?.today;
    check(typeof today === 'string' && path.isAbsolute(today) && today.endsWith('.png') && fs.existsSync(today), 'motion_capture_missing', `slide ${row.sceneId}`);
    const g = recordedGeometry(step);
    return { sceneId: row.sceneId, raw: { path: today, sha256: hashFile(today) }, phase: 'pre',
      target: step.target ? { name: step.target.name ?? null, role: step.target.role ?? null } : null,
      bbox: step.target ? g.bbox : null, viewport: step.target ? g.viewport : null };
  });
}

/**
 * Pylon base state for the release: null for a video-only output or no linked article; otherwise the article's
 * exact body hash, state, and the hash of the tokenized replacement (ONE $CERTIFIED_VIDEO_URL hole at the video src).
 * `articleState(articleId)` -> {bodySha256, published, pendingReview, pendingDraft, patchSha256} is injected by the
 * bridge; without it a video+article Motion video holds (the scrubbed weekly child has no Pylon access).
 */
export async function articleBinding({ spec, shared, articleState = null }) {
  if (spec.output !== 'video+article' || !shared?.pylonArticleId) return null;
  if (!articleState) hold('motion_article_state_unavailable', `article ${shared.pylonArticleId}`);
  const a = await articleState(shared.pylonArticleId);
  check(a && SHA256.test(a.bodySha256 || '') && SHA256.test(a.patchSha256 || ''), 'motion_article_state_unavailable', 'article state incomplete');
  check(!a.pendingDraft && !a.pendingReview, 'motion_release_stale', 'the Pylon article has unpublished edits or a review');
  return { articleId: String(shared.pylonArticleId), baseBodySha256: a.bodySha256, published: !!a.published, pendingReview: false, patchSha256: a.patchSha256 };
}

/** Reuse a retained result only when every byte, the certificate, the release and the QA version still hold. */
export function loadMotionResult(file, { cacheKey, qaVersion }) {
  try {
    const saved = readJson(file);
    if (saved.schema !== 1 || saved.engine !== 'motion' || saved.cacheKey !== cacheKey || saved.qaVersion !== qaVersion || !Array.isArray(saved.files) || !saved.files.length) return null;
    for (const f of saved.files) if (!fs.existsSync(f.path) || fs.lstatSync(f.path).isSymbolicLink() || hashFile(f.path) !== f.sha256) return null;
    const r = validateMotionAutomaticResult(saved.result, { checkFiles: true });
    const cert = validateMotionCertificate(readJson(r.verification));
    const relBytes = fs.readFileSync(r.release);
    validateMotionRelease(JSON.parse(relBytes.toString('utf8')));
    const qa = readJson(r.automaticQa);
    if (hashFile(r.candidate) !== r.sha256 || cert.candidate_sha256 !== r.sha256 || sha256(relBytes) !== r.releaseSha256 || cert.release_sha256 !== r.releaseSha256
      || qa.ok !== true || qa.verificationSha256 !== hashFile(r.verification) || qa.releaseSha256 !== r.releaseSha256 || qa.candidateSha256 !== r.sha256) return null;
    return saved;
  } catch { return null; }
}

function retain({ out, cert, name, cacheKey, qaVersion, inputKey, snap }) {
  const release = path.join(out, 'certify', 'release.json'), verification = path.join(out, 'verification.json');
  const releaseSha256 = hashFile(release), candidate = path.join(out, 'candidate.mp4');
  const qa = { schema: 1, kind: 'motion-automatic-qa', engine: 'motion', ok: true, policy: 'exact', workers: MOTION_WORKERS, verificationSha256: hashFile(verification),
    candidateSha256: cert.candidate_sha256, releaseSha256, profileSha256: cert.profile_sha256, baselineSha256: cert.baseline_sha256, inputHash: cert.inputs.inputHash, qaVersion };
  const automaticQa = path.join(out, 'automatic-qa.json');
  writeJson(automaticQa, qa);
  const result = { engine: 'motion', candidate, verification, automaticQa, release, baselineDir: path.join(out, 'roots', 'control'),
    projectDir: path.join(out, 'roots', 'candidate', 'out', '_motion', name), sha256: cert.candidate_sha256, baselineSha256: snap.baselineSha256, releaseSha256, profileSha256: cert.profile_sha256 };
  validateMotionAutomaticResult(result, { checkFiles: true });
  const files = [candidate, verification, automaticQa, release, path.join(out, 'repair.json'), path.join(result.projectDir, 'spec.json'), path.join(result.projectDir, 'script.json'),
    ...cert.evidence.map((e) => path.join(out, e.path))].map((p) => ({ path: p, sha256: hashFile(p) }));
  const saved = { schema: 1, engine: 'motion', version: MOTION_AUTOMATION_VERSION, name, inputKey, cacheKey, qaVersion, files, result, qa };
  writeJson(path.join(out, 'result.json'), saved);
  return saved;
}

/**
 * deps: {render(args, renderDeps), certify(args, renderDeps), renderDeps, articleState?}. Tests inject the synthetic
 * renderer/decoder; production uses motion-render-repairs/motion-qa defaults (local Chromium/ffmpeg/Python only).
 */
export function createMotionAdapter({ repo, stateRoot, inputKey, selection, sharedScript = () => null, deps = {}, log = () => {} }) {
  const render = deps.render || (async (a, d) => (await import('./motion-render-repairs.mjs')).renderMotionRepair(a, d));
  const certify = deps.certify || (async (a, d) => (await import('./motion-qa.mjs')).certifyMotionResult(a, d));
  let renderDeps = deps.renderDeps || null;
  const depsFor = async () => (renderDeps ||= (await import('./motion-render-repairs.mjs')).defaultDeps(repo));
  const qaVersion = deps.qaVersion || motionQaVersion();
  const counts = { renders: 0, certifications: 0, reused: 0 };

  /** Before routing: engine + replay/structure preflight. -> {engine:'classic'} | {engine:'motion', ...} | {hold: row} */
  async function preflight({ name, script }) {
    let shared;
    try { shared = await sharedScript(name); } catch { shared = undefined; }
    try {
      if (motionEngineFor({ name, repo, shared }) !== 'motion') return { engine: 'classic' };
      const snap = await resolvePublishedSnapshot({ repo, name });
      assertLanguage(snap.spec.language, 'spec.language');
      check(shared.motionPublish?.publishId === snap.baseline.publishId, 'motion_baseline_stale', 'shared publication != local baseline');
      check(sharedFingerprint(shared) === snap.baseline.script?.fingerprint, 'motion_script_fingerprint_drift', 'shared script changed since publication');
      // What weekly replays is the local mirror: either the project form or (after an M6 publish) the shared-library
      // form of the SAME published script. Anything else is a structural mismatch (held).
      const detection = script || { steps: [] };
      const lib = libraryScriptFor(snap.spec, snap.script);
      const libraryForm = lib.ok && canon(lib.script.steps.map(replayProjection)) === canon(detection.steps.map(replayProjection));
      const plan = preflightMotionReplay({ baselineSpec: snap.spec, baselineScript: snap.script, script: libraryForm ? snap.script : detection });
      return { engine: 'motion', shared, snap, plan, detection };
    } catch (e) {
      if (!(e instanceof MotionHold)) throw e;
      return { hold: holdRow(e) };
    }
  }

  async function repair({ name, ctx, job, video, preparationDir, reviewRows }) {
    const coverage = motionCoverage({ steps: job?.steps || [] });
    const base = { engine: 'motion', coverage: { ...coverage, text: coverageText(coverage) } };
    try {
      const { snap, shared } = ctx;
      const changes = motionChangesFromPrepared({ job, repair: video?.repair, snap, detection: ctx.detection });
      validateMotionPatch({ baselineSpec: snap.spec, baselineScript: snap.script, scenes: snap.scenes, changes });     // before any render
      const pylon = await articleBinding({ spec: snap.spec, shared, articleState: deps.articleState || null });
      check(typeof snap.baseline.drive?.revisionId === 'string' && snap.baseline.drive.revisionId, 'motion_baseline_invalid', 'baseline.drive.revisionId');
      const preparationJob = path.join(preparationDir, name, 'job.json');
      const release = { selectionInputHash: selection.inputHash, preparationHash: fs.existsSync(preparationJob) ? hashFile(preparationJob) : sha256(canon(video)),
        sharedFingerprint: sharedFingerprint(shared), localScriptSha256: sha256(snap.scriptBytes),
        drive: { fileId: snap.baseline.drive.fileId, baseRevisionId: snap.baseline.drive.revisionId, baseMd5: snap.baseline.mp4.md5 }, pylon };
      let current = null; try { current = rendererIdentity(repo); } catch { current = null; }
      const cacheKey = motionCacheKey({ baselineSha256: snap.baselineSha256, inputHash: sha256(canon(snap.assets.map((a) => [a.path, a.sha256]))),
        selectionHash: selection.inputHash, preparationHash: release.preparationHash, reviewHash: sha256(canon(reviewRows || [])),
        repairPlanKey: sha256(canon({ changes: changes.map((c) => [c.sceneId, c.raw.sha256]), release })),
        profileSha256: sha256(canon({ workers: MOTION_WORKERS, policy: 'exact', published: snap.baseline.renderer.sha256, current })), qaSourceSha256: qaVersion });
      const index = path.join(stateRoot, 'result-index', inputKey, `${name}.motion.json`);
      const prior = fs.existsSync(index) ? loadMotionResult(readJson(index).path, { cacheKey, qaVersion }) : null;
      if (prior) { counts.reused++; return { ...base, status: 'automatically_repaired', result: prior.result, qa: prior.qa, reused: true, releaseSha256: prior.result.releaseSha256 }; }
      let out = path.join(stateRoot, 'results', inputKey, name, `motion-${cacheKey.slice(0, 16)}`), n = 1;
      while (fs.existsSync(out)) out = path.join(stateRoot, 'results', inputKey, name, `motion-${cacheKey.slice(0, 16)}-retry-${n++}`);
      counts.renders++;
      const r = await render({ repo, name, changes, out, workers: MOTION_WORKERS }, await depsFor());
      if (r.status !== 'rendered') hold(r.holdCode || 'motion_probe_render_failed', r.holdDetail || null);
      counts.certifications++;
      const cert = await certify({ repo, name, out, release }, await depsFor());
      const saved = retain({ out, cert, name, cacheKey, qaVersion, inputKey, snap });
      writeJsonReplace(index, { path: path.join(out, 'result.json') });
      log(`[auto-repair] ${name}: Motion repair certified (${cert.video.protectedCompared} protected frames identical, release ${saved.result.releaseSha256.slice(0, 12)})`);
      return { ...base, status: 'automatically_repaired', result: saved.result, qa: saved.qa, reused: false, releaseSha256: saved.result.releaseSha256 };
    } catch (e) {
      if (!(e instanceof MotionHold)) return { ...base, ...holdRow(new MotionHold('motion_result_invalid', String(e?.message || e).slice(0, 300))) };
      return { ...base, ...holdRow(e) };
    }
  }
  return { preflight, repair, counts };
}
function writeJsonReplace(p, v) { fs.mkdirSync(path.dirname(p), { recursive: true }); const t = `${p}.tmp`; fs.writeFileSync(t, JSON.stringify(v, null, 1) + '\n'); fs.renameSync(t, p); }

export { MotionHold };
