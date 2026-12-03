// M7 P7: the Motion engine adapter of the weekly local repair automation (automation.mjs).
//
// Reached ONLY when motion-setting.motionDriftEnabled() (KBS_DRIFT_MOTION=1 and KBS_STUDIO_V2=1); otherwise automation.mjs
// never imports this module and classic weekly behaviour is unchanged. For each video it:
//   1. resolves the ACTUALLY published engine from the fresh shared library script (never a stale local script); a video
//      with no Motion evidence on this Mac and no shared record stays classic exactly as before;
//   2. preflights a Motion video's replay/structure against its own published baseline (holds, never no_change);
//   3. after the unchanged independent review/selection/preparation routed it to automatic_repair, turns the prepared,
//      reviewed selection into recapture changes (plus, P9, any independently approved same-intent narration rewrite:
//      motion-narration.mjs voices only those lines in the video's own voice, retimes and certifies scene-aligned), renders
//      control -> candidate (renderMotionRepair: exact control first, 4 workers), certifies it independently with a real
//      release.json (P8), retains everything under .drift-cache/automation/results/<inputKey>/<name>/motion-<key>/ and
//      returns a row the submitter can post. Every retained byte is rehashed before a cached result is reused.
// It never touches the classic baseline registry, classic render/certifier, Drive, Pylon, the library or Slack.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { MotionHold, hold, canon, sha256, SHA256, MOTION_WORKERS, assertLanguage, validateMotionAutomaticResult, validateMotionCertificate,
  validateMotionRelease, validateNarrationTextReplacements } from './motion-contracts.mjs';
import { resolvePublishedSnapshot, publishedEngine, motionCacheKey } from './motion-inputs.mjs';
import { preflightMotionReplay, motionCoverage, replayProjection } from './motion-detection.mjs';
import { validateMotionPatch, recordedGeometry } from './motion-patch.mjs';
import { motionHoldMessage, holdStatus, coverageText } from './motion-holds.mjs';
import { sharedFingerprint, libraryScriptFor } from '../motion-script.mjs';
import { rendererIdentity } from '../motion-publish.mjs';
import { motionArticlePatch } from './motion-article.mjs';
import { featureRemovedLine } from './slack.mjs';
import { settingValue } from './motion-setting.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const check = (ok, code, detail) => { if (!ok) hold(code, detail); };
const hashFile = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const writeJson = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 1) + '\n', { flag: 'wx' }); };
export const MOTION_AUTOMATION_VERSION = 'weekly-motion-repairs-v1';
/** The QA/renderer-orchestration sources a retained Motion result was certified by; any change forces a fresh render. */
export const MOTION_QA_FILES = Object.freeze(['motion-qa.mjs', 'motion-scope.mjs', 'motion-contracts.mjs', 'motion-render-repairs.mjs', 'motion-patch.mjs', 'motion-inputs.mjs', 'motion-automation.mjs', 'motion-article.mjs', 'motion-narration.mjs', 'motion-structure.mjs']);
export const motionQaVersion = () => sha256(canon(MOTION_QA_FILES.map((f) => [f, hashFile(path.join(HERE, f))])));

/** A row for a held Motion video: plain English, never human_required, never no_change. */
export const MOTION_VOICE_PER_VIDEO = 1500;
export const MOTION_VOICE_PER_RUN = 6000;
/** The ElevenLabs character allowance for Motion drift voicing: {perVideo, perRun}. Settings win, then injected values, then defaults. */
export function motionVoiceBudget({ repo, perVideo, perRun, env = process.env, read = settingValue } = {}) {
  const num = (v) => { const n = Number(String(v ?? '').trim()); return String(v ?? '').trim() !== '' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : null; };
  const opt = repo ? { env, repo } : { env };
  return { perVideo: num(perVideo) ?? num(read('KBS_DRIFT_MOTION_VOICE_CHARS_VIDEO', opt)) ?? MOTION_VOICE_PER_VIDEO,
    perRun: num(perRun) ?? num(read('KBS_DRIFT_MOTION_VOICE_CHARS_RUN', opt)) ?? MOTION_VOICE_PER_RUN };
}

export function holdRow(e, extra = {}) {
  const code = e instanceof MotionHold ? e.code : 'motion_result_invalid';
  const detail = e instanceof MotionHold ? e.detail : String(e?.message || e).slice(0, 300);
  // Ext C: a feature removed from the app carries its evidence; the report/Slack text says so explicitly (slack.mjs).
  const removed = Array.isArray(e?.removed) ? e.removed.map((r) => ({ sceneId: r.sceneId, what: r.what, evidence: r.evidence })) : null;
  return { status: holdStatus(code), reason: code, detail, message: motionHoldMessage(code, detail), engine: 'motion',
    ...(removed ? { featureRemoved: removed, slackText: removed.map(featureRemovedLine).join('\n') } : {}), ...extra };
}

/**
 * Ext C: the structure part of a Motion repair, or null. Unreachable captured slides (weekly capture evidence +
 * read-only frontend evidence from deps.frontend) are drawn (planDraws: removed feature / unproven -> hold), and an
 * approved flow comparison in the prepared selection (video.repair.structure.flow, with each new step's capture and
 * reviewed line) adds / cuts / moves slides. Nothing is drawn, voiced or rendered here.
 */
export async function motionStructurePlan({ snap, job, video, detection = null, frontend = null, flowStructure = null }) {
  // Ext D: the confirmed flow comparison from drift's own captures (motionFlowStructure) when the prepared selection has none.
  const flow = video?.repair?.structure ?? flowStructure?.structure ?? null;
  const st = await import('./motion-structure.mjs');
  const live = job?.motionFlow ? (await import('./motion-flow.mjs')).liveFactsByIndex(job.motionFlow) : null;
  const exclude = video?.repair?.structure ? [] : (flowStructure?.cut || []);
  let reach = st.reachFromJob({ snap, job, detection, frontend: null, live, exclude });
  if (Object.keys(reach).length && frontend) reach = st.reachFromJob({ snap, job, detection, frontend: typeof frontend === 'function' ? await frontend() : frontend, live, exclude });
  if (!Object.keys(reach).length && !flow) return null;
  const draws = Object.keys(reach).length ? st.planDraws({ snap, reach }) : { draw: [] };
  const plan = { draw: draws.draw };
  if (flow) {
    const slides = snap.spec.scenes.filter((s) => s.type === 'step').map((s) => s.id);
    const ops = st.structureFromFlow({ published: slides, flow: flow.flow });
    if (ops.remove.length) plan.remove = ops.remove;
    if (ops.insert.length) plan.insert = ops.insert;
    if (ops.moved.length) plan.order = ops.order;
  }
  if (!plan.draw.length && !plan.remove && !plan.insert && !plan.order) return null;
  if (!plan.draw.length) delete plan.draw;
  return { plan, reach };
}

/**
 * Ext D: drift's own flow comparison for a Motion video (motion-flow.detectMotionFlow over job.motionFlow: the capture and
 * its retry). -> null (nothing confirmed) | {structure:{flow}, cut, evidence, notes} | {structure:null, notes}. Each added
 * slide's line comes from the classic review path (`review(input)` -> {narration:{text, proof}}); without one, or when the
 * review does not confirm a line, the video holds (motion_added_step_unreviewed). review === false: detection only.
 */
export async function motionFlowStructure({ snap, job, detection = null, review = null }) {
  if (!job?.motionFlow) return null;
  const mf = await import('./motion-flow.mjs');
  const det = mf.detectMotionFlow({ snap, attempts: job.motionFlow.attempts, detection });
  if (!det.proposal) return det.notes.length ? { structure: null, notes: det.notes } : null;
  const p = det.proposal;
  if (review !== false) {
    const { newLineProofOk } = await import('./motion-structure.mjs');
    const step = (i) => job?.steps?.find((s) => s.index === i);
    for (const a of p.added) {
      const where = `new screen after slide ${a.after} (${a.reviewInput.screen.dialog ? `"${a.reviewInput.screen.dialog.title}" dialog` : a.reviewInput.screen.url})`;
      check(typeof review === 'function', 'motion_added_step_unreviewed', `${where}: no narration review is available on this Mac`);
      const idx = (detection || snap.script).steps.find((s) => s.motionSceneId === a.after)?.index;
      const images = [step(idx)?.evidence?.recorded, a.reviewInput.screen.image, step(idx + 1)?.evidence?.recorded].filter(Boolean);
      let r = null;
      try { r = await review({ name: snap.name ?? snap.spec?.name, ...a.reviewInput, images }); }
      catch (e) { hold('motion_added_step_unreviewed', `${where}: ${e instanceof MotionHold ? e.detail : `the review failed (${String(e?.message || e).slice(0, 160)})`}`); }
      check(r?.narration && newLineProofOk(r.narration.proof, r.narration.text), 'motion_added_step_unreviewed', `${where}: the line was not written and independently confirmed`);
      a.entry.narration = { text: r.narration.text, proof: r.narration.proof };
    }
  }
  return { structure: { flow: p.flow, source: 'drift-flow-detector' }, cut: p.cut, moved: p.moved, added: p.added.map((a) => a.after), evidence: p.evidence, notes: det.notes };
}

/**
 * Ext D: the structure repair the ACTIVE baseline was promoted from, bound by hashes: the M6 journal of the baseline's
 * publish names the release sha256; the retained release (.drift-cache/automation/results/.../certify/release.json) must
 * hash to it, be a valid structure release, certify exactly the baseline's video (candidateSha256 = baseline.mp4.sha256)
 * and its slide order must be the promoted spec's. -> Set of slide ids it inserted or moved, or null.
 */
export function certifiedStructure({ repo, stateRoot, name, snap }) {
  try {
    const mj = readJson(path.join(repo, 'out', '_motion', name, 'publish', snap.baseline.publishId, 'journal.json'));
    const want = mj?.release?.sha256;
    if (mj?.finished?.status !== 'published' || !SHA256.test(String(want ?? ''))) return null;
    const results = path.join(stateRoot, 'results');
    if (!fs.existsSync(results)) return null;
    for (const key of fs.readdirSync(results)) {
      const dir = path.join(results, key, name);
      if (!fs.existsSync(dir)) continue;
      for (const r of fs.readdirSync(dir)) {
        const file = path.join(dir, r, 'certify', 'release.json');
        if (!fs.existsSync(file) || fs.lstatSync(file).isSymbolicLink()) continue;
        const bytes = fs.readFileSync(file);
        if (sha256(bytes) !== want) continue;
        const rel = validateMotionRelease(JSON.parse(bytes.toString('utf8')));
        const order = snap.spec.scenes.filter((s) => s.type === 'step').map((s) => s.id);
        if (rel.name !== name || rel.narration?.mode !== 'structure' || rel.candidateSha256 !== snap.baseline.mp4?.sha256 || canon(rel.narration.structure.order) !== canon(order)) return null;
        const ids = rel.narration.structure.ops.filter((o) => o.op === 'insert' || o.op === 'move').map((o) => o.sceneId);
        return ids.length ? new Set(ids) : null;
      }
    }
  } catch { return null; }
  return null;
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
 * The reviewed, prepared selection -> approved recapture changes for renderMotionRepair. A narration change (unless the
 * caller bound it for the P9 path: allowNarration) holds; a moved highlight holds (no geometry-only proof producer yet). Joins by motionSceneId.
 */
export function motionChangesFromPrepared({ job, repair, snap, detection = null, allowNarration = false }) {
  check(repair && Array.isArray(repair.actions), 'motion_result_invalid', 'prepared repair has no actions');
  // A narration rewrite is repaired by the P9 path (motion-narration.mjs) when the caller bound it; never silently dropped.
  const narration = repair.actions.filter((a) => a.newNarration != null || a.narrationChange);
  check(allowNarration || !narration.length, 'motion_narration_repair_unsupported', `step(s) ${narration.map((a) => a.index + 1).join(', ')} need new narration`);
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
 * The Pylon article a Motion release binds: null for a video-only output or no linked article. The article must be the
 * one this video was published with (baseline.pylon.articleId). `articleState(articleId)` -> the Pylon article object
 * (tools/pylon.mjs pylonGetArticle shape: is_published, current_published_content_html, current_draft_content_html,
 * approval_info) or null; the bridge hands it to the scrubbed weekly child through the hash-bound shared feed
 * (motion-shared-feed.mjs). Without it, a video+article Motion video holds (motion_article_state_unavailable).
 */
export async function readBoundArticle({ spec, shared, baseline, articleState = null }) {
  if (spec.output !== 'video+article' || !shared?.pylonArticleId) return null;
  const id = String(shared.pylonArticleId);
  check(baseline?.pylon?.articleId != null && String(baseline.pylon.articleId) === id, 'motion_article_mismatch', `shared article ${id}, published article ${baseline?.pylon?.articleId ?? 'none'}`);
  if (!articleState) hold('motion_article_state_unavailable', `article ${id}`);
  let a;
  try { a = await articleState(id); } catch (e) { hold('motion_article_state_unavailable', `article ${id}: ${String(e?.message || e).slice(0, 160)}`); }
  check(a && typeof a === 'object', 'motion_article_state_unavailable', `article ${id} could not be read`);
  check(a.id == null || String(a.id) === id, 'motion_article_mismatch', `asked for ${id}, Pylon answered ${a.id}`);
  return a;
}

/**
 * The release's pylon binding (plan 3.3): base body hash, live/draft state, and the hash of the exact patch: the whole
 * body with ONE video-src hole plus, when an approved narration repair supplies textReplacements, the occurrence-bound
 * article text changes (motion-article.mjs). An article with pending edits or in review holds.
 */
export function articleBinding({ article, articleId, driveFileId, textReplacements = [], allowRemoval = false }) {
  if (!article) return null;
  const b = motionArticlePatch(article, driveFileId, { textReplacements, allowRemoval });
  check(!b.pendingDraft && !b.pendingReview, 'motion_article_shape', 'the Pylon article has unpublished edits or a review');
  return { articleId: String(articleId ?? b.articleId), baseBodySha256: b.bodySha256, published: b.published, pendingReview: false, patchSha256: b.patchSha256, mode: b.mode, textChanges: b.textChanges };
}


/** Reuse a retained result only when every byte, the certificate, the release and the QA version still hold. */
export function loadMotionResult(file, { cacheKey, qaVersion }) {
  try {
    const saved = readJson(file);
    if (saved.schema !== 1 || saved.engine !== 'motion' || saved.cacheKey !== cacheKey || saved.qaVersion !== qaVersion || !Array.isArray(saved.files) || !saved.files.length) return null;
    for (const f of saved.files) if (!fs.existsSync(f.path) || fs.lstatSync(f.path).isSymbolicLink() || hashFile(f.path) !== f.sha256) return null;
    const r = validateMotionAutomaticResult(saved.result, { checkFiles: true });
    const relBytes = fs.readFileSync(r.release);
    const rel = validateMotionRelease(JSON.parse(relBytes.toString('utf8')));
    const cert = validateMotionCertificate(readJson(r.verification), { mode: rel.narration.mode });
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
  const counts = { renders: 0, certifications: 0, reused: 0, voiceCharacters: 0 };
  // ElevenLabs allowance for narration / added-slide lines (owner: "whatever you think is best without being too strict").
  // Per video up to MOTION_VOICE_PER_VIDEO characters (about 15-25 lines), per weekly run MOTION_VOICE_PER_RUN in total;
  // both overridable (KBS_DRIFT_MOTION_VOICE_CHARS_VIDEO / _RUN). The balance check before any spend still applies, so
  // no credits still holds (motion_voice_credits_unavailable). deps.voiceCharacters (tests) overrides the per-video cap.
  const voiceBudget = motionVoiceBudget({ repo, perVideo: deps.voiceCharacters, perRun: deps.voiceCharactersPerRun });
  const voiceAllowance = () => Math.max(0, Math.min(voiceBudget.perVideo, voiceBudget.perRun - counts.voiceCharacters));
  // Ext D: the classic review path for a NEW slide's line (author + independent verifier). deps.addedStepReview (tests:
  // a fake) or, when the automation hands over its review settings (deps.review: binary, model, effort, budget,
  // outputDir), the Codex adapter. Nothing else: without one an added slide holds (motion_added_step_unreviewed).
  let reviewer;
  const addedStepReview = async () => {
    if (reviewer !== undefined) return reviewer;
    if (typeof deps.addedStepReview === 'function') return (reviewer = deps.addedStepReview);
    if (deps.review?.outputDir && deps.review.binary) {
      const [{ createAddedStepReviewer }, { runCodexReview }] = await Promise.all([import('./motion-flow.mjs'), import('./codex-review.mjs')]);
      return (reviewer = createAddedStepReviewer({ ...deps.review, runReview: deps.review.runReview || runCodexReview }));
    }
    return (reviewer = null);
  };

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
      // Ext D: slides a certified structure repair (bound to this promoted baseline) inserted or moved replay in today's order.
      const certified = certifiedStructure({ repo, stateRoot, name, snap });
      const plan = preflightMotionReplay({ baselineSpec: snap.spec, baselineScript: snap.script, script: libraryForm ? snap.script : detection, certified });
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
      // P9: an approved same-intent narration rewrite (classic narration review's author + verifier) is bound first.
      const nar = video?.repair?.actions?.some((a) => a.newNarration != null || a.narrationChange) ? await import('./motion-narration.mjs') : null;
      const narration = nar ? nar.narrationFromPrepared({ job, repair: video.repair, snap, detection: ctx.detection }) : [];
      const bound = nar ? nar.validateNarrationChanges({ snap, narration }) : [];
      // Ext C: unreachable slides drawn / approved added, cut or moved slides (holds on a removed feature or unproven reach).
      // Read lazily: only when a captured slide could not be reached (local mirror objects only; never a fetch).
      const frontend = async () => (typeof deps.frontend === 'function' ? deps.frontend({ name, job, snap })
        : deps.frontend === null ? null : (await import('./motion-structure.mjs')).defaultFrontendEvidence({ job, repo }));
      // Ext D: drift's own confirmed flow comparison (capture + retry) when the prepared selection carries none.
      const flowStructure = video?.repair?.structure ? null : await motionFlowStructure({ snap, job, detection: ctx.detection, review: async (input) => { const r = await addedStepReview(); check(typeof r === 'function', 'motion_added_step_unreviewed', 'no narration review is available on this Mac'); return r(input); } });
      if (flowStructure?.evidence?.length) base.flow = { evidence: flowStructure.evidence, notes: flowStructure.notes };
      else if (flowStructure?.notes?.length) base.flow = { evidence: [], notes: flowStructure.notes };
      const structure = await motionStructurePlan({ snap, job, video, detection: ctx.detection, frontend, flowStructure });
      const hasActions = (video?.repair?.actions || []).length > 0 || (video?.repair?.extended || []).length > 0;
      const changes = structure && !hasActions ? [] : motionChangesFromPrepared({ job, repair: video?.repair, snap, detection: ctx.detection, allowNarration: bound.length > 0 });
      if (changes.length) validateMotionPatch({ baselineSpec: snap.spec, baselineScript: snap.script, scenes: snap.scenes, changes });     // before any render
      const article = await readBoundArticle({ spec: snap.spec, shared, baseline: snap.baseline, articleState: deps.articleState || null });
      const pylon = articleBinding({ article, articleId: shared?.pylonArticleId, driveFileId: snap.baseline.drive?.fileId });
      check(typeof snap.baseline.drive?.revisionId === 'string' && snap.baseline.drive.revisionId, 'motion_baseline_invalid', 'baseline.drive.revisionId');
      const preparationJob = path.join(preparationDir || '', name, 'job.json');
      const release = { selectionInputHash: selection.inputHash, preparationHash: fs.existsSync(preparationJob) ? hashFile(preparationJob) : sha256(canon(video ?? null)),
        sharedFingerprint: sharedFingerprint(shared), localScriptSha256: sha256(snap.scriptBytes),
        drive: { fileId: snap.baseline.drive.fileId, baseRevisionId: snap.baseline.drive.revisionId, baseMd5: snap.baseline.mp4.md5 }, pylon };
      let current = null; try { current = rendererIdentity(repo); } catch { current = null; }
      const cacheKey = motionCacheKey({ baselineSha256: snap.baselineSha256, inputHash: sha256(canon(snap.assets.map((a) => [a.path, a.sha256]))),
        selectionHash: selection.inputHash, preparationHash: release.preparationHash, reviewHash: sha256(canon(reviewRows || [])),
        repairPlanKey: sha256(canon({ changes: changes.map((c) => [c.sceneId, c.raw.sha256]), release, ...(bound.length ? { narration: bound.map((b) => [b.sceneId, b.oldSha256, b.newSha256, b.proofSha256]) } : {}),
          ...(structure ? { structure: structure.plan } : {}) })),
        profileSha256: sha256(canon({ workers: MOTION_WORKERS, policy: 'exact', published: snap.baseline.renderer.sha256, current })), qaSourceSha256: qaVersion });
      const index = path.join(stateRoot, 'result-index', inputKey, `${name}.motion.json`);
      const prior = fs.existsSync(index) ? loadMotionResult(readJson(index).path, { cacheKey, qaVersion }) : null;
      if (prior) { counts.reused++; return { ...base, status: 'automatically_repaired', result: prior.result, qa: prior.qa, reused: true, releaseSha256: prior.result.releaseSha256 }; }
      let out = path.join(stateRoot, 'results', inputKey, name, `motion-${cacheKey.slice(0, 16)}`), n = 1;
      while (fs.existsSync(out)) out = path.join(stateRoot, 'results', inputKey, name, `motion-${cacheKey.slice(0, 16)}-retry-${n++}`);
      counts.renders++;
      const r = await render({ repo, name, changes, out, workers: MOTION_WORKERS,
        ...(bound.length ? { narration, voiceCharacters: voiceAllowance(), voiceJournal: path.join(stateRoot, 'motion-voice', name, 'voice-journal.json') } : {}),
        ...(structure ? { structure: structure.plan, reach: structure.reach, voiceCharacters: voiceAllowance(), voiceJournal: path.join(stateRoot, 'motion-voice', name, 'voice-journal.json') } : {}) }, await depsFor());
      if (r.status !== 'rendered') hold(r.holdCode || 'motion_probe_render_failed', r.holdDetail || null);
      // An approved narration repair hands over the exact old/new narration text (contract: motion-contracts
      // articleTextForm); the article gets the same words where it contains the old ones verbatim, exactly once.
      const reps = r.narration?.textReplacements;
      if (Array.isArray(reps) && reps.length) {
        validateNarrationTextReplacements(reps, 'render.narration.textReplacements');
        if (article) release.pylon = articleBinding({ article, articleId: shared?.pylonArticleId, driveFileId: snap.baseline.drive?.fileId, textReplacements: reps, allowRemoval: r.mode === 'structure' });
      }
      if (r.mode === 'structure' && r.article?.notes?.length) base.articleNotes = r.article.notes;
      counts.certifications++;
      const cert = await certify({ repo, name, out, release }, await depsFor());
      counts.voiceCharacters += Math.max(0, Number(cert?.audio?.elevenLabsCharacters) || 0);
      const saved = retain({ out, cert, name, cacheKey, qaVersion, inputKey, snap });
      writeJsonReplace(index, { path: path.join(out, 'result.json') });
      log(`[auto-repair] ${name}: Motion repair certified (${cert.video.protectedCompared} protected frames identical, release ${saved.result.releaseSha256.slice(0, 12)})`);
      return { ...base, status: 'automatically_repaired', result: saved.result, qa: saved.qa, reused: false, releaseSha256: saved.result.releaseSha256 };
    } catch (e) {
      if (!(e instanceof MotionHold)) return { ...base, ...holdRow(new MotionHold('motion_result_invalid', String(e?.message || e).slice(0, 300))) };
      return { ...base, ...holdRow(e) };
    }
  }
  /** Ext C: does this Motion video need a structure repair (drawn / added / cut / moved) even though routing did not pick it? */
  async function wantsStructure({ ctx, job, video }) {
    try { const flowStructure = video?.repair?.structure ? null : await motionFlowStructure({ snap: ctx.snap, job, detection: ctx.detection, review: false });
      return !!flowStructure?.structure || !!(await motionStructurePlan({ snap: ctx.snap, job, video, detection: ctx.detection, frontend: null, flowStructure }))
      || Object.keys((await import('./motion-structure.mjs')).reachFromJob({ snap: ctx.snap, job, detection: ctx.detection })).length > 0; }
    catch (e) { if (e instanceof MotionHold) return true; throw e; }
  }
  return { preflight, repair, wantsStructure, counts };
}
function writeJsonReplace(p, v) { fs.mkdirSync(path.dirname(p), { recursive: true }); const t = `${p}.tmp`; fs.writeFileSync(t, JSON.stringify(v, null, 1) + '\n'); fs.renameSync(t, p); }

export { MotionHold };
