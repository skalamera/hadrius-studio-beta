// M7 extension D: the flow detector for Motion videos. Drift's capture (capture.mjs, flowEvidence mode for Motion
// scripts) records where every click landed, an unexpected screen/dialog after a click (with its screenshot and the one
// link that continues to the next recorded page), and per step the live reach facts (httpStatus, finalUrl, redirected,
// navEntry). This module turns two such captures of the same video (the first run and its retry) into the flow
// comparison ext C repairs from (`video.repair.structure.flow`, read by motion-structure.structureFromFlow):
//   added  a click now lands on a NEW screen/dialog (route/title not in the published flow) and exactly one read-only
//          link there continues to the next recorded page (drift followed it and arrived) -> a new slide after it, its
//          action = that link, its picture = today's capture, its line = an author + independent verifier review
//          (createAddedStepReviewer, the classic review adapter; injected fakes in tests);
//   cut    a recorded step's control/screen is gone while the next recorded step is reached directly (the click before
//          it lands on the next page, or its own address now redirects there) and that next step resolves -> cut;
//   moved  two consecutive recorded pages are reached only in swapped order (the clicks around them land on each other's
//          pages) -> the two slides swap places.
// Conservative: a rule must hold on EVERY capture (at least two: the run and its retry; a single capture never
// proposes anything), a step may belong to one rule only, and any confirmed flow signal no rule explains means no
// proposal at all (the existing holds/human routing stay, with a plain-English note). Pure apart from hashing the
// capture files it names. Reached only behind KBS_DRIFT_MOTION=1 + KBS_STUDIO_V2=1.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { canon, sha256 } from './motion-contracts.mjs';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const hashFile = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
export const pathOf = (u) => {
  if (typeof u !== 'string' || !u) return null;
  try { return new URL(u).pathname.replace(/\/+$/, '') || '/'; } catch { return u.split(/[?#]/)[0].replace(/\/+$/, '') || '/'; }
};
const LOGIN_RE = /\/(login|log-in|signin|sign-in|auth|sso|oauth|callback|mfa|verify|password)(\/|$)/i;
export const FLOW_FACTS_SCHEMA = 'motion-flow-facts-v1';

/** A Motion script (local project/library form): only these get flowEvidence captures and a retry. */
export const isMotionScript = (script) => !!(script && (script.engine === 'motion' || script.motionPublish || (script.steps || []).some((s) => typeof s?.motionSceneId === 'string')));

/**
 * One capture (capture.mjs run.json + its directory) -> the compact facts the detector compares across attempts.
 * Every after-click screenshot is named by absolute path and hashed here (the structure plan re-checks the hash).
 */
export function flowFactsFromRun(run, runDir) {
  const findings = Array.isArray(run?.findings) ? run.findings : [];
  const landedKind = (i) => findings.find((f) => f.step === i && /^click_(destination_differs|destination_redirected|navigated_unexpectedly)$/.test(f.kind))?.kind ?? null;
  const steps = (run?.steps || []).filter((s) => s && s.status !== 'drawn_not_checked').map((s) => {
    let after = null;
    if (isObj(s.afterClick) && typeof s.afterClick.screenshot === 'string') {
      const abs = path.resolve(runDir, s.afterClick.screenshot);
      const ok = fs.existsSync(abs);
      after = { url: s.afterClick.url ?? null, path: pathOf(s.afterClick.url), title: s.afterClick.title ?? null, dialog: s.afterClick.dialog ?? null,
        screenshot: ok ? abs : null, sha256: ok ? hashFile(abs) : null, bridgeCount: s.afterClick.bridgeCount ?? 0, bridge: s.afterClick.bridge ?? null,
        reachedNext: s.afterClick.reachedNext === true, afterBridgeUrl: s.afterClick.afterBridgeUrl ?? null, visibleText: typeof s.afterClick.visibleText === 'string' ? s.afterClick.visibleText.slice(0, 4000) : null };
    }
    return { index: s.index, action: s.action ?? null, url: s.url ?? null, reached: !!s.screenshot && !s.error, error: s.error ?? null,
      targetStatus: s.target?.status ?? null, guard: s.mutationGuard?.status ?? null, landedKind: landedKind(s.index), landedUrl: s.afterClickUrl ?? null,
      httpStatus: Number.isInteger(s.httpStatus) ? s.httpStatus : null, finalUrl: s.finalUrl ?? null, redirected: typeof s.redirected === 'boolean' ? s.redirected : null,
      navEntry: s.navEntry ?? null, navLabel: s.navLabel ?? null, afterClick: after };
  });
  return { schema: FLOW_FACTS_SCHEMA, runDir: runDir ?? null, status: run?.status ?? null, viewport: run?.viewport ? { w: run.viewport.width, h: run.viewport.height } : null,
    deviceScaleFactor: run?.deviceScaleFactor ?? 1, steps };
}

/** Does this capture show anything the flow detector acts on (a click landing elsewhere, an unexpected screen)? -> retry */
export function flowSignals(facts) {
  return (facts?.steps || []).filter((s) => s.landedKind === 'click_destination_differs' || s.landedKind === 'click_navigated_unexpectedly' || s.afterClick).map((s) => s.index);
}

/** The live reach facts of the FIRST capture by step index (decideReach's live side; motion-structure.reachFromJob). */
export function liveFactsByIndex(motionFlow) {
  const first = motionFlow?.attempts?.[0];
  if (!first || first.schema !== FLOW_FACTS_SCHEMA) return null;
  return Object.fromEntries(first.steps.map((s) => [s.index, { httpStatus: s.httpStatus, finalUrl: s.finalUrl, redirected: s.redirected, navEntry: s.navEntry }]));
}

// ------------------------------------------------------------------------------------------- the rules (one capture)
function rulesFor({ att, steps, sceneOf, isCaptured, publishedPaths, publishedLabels }) {
  const fact = new Map(att.steps.map((s) => [s.index, s]));
  const st = new Map(steps.map((s) => [s.index, s]));
  const p = (i) => pathOf(st.get(i)?.url);
  const landed = (i) => { const f = fact.get(i); return f?.landedKind === 'click_destination_differs' || f?.landedKind === 'click_navigated_unexpectedly' ? pathOf(f.landedUrl) : null; };
  const out = [];
  for (const s of steps) {
    const i = s.index, f = fact.get(i);
    if (!f || !isCaptured(sceneOf(i))) continue;
    // added: the click lands on a screen the published flow never shows, and one read-only link continues to the next page.
    const a = f.afterClick, next = st.get(i + 1);
    if (a && next && a.screenshot && a.sha256 && a.bridgeCount === 1 && a.bridge && a.bridge.mutating === false && a.bridge.role === 'link' && a.reachedNext === true
      && pathOf(a.bridge.href) === p(i + 1) && a.path && !LOGIN_RE.test(a.path)) {
      const newPage = !a.dialog && f.landedKind === 'click_destination_differs' && !publishedPaths.has(a.path);
      const title = String(a.dialog?.title ?? '').trim();
      const newDialog = !!a.dialog && a.path === p(i + 1) && next.target && next.target.inDialog !== true && !!title && !publishedLabels.has(title.toLowerCase());
      if (newPage || newDialog) out.push({ rule: 'added', steps: [i], sig: `added|${i}|${a.path}|${title}|${a.bridge.name}|${pathOf(a.bridge.href)}`, at: i, screen: a, viewport: att.viewport, dpr: att.deviceScaleFactor });
    }
    // cut: this step's control/screen is gone, the next recorded step is reached directly and resolves.
    const fn = fact.get(i + 1);
    if (st.has(i - 1) && st.has(i + 1) && isCaptured(sceneOf(i + 1)) && p(i) !== p(i + 1) && fn?.reached && (fn.targetStatus == null || fn.targetStatus === 'resolved')) {
      const gone = f.targetStatus === 'missing' || f.httpStatus === 404 || (pathOf(f.finalUrl) === p(i + 1) && pathOf(f.finalUrl) !== p(i));
      const direct = landed(i - 1) === p(i + 1) || (pathOf(f.finalUrl) === p(i + 1));
      if (gone && direct) out.push({ rule: 'cut', steps: [i - 1, i], sig: `cut|${i}`, at: i });
    }
    // moved: i and i+1 are reached only in swapped order.
    if (st.has(i + 1) && isCaptured(sceneOf(i + 1)) && p(i) && p(i + 1) && p(i) !== p(i + 1) && landed(i + 1) === p(i)) {
      const prevClick = st.has(i - 1) && fact.get(i - 1)?.action === 'click', after = st.has(i + 2) && f.action === 'click';
      const c1 = prevClick && landed(i - 1) === p(i + 1), c2 = after && landed(i) === p(i + 2);
      if ((!prevClick || c1) && (!after || c2) && (c1 || c2)) out.push({ rule: 'moved', steps: [i - 1, i, i + 1].filter((k) => st.has(k)), sig: `moved|${i}`, at: i });
    }
  }
  const covered = new Set(out.flatMap((r) => r.steps));
  const unexplained = att.steps.filter((f) => (f.landedKind === 'click_destination_differs' || f.landedKind === 'click_navigated_unexpectedly' || f.afterClick) && !covered.has(f.index))
    .map((f) => ({ sig: `signal|${f.index}|${pathOf(f.afterClick?.url ?? f.landedUrl)}`, index: f.index, to: f.afterClick?.url ?? f.landedUrl ?? null }));
  return { rules: out, unexplained };
}

/**
 * The flow comparison for one Motion video from its captures (job.motionFlow.attempts, the run + its retry).
 * -> {proposal: {flow, added:[{entry, reviewInput}], cut:[sceneId], moved:[sceneId], evidence:[sentence]} | null, notes:[sentence]}
 * flow is exactly structureFromFlow's input; each added entry's narration is filled by the caller from the review.
 */
export function detectMotionFlow({ snap, attempts, detection = null }) {
  const notes = [];
  if (!Array.isArray(attempts) || !attempts.length || attempts.some((a) => a?.schema !== FLOW_FACTS_SCHEMA)) return { proposal: null, notes };
  const steps = [...(detection || snap.script).steps].sort((a, b) => a.index - b.index);
  const sceneOf = (i) => steps.find((s) => s.index === i)?.motionSceneId ?? null;
  const isCaptured = (id) => !!id && snap.scenes.find((r) => r.sceneId === id)?.source === 'capture';
  const slides = snap.spec.scenes.filter((s) => s.type === 'step').map((s) => s.id);
  const publishedPaths = new Set(steps.map((s) => pathOf(s.url)).filter(Boolean));
  const publishedLabels = new Set(steps.flatMap((s) => [s.title, s.target?.name]).filter(Boolean).map((x) => String(x).trim().toLowerCase()));
  const per = attempts.map((att) => rulesFor({ att, steps, sceneOf, isCaptured, publishedPaths, publishedLabels }));
  const sigs = (k) => new Set([...per[k].rules.map((r) => r.sig), ...per[k].unexplained.map((u) => u.sig)]);
  const all = per.map((_, k) => sigs(k));
  const confirmed = (sig) => attempts.length >= 2 && all.every((s) => s.has(sig));
  const rules = per[0].rules.filter((r) => confirmed(r.sig));
  const unexplained = per[0].unexplained.filter((u) => confirmed(u.sig));
  const seenOnce = [...new Set(per.flatMap((x) => [...x.rules.map((r) => r.sig), ...x.unexplained.map((u) => u.sig)]))].filter((s) => !confirmed(s));
  const stepNo = (i) => `step ${i + 1}${sceneOf(i) ? ` (slide ${sceneOf(i)})` : ''}`;
  if (attempts.length < 2 && seenOnce.length) notes.push('The app\'s flow looked different on one capture, but it was not captured a second time to confirm it, so the slides were not added, cut or moved.');
  else for (const s of seenOnce) { const [kind, i] = s.split('|'); notes.push(`${kind === 'signal' ? 'A click' : `A ${kind} slide`} at ${stepNo(Number(i))} showed up on one capture but not on the retry, so nothing was changed for it.`); }
  if (unexplained.length) {
    for (const u of unexplained) notes.push(`At ${stepNo(u.index)} the app now goes to ${pathOf(u.to) ?? 'another screen'}, on every capture, but drift cannot tell whether a slide was added, cut or moved, so nothing was changed automatically.`);
    return { proposal: null, notes };
  }
  if (!rules.length) return { proposal: null, notes };
  const owner = new Map();
  for (const r of rules) for (const k of r.steps) { if (owner.has(k)) { notes.push(`${stepNo(k)} fits more than one flow change (${owner.get(k)} and ${r.rule}), so nothing was changed automatically.`); return { proposal: null, notes }; } owner.set(k, r.rule); }
  let order = [...slides];
  const evidence = [], added = [], cut = [], moved = [];
  const n = attempts.length;
  for (const r of rules.filter((x) => x.rule === 'moved')) {
    const a = sceneOf(r.at), b = sceneOf(r.at + 1), ia = order.indexOf(a), ib = order.indexOf(b);
    if (ia < 0 || ib !== ia + 1) { notes.push(`Slides ${a} and ${b} are not next to each other in the video, so they were not swapped.`); return { proposal: null, notes }; }
    [order[ia], order[ib]] = [b, a]; moved.push(a, b);
    evidence.push(`Today the app reaches ${pathOf(steps.find((s) => s.index === r.at + 1).url)} before ${pathOf(steps.find((s) => s.index === r.at).url)} (seen on ${n} captures), so slides ${a} and ${b} swap places.`);
  }
  for (const r of rules.filter((x) => x.rule === 'cut')) {
    const id = sceneOf(r.at), nextId = sceneOf(r.at + 1);
    if (order.indexOf(nextId) !== order.indexOf(id) + 1) { notes.push(`Slide ${id} is not directly before ${nextId}, so it was not cut.`); return { proposal: null, notes }; }
    order = order.filter((x) => x !== id); cut.push(id);
    const label = steps.find((s) => s.index === r.at)?.target?.name;
    evidence.push(`${label ? `The "${label}" control of slide ${id}` : `Slide ${id}'s screen`} is gone and the app now goes straight to the next slide's page (${pathOf(steps.find((s) => s.index === r.at + 1).url)}) on ${n} captures, so slide ${id} is cut.`);
  }
  const flow = order.map((sceneId) => ({ sceneId }));
  for (const r of rules.filter((x) => x.rule === 'added')) {
    const id = sceneOf(r.at), a = r.screen, next = steps.find((s) => s.index === r.at + 1), here = steps.find((s) => s.index === r.at);
    const k = flow.findIndex((f) => f.sceneId === id);
    if (k < 0) { notes.push(`Slide ${id} is not in today's order, so no slide was added after it.`); return { proposal: null, notes }; }
    const vp = r.viewport && r.viewport.w > 0 && r.viewport.h > 0 ? r.viewport : { w: 1600, h: 900 };
    const b = a.bridge.bbox && [a.bridge.bbox.x, a.bridge.bbox.y, a.bridge.bbox.w, a.bridge.bbox.h].every(Number.isFinite) ? { x: a.bridge.bbox.x, y: a.bridge.bbox.y, w: a.bridge.bbox.w, h: a.bridge.bbox.h } : null;
    if (!b || (r.dpr ?? 1) !== 1) { notes.push(`The new screen after slide ${id} could not be framed from the capture (no box for "${a.bridge.name}" at pixel ratio 1), so it was not added.`); return { proposal: null, notes }; }
    let route = a.path; try { const u = new URL(a.url); route = u.pathname + u.search; } catch { /* keep the path */ }
    const entry = { new: true, step: { action: 'click', url: a.url, route, title: a.title ?? '', target: { name: a.bridge.name, role: a.bridge.role } },
      capture: { path: a.screenshot, sha256: a.sha256, bbox: b, viewport: vp }, narration: null };
    flow.splice(k + 1, 0, entry);
    const what = a.dialog ? `a new "${a.dialog.title}" dialog` : `a new page (${a.path})`;
    evidence.push(`After "${here?.target?.name ?? `step ${r.at + 1}`}" the app now shows ${what} before ${pathOf(next.url)}; on ${n} captures the one link "${a.bridge.name}" there led on to the next slide's page, so that screen is added after slide ${id}.`);
    added.push({ entry, after: id, reviewInput: { after: id, before: { sceneId: id, step: here ?? null }, next: { sceneId: sceneOf(r.at + 1), step: next ?? null },
      screen: { url: a.url, title: a.title, dialog: a.dialog, image: a.screenshot, sha256: a.sha256, visibleText: a.visibleText }, bridge: a.bridge } });
  }
  return { proposal: { flow, added, cut, moved: [...new Set(moved)], evidence }, notes };
}

// ------------------------------------------------------------------------------------------- the added step's line
export const ADDED_STEP_REVIEW_SCHEMA = Object.freeze({ type: 'object', additionalProperties: false, required: ['bindingDigest', 'narration'], properties: {
  bindingDigest: { type: 'string' },
  narration: { type: 'object', additionalProperties: false, required: ['status', 'suggestedNarration', 'accurate', 'reason', 'evidence'], properties: {
    status: { enum: ['new', 'unknown'] }, suggestedNarration: { type: ['string', 'null'] }, accurate: { type: 'boolean' }, reason: { type: 'string' }, evidence: { type: 'string' } } } } });

/**
 * The classic review path for a NEW slide's line: an author answer and a separate, independent verifier answer through a
 * runCodexReview-compatible adapter (tools/drift/codex-review.mjs; tests inject a fake). Both must agree on the exact
 * text and the verifier must call it accurate for the current screen. -> async (reviewInput) => {narration:{text, proof}} | null
 * The proof is what motion-structure.newLineProofOk / validateStructurePlan require (review + verification), plus the
 * binding digest and the adapter's own provider/model/review ids.
 */
export function createAddedStepReviewer({ runReview, binary = null, model = 'gpt-6.1-sol', effort = 'medium', outputDir, budget = null, timeoutMs = 300_000 } = {}) {
  if (typeof runReview !== 'function' || !outputDir) throw new Error('added_step_reviewer_needs_runReview_and_outputDir');
  return async ({ name, before, next, screen, bridge, images }) => {
    const pics = (images || []).filter((p) => typeof p === 'string' && fs.existsSync(p));
    if (!pics.includes(screen.image)) pics.splice(Math.min(1, pics.length), 0, screen.image);
    const binding = { schema: 'motion-added-step-v1', videoName: name, after: before.sceneId, next: next?.sceneId ?? null,
      screen: { url: screen.url, title: screen.title ?? null, dialog: screen.dialog ?? null, sha256: screen.sha256 }, bridge: { name: bridge.name, role: bridge.role, href: bridge.href },
      beforeNarration: before.step?.narration ?? null, nextNarration: next?.step?.narration ?? null, images: pics.map((p) => ({ path: p, sha256: hashFile(p) })) };
    const digest = sha256(canon(binding));
    const prompt = [
      'You review ONE new screen that now appears in a published Hadrius training video\'s flow. Return JSON only, matching the schema.',
      `Video: ${name}. The slide before it says: ${JSON.stringify(binding.beforeNarration ?? '')}. The slide after it says: ${JSON.stringify(binding.nextNarration ?? '')}.`,
      `Today, after that earlier step, the app shows ${screen.dialog ? `a dialog titled ${JSON.stringify(screen.dialog.title)}` : `the page ${screen.url}`}${screen.title ? ` (${JSON.stringify(screen.title)})` : ''}; the viewer must click the link ${JSON.stringify(bridge.name)} there to continue.`,
      'Attached images, in order: the recorded slide before, TODAY\'s new screen, the recorded slide after (when present).',
      'Write ONE short spoken narration sentence for the new screen in the same voice and tense as the neighbouring lines, naming only what is visible on TODAY\'s new screen and the click on that link. Do not invent features, data or outcomes. If the new screen is not clearly a normal step of this task (an error, a sign-in page, an announcement, an unrelated page), return status "unknown" with suggestedNarration null.',
      `Visible text of the new screen (truncated): ${JSON.stringify(String(screen.visibleText ?? '').slice(0, 2000))}`,
      `Echo bindingDigest exactly: ${digest}`,
    ].join('\n');
    const ask = async (p) => runReview({ prompt: p, images: pics, schema: structuredClone(ADDED_STEP_REVIEW_SCHEMA), outputDir, binary: typeof binary === 'function' ? await binary() : binary, model, effort, timeoutMs,
      beforeRun: () => { if (budget && !budget.take('semantic_repair')) throw new Error('review_budget_exhausted'); },
      validateAnswer: (raw) => { if (raw?.bindingDigest !== digest) throw new Error('review_binding_mismatch'); } });
    const meta = (x) => ({ provider: x?.provider ?? null, model: x?.model ?? null, effort: x?.effort ?? null, reviewId: x?.key ?? null, cached: x?.cached ?? null });
    const author = await ask(prompt), a = author?.raw?.narration;
    if (author?.raw?.bindingDigest !== digest || a?.status !== 'new' || typeof a.suggestedNarration !== 'string' || !a.suggestedNarration.trim()) return null;
    const text = a.suggestedNarration.trim();
    const verifier = await ask(`${prompt}\nINDEPENDENT VERIFICATION: a separate, fresh review, not the earlier author. Inspect the images yourself. Check this proposed line verbatim against TODAY's new screen: ${JSON.stringify(text)}. If it is accurate and names only what is visible, return status "new" with exactly that text and accurate true; otherwise return "unknown". Independent review identity nonce: ${JSON.stringify(author.key ?? '')}`);
    const v = verifier?.raw?.narration;
    if (!verifier?.key || verifier.key === author.key || verifier.raw.bindingDigest !== digest || v?.status !== 'new' || v.suggestedNarration?.trim() !== text || v.accurate !== true) return null;
    const proof = { bindingDigest: digest, binding,
      review: { narration: { status: 'new', suggestedNarration: text, reason: String(a.reason ?? ''), evidence: String(a.evidence ?? '') } },
      verification: { narration: { text, accurate: true, reason: String(v.reason ?? ''), evidence: String(v.evidence ?? '') } },
      metadata: { author: meta(author), verifier: meta(verifier) } };
    return { narration: { text, proof } };
  };
}
