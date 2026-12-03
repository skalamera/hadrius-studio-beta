// M7 extension C: Motion drift repairs the STRUCTURE of a published video instead of holding it.
//   1. A step drift cannot reach today (navigation fails, the target is not found, the click gets stuck) is DRAWN with
//      Record with Claude's drawn-screen path (tools/motion-chat-drawn.mjs drawScreen: claude-opus-5-5 --effort high,
//      strict, no fallback; "Drawn, not captured"; generic sample rows; lucide icons; Satoshi), in the style of the
//      neighbouring slides (drawnBefore). changesState rule (tools/motion-chat-policy.mjs): if the stuck step changes data,
//      it and every later step are drawn. At most DRAW_LIMIT (6) drawn slides per video; more -> hold.
//   2. A FEATURE REMOVED from the app is never drawn: the video holds (motion_feature_removed) and the Slack text says so
//      explicitly with the evidence (slack.mjs featureRemovedText). Unreachable vs removed is decided from evidence only
//      (decideReach); anything in between holds (motion_unreachable_unconfirmed).
//   3. Added / removed / reordered slides: a new scene is inserted (captured, or drawn), narrated with a new reviewed line
//      voiced in the video's own voice (renderer/motion_voice_drift.py, allowance + credits checked first), a cut scene is
//      removed, moved scenes are moved. Certified scene-aligned (deriveStructureMap): every scene that keeps its picture,
//      take and own timing is proven pixel-identical by the frozen player at its derived whole-frame offset, the decoded
//      prefix before the first change is exact, the soundtrack is reproduced bit for bit, unchanged takes are the
//      published bytes, new lines are heard by offline ASR, cut lines are not, and an independent re-render of the
//      certified project decodes equal to the candidate.
// Reached only behind KBS_DRIFT_MOTION=1 + KBS_STUDIO_V2=1 (motion-automation.mjs). Tests and dry runs inject fakes for
// the model, voice and ASR; nothing here posts, publishes or calls a paid service by itself.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { MotionHold, hold, canon, sha256, MOTION_WORKERS, assertNoCallerScope, assertLanguage, strictKeys, validateMotionCertificate,
  validateMotionRelease, validateNarrationTextReplacements } from './motion-contracts.mjs';
import { resolvePublishedSnapshot } from './motion-inputs.mjs';
import { buildRenderRoot, verifyRenderRoot, loadEvidence, compareEvidence, statTree, diffTrees } from './motion-probe.mjs';
import { validateMotionPatch, fitRecaptures, buildCandidateSpec, buildCandidateScript, fitRequest, pythonFit } from './motion-patch.mjs';
import { encoderGuardProfile, frameRuns } from './motion-scope.mjs';
import { renderOnce } from './motion-render-repairs.mjs';
import { cameraHandoffRule, captureTasks, decodedPrefixEnd, copyCandidateProject, NARRATION_FPS, RETIME_STEP_MS } from './motion-narration.mjs';
import { pageFileForRoute } from './next-routes.mjs';
import { rendererIdentity, assetHashes } from '../motion-publish.mjs';
import { narrationEdits, specVersion } from '../motion-spec.mjs';
import { recordSpend } from '../motion-build.mjs';
import { DRAW_LIMIT, changesState } from '../motion-chat-policy.mjs';
import { featureRemovedLine } from './slack.mjs';

const check = (ok, code, detail) => { if (!ok) hold(code, detail); };
const hashFile = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const textSha = (s) => sha256(Buffer.from(String(s), 'utf8'));
const round3 = (n) => Math.round(n * 1000) / 1000;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const pathOf = (u) => { try { return new URL(u).pathname.replace(/\/+$/, '') || '/'; } catch { return typeof u === 'string' ? u.split(/[?#]/)[0].replace(/\/+$/, '') || '/' : null; } };

export const STRUCTURE_MODE = 'structure';
export const MIN_SCENE = 1.9;                 // a silent slide (motion-spec HOLD_NO_NARRATION)
export const VOICED_TAIL = 1.9;               // published slides: dur = take + 1.9 s
export { DRAW_LIMIT };

// ============================================================================================ 1. unreachable vs removed
/**
 * Decide, from EVIDENCE only, whether a step drift could not capture today is merely unreachable (draw it) or the
 * feature it shows was REMOVED from the app (never draw; hold and say so), or neither can be proven (hold).
 *   capture: the drift capture record of the step: {error?, timedOut?, stuck?, httpStatus?, finalUrl?, target?:{status},
 *            navEntry?: 'present'|'missing'|null}
 *   frontend: read-only source evidence (hadrius_frontend checkout / mirror) or null when unavailable:
 *            {commit, recordedCommit?, paths:[current page files], recordedPaths?:[page files at the recording],
 *             labelInSource(label, 'current'|'recorded') -> true|false|null}
 * -> {kind:'reached'|'unreachable'|'removed'|'uncertain', what, evidence:[sentence], reason}
 * Removed needs BOTH a source fact (the page file or the control's label is gone from the current frontend but existed
 * when the video was recorded) AND a live fact (404 / redirected away / navigation entry gone / control missing).
 * Unreachable needs the feature to be provably present in the current source (page file exists and the control's label is
 * in the source, or never was: a data label). Everything else is uncertain.
 */
export function decideReach({ step, capture, frontend = null }) {
  const label = step?.target?.name ?? step?.target?.label ?? null;
  const route = pathOf(step?.route || step?.url || '');
  const what = label ? `the "${label}" control${route ? ` on ${route}` : ''}` : route ? `the ${route} page` : 'this screen';
  const failed = !!(capture && (capture.error || capture.timedOut || capture.stuck || (capture.httpStatus && capture.httpStatus >= 400)
    || (capture.target && capture.target.status && capture.target.status !== 'resolved') || capture.navEntry === 'missing'));
  if (!capture || !failed) return { kind: 'reached', what, evidence: [], reason: null };
  const live = [];
  if (capture.httpStatus === 404) live.push(`the live app answered 404 for ${route}`);
  const finalPath = capture.finalUrl ? pathOf(capture.finalUrl) : null;
  const redirected = finalPath && route && finalPath !== route && !/\/(login|sign-?in|auth)/.test(finalPath);
  if (redirected) live.push(`opening ${route} redirected to ${finalPath}`);
  if (capture.navEntry === 'missing') live.push('its navigation entry is gone');
  const targetMissing = capture.target?.status === 'missing';
  if (targetMissing) live.push(`the "${label ?? 'recorded'}" control is not on the page`);
  const stuckWhy = capture.timedOut ? 'the step timed out' : capture.stuck ? 'the click got stuck' : capture.error ? `capture error: ${String(capture.error).slice(0, 120)}` : targetMissing ? 'the control was not found' : 'the step could not be captured';
  const reason = `${stuckWhy}${live.length ? ` (${live.join('; ')})` : ''}`;
  if (!frontend || !Array.isArray(frontend.paths)) return { kind: 'uncertain', what, evidence: live, reason: `${reason}; the app's source could not be checked, so drift cannot tell whether the feature still exists` };
  const at = frontend.commit ? ` hadrius_frontend@${String(frontend.commit).slice(0, 12)}` : ' the current hadrius_frontend';
  const pageNow = route ? pageFileForRoute(frontend.paths, route) : null;
  const pageThen = route && Array.isArray(frontend.recordedPaths) ? pageFileForRoute(frontend.recordedPaths, route) : null;
  const ask = (where) => (label && typeof frontend.labelInSource === 'function' ? frontend.labelInSource(label, where) : null);
  const labelNow = ask('current'), labelThen = ask('recorded');
  const source = [];
  if (route && !pageNow && pageThen) source.push(`${route} has no page in${at} (it was ${pageThen} when the video was recorded)`);
  if (label && labelNow === false && labelThen === true) source.push(`the label "${label}" no longer appears anywhere in${at} source (it did when the video was recorded)`);
  const liveRemoval = capture.httpStatus === 404 || redirected || capture.navEntry === 'missing' || targetMissing;
  if (source.length && liveRemoval) return { kind: 'removed', what: route && !pageNow && pageThen ? `the ${route} page${label ? ` (with its "${label}" control)` : ''}` : what, evidence: [...source, ...live], reason };
  // Present in today's source: the page exists, and the control's label is in the source (or never was: a data label).
  const pagePresent = !route || !!pageNow;
  const labelPresent = !label || labelNow === true || (labelNow === false && labelThen === false);
  if (pagePresent && labelPresent && !redirected && capture.navEntry !== 'missing' && capture.httpStatus !== 404) {
    return { kind: 'unreachable', what, evidence: [`${route ? `${route} is ${pageNow}` : 'the page'}${label && labelNow ? ` and "${label}" is in${at}` : ''}`, ...live], reason };
  }
  return { kind: 'uncertain', what, evidence: [...source, ...live], reason: `${reason}; the evidence does not prove that the feature still exists or that it was removed` };
}

/** Plain-English Slack/report sentence(s) for a removed feature (owner wording, 2026-12-03; built in slack.mjs). */
export function featureRemovedText(removed) {
  return (Array.isArray(removed) ? removed : [removed]).map(featureRemovedLine).join('\n');
}

/** Drift's capture evidence that a captured slide's step could not be reached today (unverified, not a data/fixture gap). */
export const REACH_FAILURE_CODES = Object.freeze(['target_unverified', 'not_captured', 'target_missing', 'navigation_failed', 'click_stuck', 'step_timeout']);
/** Default read-only frontend evidence for a weekly job: the drift mirror at the job's deployed / recording commits. */
export async function defaultFrontendEvidence({ job, repo }) {
  const rel = (job?.steps || []).map((s) => s.uiReleaseEvidence).find((e) => e?.currentSha) || job?.releaseEvidence || null;
  if (!rel?.currentSha) return null;
  const { createFrontendGit, DEFAULT_MIRROR } = await import('./frontend-git.mjs');
  const { execFileSync } = await import('node:child_process');
  const gitDir = process.env.DRIFT_FRONTEND_GIT_DIR || DEFAULT_MIRROR;
  if (!fs.existsSync(gitDir)) return null;
  return mirrorFrontendEvidence({ git: createFrontendGit(gitDir), gitDir, current: rel.currentSha, recorded: rel.baselineSha ?? null, exec: execFileSync });
}

/**
 * The weekly job's per-step capture evidence -> {sceneId: decideReach result} for every captured slide whose step could
 * not be reached. Steps stopped by the mutation guard (needs_fixture) are NOT unreachable (the fixture path owns them).
 */
export function reachFromJob({ snap, job, detection = null, frontend = null, live = null, exclude = [] }) {
  const out = {};
  for (const s of job?.steps || []) {
    if (s.verdict !== 'unverified') continue;
    const r = (s.reasons || []).find((x) => REACH_FAILURE_CODES.includes(x.code));
    if (!r) continue;
    const replayed = (detection || snap.script).steps.find((x) => x.index === s.index);
    const sceneId = replayed?.motionSceneId;
    const row = sceneId ? snap.scenes.find((x) => x.sceneId === sceneId) : null;
    if (!row || row.source !== 'capture') continue;
    if (exclude.includes(sceneId)) continue;                    // ext D: a slide the confirmed flow comparison cuts
    const step = scriptStepFor(snap, sceneId);
    const detail = String(r.detail || r.code);
    // Ext D: the capture's live facts (capture.mjs httpStatus/finalUrl/navEntry, carried in job.motionFlow) by step index.
    const lf = live?.[s.index] ?? null;
    out[sceneId] = decideReach({ step, frontend, capture: { error: r.code, timedOut: /timeout|timed out/i.test(detail), stuck: /stuck|click/i.test(r.code),
      target: s.target?.status ? { status: s.target.status } : r.code === 'target_unverified' ? { status: 'missing' } : undefined,
      httpStatus: s.httpStatus ?? lf?.httpStatus ?? null, finalUrl: s.finalUrl ?? lf?.finalUrl ?? null, navEntry: s.navEntry ?? lf?.navEntry ?? null } });
  }
  return out;
}

/**
 * Read-only frontend evidence from the drift mirror (tools/drift/frontend-git.mjs bare clone): page files at the deployed
 * and the recording-time commits, and whether a label appears in apps/ or packages/ source at each (git grep -F).
 */
export function mirrorFrontendEvidence({ git, gitDir, current, recorded, exec }) {
  if (!git || !current) return null;
  try {
    // Local objects only (never fetch): a commit the mirror does not hold gives no evidence (-> uncertain -> hold).
    const pages = (sha) => [...git.tree(sha).keys()].filter((p) => p.startsWith('apps/hadrius-app/pages/'));
    const grep = (label, sha) => { try { exec('git', ['--git-dir', gitDir, 'grep', '-q', '-F', '--', label, sha, '--', 'apps', 'packages'], { stdio: 'ignore' }); return true; } catch (e) { return e?.status === 1 ? false : null; } };
    return { commit: current, recordedCommit: recorded ?? null, paths: pages(current), recordedPaths: recorded ? pages(recorded) : undefined,
      labelInSource: (label, at) => grep(label, at === 'recorded' ? recorded : current) };
  } catch { return null; }
}

// ============================================================================================ 2. which slides are drawn
const scriptStepFor = (snap, sceneId) => snap.script.steps.find((s) => s.motionSceneId === sceneId) || null;
/**
 * changesState for a published script step: the recording's own action and the control's label (the plan instruction the
 * chat policy reads does not exist for a recorded step; its spoken caption is narration, not the action, and would match
 * the commit words far too often: "let's schedule a test" on a navigation click).
 */
export const stepChangesState = (step) => changesState({ action: step?.action, label: step?.target?.name || step?.target?.label || '', instruction: '', ...(typeof step?.changesState === 'boolean' ? { changesState: step.changesState } : {}) });

/**
 * reach: {sceneId: decideReach result} for the captured slides drift tried to capture. Holds on any removed feature
 * (never drawn) or unproven reach; otherwise returns the slides to draw: every unreachable slide, and, when an
 * unreachable step changes data, that slide and every later slide. Cap: existing + new drawn slides <= DRAW_LIMIT.
 * -> {draw:[{sceneId, reason, cause:'unreachable'|'after_state_change', after?}], removed:[], uncertain:[]}
 */
export function planDraws({ snap, reach }) {
  const slides = snap.spec.scenes.filter((s) => s.type === 'step');
  const removed = [], uncertain = [];
  for (const s of slides) {
    const r = reach?.[s.id];
    if (r?.kind === 'removed') removed.push({ sceneId: s.id, ...r });
    if (r?.kind === 'uncertain') uncertain.push({ sceneId: s.id, ...r });
  }
  if (removed.length) {
    const e = new MotionHold('motion_feature_removed', `slide ${removed.map((r) => r.sceneId).join(', ')}: ${featureRemovedText(removed)}`);
    e.removed = removed; throw e;
  }
  check(!uncertain.length, 'motion_unreachable_unconfirmed', uncertain.map((u) => `slide ${u.sceneId}: ${u.reason}`).join('; '));
  const draw = [];
  let cascade = null;
  for (const s of slides) {
    const row = snap.scenes.find((r) => r.sceneId === s.id);
    if (row?.source === 'drawn') continue;                                    // already drawn in Studio: stays as it is
    const r = reach?.[s.id];
    if (cascade) { draw.push({ sceneId: s.id, reason: `step ${cascade} changes data and could not be performed, so this later screen is drawn too`, cause: 'after_state_change', after: cascade }); continue; }
    if (r?.kind !== 'unreachable') continue;
    draw.push({ sceneId: s.id, reason: r.reason, cause: 'unreachable' });
    if (stepChangesState(scriptStepFor(snap, s.id))) cascade = s.id;
  }
  const total = snap.scenes.filter((r) => r.source === 'drawn').length + draw.length;
  if (draw.length) check(total <= DRAW_LIMIT, 'motion_draw_limit', `${draw.length} screen(s) could not be reached; with the ${total - draw.length} already drawn that is ${total} drawn slides, more than drift draws for one video (${DRAW_LIMIT})`);
  return { draw, removed, uncertain };
}

// ============================================================================================ 3. flow comparison -> ops
/**
 * Today's flow (drift's flow comparison: the published slides still present, in today's order, and steps that are new)
 * -> structure ops. flow: [{sceneId} | {new:true, ...insert}] ; published: slide ids in published order.
 * Returns {order:[ids incl. new], remove:[ids], insert:[...with after], moved:[ids]} (moved = not on the LCS).
 */
export function structureFromFlow({ published, flow }) {
  check(Array.isArray(published) && Array.isArray(flow), 'motion_structure_unproved', 'flow');
  const kept = flow.filter((f) => !f.new).map((f) => f.sceneId);
  check(new Set(kept).size === kept.length && kept.every((id) => published.includes(id)), 'motion_structure_unproved', 'today\'s flow names a slide twice or an unknown slide');
  const remove = published.filter((id) => !kept.includes(id));
  const moved = movedOffLcs(published, kept);
  const insert = [];
  let prev = null;
  for (const f of flow) { if (f.new) { insert.push({ ...f, after: prev }); prev = f.sceneId ?? null; } else prev = f.sceneId; }
  return { order: flow.map((f) => f.sceneId ?? null), remove, insert: insert.map(({ new: _n, ...x }) => x), moved };
}
/** Slides of `now` that are not on the longest common subsequence with the published order: the ones that moved. */
export function movedOffLcs(published, now) {
  const a = published.filter((id) => now.includes(id)), b = now.filter((id) => published.includes(id)), n = a.length, m = b.length;
  const L = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const lcs = new Set();
  for (let i = 0, j = 0; i < n && j < m;) { if (a[i] === b[j]) { lcs.add(a[i]); i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) i++; else j++; }
  return b.filter((id) => !lcs.has(id));
}

// ============================================================================================ 4. the approved plan
/** A new slide's line must come from the classic review path: an author's suggestion confirmed by the independent check. */
export function newLineProofOk(proof, text) {
  return isObj(proof) && ['rewrite', 'new'].includes(proof.review?.narration?.status) && proof.review.narration.suggestedNarration === text
    && proof.verification?.narration?.text === text && (proof.verification.narration.preservesIntent === true || proof.verification.narration.accurate === true);
}
const nextSceneId = (ids) => { let n = 0; for (const id of ids) { const m = /^s(\d+)$/.exec(id); if (m) n = Math.max(n, Number(m[1])); } return (k) => `s${String(n + k).padStart(2, '0')}`; };

/**
 * Normalize + validate the approved structure plan against the frozen published video (before any render or spend).
 * plan: {draw:[{sceneId, reason, cause, after?}], remove:[sceneId], insert:[{sceneId?, after, step, capture|null, narration|null, reason?}],
 *        order:[sceneId]|null, changes?:[visual recaptures]}
 */
export function validateStructurePlan({ snap, plan }) {
  assertNoCallerScope(plan, 'plan');
  strictKeys(plan, [], ['draw', 'remove', 'insert', 'order', 'changes'], 'plan');
  assertLanguage(snap.spec.language, 'spec.language');
  check((snap.spec.fps || NARRATION_FPS) === NARRATION_FPS, 'motion_structure_unproved', `fps ${snap.spec.fps}`);
  const slides = snap.spec.scenes.filter((s) => s.type === 'step').map((s) => s.id);
  check(snap.spec.scenes.every((s, k) => s.type === 'step' || k === 0), 'motion_structure_unproved', 'a non-slide scene sits between slides');
  const row = (id) => snap.scenes.find((r) => r.sceneId === id);
  const draw = (plan.draw || []).map((d, i) => {
    strictKeys(d, ['sceneId', 'reason', 'cause'], ['after'], `plan.draw[${i}]`);
    check(slides.includes(d.sceneId) && row(d.sceneId)?.source === 'capture', 'motion_structure_unproved', `slide ${d.sceneId} cannot be drawn (unknown or already drawn)`);
    check(typeof d.reason === 'string' && d.reason.trim() && ['unreachable', 'after_state_change'].includes(d.cause), 'motion_structure_unproved', `slide ${d.sceneId}: no reason to draw`);
    return { sceneId: d.sceneId, reason: d.reason.trim().slice(0, 300), cause: d.cause, ...(d.after ? { after: d.after } : {}) };
  });
  const remove = [...(plan.remove || [])];
  for (const id of remove) check(slides.includes(id) && !draw.some((d) => d.sceneId === id), 'motion_structure_unproved', `slide ${id} cannot be cut`);
  check(new Set(remove).size === remove.length && remove.length < slides.length, 'motion_structure_unproved', 'cut slides');
  const fresh = nextSceneId(snap.spec.scenes.map((s) => s.id));
  const insert = (plan.insert || []).map((x, i) => {
    strictKeys(x, ['after', 'step'], ['sceneId', 'capture', 'narration', 'reason'], `plan.insert[${i}]`);
    const sceneId = x.sceneId ?? fresh(i + 1);
    check(/^s\d+$/.test(sceneId) && !snap.spec.scenes.some((s) => s.id === sceneId), 'motion_structure_unproved', `new slide id ${sceneId}`);
    check(x.after === null || slides.includes(x.after) || (plan.insert || []).some((y, j) => j < i && (y.sceneId ?? fresh(j + 1)) === x.after), 'motion_structure_unproved', `new slide ${sceneId}: unknown position`);
    check(isObj(x.step) && typeof x.step.action === 'string', 'motion_structure_unproved', `new slide ${sceneId}: step`);
    const s = { action: x.step.action, url: x.step.url ?? '', route: x.step.route ?? pathOf(x.step.url ?? '') ?? '', title: x.step.title ?? '', target: x.step.target ? { name: x.step.target.name ?? null, role: x.step.target.role ?? null } : null };
    if (x.capture) {
      strictKeys(x.capture, ['path', 'sha256', 'bbox', 'viewport'], [], `plan.insert[${i}].capture`);
      check(path.isAbsolute(x.capture.path) && fs.existsSync(x.capture.path) && hashFile(x.capture.path) === x.capture.sha256, 'motion_capture_missing', `new slide ${sceneId}: today's screenshot`);
    } else check(typeof x.reason === 'string' && x.reason.trim(), 'motion_structure_unproved', `new slide ${sceneId}: neither captured nor a reason to draw it`);
    let narration = null;
    if (x.narration) {
      strictKeys(x.narration, ['text', 'proof'], [], `plan.insert[${i}].narration`);
      check(typeof x.narration.text === 'string' && x.narration.text.trim(), 'motion_added_step_unreviewed', `new slide ${sceneId}: empty line`);
      check(newLineProofOk(x.narration.proof, x.narration.text), 'motion_added_step_unreviewed', `new slide ${sceneId}: the line was not written and independently confirmed by the narration review`);
      narration = { text: x.narration.text, proofSha256: sha256(canon(x.narration.proof)), proof: x.narration.proof };
    }
    return { sceneId, after: x.after, step: s, capture: x.capture ? { ...x.capture } : null, narration, reason: x.capture ? null : x.reason.trim().slice(0, 300) };
  });
  // Final slide order: published order, cuts removed, new slides after their anchor, then the approved order (if any).
  let order = slides.filter((id) => !remove.includes(id));
  for (const x of insert) { const k = x.after === null ? 0 : order.indexOf(x.after) + 1; order.splice(k, 0, x.sceneId); }
  if (plan.order) {
    check(Array.isArray(plan.order) && plan.order.length === order.length && [...plan.order].sort().join() === [...order].sort().join(), 'motion_structure_unproved', 'the approved order is not a reordering of the slides');
    order = [...plan.order];
  }
  const moved = movedOffLcs(slides, order);
  const changes = plan.changes || [];
  check(draw.length || remove.length || insert.length || moved.length, 'motion_noop', 'the structure plan changes nothing');
  check(!changes.some((c) => remove.includes(c.sceneId) || draw.some((d) => d.sceneId === c.sceneId)), 'motion_structure_unproved', 'a recaptured slide is also cut or drawn');
  const drawnTotal = snap.scenes.filter((r) => r.source === 'drawn').length + draw.length + insert.filter((x) => !x.capture).length;
  check(drawnTotal <= DRAW_LIMIT, 'motion_draw_limit', `${drawnTotal} drawn slides would be more than drift draws for one video (${DRAW_LIMIT})`);
  return { draw, remove, insert, order, moved, changes };
}

// ============================================================================================ 5. candidate spec/script (pure)
const ms = (s) => Math.round(s * 1000);
/** Seconds a new slide lasts: its take + the published tail, rounded UP to whole 0.1 s (so later slides move by whole frames). */
export const newSceneDur = (audioDur) => (audioDur ? Math.ceil(ms(audioDur + VOICED_TAIL) / RETIME_STEP_MS) * RETIME_STEP_MS / 1000 : MIN_SCENE);

/**
 * Published spec + exactly the approved structure: drawn/recaptured slides' image+box (and drawn provenance), cut slides
 * removed, new slides inserted, the approved order; then the timing rule: every slide that keeps its own timing must move
 * by whole 0.1 s steps. A slide that would land off that grid is a changed slide (moved); when slides after a changed
 * slide would land off it, that changed slide is lengthened by < 0.1 s ('retime'). Returns {spec, timing, ops}.
 * rows: {sceneId: {image, target}}  (fitted, for drawn / recaptured / new slides); takes: {sceneId: {audio, audioDur}};
 * drawnMeta: {sceneId: {html, reason, references, label, image}}
 */
export function buildStructureSpec({ baseSpec, name, plan, rows, takes = {}, drawnMeta = {} }) {
  const XF = ms(baseSpec.crossfade ?? 0.6);
  const byId = new Map(baseSpec.scenes.map((s) => [s.id, structuredClone(s)]));
  const ops = [];
  for (const d of plan.draw) {
    const s = byId.get(d.sceneId), r = rows[d.sceneId], m = drawnMeta[d.sceneId];
    check(s && r && m, 'motion_structure_unproved', `slide ${d.sceneId}: drawing missing`);
    Object.assign(s, { image: r.image, target: r.target ?? null, source: 'drawn', drawn: { html: m.html, reason: m.reason, references: m.references, label: m.label, image: m.image } });
    ops.push({ op: 'draw', sceneId: d.sceneId, cause: d.cause });
  }
  for (const c of plan.changes || []) {
    const s = byId.get(c.sceneId), r = rows[c.sceneId];
    check(s && r, 'motion_structure_unproved', `slide ${c.sceneId}: recapture missing`);
    s.image = r.image; if (s.target != null || r.target != null) s.target = r.target ?? null;
  }
  const captionsMirror = (baseSpec.captions || 'narration') === 'narration';
  for (const x of plan.insert) {
    const r = rows[x.sceneId], t = takes[x.sceneId] || null, text = x.narration?.text ?? '';
    check(r, 'motion_structure_unproved', `new slide ${x.sceneId}: picture missing`);
    check(!x.narration || (t && Number.isFinite(t.audioDur)), 'motion_structure_unproved', `new slide ${x.sceneId}: take missing`);
    const s = { id: x.sceneId, type: 'step', action: x.step.action, image: r.image, dur: newSceneDur(t ? round3(t.audioDur) : 0), target: r.target ?? null,
      caption: captionsMirror ? text : '', narration: text, audio: t ? t.audio : null, audioDur: t ? round3(t.audioDur) : 0, audioText: text.trim(), route: x.step.route,
      // Ext D: a captured new slide is tied to its new step like every captured slide (M6 scriptProblems: stepId = stepKey(step) = media.pre).
      stepId: x.capture && r.rawMedia ? String(r.rawMedia).split('/').pop() : null, source: x.capture ? 'capture' : 'drawn', overlays: [] };
    if (!x.capture) { const m = drawnMeta[x.sceneId]; check(m, 'motion_structure_unproved', `new slide ${x.sceneId}: drawing missing`); s.drawn = { html: m.html, reason: m.reason, references: m.references, label: m.label, image: m.image }; }
    byId.set(x.sceneId, s);
    ops.push({ op: 'insert', sceneId: x.sceneId, after: x.after, source: s.source });
  }
  for (const id of plan.remove) ops.push({ op: 'remove', sceneId: id });
  for (const id of plan.moved) ops.push({ op: 'move', sceneId: id });
  const head = baseSpec.scenes.filter((s) => s.type !== 'step').map((s) => byId.get(s.id));
  const scenes = [...head, ...plan.order.map((id) => byId.get(id))];
  // Timing rule (integer milliseconds, exactly the player's own reflow: start(k+1) = start(k) + dur(k) - crossfade).
  const baseStart = new Map(); { let t = 0; baseSpec.scenes.forEach((s, k) => { baseStart.set(s.id, t); t += ms(s.dur) - (k < baseSpec.scenes.length - 1 ? XF : 0); }); }
  const specChanged = new Set([...plan.draw.map((d) => d.sceneId), ...plan.insert.map((x) => x.sceneId), ...(plan.changes || []).map((c) => c.sceneId)]);
  const changed = new Set(specChanged), timing = { moved: [], retimed: [] };
  const mod = (x) => ((x % RETIME_STEP_MS) + RETIME_STEP_MS) % RETIME_STEP_MS;
  let t = 0;
  for (let k = 0; k < scenes.length; k++) {
    const s = scenes[k];
    if (baseStart.has(s.id) && !changed.has(s.id) && mod(t - baseStart.get(s.id)) !== 0) { changed.add(s.id); timing.moved.push({ sceneId: s.id, shiftMs: t - baseStart.get(s.id) }); }
    const nx = scenes[k + 1];
    if (nx && baseStart.has(nx.id) && !specChanged.has(nx.id) && changed.has(s.id)) {
      const r = mod(-(t + ms(s.dur) - XF - baseStart.get(nx.id)));
      if (r) {
        check(s.type === 'step', 'motion_structure_unproved', `scene ${s.id} cannot be lengthened`);
        s.dur = (ms(s.dur) + r) / 1000;
        timing.retimed.push({ sceneId: s.id, addedMs: r });
        if (!ops.some((o) => o.sceneId === s.id && o.op === 'retime')) ops.push({ op: 'retime', sceneId: s.id, addedMs: r });
      }
    }
    t += ms(s.dur) - (k < scenes.length - 1 ? XF : 0);
  }
  timing.changed = [...changed].sort();
  return { spec: { ...structuredClone(baseSpec), scenes }, timing, ops };
}

/** Published script + the same structure (drawn steps inert, cut steps gone, new steps in place), renumbered in slide order. */
export function buildStructureScript({ baseScript, plan, rows = {}, visualBound = [] }) {
  const steps = structuredClone(baseScript.steps);
  const groups = [];   // each slide step with the action-only steps right before it
  let pending = [];
  for (const st of steps) { if (st.motionSceneId) { groups.push({ id: st.motionSceneId, steps: [...pending, st] }); pending = []; } else pending.push(st); }
  const tail = pending;
  for (const d of plan.draw) {
    const g = groups.find((x) => x.id === d.sceneId); check(g, 'motion_structure_unproved', `slide ${d.sceneId}: no script step`);
    const st = g.steps.at(-1);
    Object.assign(st, { capture: false, drawn: true, motionSource: 'drawn', drawnReason: d.reason }); delete st.motionCapture;
  }
  for (const c of visualBound) { const g = groups.find((x) => x.id === c.sceneId); const r = rows[c.sceneId]; g.steps.at(-1).motionCapture = `assets/captures/${r.rawMedia}`; }
  for (const x of plan.insert) {
    const r = rows[x.sceneId];
    const st = { action: x.step.action, url: x.step.url, route: x.step.route, title: x.step.title, ...(x.step.target ? { target: x.step.target } : {}),
      ...(x.narration ? { narration: x.narration.text, caption: x.narration.text } : {}), motionSceneId: x.sceneId,
      ...(x.capture ? { capture: true, media: { pre: r.rawMedia }, motionCapture: `assets/captures/${r.rawMedia}` } : { capture: false, drawn: true, motionSource: 'drawn', drawnReason: x.reason }) };
    groups.push({ id: x.sceneId, steps: [st] });
  }
  const out = plan.order.map((id) => groups.find((g) => g.id === id)).flatMap((g, k, all) => {
    // A new step replays from its neighbour's recording time (it was not recorded): ts of the slide before it, + 1 ms.
    const st = g.steps.at(-1);
    if (st.ts === undefined) { const prev = all[k - 1]?.steps.at(-1); st.ts = Number.isFinite(prev?.ts) ? prev.ts + 1 : 0; }
    return g.steps;
  });
  return { ...structuredClone(baseScript), steps: [...out, ...tail].map((s, i) => ({ ...s, index: i })) };
}

// ============================================================================================ 6. scene-aligned map (pure)
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;
/**
 * The frame map between the published and candidate player timelines for a structure change. `changed` = slides whose
 * spec changed (drawn / recaptured / new / lengthened); a slide that moved by a fraction of a frame is added to it here.
 * Removed slides exist only in `base`. Every other slide must keep its own timing, take and transition and move by a
 * whole number of frames; frames that show a changed or removed slide (fade-in to the next slide fully in, +1 guard
 * frame) and the first camera/pointer/highlight move of a slide whose neighbour changed (the player hands the camera,
 * pointer and dimming over from the previous step: renderer/motion/player.html plan/cameraAt/cursorAt/dimAt) are the
 * changed region; every other frame maps one-to-one to a frame of the same slide. Nothing is supplied by a caller.
 */
export function deriveStructureMap({ base, next, changed, fps = NARRATION_FPS, handoff }) {
  check(base && next && Array.isArray(base.scenes) && Array.isArray(next.scenes), 'motion_trace_invalid', 'timeline');
  check(handoff && handoff.cam, 'motion_structure_unproved', 'the frozen player\'s camera hand-off rule is not available');
  const bIds = base.scenes.map((s) => s.id), nIds = next.scenes.map((s) => s.id);
  const removed = bIds.filter((id) => !nIds.includes(id)), added = nIds.filter((id) => !bIds.includes(id));
  const ch = new Set(changed);
  for (const id of added) check(ch.has(id), 'motion_structure_unproved', `slide ${id} is new but not a changed slide`);
  const bOf = new Map(base.scenes.map((s) => [s.id, s])), nOf = new Map(next.scenes.map((s) => [s.id, s]));
  const shift = {}, shiftFrames = {}, moved = [];
  for (const id of nIds) {
    if (!bOf.has(id) || ch.has(id)) continue;
    const b = bOf.get(id), n = nOf.get(id), d = (n.start - b.start) * fps;
    if (!near(d, Math.round(d))) { ch.add(id); moved.push(id); continue; }
    const own = (x) => [x.end - x.start, x.out - x.start, x.voiceAt == null ? null : x.voiceAt - x.start];
    const [eb, ob, vb] = own(b), [en, on, vn] = own(n);
    check(near(eb, en) && near(ob, on) && (vb === null ? vn === null : near(vb, vn)) && (b.audio ?? null) === (n.audio ?? null) && (b.audioDur ?? 0) === (n.audioDur ?? 0)
      && b.type === n.type && b.transition === n.transition && near(b.transitionDur ?? 0, n.transitionDur ?? 0), 'motion_structure_unproved', `slide ${id} changed its own timing, take or transition`);
    shift[id] = n.start - b.start; shiftFrames[id] = Math.round(d);
  }
  const camMove = (s) => Math.min(handoff.moves[s.id] ?? handoff.cam.move, (s.out - s.start) * 0.6);
  const prevOf = (t, k, pred = () => true) => { for (let j = k - 1; j >= 0; j--) if (pred(t.scenes[j])) return t.scenes[j]; return null; };
  // A slide whose previous scene or previous step differs (or changed) re-runs the hand-off from a different state.
  const handed = new Set();
  next.scenes.forEach((n, k) => {
    if (ch.has(n.id) || !bOf.has(n.id)) return;
    const kb = bIds.indexOf(n.id);
    const pn = prevOf(next, k), pb = prevOf(base, kb), sn = prevOf(next, k, (s) => s.type === 'step'), sb = prevOf(base, kb, (s) => s.type === 'step');
    if ((pn?.id ?? null) !== (pb?.id ?? null) || (sn?.id ?? null) !== (sb?.id ?? null) || (pn && ch.has(pn.id)) || (sn && ch.has(sn.id))) handed.add(n.id);
  });
  const windows = (t, own) => {
    const out = [];
    t.scenes.forEach((s, k) => {
      const nx = t.scenes[k + 1];
      if (own(s.id)) out.push({ scene: s.id, reason: removed.includes(s.id) ? 'cut slide' : 'changed slide', range: [s.start, nx ? nx.start + (nx.transitionDur || 0) : t.total] });
      if (handed.has(s.id)) out.push({ scene: s.id, reason: 'hand-off from a different or changed slide before it', range: [s.start, s.start + Math.max(s.transitionDur || 0, camMove(s)) + 0.6] });
    });
    return out;
  };
  const nb = Math.ceil(base.total * fps), nn = Math.ceil(next.total * fps);
  const winB = windows(base, (id) => ch.has(id) || removed.includes(id)), winN = windows(next, (id) => ch.has(id));
  const dirty = (wins, total) => { const set = new Set(); for (const w of wins) for (let f = Math.max(0, Math.floor(w.range[0] * fps) - 1); f < Math.min(total, Math.ceil(w.range[1] * fps) + 1); f++) set.add(f); return set; };
  const cb = dirty(winB, nb), cn = dirty(winN, nn);
  const owner = (t, f) => t.scenes.findLast((s) => s.start <= f / fps + 1e-9) || t.scenes[0];
  const pairs = [];
  const lastB = base.scenes.at(-1).id;
  for (let f = 0; f < nb; f++) {
    if (cb.has(f)) continue;
    const k = owner(base, f), d = shiftFrames[k.id];
    check(d !== undefined, 'motion_structure_unproved', `frame ${f} of slide ${k.id} has no unchanged counterpart`);
    const g = f + d;
    if (k.id === lastB && nIds.at(-1) === k.id && (g >= nn || f >= nb - 1) && g >= nn - 1) { cb.add(f); if (g < nn) cn.add(g); continue; }   // tail rounding
    check(g >= 0 && g < nn && !cn.has(g) && owner(next, g).id === k.id, 'motion_structure_unproved', `frame ${f} of slide ${k.id} has no counterpart at its new position`);
    pairs.push([f, g, k.id]);
  }
  const mapped = new Set(pairs.map(([, g]) => g));
  check(mapped.size === pairs.length, 'motion_structure_unproved', 'two published frames map to one candidate frame');
  for (let g = 0; g < nn; g++) if (!cn.has(g) && !mapped.has(g)) {
    if (g >= nn - 1 && owner(next, g).id === nIds.at(-1)) { cn.add(g); continue; }   // tail rounding
    hold('motion_structure_unproved', `candidate frame ${g} is outside every changed slide but has no published counterpart`);
  }
  check(pairs.length > 0, 'motion_no_protected_frames', 'every frame shows a changed slide');
  const runs = [];
  for (const [f, g] of pairs) { const last = runs.at(-1); if (last && last.base[1] === f && last.next[1] === g) { last.base[1] = f + 1; last.next[1] = g + 1; } else runs.push({ base: [f, f + 1], next: [g, g + 1], shiftFrames: g - f }); }
  const sceneFrames = {};
  for (const [, , id] of pairs) sceneFrames[id] = (sceneFrames[id] || 0) + 1;
  return { fps, frames: { base: nb, next: nn }, changed: [...ch].sort(), removed, added, moved, handed: [...handed].sort(), shift, shiftFrames,
    windows: { base: winB, next: winN }, changedFrames: { base: frameRuns([...cb]), next: frameRuns([...cn]) }, runs, protectedFrames: pairs.length, sceneFrames };
}

// ============================================================================================ 7. article text
/**
 * Article text edits a structure repair may make (bound by motion-article occurrence binding when verbatim):
 *  - a cut slide's spoken line is removed (new '');
 *  - a new slide's line is added right after the previous slide's line ({old: prev, new: prev + ' ' + line}).
 * Reordered lines are never moved in the article (listed instead). -> {replacements:[{sceneId, old, new}], notes:[sentence]}
 */
export function structureTextEdits({ baseSpec, candSpec, plan }) {
  const line = (s) => String(s?.narration || '').trim();
  const replacements = [], notes = [], used = new Set();
  for (const id of plan.remove) { const s = baseSpec.scenes.find((x) => x.id === id); if (line(s)) { replacements.push({ sceneId: id, old: line(s), new: '' }); used.add(line(s)); } }
  for (const x of plan.insert) {
    if (!x.narration) continue;
    const k = candSpec.scenes.findIndex((s) => s.id === x.sceneId);
    const prev = candSpec.scenes.slice(0, k).reverse().find((s) => s.type === 'step' && line(s) && baseSpec.scenes.some((b) => b.id === s.id && line(b) === line(s)));
    if (!prev || used.has(line(prev))) { notes.push(`New slide ${x.sceneId}'s line is not added to the article (no unchanged sentence of the slide before it to anchor it); add it by hand if the article should mention it.`); continue; }
    replacements.push({ sceneId: x.sceneId, old: line(prev), new: `${line(prev)} ${x.narration.text.trim()}` }); used.add(line(prev));
  }
  if (plan.moved.length) notes.push(`Slide${plan.moved.length === 1 ? '' : 's'} ${plan.moved.join(', ')} moved in the video; the article's sentences are not reordered automatically.`);
  return { replacements, notes };
}

// ============================================================================================ 8. drawing (Record with Claude path)
/**
 * Draw ONE slide drift could not capture, with the Record-with-Claude drawn-screen generator (injected `drawScreen`;
 * production: tools/motion-chat-drawn.mjs drawScreen with the strict claude-opus-5-5 --effort high runner). References:
 * the published captures of the nearest captured slides (never the slide's own); drawnBefore: the nearest drawn slides'
 * HTML (published drawn slides and the ones drawn earlier in this repair), for a matching style.
 */
export async function drawSlide({ snap, sceneId, reason, cause, after = null, insert = null, drawnSoFar = [], viewport }, { drawScreen, ask, signal = null }) {
  check(typeof drawScreen === 'function' && typeof ask === 'function', 'motion_draw_failed', 'no drawing runner');
  const slides = snap.spec.scenes.filter((s) => s.type === 'step');
  const anchor = insert ? (insert.after ?? slides[0].id) : sceneId;
  const at = slides.findIndex((s) => s.id === anchor);
  const project = path.join(snap.snapshotRoot, 'out', '_motion', snap.name);
  const neighbors = snap.scenes.filter((r) => r.source === 'capture' && r.sceneId !== sceneId && r.originalMedia)
    .map((r) => ({ r, d: Math.abs(slides.findIndex((s) => s.id === r.sceneId) - at) })).sort((a, b) => a.d - b.d).slice(0, 2)
    .map(({ r }) => ({ file: path.join(project, r.originalMedia), sceneId: r.sceneId, shows: `slide ${r.sceneId} of this video, captured when it was recorded` }));
  check(neighbors.length, 'motion_draw_failed', `slide ${sceneId}: no captured slide to ground the drawing`);
  const st = insert ? insert.step : scriptStepFor(snap, sceneId) || {};
  const scene = insert ? null : snap.spec.scenes.find((s) => s.id === sceneId);
  const before = [...snap.spec.scenes.filter((s) => s.source === 'drawn' && s.drawn?.html).map((s) => ({ step: { id: s.id, instruction: s.narration || s.caption || '' }, html: s.drawn.html })), ...drawnSoFar].slice(-2);
  const label = st.target?.name || st.target?.label || null;
  let drawn;
  try {
    drawn = await drawScreen({
      blocked: { route: st.route || pathOf(st.url || '') || '', module: snap.spec.module || '', reason,
        screen: cause === 'after_state_change' ? `The screen this video shows at slide ${sceneId}, just BEFORE its action, as it looks after step ${after} (which changes data and could not be performed during the weekly check; it is drawn too).`
          : `The screen this video shows at slide ${sceneId}, just BEFORE its action: ${scene?.narration || scene?.caption || st.title || ''}`.trim(),
        target: label ? `the control labelled "${label}" (mark it data-target)` : 'the element this step acts on (mark it data-target)',
        known: 'Tenant: Hadrius Academy demo company. Use generic sample rows only, never real customer data.', step: { id: sceneId, instruction: scene?.narration || st.title || '', label, action: st.action } },
      source: { repo: 'hadrius_frontend', route: st.route || '', evidence: [] }, neighbors, viewport, signal, ...(before.length ? { drawnBefore: before } : {}),
    }, { ask });
  } catch (e) {
    hold('motion_draw_failed', `slide ${sceneId}: ${String(e?.message || e).slice(0, 240)}`);
  }
  check(drawn && Buffer.isBuffer(drawn.png) && drawn.sha256 === sha256(drawn.png) && drawn.label === 'Drawn, not captured', 'motion_draw_failed', `slide ${sceneId}: the drawing is not a labelled drawn screen`);
  check(drawn.viewport?.width === viewport.width && drawn.viewport?.height === viewport.height, 'motion_draw_failed', `slide ${sceneId}: drawn at the wrong size`);
  return drawn;
}

// ============================================================================================ 9. render
const pngSize = (file) => { const b = fs.readFileSync(file); check(b.length >= 24 && b.toString('latin1', 12, 16) === 'IHDR', 'motion_draw_failed', `${path.basename(file)} is not a PNG`); return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }; };
const asFit = async (fit, req) => { const r = await fit(req); if (!r?.ok) hold(r?.code && /^motion_/.test(r.code) ? r.code : 'motion_capture_geometry_unverified', r?.error || 'fit failed'); return r.rows; };

/**
 * Render a structure repair: exact control first, then (only after the control equals the published video) draw the
 * unreachable slides, fit drawings / new captures / recaptures through M2, voice the new lines in the published voice,
 * build the candidate (buildStructureSpec / buildStructureScript) and render it with 4 workers.
 * deps: render, decode, duration, fit, voice, drawScreen + ask (only when something is drawn), log.
 */
export async function renderMotionStructureRepair({ repo, name, plan, out, workers = MOTION_WORKERS, voiceCharacters = 0, voiceJournal = null, reach = null }, deps) {
  const log = deps.log || (() => {});
  check(workers === MOTION_WORKERS, 'motion_workers_unpinned', `workers=${workers}`);
  check(typeof out === 'string' && path.isAbsolute(out), 'motion_unsafe_path', 'out must be absolute');
  check(!fs.existsSync(out), 'motion_output_exists', out);
  check(!path.resolve(out).startsWith(path.join(fs.realpathSync(repo), 'out', '_motion') + path.sep), 'motion_unsafe_path', 'out may not be inside a Motion project');
  for (const k of ['render', 'decode', 'duration']) check(typeof deps[k] === 'function', 'motion_result_invalid', `structure repair needs deps.${k}`);
  fs.mkdirSync(out, { recursive: true });
  const result = { schema: 1, kind: 'motion-repair', mode: STRUCTURE_MODE, name, workers, startedAt: new Date().toISOString(), status: 'running',
    costs: { elevenLabsCharacters: 0, modelCalls: 0, networkCalls: 0 } };
  const write = () => fs.writeFileSync(path.join(out, 'repair.json'), JSON.stringify(result, null, 1) + '\n');
  try {
    const snap = await resolvePublishedSnapshot({ repo, name });
    result.baselineSha256 = snap.baselineSha256; result.publishId = snap.baseline.publishId; result.published = { mp4: snap.baseline.mp4.sha256, spec: snap.baseline.spec.sha256, renderer: snap.renderer };
    const edits = narrationEdits(structuredClone(snap.spec));
    check(edits.revoice.length === 0 && edits.drop.length === 0, 'motion_probe_revoice_required', 'the published narration does not match its takes');
    result.sourceBefore = statTree(snap.projectDir);
    // Bind everything BEFORE any render, drawing or spend.
    const p = validateStructurePlan({ snap, plan });
    const visual = p.changes.length ? validateMotionPatch({ baselineSpec: snap.spec, baselineScript: snap.script, scenes: snap.scenes, changes: p.changes }) : [];
    if ((p.draw.length || p.insert.some((x) => !x.capture))) check(typeof deps.drawScreen === 'function' && typeof deps.ask === 'function', 'motion_draw_failed', 'no drawing runner');
    if (p.insert.some((x) => x.narration)) check(typeof deps.voice === 'function', 'motion_result_invalid', 'structure repair needs deps.voice');
    result.planInput = plan; result.reach = reach;
    result.plan = { draw: p.draw, remove: p.remove, order: p.order, moved: p.moved,
      insert: p.insert.map((x) => ({ sceneId: x.sceneId, after: x.after, step: x.step, capture: x.capture ? { sha256: x.capture.sha256, bbox: x.capture.bbox, viewport: x.capture.viewport } : null,
        narration: x.narration ? { text: x.narration.text, proofSha256: x.narration.proofSha256 } : null, reason: x.reason })) };
    write();
    // ---- 1. control ----
    const ctlRoot = buildRenderRoot(snap, path.join(out, 'roots', 'control'), { repo });
    const ctl = await renderOnce({ id: 'control', root: ctlRoot.root, specPath: ctlRoot.specPath, out, render: deps.render, workers, log });
    verifyRenderRoot(snap, ctlRoot.root);
    await deps.decode(snap.mp4Path, path.join(out, 'evidence', 'published'));
    await deps.decode(ctl.mp4, path.join(out, 'evidence', 'control'));
    const pubEv = loadEvidence(path.join(out, 'evidence', 'published')), ctlEv = loadEvidence(path.join(out, 'evidence', 'control'));
    check(pubEv.summary.file.sha256 === snap.baseline.mp4.sha256, 'motion_probe_evidence_invalid', 'decoded published file is not the baseline MP4');
    const cmp = compareEvidence(ctlEv, pubEv);
    result.control = { sha256: ctl.sha256, bytes: ctl.bytes, wallMs: ctl.wallMs, previewSha256: ctl.previewSha256, line: ctl.line, decodedEqual: cmp.decodedEqual, fileEqual: cmp.fileEqual,
      differingFrames: cmp.video.differingFrames, audio: cmp.audio };
    write();
    check(cmp.decodedEqual, 'motion_control_not_baseline', `the unchanged control differs from the published MP4 (${cmp.video.differingFrames} frames; pcm ${cmp.audio.pcmEqual}); nothing drawn, voiced or rendered`);
    // ---- 2. drawings (Record-with-Claude path) ----
    const drawDir = path.join(out, 'drawn');
    const drawnSoFar = [], drawnRows = {};
    result.drawn = [];
    const toDraw = [...p.draw.map((d) => ({ sceneId: d.sceneId, reason: d.reason, cause: d.cause, after: d.after ?? null, insert: null })),
      ...p.insert.filter((x) => !x.capture).map((x) => ({ sceneId: x.sceneId, reason: x.reason, cause: 'unreachable', after: null, insert: x }))];
    // Drawn at the size the video's own captures have (the first captured slide's original screenshot).
    let viewport = null;
    if (toDraw.length) {
      const ref = snap.scenes.find((r) => r.source === 'capture' && r.originalMedia);
      try { viewport = pngSize(path.join(snap.snapshotRoot, 'out', '_motion', name, ref.originalMedia)); } catch { hold('motion_draw_failed', 'the size of the video\'s captures could not be read'); }
    }
    for (const d of toDraw) {
      const drawn = await drawSlide({ snap, ...d, drawnSoFar, viewport }, { drawScreen: deps.drawScreen, ask: deps.ask });
      fs.mkdirSync(drawDir, { recursive: true });
      const file = path.join(drawDir, `${drawn.sha256}.png`);
      check(!fs.existsSync(file), 'motion_draw_failed', `slide ${d.sceneId}: two drawn screens came out identical`);
      fs.writeFileSync(file, drawn.png, { flag: 'wx' });
      drawnSoFar.push({ step: { id: d.sceneId, instruction: d.reason }, html: drawn.html });
      drawnRows[d.sceneId] = { file, sha256: drawn.sha256, target: drawn.target, viewport: drawn.viewport };
      result.costs.modelCalls += (drawn.evidence || []).length;
      result.drawn.push({ sceneId: d.sceneId, sha256: drawn.sha256, target: drawn.target, viewport: drawn.viewport, html: drawn.html, reason: drawn.reason, references: drawn.references,
        label: drawn.label, features: drawn.features || [], evidence: drawn.evidence || [], cause: d.cause });
      write();
    }
    // ---- 3. M2 fit: recaptures (with the geometry control), drawings and new captures ----
    const rows = {};
    if (visual.length) {
      const fit = await fitRecaptures({ bound: visual, publishedProjectDir: path.join(snap.snapshotRoot, 'out', '_motion', name), baselineSpec: snap.spec, workDir: path.join(out, 'fit-recapture'), fit: deps.fit || ((r) => pythonFit(r, { repo })) });
      for (const r of fit.rows) rows[r.sceneId] = r;
    }
    const fresh = [...toDraw.map((d) => {
      const dr = drawnRows[d.sceneId], step = d.insert ? { ...d.insert.step, index: 0 } : { ...scriptStepFor(snap, d.sceneId) };
      // An untargeted step (navigate/view) keeps no highlight: the drawing's own data-target is not adopted as a box.
      const targeted = !!step.target;
      if (!targeted) step.target = null;
      return { sceneId: d.sceneId, boundStep: { ...step, motionSceneId: d.sceneId, capture: true, drawn: false }, rawPath: dr.file, rawSha256: dr.sha256,
        bbox: targeted ? { x: dr.target.x, y: dr.target.y, w: dr.target.width, h: dr.target.height } : null, viewport: { w: dr.viewport.width, h: dr.viewport.height }, kind: 'drawn' };
    }), ...p.insert.filter((x) => x.capture).map((x) => ({ sceneId: x.sceneId, boundStep: { ...x.step, index: 0, motionSceneId: x.sceneId, capture: true }, rawPath: x.capture.path, rawSha256: x.capture.sha256,
      bbox: x.capture.bbox, viewport: x.capture.viewport, kind: 'capture' }))];
    if (fresh.length) {
      const dir = path.join(out, 'fit-structure'), rec = path.join(dir, 'rec');
      fs.mkdirSync(rec, { recursive: true });
      for (const f of fresh) { f.rawMedia = `step_${f.rawSha256.slice(0, 12)}.png`; fs.copyFileSync(f.rawPath, path.join(rec, f.rawMedia), fs.constants.COPYFILE_EXCL); }
      const req = fitRequest({ bound: fresh.map((f) => ({ sceneId: f.sceneId, boundStep: f.boundStep, rawMedia: f.rawMedia, raw: { sha256: f.rawSha256 }, bbox: f.bbox, viewport: f.viewport })),
        recordingDir: rec, outDir: path.join(dir, 'fit'), captionsFromNarration: (snap.spec.captions || 'narration') === 'narration' });
      const got = await asFit(deps.fit || ((r) => pythonFit(r, { repo })), req);
      got.forEach((r, i) => { check(r.sceneId === fresh[i].sceneId && hashFile(r.fittedPath) === r.fittedSha256, 'motion_geometry_mapping_conflict', fresh[i].sceneId);
        rows[r.sceneId] = { ...r, rawMedia: fresh[i].rawMedia, rawPath: path.join(rec, fresh[i].rawMedia), kind: fresh[i].kind }; });
    }
    result.fit = Object.values(rows).map((r) => ({ sceneId: r.sceneId, fittedSha256: r.fittedSha256, target: r.target, rawMedia: r.rawMedia, rawSha256: r.rawSha256, kind: r.kind || 'recapture', input: r.input ?? null }));
    write();
    // ---- 4. voice ONLY the new lines, in the published voice ----
    const voicedLines = p.insert.filter((x) => x.narration);
    const takes = {};
    const candRoot = buildRenderRoot(snap, path.join(out, 'roots', 'candidate'), { repo });
    const project = path.join(candRoot.root, 'out', '_motion', name);
    result.voice = null;
    if (voicedLines.length) {
      const reference = snap.spec.scenes.filter((s) => s.audio).map((s) => ({ id: s.id, text: String(s.narration || '').trim(), audio: path.join(snap.snapshotRoot, s.audio) }));
      const operationId = crypto.randomUUID();
      const request = { voice: snap.spec.voice, dir: path.join(out, 'voice'), lines: voicedLines.map((x) => ({ id: x.sceneId, text: x.narration.text.trim() })), reference,
        maxCharacters: voiceCharacters, journal: voiceJournal || path.join(out, 'voice', 'voice-journal.json'), operationId, recordingId: `drift-motion:${name}` };
      const voiced = await deps.voice({ request });
      check(voiced && Array.isArray(voiced.takes) && voiced.takes.length === voicedLines.length && voiced.voice === snap.spec.voice, 'motion_voice_unproven', 'the voicer did not return one take per new line in the published voice');
      result.voice = { voice: voiced.voice, model: voiced.model, operationId, spent: voiced.spent || 0, need: voiced.need ?? null, creditsBefore: voiced.creditsBefore ?? null, takes: [] };
      result.costs.elevenLabsCharacters = voiced.spent || 0;
      for (const x of voicedLines) {
        const t = voiced.takes.find((y) => y.id === x.sceneId);
        check(t && fs.existsSync(t.path) && !fs.lstatSync(t.path).isSymbolicLink() && hashFile(t.path) === t.sha256, 'motion_voice_unproven', `slide ${x.sceneId}: take file`);
        const file = path.basename(t.path);
        check(file.startsWith(`${x.sceneId}-`) && file.endsWith('.mp3'), 'motion_voice_unproven', `slide ${x.sceneId}: take name ${file}`);
        const dest = path.join(project, 'assets', 'takes', file);
        fs.copyFileSync(t.path, dest, fs.constants.COPYFILE_EXCL);
        const audioDur = await deps.duration(dest);
        takes[x.sceneId] = { audio: `out/_motion/${name}/assets/takes/${file}`, audioDur };
        result.voice.takes.push({ sceneId: x.sceneId, file, sha256: t.sha256, cached: !!t.cached, characters: t.characters || 0, operationId: t.operationId || null, audioDur: round3(audioDur) });
      }
      recordSpend(project, result.voice.takes.map((t) => ({ operationId: t.operationId || `cache:drift-${operationId}:${t.sceneId}`, at: new Date().toISOString(), by: 'drift', sceneId: t.sceneId,
        voice: voiced.voice, model: voiced.model, characters: t.characters, cached: t.cached })));
    }
    // ---- 5. candidate spec/script + files ----
    const { spec: candSpec, script: candScript, timing, ops, images } = assembleCandidate({ snap, name, p, rows, takes, drawn: result.drawn, visual });
    result.timing = timing; result.ops = ops;
    for (const [rel, src] of images) { check(src, 'motion_result_invalid', rel); const dest = path.join(candRoot.root, rel); fs.mkdirSync(path.dirname(dest), { recursive: true }); if (!fs.existsSync(dest)) fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL); }
    fs.writeFileSync(path.join(project, 'spec.json'), JSON.stringify(candSpec, null, 1));
    fs.writeFileSync(path.join(project, 'script.json'), JSON.stringify(candScript, null, 1));
    const specPath = path.join(project, 'spec.json'), scriptPath = path.join(project, 'script.json');
    const text = structureTextEdits({ baseSpec: snap.spec, candSpec, plan: p });
    result.article = { textReplacements: validateNarrationTextReplacements(text.replacements, 'structure.textReplacements', { allowRemoval: true }), notes: text.notes };
    write();
    // ---- 6. candidate render ----
    const cand = await renderOnce({ id: 'candidate', root: candRoot.root, specPath, out, render: deps.render, workers, log });
    check(canon(JSON.parse(fs.readFileSync(specPath, 'utf8'))) === canon(candSpec), 'motion_render_source_changed', 'the render rewrote the candidate spec');
    await deps.decode(cand.mp4, path.join(out, 'evidence', 'candidate'));
    const candEv = loadEvidence(path.join(out, 'evidence', 'candidate'));
    result.candidate = { sha256: cand.sha256, bytes: cand.bytes, wallMs: cand.wallMs, previewSha256: cand.previewSha256, line: cand.line, specSha256: hashFile(specPath), scriptSha256: hashFile(scriptPath), frames: candEv.frames.length };
    // The narration contract the automation hands to the article binding (removal allowed: a cut slide's sentence).
    result.narration = { mode: STRUCTURE_MODE, textReplacements: result.article.textReplacements };
    const touched = diffTrees(result.sourceBefore, statTree(snap.projectDir));
    check(touched.length === 0, 'motion_render_source_changed', touched.slice(0, 5).join(', '));
    result.status = 'rendered';
  } catch (e) {
    if (!(e instanceof MotionHold)) throw e;
    result.status = 'held'; result.holdCode = e.code; result.holdDetail = e.detail;
    if (e.removed) result.featureRemoved = e.removed;
  }
  result.finishedAt = new Date().toISOString();
  write();
  return result;
}

/** The candidate spec/script and the files they add, from the bound plan + produced materials (shared by render and certify). */
function assembleCandidate({ snap, name, p, rows, takes, drawn, visual }) {
  const imageRel = (r) => `out/_motion/${name}/assets/slides/${r.sceneId}-${r.fittedSha256.slice(0, 12)}.png`;
  const fitted = {}, images = [];
  for (const r of Object.values(rows)) {
    fitted[r.sceneId] = { image: imageRel(r), target: r.target ?? null, ...(r.kind !== 'drawn' && r.rawMedia ? { rawMedia: r.rawMedia } : {}) };
    images.push([imageRel(r), r.fittedPath ?? null]);
    if (r.kind !== 'drawn') images.push([`out/_motion/${name}/assets/captures/${r.rawMedia}`, r.rawPath ?? null]);
  }
  const drawnMeta = {};
  for (const d of drawn) {
    const rel = `out/_motion/${name}/assets/drawn/${d.sha256}.png`;
    drawnMeta[d.sceneId] = { html: d.html, reason: d.reason, references: d.references, label: d.label, image: rel };
    images.push([rel, rows[d.sceneId]?.rawPath ?? null]);
  }
  const built = buildStructureSpec({ baseSpec: snap.spec, name, plan: p, rows: fitted, takes, drawnMeta });
  const script = buildStructureScript({ baseScript: snap.script, plan: p, rows, visualBound: visual });
  return { spec: built.spec, script, timing: built.timing, ops: built.ops, images };
}

// ============================================================================================ 10. certify
/**
 * Independent certificate of a retained structure repair. deps: {decode, preview, duration, render, timeline, capture,
 * audioQa, transcript, environment?}. Rebuilds the expected candidate from the published snapshot + the bound plan + the
 * retained drawings/fits/takes (each re-hashed), then proves the picture, sound and words scene-aligned.
 */
export async function certifyMotionStructureResult({ repo, name, out, release = null }, deps) {
  const repairBytes = fs.readFileSync(path.join(out, 'repair.json'));
  const repair = JSON.parse(repairBytes.toString('utf8'));
  check(repair.schema === 1 && repair.kind === 'motion-repair' && repair.mode === STRUCTURE_MODE && repair.name === name && repair.status === 'rendered', 'motion_certificate_evidence_missing', 'repair.json');
  check(repair.workers === MOTION_WORKERS, 'motion_workers_unpinned', `workers=${repair.workers}`);
  for (const k of ['decode', 'preview', 'duration', 'render', 'timeline', 'capture', 'audioQa', 'transcript']) check(typeof deps[k] === 'function', 'motion_result_invalid', `certifier needs deps.${k}`);
  const cdir = path.join(out, 'certify');
  check(!fs.existsSync(cdir), 'motion_output_exists', cdir);
  fs.mkdirSync(cdir);
  const evidenceFiles = [];
  const keep = (abs) => { evidenceFiles.push({ path: path.relative(out, abs), sha256: hashFile(abs), bytes: fs.statSync(abs).size }); return abs; };
  const writeKeep = (file, value) => { fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 1) + '\n'); return keep(file); };
  // 1. published inputs + artifacts; own decode; control exact
  const snap = await resolvePublishedSnapshot({ repo, name });
  check(snap.baselineSha256 === repair.baselineSha256, 'motion_input_hash_mismatch', 'baseline.json changed since the repair');
  check(diffTrees(repair.sourceBefore, statTree(snap.projectDir)).length === 0, 'motion_render_source_changed', 'the published project changed');
  const control = path.join(out, 'control.mp4'), candidate = path.join(out, 'candidate.mp4');
  check(hashFile(control) === repair.control.sha256 && hashFile(candidate) === repair.candidate.sha256, 'motion_certificate_evidence_missing', 'control/candidate changed');
  await deps.decode(snap.mp4Path, path.join(cdir, 'evidence-published'));
  await deps.decode(candidate, path.join(cdir, 'evidence-candidate'));
  const pub = loadEvidence(path.join(cdir, 'evidence-published')), cand = loadEvidence(path.join(cdir, 'evidence-candidate'));
  const ctl = loadEvidence(path.join(out, 'evidence', 'control')), stageCand = loadEvidence(path.join(out, 'evidence', 'candidate'));
  check(pub.summary.file.sha256 === snap.baseline.mp4.sha256 && cand.summary.file.sha256 === repair.candidate.sha256 && ctl.summary.file.sha256 === repair.control.sha256, 'motion_certificate_evidence_missing', 'decoded files');
  check(stageCand.summary.video.framesSha256 === cand.summary.video.framesSha256 && stageCand.summary.audio.pcm.sha256 === cand.summary.audio.pcm.sha256, 'motion_certificate_inconsistent', 'render-stage candidate evidence disagrees with the certifier\'s own decode');
  for (const d of ['evidence-published', 'evidence-candidate']) for (const f of ['evidence.json', 'video-frames.jsonl', 'audio-packets.jsonl']) keep(path.join(cdir, d, f));
  for (const f of ['evidence.json', 'video-frames.jsonl', 'audio-packets.jsonl']) keep(path.join(out, 'evidence', 'control', f));
  const controlCmp = compareEvidence(ctl, pub);
  check(controlCmp.decodedEqual, 'motion_control_not_baseline', `control differs from the published MP4 (${controlCmp.video.differingFrames} frames, pcm ${controlCmp.audio.pcmEqual})`);
  // 2. re-bind the plan; rebuild the expected candidate from the retained, re-hashed materials
  const p = validateStructurePlan({ snap, plan: repair.planInput });
  check(canon({ draw: p.draw, remove: p.remove, order: p.order, moved: p.moved }) === canon({ draw: repair.plan.draw, remove: repair.plan.remove, order: repair.plan.order, moved: repair.plan.moved }), 'motion_certificate_inconsistent', 'plan');
  const visual = p.changes.length ? validateMotionPatch({ baselineSpec: snap.spec, baselineScript: snap.script, scenes: snap.scenes, changes: p.changes }) : [];
  const candRoot = path.join(out, 'roots', 'candidate'), ctlRoot = path.join(out, 'roots', 'control');
  const candProject = path.join(candRoot, 'out', '_motion', name);
  const candSpecPath = path.join(candProject, 'spec.json'), candScriptPath = path.join(candProject, 'script.json');
  check(hashFile(candSpecPath) === repair.candidate.specSha256 && hashFile(candScriptPath) === repair.candidate.scriptSha256, 'motion_render_source_changed', 'candidate spec/script changed after the render');
  const candSpec = JSON.parse(fs.readFileSync(candSpecPath, 'utf8')), candScript = JSON.parse(fs.readFileSync(candScriptPath, 'utf8'));
  const rows = {};
  for (const r of repair.fit) {
    const img = path.join(candProject, 'assets', 'slides', `${r.sceneId}-${r.fittedSha256.slice(0, 12)}.png`);
    check(fs.existsSync(img) && hashFile(img) === r.fittedSha256, 'motion_candidate_not_adopted', `${r.sceneId}: the candidate image is not the fitted picture`);
    rows[r.sceneId] = { sceneId: r.sceneId, fittedSha256: r.fittedSha256, target: r.target, rawMedia: r.rawMedia, rawSha256: r.rawSha256, kind: r.kind };
  }
  for (const d of repair.drawn || []) {
    const file = path.join(candProject, 'assets', 'drawn', `${d.sha256}.png`);
    check(fs.existsSync(file) && hashFile(file) === d.sha256 && rows[d.sceneId]?.rawSha256 === d.sha256 && d.label === 'Drawn, not captured', 'motion_candidate_not_adopted', `${d.sceneId}: the drawn screen is not the fitted one`);
  }
  for (const x of p.insert.filter((y) => y.capture)) check(rows[x.sceneId]?.rawSha256 === x.capture.sha256, 'motion_capture_geometry_unverified', `${x.sceneId}: fitted from another capture`);
  for (const v of visual) check(rows[v.sceneId]?.rawSha256 === v.raw.sha256, 'motion_capture_geometry_unverified', `${v.sceneId}: fitted from another capture`);
  const takes = {};
  for (const x of p.insert.filter((y) => y.narration)) {
    const t = repair.voice?.takes?.find((y) => y.sceneId === x.sceneId);
    const file = path.join(candProject, 'assets', 'takes', t?.file || '-');
    check(t && fs.existsSync(file) && hashFile(file) === t.sha256, 'motion_voice_unproven', `slide ${x.sceneId}: the new take is not the voiced take`);
    takes[x.sceneId] = { audio: `out/_motion/${name}/assets/takes/${t.file}`, audioDur: await deps.duration(file) };
  }
  const expected = assembleCandidate({ snap, name, p, rows, takes, drawn: repair.drawn || [], visual });
  check(canon(expected.spec) === canon(candSpec), 'motion_candidate_spec_tampered', 'the candidate spec is not the published spec plus exactly the approved structure');
  check(canon(expected.script) === canon(candScript), 'motion_candidate_spec_tampered', 'the candidate script is not the published script plus exactly the approved structure');
  check(canon(expected.ops) === canon(repair.ops), 'motion_certificate_inconsistent', 'ops');
  const newAssets = new Set(expected.images.map(([rel]) => rel).concat(Object.values(takes).map((t) => t.audio)));
  const pubAssets = new Map(snap.assets.map((a) => [a.path, a]));
  const candAssets = assetHashes(candRoot, candSpec, candScript, candProject);
  for (const a of candAssets) if (!newAssets.has(a.path)) check(pubAssets.get(a.path)?.sha256 === a.sha256, 'motion_render_source_changed', `candidate asset ${a.path} is not the published file`);
  check(rendererIdentity(candRoot) === snap.baseline.renderer.sha256 && rendererIdentity(ctlRoot) === snap.baseline.renderer.sha256, 'motion_render_source_changed', 'a render root does not hold the published renderer');
  // 3. frozen player pages + timelines; derived structure map
  const basePage = await deps.preview({ root: ctlRoot, specPath: path.join(ctlRoot, 'out', '_motion', name, 'spec.json') });
  const nextPage = await deps.preview({ root: candRoot, specPath: candSpecPath });
  check(hashFile(basePage) === repair.control.previewSha256 && hashFile(nextPage) === repair.candidate.previewSha256, 'motion_trace_invalid', 'a rebuilt player page differs from the page the frames were drawn from');
  const tlBase = await deps.timeline({ previewPath: basePage, spec: snap.spec, root: ctlRoot });
  const tlNext = await deps.timeline({ previewPath: nextPage, spec: candSpec, root: candRoot });
  writeKeep(path.join(cdir, 'timeline-control.json'), tlBase); writeKeep(path.join(cdir, 'timeline-candidate.json'), tlNext);
  const playerSrc = fs.readFileSync(path.join(candRoot, 'renderer', 'motion', 'player.html'), 'utf8');
  const handoff = cameraHandoffRule(playerSrc, snap.spec);
  // Spec-level changes, derived (never taken from repair.json): new / drawn / recaptured / lengthened slides.
  const baseScene = new Map(snap.spec.scenes.map((s) => [s.id, s]));
  const specChanged = candSpec.scenes.filter((s) => !baseScene.has(s.id) || canon(s) !== canon(baseScene.get(s.id))).map((s) => s.id);
  const map = deriveStructureMap({ base: tlBase, next: tlNext, changed: specChanged, fps: snap.spec.fps || NARRATION_FPS, handoff: { ...handoff, moves: { ...handoff.moves, ...cameraHandoffRule(playerSrc, candSpec).moves } } });
  // 4. PICTURE (a): lossless scene-aligned equality of every frame of every slide that kept its picture and timing
  const tasks = captureTasks(map.runs);
  const lb = await deps.capture({ previewPath: basePage, spec: snap.spec, root: ctlRoot, tasks: tasks.base });
  const ln = await deps.capture({ previewPath: nextPage, spec: candSpec, root: candRoot, tasks: tasks.next });
  const lossless = { compared: 0, mismatches: [] };
  for (const r of map.runs) for (let i = 0; i < r.base[1] - r.base[0]; i++) {
    const f = r.base[0] + i, g = r.next[0] + i, a = lb.get(f), b = ln.get(g);
    check(typeof a === 'string' && typeof b === 'string', 'motion_frame_coverage_missing', `lossless frame ${f}/${g} was not captured`);
    lossless.compared++;
    if (a !== b) lossless.mismatches.push([f, g]);
  }
  writeKeep(path.join(cdir, 'lossless.json'), { schema: 1, runs: map.runs, base: Object.fromEntries(lb), next: Object.fromEntries(ln) });
  if (lossless.mismatches.length) {
    const sc = (f) => tlBase.scenes.findLast((s) => s.start <= f / map.fps + 1e-9)?.id;
    hold('motion_protected_frame_changed', `slide ${[...new Set(lossless.mismatches.map(([f]) => sc(f)))].join(', slide ')}: ${lossless.mismatches.length} unchanged frame(s) are drawn differently at their new position`);
  }
  // 4. PICTURE (b): the decoded stable prefix is exact
  const encoder = encoderGuardProfile(fs.readFileSync(path.join(candRoot, 'tools', 'motion-render.mjs'), 'utf8'));
  let contentOffset = 0;
  for (const bp of snap.spec.bumpers?.pre || []) contentOffset += (await deps.duration(path.join(candRoot, bp))) - encoder.bumperXfade.seconds;
  const prefix = decodedPrefixEnd({ retime: map, encoder, contentOffset });
  for (let i = 0; i < prefix.finalEnd; i++) {
    const a = pub.frames[i], b = cand.frames[i];
    check(a && b && a.sha256 === b.sha256 && a.pts === b.pts, 'motion_protected_frame_changed', `decoded frame ${i}, before any changed slide, differs from the published video`);
  }
  // 5. SOUND: control-style reproduction, stems, takes (structure mode)
  const published = Object.fromEntries(snap.spec.scenes.filter((s) => s.audio).map((s) => [s.id, pubAssets.get(s.audio)?.sha256 ?? null]));
  const audio = await deps.audioQa({ request: {
    out: path.join(cdir, 'audio'), mixProfileSource: fs.readFileSync(path.join(candRoot, 'tools', 'motion-render.mjs'), 'utf8'), structure: true,
    changed: Object.keys(takes), removed: map.removed, shift: map.shift, takes: { published },
    base: { timeline: tlBase, spec: snap.spec, root: ctlRoot, mp4: snap.mp4Path }, next: { timeline: tlNext, spec: candSpec, root: candRoot, mp4: candidate } } });
  if (fs.existsSync(path.join(cdir, 'audio', 'audio-report.json'))) keep(path.join(cdir, 'audio', 'audio-report.json'));
  // 6. WORDS: every line heard in its slot; new lines heard; cut lines' own words not heard
  const lines = tlNext.scenes.filter((s) => s.audio).map((s) => ({ id: s.id, text: String(candSpec.scenes.find((x) => x.id === s.id).narration).trim(), start: s.voiceAt + contentOffset, end: s.voiceAt + contentOffset + s.audioDur }));
  const wordChanges = [...p.insert.filter((x) => x.narration).map((x) => ({ sceneId: x.sceneId, old: '', new: x.narration.text })),
    ...p.remove.map((id) => ({ sceneId: id, old: String(baseScene.get(id).narration || '').trim(), new: '' })).filter((c) => c.old)];
  const transcript = await deps.transcript({ request: { out: path.join(cdir, 'transcript'), candidate, candidateSha256: repair.candidate.sha256, lines, changed: wordChanges, structure: true } });
  check(transcript?.ok === true && typeof transcript.sha256 === 'string', 'motion_transcript_failed', 'no passing transcript');
  if (fs.existsSync(path.join(cdir, 'transcript', 'transcript-report.json'))) {
    keep(path.join(cdir, 'transcript', 'transcript-report.json'));
    check(hashFile(path.join(cdir, 'transcript', 'transcript-report.json')) === transcript.sha256, 'motion_certificate_inconsistent', 'transcript report');
  }
  // 7. PICTURE (c): an independent re-render of the certified project decodes equal to the candidate
  const repro = copyCandidateProject(snap, candRoot, path.join(out, 'roots', 'reproduce'), { repo });
  check(hashFile(path.join(repro.root, 'out', '_motion', name, 'spec.json')) === repair.candidate.specSha256, 'motion_render_source_changed', 'reproduction spec');
  const rr = await renderOnce({ id: 'reproduce', root: repro.root, specPath: repro.specPath, out, render: deps.render, workers: repair.workers, log: deps.log || (() => {}) });
  await deps.decode(rr.mp4, path.join(cdir, 'evidence-reproduce'));
  const rep = loadEvidence(path.join(cdir, 'evidence-reproduce'));
  for (const f of ['evidence.json', 'video-frames.jsonl', 'audio-packets.jsonl']) keep(path.join(cdir, 'evidence-reproduce', f));
  const repCmp = compareEvidence(rep, cand);
  check(repCmp.decodedEqual, 'motion_candidate_not_reproducible', `rendering the certified project again gives a different video (${repCmp.video.differingFrames} frames, sound ${repCmp.audio.pcmEqual ? 'equal' : 'different'})`);
  // 8. scope bookkeeping in CANDIDATE final frames
  const total = cand.frames.length, off = contentOffset * map.fps;
  const finalRun = ([a, b]) => [Math.max(0, Math.ceil(a + off) + 1), Math.min(total, Math.floor(b + off) - 1)];
  const prot = new Set(Array.from({ length: Math.min(prefix.finalEnd, total) }, (_, i) => i));
  for (const r of map.runs) { const [a, b] = finalRun(r.next); for (let j = a; j < b; j++) prot.add(j); }
  const protectedRuns = frameRuns([...prot]), dirtyRuns = frameRuns(Array.from({ length: total }, (_, i) => i).filter((i) => !prot.has(i)));
  check(dirtyRuns.length > 0 && protectedRuns.length > 0, 'motion_certificate_inconsistent', 'scope');
  const scopePolicy = { schema: 1, kind: 'motion-structure-scope', changed: map.changed, removed: map.removed, added: map.added, moved: map.moved, handed: map.handed,
    shiftFrames: map.shiftFrames, windows: map.windows, encoder: encoder.sha256, contentOffset, workers: repair.workers, fps: map.fps, prefix };
  writeKeep(path.join(cdir, 'scope.json'), { ...scopePolicy, runs: map.runs, protected: protectedRuns, dirty: dirtyRuns });
  // 9. profile + binding + certificate
  const env = deps.environment ? await deps.environment() : null;
  const currentRenderer = (() => { try { return rendererIdentity(repo); } catch { return null; } })();
  const profile = { schema: 1, kind: 'motion-render-profile', workers: MOTION_WORKERS, policy: 'exact', mode: STRUCTURE_MODE,
    renderer: { published: snap.baseline.renderer.sha256, current: currentRenderer, files: snap.baseline.renderer.files },
    encoder: { sha256: encoder.sha256, stage1: encoder.stage1, stage2: encoder.stage2 }, mix: { sha256: audio.mixProfileSha256 }, retimeStepMs: RETIME_STEP_MS,
    takeLoudnessToleranceLu: 2.0, page: { viewport: [snap.spec.width || 1920, snap.spec.height || 1080], deviceScaleFactor: 1, fps: snap.spec.fps || 30 },
    fonts: snap.fonts.map((f) => [f.path, f.sha256]), environment: env };
  const profileBytes = JSON.stringify(profile, null, 1) + '\n';
  writeKeep(path.join(cdir, 'profile.json'), profileBytes);
  const certInputHash = sha256(canon(snap.assets.map((a) => [a.path, a.sha256])));
  const reps = repair.article?.textReplacements || [];
  const structure = { ops: expected.ops, drawn: [...p.draw.map((d) => d.sceneId), ...p.insert.filter((x) => !x.capture).map((x) => x.sceneId)], order: p.order };
  const narrationRelease = { mode: STRUCTURE_MODE, structure,
    changes: reps.map((r) => ({ sceneId: r.sceneId, oldSha256: textSha(r.old), newSha256: textSha(r.new), proofSha256: sha256(canon(p.insert.find((x) => x.sceneId === r.sceneId)?.narration?.proof ?? { cut: r.sceneId })) })),
    ...(reps.length ? { textReplacements: reps } : {}) };
  let bindingBytes;
  if (release) {
    const candText = fs.readFileSync(candSpecPath, 'utf8');
    const rel = { schema: 1, engine: 'motion', name, language: candSpec.language, output: release.pylon ? 'video+article' : 'video', module: candSpec.module || 'Other',
      baselineSha256: snap.baselineSha256, inputHash: certInputHash, selectionInputHash: release.selectionInputHash, preparationHash: release.preparationHash,
      sharedFingerprint: release.sharedFingerprint, localScriptSha256: release.localScriptSha256 ?? sha256(snap.scriptBytes), proposedScriptSha256: hashFile(candScriptPath),
      spec: { sha256: sha256(candText), version: specVersion(candText) },
      assets: candAssets.map((a) => ({ path: a.path, sha256: a.sha256, bytes: a.bytes, role: a.role, ...(a.scene ? { scene: a.scene } : {}), ...(a.shared ? { shared: true } : {}) })),
      profileSha256: sha256(profileBytes), candidateSha256: repair.candidate.sha256, drive: release.drive, pylon: release.pylon ?? null, narration: narrationRelease };
    validateMotionRelease(rel);
    bindingBytes = JSON.stringify(rel, null, 1) + '\n';
    fs.writeFileSync(path.join(cdir, 'release.json'), bindingBytes, { flag: 'wx' }); keep(path.join(cdir, 'release.json'));
  } else {
    const binding = { schema: 1, kind: 'motion-repair-binding', name, baselineSha256: snap.baselineSha256, publishId: snap.baseline.publishId, specSha256: snap.baseline.spec.sha256,
      candidateSha256: repair.candidate.sha256, candidateSpecSha256: hashFile(candSpecPath), candidateScriptSha256: hashFile(candScriptPath), repairSha256: sha256(repairBytes),
      profileSha256: sha256(profileBytes), scopePolicyHash: sha256(canon(scopePolicy)), narration: narrationRelease };
    bindingBytes = JSON.stringify(binding, null, 1) + '\n';
    fs.writeFileSync(path.join(cdir, 'repair-binding.json'), bindingBytes); keep(path.join(cdir, 'repair-binding.json'));
  }
  const after = statTree(snap.projectDir);
  const cert = {
    schema: 1, kind: 'motion-drift-certificate', engine: 'motion', ok: true, dry_run: false, noop: false, source_unchanged: diffTrees(repair.sourceBefore, after).length === 0,
    candidate, candidate_sha256: repair.candidate.sha256, candidate_script: candScriptPath, baseline_sha256: snap.baselineSha256,
    release_sha256: sha256(bindingBytes), profile_sha256: sha256(profileBytes),
    inputs: { inputHash: certInputHash, files: snap.assets.map((a) => ({ path: a.path, sha256: a.sha256, bytes: a.bytes, role: a.role })) },
    scope: { frames: total, dirty: dirtyRuns, protected: protectedRuns, policyHash: sha256(canon(scopePolicy)), policy: scopePolicy, structure: { runs: map.runs, frames: map.frames, shift: map.shift, changedFrames: map.changedFrames } },
    control: { policy: 'exact', workers: repair.workers, framesCompared: pub.frames.length, framesEqual: pub.frames.length - controlCmp.video.differingFrames,
      timestampsEqual: controlCmp.video.ptsEqual, audioEqual: controlCmp.audio.pcmEqual && controlCmp.audio.packetPayloadEqual && controlCmp.audio.packetTimingEqual && controlCmp.audio.primingEqual,
      fileEqual: controlCmp.fileEqual, sha256: repair.control.sha256,
      renderer: { published: snap.baseline.renderer.sha256, current: currentRenderer, changed: currentRenderer !== snap.baseline.renderer.sha256, requalifiedByControl: currentRenderer !== snap.baseline.renderer.sha256 } },
    video: { frames: total, protectedCompared: prot.size, protectedMismatches: 0, ptsEqual: repCmp.video.ptsEqual, decodedExactPrefix: prefix.finalEnd,
      losslessSceneAligned: { compared: lossless.compared, mismatches: 0, runs: map.runs.length }, reproduction: { sha256: rr.sha256, decodedEqual: true, fileEqual: repCmp.fileEqual },
      structure: { ops: expected.ops, changed: map.changed, moved: map.moved, removed: map.removed, added: map.added, drawn: structure.drawn, retimed: expected.timing.retimed } },
    audio: { soundtrackIdentical: false, packetPayloadEqual: false, pcmEqual: false, complete: true, mixProfileSha256: audio.mixProfileSha256,
      reproduction: audio.reproduction, music: audio.music ?? null, voice: audio.voice, unchangedTakes: audio.unchangedTakes, changedTakes: audio.changedTakes,
      neighbourTakes: audio.neighbourTakes, elevenLabsCharacters: repair.costs.elevenLabsCharacters },
    transcript: { sha256: transcript.sha256, ok: true, lines: Object.keys(transcript.lines || {}).length, replaced: transcript.replaced, threshold: transcript.threshold },
    evidence: evidenceFiles,
    sources: { publishedProject: path.relative(repo, snap.projectDir), before: sha256(canon(repair.sourceBefore)), after: sha256(canon(after)) },
  };
  validateMotionCertificate(cert, { mode: STRUCTURE_MODE });
  fs.writeFileSync(path.join(out, 'verification.json'), JSON.stringify(cert, null, 1) + '\n', { flag: 'wx' });
  return cert;
}

export { structureSummary } from './motion-holds.mjs';
export { MotionHold };
