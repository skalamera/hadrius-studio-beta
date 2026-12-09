// Hadrius Studio Motion chat (M5): describe a video, answer Claude's questions, approve a source-grounded plan and its
// settings, capture the real workflow in Hadrius Academy, build it with M2, then review it in M3's shared review. Also
// a per-slide chat that changes ONE slide's visuals through M3's transaction (Undo is M3's own).
//
// Routes (behind KBS_STUDIO_V2=1; off, every one answers 200 { ok:true, enabled:false } and touches nothing):
//   POST /motion/chat                     new { message, requestId } | continue { id, message, revision, requestId }
//   GET  /motion/chat/:id[?after=<seq>]   the conversation, its plan, progress and events (no model, browser or network);
//                                         a create chat that built a draft also carries `video`: what became of it NOW
//                                         (draft / saved / published / missing, motion-chat-video.mjs, derived read-only)
//   POST /motion/chat/:id/approve         { revision, planVersion, settings:{language,voice,output,module}, requestId }
//   POST /motion/chat/:id/cancel          { revision, requestId }
//   GET  /motion/chat[?kind=create|slide][&projectId=<id>]  past conversations, newest first, max 50 (read-only)
//   DELETE /motion/chat/:id               { revision, requestId }  takes a finished conversation off that list (journal kept)
//   POST /motion/:id/slides/:sceneId/chat { projectRevision, projectVersion, message, requestId }
// The bridge dispatches these BEFORE motionOpen, motionReview and motionStudio (owns(u)).
//
// Safety rules this module keeps (main plan 9 and 10.1, owner decisions 2026-12-01):
//  - Claude: every call is the injected strict runner, pinned to claude-opus-5-5 at high effort, no fallback; an answer
//    whose actual model (onMeta, from the CLI's modelUsage) is anything else is refused and recorded as evidence.
//  - Capture: only after an explicit approval that binds plan + settings + model evidence; only Hadrius Academy
//    (company 1150 on https://app.hadrius.com, fixed here, never from a request); model-proposed routes are relative
//    app paths only. Missing source/auth/balance/model/tenant fence is an operational hold, never a reason to draw.
//  - Build: M2's own draft builder through motionStudio.startDraft (same queue, checks and ledger as POST /motion/drafts)
//    with narrate:false and the approved per-step narration; ElevenLabs in the picked voice only.
//  - Files: this module writes only out/_motion/_chats/** and a ready draft's private chat.json. It never writes a
//    project's spec/script/review/costs or assets; slide changes go through review.mutate with the snapshot's tokens.
//  - Drawn screens (Task 10, continued 2026-12-02): only a safe, attempted blocked screen the RECORDER reported (typed
//    report with the captured steps, policy captureFallback) is drawn; auth/model/tenant/credit holds never are. The
//    capture then CONTINUES with the next approved step in a new take into the same recording, unless the unreachable
//    step changes data (then every remaining step is drawn: nothing is captured as if that action had happened). At
//    most DRAW_LIMIT drawn screens per video, else the chat asks first ("draw them anyway" lifts it for that chat).
//    Each drawing needs same-run captures of OTHER screens as its references (deps.draw = motion-chat-drawn.mjs
//    drawScreen); every drawn slide is labelled "Drawn, not captured" and keeps its approved line. M2 builds the real
//    captures plus the drawn PNGs through its trusted seam (startDraft preparedDrawn). Without deps.draw:
//    DRAW_UNAVAILABLE. See produce() for the whole rule.
//  - Restart: an active job is never resumed. It is marked interrupted (or reconciled from a server receipt).
//  - Save is not Publish: nothing here saves, renders, publishes or uploads.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { extractJson } from './coverage-scan.mjs';
import { planPrompt, replyFormatPrompt, planRepairPrompt, routeRepairPrompt, stepRepairPrompt, slidePrompt } from './motion-chat-prompts.mjs';
import {
  MOTION_MODEL, MOTION_EFFORT, ACADEMY, DRAW_UNAVAILABLE, PolicyError, modelEvidence, modelRefusal, checkMessage, validatePlan, validateQuestions,
  planVersionOf, approvalVersionOf, validateSettings, stepRepairProblem, rejectedPlanOf, recorderStep, attachNarration, applyOneSlide, applyAllSlides, slideAnswer, captureFallback, holdSentence, drawingPhase,
  droppedSteps, listedSteps, droppedSentence,
  drawingEvent, DRAW_LIMIT, DRAW_LIMIT_LIFTED, drawLimitMessage, drawLimitHard, isDrawAnyway, changesState, appRoute,
} from './motion-chat-policy.mjs';
import { pngSize } from './motion-drawn.mjs';
import { createActivity, publicActivity } from './motion-chat-activity.mjs';
import { createChatStore, newChatId, fingerprint, pushEvent, writeAtomic, StoreError, CHAT_ID, UUID, ACTIVE, TERMINAL, MAX_MESSAGES } from './motion-chat-state.mjs';
import { changeRecord, validRecord, revertChange, UndoRefusal, TOP_BAR } from './motion-chat-undo.mjs';
import { chatVideoState, chatDraftId } from './motion-chat-video.mjs';

const BODY_LIMIT = 64 * 1024;
const DRAFT_ID = /^d[0-9a-f]{12}$/;
const RECORDING_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
// Every take of one video together (the first take plus the takes that continue past unreachable screens).
export const CAPTURE_BUDGET_MS = 60 * 60 * 1000;
export const CAPTURE_TOO_LONG = 'Nothing was built: capturing in Hadrius Academy took longer than 60 minutes across its takes, so it was stopped. Nothing was drawn or published.';
const SCENE_ID = /^s\d+$/;
export const INTERRUPTED = 'Studio stopped before this video was ready. Nothing was published. Review the plan before trying again.';
export const SLIDE_INTERRUPTED = 'Studio stopped before this change was applied. The slide was not changed.';
export const SLIDE_CONFLICT = 'This slide was not changed: the video was edited while Claude was answering. Nothing was applied; reload it and ask again.';
export const SLIDE_NO_RECAPTURE = 'This slide was not changed: capturing one slide again re-runs the workflow in Hadrius Academy, and that needs its own approval. Record the video again with Record with Claude to recapture it.';
export const SLIDE_NOT_DRAWN = 'This slide was not changed: it is a real capture, and Studio draws a screen only when a capture could not reach it.';
export const SLIDE_NO_DRAW = 'This slide was not changed: redrawing is not available on this Mac.';

const send = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
const fail = (status, code, error, extra = {}) => ({ status, body: { ok: false, code, error, ...extra } });
const readBody = (req) => new Promise((resolve, reject) => {
  let data = '', over = false;
  req.on('data', (c) => { if (over) return; data += c; if (data.length > BODY_LIMIT) { over = true; reject(Object.assign(new Error('too large'), { tooLarge: true })); req.resume(); } });
  req.on('end', () => { if (over) return; try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('invalid JSON')); } });
  req.on('error', reject);
});
const exactKeys = (body, allowed) => Object.keys(body).filter((k) => !allowed.includes(k));
export const LIST_MAX = 50;
// A past conversation's name: its plan's title, else the first thing the person asked (one line, about 80 characters).
export function clipTitle(text, max = 80) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1), sp = cut.lastIndexOf(' ');
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,.;:!?-]+$/, '')}…`;
}
export function titleOf(c) {
  const planned = typeof c?.plan?.title === 'string' ? clipTitle(c.plan.title) : '';
  if (planned) return planned;
  const first = (Array.isArray(c?.messages) ? c.messages : []).find((m) => m?.role === 'user' && m.kind !== 'approval' && typeof m.text === 'string');
  return clipTitle(first?.text || '') || 'Untitled conversation';
}

// The approved plan step whose screen a blocked take could not reach. The recorder names the last step it worked on;
// when that step already has a capture, the screen it could not reach is the next approved step without one.
export function blockedStepOf(plan, report) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  // No named step (the take stopped before its first planned action): the first approved step without a capture.
  const i = report?.planStepId == null ? 0 : steps.findIndex((s) => s.id === report.planStepId);
  if (i < 0) return null;
  const captured = new Set((Array.isArray(report?.partial?.steps) ? report.partial.steps : []).filter((st) => st?.media?.pre).map((st) => st.planStepId).filter(Boolean));
  for (let j = i; j < steps.length; j++) if (!captured.has(steps[j].id)) return steps[j];
  return null;
}

// The real captures of a take, as the finished script carries them (a slide PNG of its own, never a drawn step).
export function realSteps(steps) {
  return (Array.isArray(steps) ? steps : []).filter((st) => st && st.capture !== false && st.drawn !== true && typeof st.media?.pre === 'string' && /^[A-Za-z0-9_-]+\.png$/.test(st.media.pre)).map((st) => structuredClone(st));
}

// Where a take that resumes the approved plan at step i starts: that step's own route, else the route the stopped take
// last reached (company/tenant parameters removed; the recorder adds Academy's itself), else the nearest earlier
// step's route, else the plan's start route. Always a relative app path (appRoute).
const TENANT_KEY = /^(company|company_id|companyid|tenant|org|org_id)$/i;
export function resumeRoute(plan, i, lastSafeRoute) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  const own = steps[i]?.route ? appRoute(steps[i].route) : null;
  if (own) return own;
  if (typeof lastSafeRoute === 'string' && lastSafeRoute.startsWith('/')) {
    try {
      const u = new URL(lastSafeRoute, ACADEMY.stagingBase);
      for (const k of [...u.searchParams.keys()]) if (TENANT_KEY.test(k)) u.searchParams.delete(k);
      const r = u.origin === ACADEMY.stagingBase ? appRoute(u.pathname + u.search) : null;
      if (r) return r;
    } catch { /* not a usable route; fall through */ }
  }
  for (let j = Math.min(i, steps.length) - 1; j >= 0; j--) { const r = steps[j]?.route ? appRoute(steps[j].route) : null; if (r) return r; }
  return plan.start_route;
}

export function createMotionChat(deps) {
  const { REPO_ROOT, studio, review } = deps;
  if (!REPO_ROOT || !studio || !review) throw new Error('createMotionChat needs REPO_ROOT, the bridge motion studio and the review');
  const enabled = deps.enabled || (() => true);
  const now = deps.now || (() => new Date().toISOString());
  const uuid = deps.uuid || (() => crypto.randomUUID());
  const bootId = deps.bootId || crypto.randomUUID();
  // (prompt, { signal, onMeta, onProgress, tools, purpose }) -> text  (strict runner). A call made with an operation's own
  // signal also reports Claude's live activity onto that chat (withActivity, below).
  const ask = deps.ask && ((prompt, opts = {}) => withActivity(opts.signal, opts.purpose, (onProgress) => deps.ask(prompt, { ...opts, onProgress }), () => deps.ask(prompt, opts)));
  const sourceReachable = deps.sourceReachable || (async () => false);
  const record = deps.record;                               // runAiRecord(item, options)
  const recorderSlot = deps.recorderSlot || (async () => ({ profileDir: undefined, release: () => {} }));
  const voices = deps.voices || (async () => []);
  const pickModule = deps.pickModule || (() => null);
  const preflight = deps.preflight || (async () => null);   // (settings) -> null | sentence (ElevenLabs key/balance ...)
  const projectHeld = deps.projectHeld || (() => null);     // M4's held(id): whole-video voicing or recovery
  const imageSize = deps.imageSize || (() => null);
  // What became of a create chat's draft (draft / saved as <name> / published), read when the chat is read. Optional
  // bridge readers: publishedCurrent(name) -> bool|null (motion-publish light status), pylonDraft(articleId) -> bool|null.
  const videoOf = (c, light) => { const d = chatDraftId(c); return d ? chatVideoState(REPO_ROOT, d, { title: c.plan?.title || null, light, publishedCurrent: deps.publishedCurrent, pylonDraft: deps.pylonDraft }) : null; };
  // (input) -> drawn result (tools/motion-chat-drawn.mjs drawScreen); input.onProgress carries the live activity.
  const draw = deps.draw ? (input) => withActivity(input?.signal, 'draw', (onProgress) => deps.draw({ ...input, onProgress }), () => deps.draw(input)) : null;
  const clock = deps.clock || (() => Date.now());           // wall clock for CAPTURE_BUDGET_MS (tests inject it)
  const store = deps.store || createChatStore({ root: REPO_ROOT, now });
  // ---------- live activity (tools/motion-chat-activity.mjs): what Claude is doing, on the chat record ----------
  const activity = createActivity({ store, now, ...(deps.activityTick ? { tick: deps.activityTick } : {}), ...(deps.activityIntervalMs ? { intervalMs: deps.activityIntervalMs } : {}) });
  const opOf = new WeakMap();                                // an operation's AbortSignal -> { id, opId } (set by launch)
  async function withActivity(signal, purpose, tracked, plain) {
    const o = signal && opOf.get(signal);
    if (!o) return plain();
    try { return await tracked(activity.progress(o.id, o.opId, purpose)); } finally { activity.done(o.id); }
  }
  const jobs = new Map();                                    // chatId -> { opId, abort }
  const abs = (p) => (path.isAbsolute(p) ? p : path.resolve(REPO_ROOT, p));
  // A slide's screenshot as the review serves it, only when it is a real PNG file inside the repo's out/ folder (relative
  // path, no symlink, no traversal); its real absolute path, else null.
  const ownedImage = (ref) => {
    if (typeof ref !== 'string' || !ref || path.isAbsolute(ref) || !/\.png$/i.test(ref) || ref.split(/[\\/]/).includes('..')) return null;
    try {
      const a = abs(ref), real = fs.realpathSync(a), outDir = fs.realpathSync(path.join(REPO_ROOT, 'out'));
      const rel = path.relative(outDir, real);
      return !fs.lstatSync(a).isSymbolicLink() && rel && !rel.startsWith('..') && !path.isAbsolute(rel) && fs.statSync(real).isFile() ? real : null;
    } catch { return null; }
  };
  let recovered = false;

  // ---------- durable transitions ----------
  // A worker's change lands only while its operation is still the chat's current one and still active.
  const live = (c, opId) => c.operation.id === opId && ACTIVE.has(c.state);
  function step(id, opId, fn) {
    try { return store.update(id, (c) => (live(c, opId) && !c.operation.cancelRequested ? (fn(c), c) : null)); } catch { return null; }
  }
  // The terminal transition of a worker. A cancel that was asked for wins unless `truth` says something already happened.
  function finish(id, opId, fn, { truth = false } = {}) {
    try {
      return store.update(id, (c) => {
        if (!live(c, opId)) return null;
        if (c.operation.cancelRequested && !truth) {
          c.state = 'cancelled'; c.error = null;
          pushEvent(c, now(), { kind: 'state', message: 'Cancelled.', status: 'cancelled' });
          fn.onCancel?.(c);
          return c;
        }
        fn(c);
        return c;
      });
    } catch { return null; }
  }
  const failWith = (sentence, code = 'failed') => Object.assign((c) => {
    c.state = 'failed'; c.error = { code, message: sentence };
    pushEvent(c, now(), { kind: 'state', message: sentence, status: 'failed' });
  });
  const phase = (c, p) => { c.progress = { ...c.progress, phase: p }; pushEvent(c, now(), { kind: 'phase', message: p }); };

  // ---------- restart: never resume, never guess ----------
  function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
  function recover() {
    if (recovered) return;
    recovered = true;
    for (const chat of store.list()) {
      if (!ACTIVE.has(chat.state) || chat.operation?.owner === bootId) continue;
      try {
        store.update(chat.id, (c) => {
          if (!ACTIVE.has(c.state) || c.operation.owner === bootId) return null;
          const at = now();
          if (c.state === 'cancelling') { c.state = 'cancelled'; pushEvent(c, at, { kind: 'state', message: 'Cancelled.', status: 'cancelled' }); return c; }
          if (c.kind === 'slide') {
            // The M3 transaction receipt says whether the change was committed before the stop; it is never applied again.
            const op = c.apply?.operationId;
            const meta = op && c.projectId ? readJson(path.join(studio.dirOf(c.projectId), 'review.json')) : null;
            const r = meta?.operations?.[String(op).toLowerCase()];
            if (r?.status === 'done') {
              c.state = 'applied';
              c.result = { projectRevision: null, projectVersion: null, sceneId: c.sceneId, kind: 'patch', undoAvailable: true, reconciled: true };
              pushEvent(c, at, { kind: 'state', message: 'The change was applied before Studio stopped. Reload the video to see it.', status: 'applied' });
            } else {
              c.state = 'interrupted'; c.error = { code: 'interrupted', message: SLIDE_INTERRUPTED };
              pushEvent(c, at, { kind: 'state', message: SLIDE_INTERRUPTED, status: 'interrupted' });
            }
            return c;
          }
          // A build that finished before the stop is ready only when M2's own build receipt for this operation names the
          // draft and that draft's spec exists; a folder alone proves nothing.
          if (c.state === 'building' && c.build?.operationId && UUID.test(c.build.operationId)) {
            const receipt = readJson(path.join(REPO_ROOT, 'out', '_motion', '_operations', `${c.build.operationId.toLowerCase()}.json`));
            const draftId = receipt?.operationId === c.build.operationId.toLowerCase() && DRAFT_ID.test(String(receipt?.id)) ? receipt.id : null;
            let ok = false;
            try { ok = !!(draftId && studio.lookup(draftId)?.cur); } catch { ok = false; }
            if (ok) {
              c.state = 'ready'; c.projectId = draftId; c.result = { projectId: draftId, notices: ['Studio restarted while this video was being finished; it was found complete.'], reconciled: true };
              pushEvent(c, at, { kind: 'state', message: 'The video is ready to review.', status: 'ready' });
              return c;
            }
          }
          c.state = 'interrupted'; c.error = { code: 'interrupted', message: INTERRUPTED };
          pushEvent(c, at, { kind: 'state', message: INTERRUPTED, status: 'interrupted' });
          return c;
        });
      } catch { /* a damaged journal stays as it is */ }
    }
  }

  // ---------- the GET shape ----------
  function view(c, after = null) {
    const events = after === null ? c.events.slice(-100) : c.events.filter((e) => e.seq > after);
    const truncated = after !== null && (events.length > 100 || (c.events.length && c.events[0].seq > after + 1));
    return {
      ok: true, id: c.id, kind: c.kind, revision: c.revision, state: c.state, messages: c.messages, plan: c.plan, planVersion: c.planVersion, droppedSteps: c.droppedSteps || null,
      settings: c.approval?.settings || null, approval: c.approval ? { planVersion: c.approval.planVersion, approvalVersion: c.approval.approvalVersion, at: c.approval.at } : null,
      progress: c.progress, events: events.slice(-100), eventsTruncated: !!truncated, lastSeq: c.nextSeq - 1,
      projectId: c.projectId, sceneId: c.sceneId, projectRevision: c.baseRevision, projectVersion: c.baseVersion,
      result: slideResult(c), error: c.error, rejectedPlan: c.rejectedPlan || null, modelEvidence: c.modelEvidence, cancelRequested: !!c.operation.cancelRequested,
      activity: publicActivity(c),
      model: { name: MOTION_MODEL, effort: MOTION_EFFORT }, createdAt: c.createdAt, updatedAt: c.updatedAt,
    };
  }

  // ---------- the inline Undo of one slide-chat change ----------
  // The record of what an applied change set: kept on the chat since it was applied, else computed (read-only) from the
  // review history when both sides of that revision are still kept; null hides the inline Undo (no guessing).
  function undoRecordOf(c) {
    if (c?.kind !== 'slide' || c.state !== 'applied' || !c.result || !['patch', 'redraw'].includes(c.result.kind)) return null;
    if (c.result.undo !== undefined) return validRecord(c.result.undo) ? c.result.undo : null;
    const R = c.result.projectRevision;
    if (!Number.isSafeInteger(R) || typeof review.revisionPair !== 'function' || !c.projectId) return null;
    let pair = null;
    try { pair = review.revisionPair(c.projectId, R); } catch { pair = null; }
    const rec = pair ? changeRecord(pair.before, pair.after, { revision: R, projectId: c.projectId }) : null;
    const touched = Array.isArray(c.result.slides) ? c.result.slides : [c.sceneId];
    return rec && rec.slides.every((s) => touched.includes(s.sceneId)) ? { ...rec, computed: true } : null;
  }
  function slideResult(c) {
    if (c.kind !== 'slide' || !c.result || c.state !== 'applied') return c.result;
    return { ...c.result, undo: undoRecordOf(c), undone: c.result.undone || null };
  }

  function blank(id, kind, text, requestId, fp, ack) {
    const at = now();
    return {
      schema: 1, id, revision: 1, state: 'thinking', kind, projectId: null, sceneId: null, baseRevision: null, baseVersion: null,
      messages: [{ role: 'user', text, at }], plan: null, planVersion: null, approval: null,
      progress: { phase: 'Reading the request', steps: [] }, modelEvidence: [], events: [], nextSeq: 1,
      requests: { [requestId.toLowerCase()]: { fingerprint: fp, ack } },
      operation: { id: uuid(), epoch: 1, owner: bootId, cancelRequested: false }, build: null, apply: null, result: null, error: null, createdAt: at, updatedAt: at,
    };
  }
  function launch(id, worker) {
    const c = store.get(id);
    const abort = new AbortController();
    jobs.set(id, { opId: c.operation.id, abort });
    opOf.set(abort.signal, { id, opId: c.operation.id });
    setImmediate(() => {
      Promise.resolve().then(() => worker(id, c.operation.id, abort.signal)).catch((e) => finish(id, c.operation.id, failWith(holdSentence('Nothing was done', e))))
        .finally(() => { if (jobs.get(id)?.opId === c.operation.id) jobs.delete(id); });
    });
  }

  // ---------- describe / clarify / plan ----------
  async function think(id, opId, signal) {
    if (!(await sourceReachable())) {
      return finish(id, opId, failWith('Nothing was planned: the Hadrius source code (the codebase MCP) could not be reached, so a plan would not be grounded. Try again when it is back.', 'source_unavailable'));
    }
    const c = store.get(id);
    let meta = null, text;
    try { text = await ask(planPrompt(c.messages), { signal, onMeta: (m) => { meta = m; }, tools: true, purpose: 'plan' }); }
    catch (e) { return finish(id, opId, failWith(holdSentence('Nothing was planned', signal.aborted ? new Error('cancelled') : e), 'model_error')); }
    const ev = modelEvidence('plan', meta, now());
    const formatEv = [];   // the format turn's evidence (below), recorded with the plan's
    const withEvidence = (fn) => Object.assign((x) => { x.modelEvidence = [...x.modelEvidence, ev, ...formatEv].slice(-50); fn(x); }, { onCancel: (x) => { x.modelEvidence = [...x.modelEvidence, ev, ...formatEv].slice(-50); } });
    if (!ev.ok) return finish(id, opId, withEvidence(failWith(modelRefusal('Nothing was planned', ev.actual), 'model_refused')));
    let reply;
    try { reply = extractJson(String(text || '')); } catch { reply = null; }
    // An answer that is not the required JSON gets ONE tool-free format turn (same strict model) before failing; a
    // still-unreadable answer is kept on the chat (capped) so the failure can be read afterwards.
    if (reply?.kind !== 'plan' && reply?.kind !== 'clarify' && !signal.aborted) {
      let fmeta = null, ftext = null;
      try { ftext = await ask(replyFormatPrompt(text), { signal, onMeta: (m) => { fmeta = m; }, tools: false, purpose: 'plan-format' }); } catch { ftext = null; }
      if (fmeta || ftext != null) {
        const fev = modelEvidence('plan-format', fmeta, now()); formatEv.push(fev);
        if (fev.ok) { try { const r2 = extractJson(String(ftext || '')); if (r2?.kind === 'plan' || r2?.kind === 'clarify') reply = r2; } catch { /* still unreadable */ } }
      }
    }
    if (formatEv.length) ev.reformatted = true;
    try {
      if (reply?.kind === 'clarify') {
        const questions = validateQuestions(reply.questions);
        return finish(id, opId, withEvidence((x) => {
          x.state = 'clarifying'; x.error = null;
          x.messages.push({ role: 'assistant', kind: 'questions', text: questions.join('\n'), questions, at: now() });
          phase(x, 'Waiting for your answer');
        }));
      }
      if (reply?.kind === 'plan') {
        // A plan that fails validation may get repair turns, at most ONE of each kind and never a loop (owner decisions):
        //  - shape (a field too long, markup, a missing field): no tools, every evidence object must come back identical;
        //  - route (the start route proven by a non-route file): tools, only start_route + its evidence may change;
        //  - steps (one or more steps' evidence missing, invalid or unverified): tools, only the named steps may change
        //    (find verified evidence, rewrite them to what the source shows, or remove them).
        // A repaired plan is validated in full again; a different problem may then use its own (unused) repair kind.
        // Off-app routes, "never read the source" and anything else are never repaired.
        let plan, raw = reply.plan, turns = ev.turns;
        const extra = [], tried = [], used = new Set();
        for (;;) {
          try { plan = validatePlan(raw, { turns }); break; }
          catch (e) {
            const kind = !(e instanceof PolicyError) ? null : e.code === 'invalid_plan' ? 'shape' : e.code === 'ungrounded' && e.scope === 'route' ? 'route' : e.code === 'ungrounded' && e.scope === 'steps' ? 'steps' : null;
            if (!kind || used.has(kind) || signal.aborted) { Object.assign(e, { rejected: raw, repairEvidence: tried, repairsTried: [...used] }); throw e; }
            used.add(kind);
            const fixed = kind === 'route' ? await repairRoute(raw, e.message, signal) : kind === 'steps' ? await repairSteps(raw, e.steps, signal) : await repairPlan(raw, e.message, signal);
            if (fixed?.ev) tried.push(fixed.ev);
            if (!fixed?.raw) { Object.assign(e, { rejected: raw, repairEvidence: tried, repairsTried: [...used] }); throw e; }
            extra.push(fixed.ev); raw = fixed.raw;
            if (kind !== 'shape') turns = (turns || 0) + (fixed.ev.turns || 0);
          }
        }
        const planVersion = planVersionOf(plan, [ev, ...extra]);
        if (extra.length) ev.repaired = true;
        return finish(id, opId, withEvidence((x) => {
          if (extra.length) x.modelEvidence = [...x.modelEvidence, ...extra].slice(-50);
          x.state = 'awaiting_approval'; x.error = null; x.rejectedPlan = null; x.plan = plan; x.planVersion = planVersion; x.planEvidence = ev;
          // Steps the person listed that the plan leaves out are said out loud, never dropped silently.
          const dropped = droppedSteps(x.messages, plan);
          x.droppedSteps = dropped.length ? dropped : null;
          const intro = 'Here is the plan. Check the steps and narration, choose the settings, then approve it to start the capture in Hadrius Academy.';
          x.messages.push({ role: 'assistant', kind: 'plan', text: dropped.length ? `${intro} ${droppedSentence(dropped, listedSteps(x.messages).length)}` : intro, ...(dropped.length ? { dropped } : {}), at: now() });
          x.progress = { phase: 'Waiting for your approval', steps: plan.steps.map((s) => ({ id: s.id, instruction: s.instruction, status: 'pending' })) };
          pushEvent(x, now(), { kind: 'phase', message: 'Waiting for your approval' });
        }));
      }
    } catch (e) {
      if (!(e instanceof PolicyError)) throw e;
      const repairEv = Array.isArray(e.repairEvidence) ? e.repairEvidence : [];
      const steps = e.scope === 'steps' && Array.isArray(e.steps) ? e.steps : null;
      const why = e.code === 'invalid_route' ? `it named a page outside the Hadrius app (${e.message})`
        : steps ? `${e.message}${(e.repairsTried || []).includes('steps') ? `, even after Claude was asked to check ${steps.length === 1 ? 'it' : 'them'} in the code again` : ''}`
        : e.code === 'ungrounded' ? `it could not be proven from the source code (${e.message})` : `its answer was not usable (${e.message})`;
      const sentence = steps ? `Nothing was planned: ${why}. Add detail about ${steps.length === 1 ? 'that step' : 'those steps'} and send it again.` : `Nothing was planned: ${why}. Add detail and send it again.`;
      // The rejected plan itself is kept on the chat (sanitized, size-capped) so a failure can be read afterwards.
      const rejectedPlan = reply?.kind === 'plan' ? rejectedPlanOf(e.rejected ?? reply.plan ?? null, e, now()) : null;
      return finish(id, opId, withEvidence((x) => {
        x.modelEvidence = [...x.modelEvidence, ...repairEv].slice(-50);
        if (rejectedPlan) x.rejectedPlan = rejectedPlan;
        failWith(sentence, e.code)(x);
        if (steps) x.error.steps = steps.slice(0, 30).map((st) => ({ n: st.n, id: st.id, instruction: String(st.instruction || st.label || '').slice(0, 400), problem: String(st.problem || '').slice(0, 200) }));
      }));
    }
    const seen = String(text || '').slice(0, 4000);
    return finish(id, opId, withEvidence((x) => {
      x.rejectedReply = { at: now(), text: seen, truncated: String(text || '').length > 4000, reformatTried: formatEv.length > 0 };
      failWith(`Nothing was planned: Claude's answer was not understood${formatEv.length ? ', even after it was asked to send it again in the required format' : ''}. Send the request again.`, 'invalid_reply')(x);
    }));
  }

  const evidenceKey = (p) => JSON.stringify([p?.start_route_evidence ?? null, ...(Array.isArray(p?.steps) ? p.steps : []).map((st) => [st?.id ?? null, st?.evidence ?? null])]);
  // Every repair turn answers { raw, ev } (raw: the repaired plan JSON for the caller to validate in full, or null when
  // the answer is not usable) or null when no answer came back. ev is always recorded; only ev.ok answers are used.
  async function repairTurn(prompt, purpose, tools, signal, accept) {
    let meta = null, text;
    try { text = await ask(prompt, { signal, onMeta: (m) => { meta = m; }, tools, purpose }); }
    catch { return null; }
    const rev = modelEvidence(purpose, meta, now());
    if (!rev.ok) return { raw: null, ev: rev };
    let r; try { r = extractJson(String(text || '')); } catch { return { raw: null, ev: rev }; }
    return { raw: r?.kind === 'plan' && accept(r.plan) ? r.plan : null, ev: rev };
  }
  // The start route must be proven by apps/hadrius-app/pages/** or a next.config.js rewrite; Claude sometimes cites the
  // sidebar config or the src/ component instead. One grounded turn (same tools, same strict model) may replace ONLY the
  // start route and its evidence; every step and its evidence must come back unchanged.
  const stepsKey = (p) => JSON.stringify((Array.isArray(p?.steps) ? p.steps : []).map((st) => [st?.id ?? null, st?.evidence ?? null, st?.narration ?? null, st?.label ?? null]));
  const repairRoute = (raw, problem, signal) => repairTurn(routeRepairPrompt(raw, problem), 'plan-route', true, signal, (p) => stepsKey(p) === stepsKey(raw));
  const repairPlan = (raw, problem, signal) => repairTurn(planRepairPrompt(raw, problem), 'plan-repair', false, signal, (p) => evidenceKey(p) === evidenceKey(raw));
  // Steps whose evidence could not be verified: one grounded turn (same tools as the route repair) naming exactly those
  // steps; stepRepairProblem proves nothing else changed (other steps, title, module, start route and its evidence...).
  const repairSteps = (raw, steps, signal) => repairTurn(stepRepairPrompt(raw, steps), 'plan-step-repair', true, signal, (p) => stepRepairProblem(raw, p, steps.map((st) => st.id)) === null);

  // ---------- approved: capture in Academy (continuing past screens it cannot reach), draw those, build with M2 ----------
  // Owner decision 2026-12-02: "the whole purpose is to draw the screen that can't be reached so the recording can
  // continue". So a blocked screen no longer ends the video:
  //  1. CONTINUE. A take runs the approved plan. When the recorder proves a screen unreachable (a typed, attempted, safe
  //     blocked report), that approved step is set aside to be drawn and the plan resumes at the step after it, in a new
  //     take that writes into the SAME recording (runAiRecord continueRecording) and starts on that step's own route
  //     (else the last route the stopped take reached; resumeRoute). Each take is the recorder's own bounded attempt
  //     (lockPlan: no re-planned retry); every take starts strictly later in the plan, so there are at most as many
  //     takes as steps, and all takes of one video together get CAPTURE_BUDGET_MS of wall clock.
  //  2. STATE-CHANGING RULE (policy changesState). If the unreachable step changes data (submit, send, save, create,
  //     delete, typing a value ...), it did not happen in Academy, so no later step is captured for real: a capture
  //     would show the app without that result (or act on data that was never created) and pretend otherwise. Every
  //     remaining step is drawn instead. After an unreachable view/navigation-only step, real capture resumes.
  //  3. LIMIT. Nothing is drawn until the capture is over, so the count is known before anything is spent. More than
  //     DRAW_LIMIT (6) drawn screens stops before the first drawing and asks in the chat; the person's explicit "draw
  //     them anyway" lifts it to DRAW_LIMIT_LIFTED (15) for this chat only and resumes from the kept run (no re-capture
  //     of what was already captured). A video with no real capture is never drawn (M2 also refuses an all-drawn video).
  //  4. DRAW. Each screen, one at a time ("Drawing screen 2 of 3 from the app's code…"), from its approved plan step,
  //     the app source and same-run REAL captures of other steps as visual references (never a capture tied to the step
  //     itself), with this video's earlier drawings as context so consecutive drawn screens agree. Cancel stops it and
  //     keeps nothing (no draft).
  //  5. NARRATION. Every approved step keeps its approved line, on its real capture or on its drawn slide
  //     (attachNarration over the whole plan); the notices and the chat log say which steps were captured and which drawn.
  async function produce(id, opId, signal) {
    const c0 = store.get(id);
    const plan = c0.plan, settings = c0.approval.settings;
    const limit = c0.drawLimitLifted === true ? DRAW_LIMIT_LIFTED : DRAW_LIMIT;
    const capture = { purpose: 'capture', requested: MOTION_MODEL, effort: MOTION_EFFORT, actual: null, models: [], calls: 0, at: now(), ok: true };
    const evFn = (x) => { x.modelEvidence = [...x.modelEvidence.filter((e) => !(e.purpose === 'capture' && e.operationId === opId)), { ...capture, operationId: opId }].slice(-50); };
    const failCapture = (sentence, code) => Object.assign((x) => { evFn(x); failWith(sentence, code)(x); }, { onCancel: evFn });
    let slot = null, blocked = null, wrongModel = null;
    const ctl = new AbortController();
    const relay = () => ctl.abort();
    signal.addEventListener('abort', relay, { once: true });
    const numberOf = (sid) => plan.steps.findIndex((s) => s.id === sid) + 1;
    const setStatus = (x, ids, status) => { const set = new Set(ids); x.progress.steps = (x.progress.steps || []).map((s) => (set.has(s.id) ? { ...s, status } : s)); };
    const list = (ns) => (ns.length === 1 ? `step ${ns[0]}` : `steps ${ns.slice(0, -1).join(', ')} and ${ns[ns.length - 1]}`);
    // The M2 build of a narrated script (real captures, plus Studio's drawn screens when there are any).
    const buildIt = async (narrated, script, drawnRecords, extraNotices) => {
      const buildOp = uuid();
      const moved = step(id, opId, (x) => {
        evFn(x);
        x.state = 'building'; x.build = { operationId: buildOp, recordingId: script.recording.id, at: now(), ...(drawnRecords ? { drawn: [...drawnRecords.keys()] } : {}) };
        x.progress.steps = (x.progress.steps || []).map((s) => (s.status === 'pending' ? { ...s, status: 'done' } : s.status === 'captured' ? { ...s, status: 'done' } : s));
        phase(x, 'Building the video');
      });
      if (!moved) return finish(id, opId, failCapture('Nothing was built: it was cancelled after the capture. The recording is kept on this Mac.', 'cancelled'));
      const started = await studio.startDraft({ script: narrated, voice: settings.voice, language: settings.language, output: settings.output, module: settings.module, narrate: false, operationId: buildOp }, {
        signal, ...(drawnRecords ? { preparedDrawn: drawnRecords } : {}),
        onProgress: (p) => step(id, opId, (x) => {
          const b = {};
          for (const k of ['phase', 'slides', 'lines', 'characters', 'creditsLeft', 'spent', 'unresolvedCharges']) if (k in p) b[k] = p[k];
          x.progress.build = { ...(x.progress.build || {}), ...b };
          if (b.phase) pushEvent(x, now(), { kind: 'build', message: String(b.phase) });
        }),
      });
      if (started.code !== 200 || !started.body?.ok) return finish(id, opId, failWith(String(started.body?.error || 'No draft was made.'), 'build_refused'));
      const projectId = started.body.id;
      step(id, opId, (x) => { x.projectId = projectId; x.build.projectId = projectId; });
      const done = await started.done;
      if (done.status === 'ready') {
        // The project's private chat.json (9.1): a snapshot of what was approved, written before the chat says ready.
        let snapshotOk = true;
        try {
          const c = store.get(id);
          writeAtomic(path.join(studio.dirOf(projectId), 'chat.json'), { schema: 1, chatId: id, messages: c.messages, plan: c.plan, planVersion: c.planVersion, approval: c.approval, modelEvidence: c.modelEvidence, build: c.build, at: now() });
        } catch { snapshotOk = false; }
        const notices = [...extraNotices, ...(done.notices || []), ...(snapshotOk ? [] : ['The conversation could not be stored with the draft; the draft itself is complete.'])];
        return finish(id, opId, Object.assign((x) => {
          x.state = 'ready'; x.projectId = projectId; x.error = null;
          x.result = { projectId, spent: done.spent ?? null, notices };
          pushEvent(x, now(), { kind: 'state', message: 'The video is ready to review.', status: 'ready' });
        }, { onCancel: (x) => { x.projectId = projectId; x.result = { projectId, spent: done.spent ?? null, notices: [...notices, 'The video was already built when the cancel arrived, so it is kept as a draft. Dismiss it in the review if you do not want it.'] }; } }));
      }
      if (done.status === 'cancelled') return finish(id, opId, Object.assign((x) => { x.projectId = null; x.state = 'cancelled'; x.error = null; pushEvent(x, now(), { kind: 'state', message: 'Cancelled. No draft was made.', status: 'cancelled' }); }, { onCancel: (x) => { x.projectId = null; } }), { truth: true });
      const spentNote = done.spent ? ` ${done.spent} ElevenLabs characters were used.` : '';
      return finish(id, opId, Object.assign((x) => { x.projectId = null; failWith(`${String(done.error || 'No draft was made.')}${done.unresolvedCharges ? ' A narration charge is unresolved.' : ''}${spentNote && !String(done.error || '').includes('characters') ? spentNote : ''}`, 'build_failed')(x); }, { onCancel: (x) => { x.projectId = null; } }));
    };

    // The run: takes of real captures and the steps to draw, in plan order. A "draw them anyway" resumes the run the
    // chat kept when it asked (its captures are on disk); otherwise a fresh one.
    const run = c0.drawPending?.run ? structuredClone(c0.drawPending.run)
      : { recordingId: null, startUrl: '', segments: [], next: 0, lastSafeRoute: '', stateChangedBy: null, takes: 0 };
    run.startedAt = clock();
    if (c0.drawPending) step(id, opId, (x) => { x.drawPending = null; });
    const drawsOf = () => run.segments.filter((g) => g.kind === 'draw');
    let lastScript = null;                                                      // one take that finished on its own
    try {
      // ---- 1. capture: takes until the plan is done, a hold, or more screens to draw than allowed ----
      while (run.next !== null && drawsOf().length <= limit) {
        if (signal.aborted) return finish(id, opId, failCapture('Nothing was built: the capture was cancelled. Anything already done in Hadrius Academy stays there; nothing was published.', 'cancelled'));
        if (run.takes >= plan.steps.length || clock() - run.startedAt > CAPTURE_BUDGET_MS) return finish(id, opId, failCapture(CAPTURE_TOO_LONG, 'capture_budget'));
        if (!slot) {
          step(id, opId, (x) => phase(x, 'Waiting for a recording browser'));
          try { slot = await recorderSlot({ signal }); } catch (e) { return finish(id, opId, failCapture(holdSentence('Nothing was captured', signal.aborted ? new Error('cancelled') : e), 'hold')); }
          if (signal.aborted) return finish(id, opId, failCapture('Nothing was captured: it was cancelled.', 'cancelled'));
        }
        const resuming = run.recordingId !== null;
        const remaining = plan.steps.slice(run.next);
        step(id, opId, (x) => { x.state = 'capturing'; phase(x, resuming ? `Capturing in Hadrius Academy from step ${run.next + 1}` : 'Capturing in Hadrius Academy'); });
        const guidance = {
          exists: true, planStepIds: true, summary: plan.summary, prerequisites: plan.prerequisites, completion: plan.completion,
          notes: resuming ? `This take continues an approved walkthrough after a screen that could not be reached. Steps ${plan.steps.slice(0, run.next).map((s) => s.id).join(', ')} came before it and were already captured or will be drawn: do not repeat them. Start on this page and do only the steps listed here, in order; "done" means the last of them has succeeded.` : '',
          // A data choice (liveCheck) goes to the recorder as a described record to confirm in Academy (recorderStep).
          steps: remaining.map(recorderStep),
        };
        const onMeta = (m) => {
          capture.calls += 1;
          const a = typeof m?.model === 'string' ? m.model : null;
          if (!capture.models.includes(a)) capture.models.push(a);
          capture.actual = a;
          if (a !== MOTION_MODEL) { capture.ok = false; wrongModel = a ?? 'unknown'; ctl.abort(); }
        };
        const onCapture = (e) => step(id, opId, (x) => {
          const sid = typeof e?.planStepId === 'string' ? e.planStepId : null;
          x.progress.steps = (x.progress.steps || []).map((s) => (s.id === sid ? { ...s, status: 'captured' } : s));
          pushEvent(x, now(), { kind: 'capture', stepId: sid, message: sid ? `Captured a screen for ${sid}.` : 'Captured a screen.', status: 'captured' });
        });
        blocked = null; run.takes += 1;
        let result;
        try {
          result = await record({ title: plan.title, description: plan.summary, start_route: resuming ? resumeRoute(plan, run.next, run.lastSafeRoute) : plan.start_route }, {
            signal: ctl.signal, profileDir: slot?.profileDir, stagingBase: ACADEMY.stagingBase, companyId: ACADEMY.companyId, plan: guidance, endFrame: true, lockPlan: true,
            modelOptions: { strict: true, model: MOTION_MODEL, effort: MOTION_EFFORT, onMeta }, onCapture, onBlocked: (r) => { blocked = r; }, onLog: () => {},
            ...(resuming ? { continueRecording: run.recordingId } : {}),
          });
        } catch (e) {
          if (wrongModel) return finish(id, opId, failCapture(`${modelRefusal('The capture was stopped', wrongModel)} Nothing was built.`, 'model_refused'));
          if (signal.aborted) return finish(id, opId, failCapture('Nothing was built: the capture was cancelled. Anything already done in Hadrius Academy stays there; nothing was published.', 'cancelled'));
          if (blocked?.kind === 'blocked_screen' && !blocked.safetyHold) {
            // The screen this take could not reach: an approved step of what this take was asked to do.
            const p = blockedStepOf({ steps: remaining }, { ...blocked, planStepId: remaining.some((s) => s.id === blocked.planStepId) ? blocked.planStepId : null });
            let drawable = false;
            try { captureFallback({ ...blocked, planStepId: p?.id, evidence: p ? [p.evidence] : [] }); drawable = !!p; } catch { drawable = false; }
            const why = String(blocked.reason).slice(0, 200);
            const mark = (x) => {
              if (p) setStatus(x, [p.id], 'blocked');
              pushEvent(x, now(), { kind: 'blocked', stepId: p?.id || null, message: `The capture could not reach this screen (${why}).`, status: 'blocked' });
            };
            if (!drawable) return finish(id, opId, Object.assign((x) => { mark(x); failCapture(`Nothing was built: the capture stopped before the workflow finished (${why}). Nothing was drawn and nothing was published.`, 'capture_failed')(x); }, { onCancel: evFn }));
            if (!draw) return finish(id, opId, Object.assign((x) => { mark(x); failCapture(DRAW_UNAVAILABLE, 'draw_unavailable')(x); }, { onCancel: evFn }));
            const partial = blocked.partial;
            const recId = typeof partial?.recordingId === 'string' && RECORDING_ID.test(partial.recordingId) ? partial.recordingId : null;
            if (resuming && recId !== run.recordingId) return finish(id, opId, Object.assign((x) => { mark(x); failCapture('Nothing was built: the continued capture did not write into the same recording. Nothing was drawn or published.', 'capture_failed')(x); }, { onCancel: evFn }));
            if (!resuming) { run.recordingId = recId; run.startUrl = typeof partial?.startUrl === 'string' ? partial.startUrl : ''; }
            run.lastSafeRoute = String(blocked.lastSafeRoute || '').slice(0, 300);
            run.segments.push({ kind: 'take', steps: realSteps(partial?.steps) }, { kind: 'draw', stepId: p.id, reason: String(blocked.reason).slice(0, 300), lastSafeRoute: run.lastSafeRoute });
            const at = plan.steps.findIndex((s) => s.id === p.id), later = plan.steps.slice(at + 1);
            const stateChanging = changesState(p) && later.length > 0;
            if (stateChanging) {
              // The state-changing rule: the action did not happen, so nothing after it is captured as if it had.
              run.stateChangedBy = p.id;
              for (const s of later) run.segments.push({ kind: 'draw', stepId: s.id, after: p.id, lastSafeRoute: run.lastSafeRoute,
                reason: `it comes after step ${at + 1} ("${String(p.instruction).slice(0, 120)}"), which changes data and could not be performed in Academy, so it was not captured as if that had happened` });
              run.next = null;
            } else run.next = later.length ? at + 1 : null;
            step(id, opId, (x) => {
              mark(x);
              if (stateChanging) {
                setStatus(x, later.map((s) => s.id), 'blocked');
                pushEvent(x, now(), { kind: 'blocked', stepId: p.id, status: 'blocked',
                  message: `Step ${at + 1} changes data and was not performed in Academy, so ${list(later.map((s) => numberOf(s.id)))} after it will be drawn too, not captured as if it had happened.` });
              } else if (run.next !== null) pushEvent(x, now(), { kind: 'phase', message: `Step ${at + 1} will be drawn. Continuing the capture in Academy from step ${run.next + 1}.` });
            });
            continue;
          }
          return finish(id, opId, failCapture(holdSentence('Nothing was built: the capture did not finish', e), blocked?.kind || 'capture_failed'));
        }
        if (wrongModel) return finish(id, opId, failCapture(`${modelRefusal('The capture was stopped', wrongModel)} Nothing was built.`, 'model_refused'));
        const script = result?.script;
        if (!script || !Array.isArray(script.steps) || typeof script.recording?.id !== 'string') return finish(id, opId, failCapture('Nothing was built: the capture returned no recording.', 'capture_failed'));
        if (resuming && script.recording.id !== run.recordingId) return finish(id, opId, failCapture('Nothing was built: the continued capture did not write into the same recording. Nothing was drawn or published.', 'capture_failed'));
        if (!resuming) { lastScript = script; run.recordingId = script.recording.id; run.startUrl = script.environment?.startUrl || ''; }
        run.segments.push({ kind: 'take', steps: realSteps(script.steps) });
        run.next = null;
      }

      const draws = drawsOf();
      // Nothing to draw: one take captured the whole plan, built exactly as before.
      if (!draws.length) {
        let narrated;
        try { narrated = attachNarration(lastScript, plan); }
        catch (e) { if (e instanceof PolicyError) return finish(id, opId, failCapture(e.message, e.code)); throw e; }
        return await buildIt(narrated, lastScript, null, []);
      }
      try { slot?.release?.(); } catch { /* the slot goes back either way */ }
      slot = null;                                                              // drawing needs no recording browser
      if (draws.length > limit) {
        if (limit >= DRAW_LIMIT_LIFTED) return finish(id, opId, failCapture(drawLimitHard(draws.length), 'draw_limit'));
        // Stop before any drawing and ask; the run (captures on disk, steps to draw) is kept for "draw them anyway".
        const text = drawLimitMessage(draws.length);
        return finish(id, opId, Object.assign((x) => {
          evFn(x);
          x.state = 'clarifying'; x.error = null;
          x.drawPending = { run, screens: draws.length, at: now() };
          x.messages.push({ role: 'assistant', kind: 'draw_limit', text, screens: draws.length, at: now() });
          phase(x, 'Waiting for you');
          pushEvent(x, now(), { kind: 'state', message: text, status: 'clarifying' });
        }, { onCancel: evFn }));
      }

      // ---- 2. draw each unreachable screen, in plan order ----
      const recDir = run.recordingId ? path.join(REPO_ROOT, 'out', '_recordings', run.recordingId) : null;
      const own = (st) => { try { const f = path.join(recDir, st.media.pre), real = fs.realpathSync(f); return !fs.lstatSync(f).isSymbolicLink() && path.dirname(real) === fs.realpathSync(recDir) && fs.statSync(real).isFile() ? real : null; } catch { return null; } };
      const seq = run.segments.flatMap((g) => (g.kind === 'take' ? g.steps.map((st) => ({ st })) : [{ d: g }]));
      if (!recDir || !seq.some((e) => e.st)) {
        return finish(id, opId, failCapture('Nothing was built: the capture could not reach this screen, and no other screen was captured in this run to ground a drawing. Nothing was drawn or published.', 'no_reference'));
      }
      const records = new Map(), drawnList = [];
      for (let k = 0, i = 0; k < seq.length; k++) {
        const d = seq[k].d;
        if (!d) continue;
        i += 1;
        const p = plan.steps.find((s) => s.id === d.stepId), n = numberOf(p.id);
        // Same-run references: the nearest REAL captures of other steps (before first), never one tied to this step.
        const neighbors = seq.map((e, j) => ({ e, j })).filter(({ e }) => e.st && e.st.planStepId !== p.id)
          .map(({ e, j }) => ({ st: e.st, j, dist: j < k ? k - j : j - k + 0.5 })).sort((a, b) => a.dist - b.dist)
          .map((x) => ({ ...x, file: own(x.st) })).filter((x) => x.file).slice(0, 2)
          .map(({ st, j, file }) => ({ file, captureId: st.captureId || null, shows: `the app at ${String(st.route || '').slice(0, 120) || 'an earlier screen'}, captured in this run ${j < k ? 'before' : 'after'} this screen (${st.action || 'view'} step)` }));
        if (!neighbors.length) return finish(id, opId, failCapture('Nothing was built: the capture could not reach this screen, and no other screen was captured in this run to ground a drawing. Nothing was drawn or published.', 'no_reference'));
        let viewport = null;
        try { viewport = pngSize(fs.readFileSync(neighbors[0].file)); } catch { viewport = null; }
        if (!viewport) return finish(id, opId, failCapture('Nothing was built: the reference screenshot could not be measured. Nothing was drawn.', 'no_reference'));
        const moved = step(id, opId, (x) => {
          evFn(x);
          x.state = 'drawing';
          setStatus(x, [p.id], 'drawing');
          phase(x, drawingPhase(i, draws.length));
          pushEvent(x, now(), { kind: 'drawing', stepId: p.id, message: drawingEvent(n, i, draws.length), status: 'drawing' });
        });
        if (!moved) return finish(id, opId, failCapture('Nothing was built: it was cancelled.', 'cancelled'));
        const typed = seq.slice(0, k).filter((e) => e.st?.action === 'type' && typeof e.st.value === 'string' && e.st.value.trim())
          .map((e) => `"${e.st.value.slice(0, 120)}" typed into ${String(e.st.target?.label || e.st.target?.name || 'a field').slice(0, 80)}`);
        const cause = d.after ? plan.steps.find((s) => s.id === d.after) : null;
        const known = [`Tenant: Hadrius Academy demo company (company ${ACADEMY.companyId}).`,
          ...(typed.length ? [`Values the walkthrough already entered: ${typed.join('; ')}.`] : []),
          ...(cause ? [`In the approved walkthrough, step ${numberOf(cause.id)} ("${String(cause.instruction).slice(0, 160)}") and the steps after it up to this one come before this screen. They were NOT performed in Academy; they are drawn slides too. Show this screen as the approved plan and the source say it looks at this point of the walkthrough; it is labelled "Drawn, not captured".`] : []),
          ...(drawnList.length ? [`Screens drawn earlier in this video: ${drawnList.map((x) => `step ${numberOf(x.step.id)} ("${String(x.step.instruction).slice(0, 80)}")`).join('; ')}.`] : [])].join(' ');
        let drawn;
        try {
          drawn = await draw({
            blocked: {
              route: p.route || d.lastSafeRoute || plan.start_route, module: plan.module || '', reason: d.reason,
              screen: cause
                ? `The screen where the walkthrough does plan step ${p.id} ("${p.instruction}"), as it looks just BEFORE that action, at this point of the approved walkthrough (see known: the earlier steps were drawn, not performed).`
                : `The screen where the walkthrough does plan step ${p.id} ("${p.instruction}"), as it looks just BEFORE that action: nothing from that action has happened yet. The last screen reached was ${String(d.lastSafeRoute || '').slice(0, 200) || 'the start route'}.`,
              target: p.label ? `the control labelled "${p.label}" (mark it data-target)` : 'the element this step acts on (mark it data-target)',
              known,
              step: { id: p.id, instruction: p.instruction, label: p.label, action: p.action },
            },
            source: { repo: 'hadrius_frontend', route: p.route || plan.start_route, evidence: [p.evidence].filter(Boolean).map((e) => ({ file: e.file, startLine: e.startLine, endLine: e.endLine })) },
            neighbors, viewport, signal,
            ...(drawnList.length ? { drawnBefore: drawnList.slice(-2).map((x) => ({ step: { id: x.step.id, instruction: x.step.instruction }, html: x.html })) } : {}),
          });
        } catch (e) {
          const ev = Array.isArray(e?.evidence) ? e.evidence : [];
          const addEv = (x) => { evFn(x); x.modelEvidence = [...x.modelEvidence, ...ev].slice(-50); };
          if (signal.aborted || e?.code === 'cancelled') return finish(id, opId, Object.assign((x) => { addEv(x); failWith('Nothing was built: it was cancelled while the screen was being drawn.', 'cancelled')(x); }, { onCancel: addEv }));
          const msg = typeof e?.message === 'string' && /^No screen was drawn/.test(e.message) ? `${e.message} Nothing was built or published.` : holdSentence('No screen was drawn', e);
          return finish(id, opId, Object.assign((x) => { addEv(x); failWith(msg, e?.code === 'model_refused' ? 'model_refused' : 'draw_failed')(x); }, { onCancel: addEv }));
        }
        const key = `step_drawn_${drawn.sha256.slice(0, 16)}.png`;
        if (records.has(key)) return finish(id, opId, failCapture('Nothing was built: two drawn screens came out identical, so they cannot both be slides. Nothing was published.', 'draw_failed'));
        records.set(key, { png: drawn.png, sha256: drawn.sha256, target: drawn.target, viewport: drawn.viewport, html: drawn.html, reason: drawn.reason, references: drawn.references, label: drawn.label, planStepId: p.id });
        seq[k].drawn = { key, drawn, p };
        drawnList.push({ step: p, html: drawn.html });
        step(id, opId, (x) => {
          x.modelEvidence = [...x.modelEvidence, ...(drawn.evidence || [])].slice(-50);
          setStatus(x, [p.id], 'drawn');
          pushEvent(x, now(), { kind: 'drawn', stepId: p.id, message: `Screen ${n} was drawn from the app's code (labelled "Drawn, not captured").`, status: 'drawn' });
        });
      }

      // ---- 3. one script: the real captures and the drawn screens in plan order; every approved line attached ----
      const steps = seq.map((e) => (e.st ? structuredClone(e.st) : {
        action: 'view', capture: false, drawn: true, drawnReason: e.drawn.drawn.reason, captureId: `drawn_${e.drawn.drawn.sha256.slice(0, 16)}`, planStepId: e.drawn.p.id,
        route: e.drawn.p.route || e.d.lastSafeRoute || '', url: '', title: '', ts: Date.now(),
      })).map((s, i) => ({ ...s, index: i }));
      const script = { name: plan.title, title: plan.title, description: plan.summary || '', environment: { startUrl: run.startUrl || '' }, recording: { id: run.recordingId, recordedAt: now() },
        steps, createdAt: now(), updatedAt: now() };
      let narrated;
      try { narrated = attachNarration(script, plan); }
      catch (e) { if (e instanceof PolicyError) return finish(id, opId, failCapture(e.message, e.code)); throw e; }
      const drawnNs = draws.map((g) => numberOf(g.stepId));
      const capturedNs = plan.steps.filter((s) => seq.some((e) => e.st?.planStepId === s.id)).map((s) => numberOf(s.id));
      const summary = `${capturedNs.length ? `Captured in Academy: ${list(capturedNs)}. ` : ''}Drawn, not captured: ${list(drawnNs)}.`;
      const notices = [summary,
        ...seq.filter((e) => e.drawn).map((e) => `Slide for step ${numberOf(e.drawn.p.id)} is drawn, not captured: ${e.drawn.drawn.reason}`),
        ...(run.stateChangedBy ? [`Step ${numberOf(run.stateChangedBy)} changes data and could not be performed in Academy, so the steps after it were drawn from the approved plan instead of recorded as if it had happened. Nothing after it was performed in Academy.`] : [])];
      step(id, opId, (x) => pushEvent(x, now(), { kind: 'summary', message: summary }));
      return await buildIt(narrated, script, records, notices);
    } finally {
      signal.removeEventListener('abort', relay);
      try { slot?.release?.(); } catch { /* the slot goes back either way */ }
    }
  }

  // ---------- one slide ----------
  async function slideJob(id, opId, signal) {
    const c = store.get(id), pid = c.projectId, sceneId = c.sceneId;
    let snap;
    try { snap = review.snapshot(pid); } catch (e) { return finish(id, opId, failWith(holdSentence('This slide was not changed', e), 'not_found')); }
    if (snap.revision !== c.baseRevision || snap.version !== c.baseVersion) return finish(id, opId, Object.assign((x) => { x.state = 'refused'; x.error = { code: 'conflict', message: SLIDE_CONFLICT }; x.result = { kind: 'conflict', conflict: true }; pushEvent(x, now(), { kind: 'state', message: SLIDE_CONFLICT, status: 'refused' }); }));
    const scene = snap.spec.scenes.find((s) => s.id === sceneId && s.type === 'step');
    if (!scene) return finish(id, opId, failWith('This slide was not changed: it is no longer in this video.', 'scene_missing'));
    // The screenshot Claude may look at: the project's own PNG the review serves for this slide (a real file inside out/,
    // no symlink). The runner copies it into a private folder and lets Claude read only that copy.
    const image = ownedImage(scene.image);
    const frame = image ? imageSize(image) : null;
    if (!frame) return finish(id, opId, failWith('This slide was not changed: its screenshot could not be measured.', 'unmeasured'));
    const stepCount = snap.spec.scenes.filter((s) => s.type === 'step').length;
    let meta = null, text;
    try { text = await ask(slidePrompt({ scene, frame, message: c.messages[0].text, slides: stepCount }), { signal, onMeta: (m) => { meta = m; }, tools: false, image, purpose: 'slide' }); }
    catch (e) { return finish(id, opId, failWith(holdSentence('This slide was not changed', signal.aborted ? new Error('cancelled') : e), 'model_error')); }
    const ev = modelEvidence('slide', meta, now());
    const addEv = (x) => { x.modelEvidence = [...x.modelEvidence, ev].slice(-50); };
    const refuse = (message, code, extra = {}) => Object.assign((x) => { addEv(x); x.state = 'refused'; x.error = { code, message }; x.result = { kind: code, ...extra }; pushEvent(x, now(), { kind: 'state', message, status: 'refused' }); }, { onCancel: addEv });
    if (!ev.ok) return finish(id, opId, refuse(modelRefusal('This slide was not changed', ev.actual), 'model_refused'));
    let answer;
    try { answer = slideAnswer(extractJson(String(text || ''))); } catch (e) { return finish(id, opId, refuse(e instanceof PolicyError ? e.message : 'This slide was not changed: the answer was not understood.', 'invalid_reply')); }
    if (answer.kind === 'recapture') return finish(id, opId, refuse(SLIDE_NO_RECAPTURE, 'recapture'));
    if (answer.kind === 'redraw') {
      if (scene.source !== 'drawn') return finish(id, opId, refuse(SLIDE_NOT_DRAWN, 'not_drawn'));
      if (!draw || typeof review.registerDrawnArtifact !== 'function' || typeof review.replaceDrawn !== 'function') return finish(id, opId, refuse(SLIDE_NO_DRAW, 'redraw'));
      return redrawSlide({ id, opId, signal, c, snap, scene, addEv, refuse });
    }
    if (answer.kind === 'refuse') return finish(id, opId, refuse(`This slide was not changed: ${answer.message}`, 'refuse'));
    const all = answer.scope === 'all';
    // scope "all": zoom / caption position / transition / voice delay on every step slide, one transaction, one Undo.
    const candidate = (spec) => (all ? applyAllSlides(spec, answer.patch) : { spec: applyOneSlide(spec, sceneId, answer.patch, frame), slides: [sceneId], changed: Object.keys(answer.patch) });
    try { candidate(snap.spec); }
    catch (e) { if (e instanceof PolicyError) return finish(id, opId, refuse(e.message, e.code)); throw e; }
    const held = projectHeld(pid);
    if (held) return finish(id, opId, refuse(`This slide was not changed: this video is busy (${held}). Nothing was applied; ask again when that finishes.`, 'project_busy'));
    const applyOp = uuid();
    const moved = step(id, opId, (x) => { addEv(x); x.state = 'applying'; x.apply = { operationId: applyOp, at: now() }; phase(x, 'Applying the change'); });
    if (!moved) return finish(id, opId, refuse('This slide was not changed: it was cancelled.', 'cancelled'));
    let out, applied = null, prior = null;
    try {
      out = await review.mutate(pid, { revision: c.baseRevision, version: c.baseVersion, operationId: applyOp, kind: all ? 'slide-chat-all' : 'slide-chat', signal },
        ({ spec }) => { prior = structuredClone(spec); applied = candidate(spec); return { spec: applied.spec }; });   // the same proof again, on what is committed
    } catch (e) {
      if (e?.code === 'conflict') return finish(id, opId, refuse(SLIDE_CONFLICT, 'conflict', { conflict: true }));
      if (e?.code === 'project_busy') return finish(id, opId, refuse('This slide was not changed: this video is busy. Nothing was applied; ask again when that finishes.', 'project_busy'));
      if (e?.code === 'cancelled') return finish(id, opId, refuse('This slide was not changed: it was cancelled.', 'cancelled'));
      if (e instanceof PolicyError) return finish(id, opId, refuse(e.message, e.code));
      return finish(id, opId, failWith(holdSentence('This slide was not changed', e), 'apply_failed'));
    }
    const cut = (s) => Number.isFinite(s?.audioDur) && s.audioDur > 0 && s.dur < s.audioDur + (s.voiceDelay || 0);
    const cutOff = out.spec.scenes.filter((s) => applied.slides.includes(s.id) && cut(s));
    const warnings = !cutOff.length ? [] : all
      ? [`On ${cutOff.length} slide${cutOff.length > 1 ? 's' : ''} the length is now shorter than the narration, so the narration may be cut off.`]
      : ['The new length is shorter than this slide\'s narration, so the narration may be cut off.'];
    // Applied is a fact: a cancel that arrives after the commit does not undo it (Undo does).
    return finish(id, opId, (x) => {
      x.state = 'applied'; x.error = null;
      x.result = { projectRevision: out.revision, projectVersion: out.version, sceneId, kind: 'patch', scope: all ? 'all' : 'slide', undoAvailable: !!out.history?.canUndo,
        changed: applied.changed, slides: applied.slides, warnings,
        // What this change set, field by field, with the values before it: the inline Undo reverts exactly these.
        undo: changeRecord(prior, out.spec, { revision: out.revision, projectId: pid }),
        ...(x.operation.cancelRequested ? { notices: ['The change was applied before the cancel arrived. Use Undo to step back.'] } : {}) };
      pushEvent(x, now(), { kind: 'state', message: all ? `Changed on ${applied.slides.length} slide${applied.slides.length > 1 ? 's' : ''}.` : 'The slide was changed.', status: 'applied' });
    }, { truth: true });
  }

  // ---------- one drawn slide, drawn again (slide chat "redraw") ----------
  // Same drawing path as the capture fallback: the slide's own HTML as the starting point, the request as what to change,
  // real captures of OTHER slides of this video as the visual reference, then M3's replaceDrawn through a single-use
  // artifact handle bound to this project and operation (one transaction, one Undo). Narration and timing stay as they are.
  async function redrawSlide({ id, opId, signal, c, snap, scene, addEv, refuse }) {
    const pid = c.projectId, sceneId = scene.id;
    const steps = snap.spec.scenes.filter((s) => s.type === 'step');
    const at = steps.findIndex((s) => s.id === sceneId);
    const neighbors = steps.map((s, i) => ({ s, d: Math.abs(i - at) + (i < at ? 0 : 0.5) })).filter(({ s }) => s.id !== sceneId && s.source !== 'drawn')
      .sort((a, b) => a.d - b.d).map(({ s }) => ({ s, file: ownedImage(s.image) })).filter((x) => x.file).slice(0, 2)
      .map(({ s, file }) => ({ file, sceneId: s.id, shows: `another slide of this video (${s.id}, a real capture${s.route ? ` of ${String(s.route).slice(0, 120)}` : ''})` }));
    if (!neighbors.length) return finish(id, opId, refuse('This slide was not changed: this video has no real capture of another screen to ground a drawing.', 'no_reference'));
    const vp = scene.viewport;
    if (!vp || !Number.isInteger(vp.width) || !Number.isInteger(vp.height)) return finish(id, opId, refuse('This slide was not changed: its size is unknown.', 'unmeasured'));
    const held = projectHeld(pid);
    if (held) return finish(id, opId, refuse(`This slide was not changed: this video is busy (${held}). Nothing was applied; ask again when that finishes.`, 'project_busy'));
    const moved = step(id, opId, (x) => { addEv(x); x.state = 'drawing'; phase(x, 'Redrawing this slide from the app\'s code'); });
    if (!moved) return finish(id, opId, refuse('This slide was not changed: it was cancelled.', 'cancelled'));
    const why = String(scene.drawn?.reason || 'it was drawn, not captured').replace(/^The capture could not reach this screen:\s*/i, '');
    let drawn;
    try {
      drawn = await draw({
        blocked: { route: scene.route || '', module: snap.spec.module || '', reason: why, step: { id: sceneId },
          screen: 'The same screen and state this drawn slide shows now (DATA.previousHtml is its current drawing); change only what DATA.request asks.',
          target: scene.target ? 'the element highlighted in the current drawing (data-target), unless the request names another' : 'the element the request names (mark it data-target)',
          known: `Tenant: Hadrius Academy demo company (company ${ACADEMY.companyId}). The narration of this slide: ${String(scene.narration || '').slice(0, 400)}` },
        source: { repo: 'hadrius_frontend', route: scene.route || '', evidence: (scene.drawn?.references || []).filter((r) => r?.kind === 'source').slice(0, 10).map((r) => ({ file: r.file, startLine: r.startLine, endLine: r.endLine })) },
        neighbors, viewport: { width: vp.width, height: vp.height }, previousHtml: typeof scene.drawn?.html === 'string' ? scene.drawn.html : null, request: c.messages[0].text, signal,
      });
    } catch (e) {
      const ev = Array.isArray(e?.evidence) ? e.evidence : [];
      const more = (x) => { x.modelEvidence = [...x.modelEvidence, ...ev].slice(-50); };
      if (signal.aborted || e?.code === 'cancelled') return finish(id, opId, Object.assign((x) => { more(x); refuse('This slide was not changed: it was cancelled.', 'cancelled')(x); }, { onCancel: more }));
      const msg = typeof e?.message === 'string' && /^No screen was drawn/.test(e.message) ? e.message.replace(/^No screen was drawn/, 'This slide was not changed') : holdSentence('This slide was not changed', e);
      return finish(id, opId, Object.assign((x) => { more(x); refuse(msg, e?.code === 'model_refused' ? 'model_refused' : 'draw_failed')(x); }, { onCancel: more }));
    }
    const applyOp = uuid();
    const moved2 = step(id, opId, (x) => { x.modelEvidence = [...x.modelEvidence, ...(drawn.evidence || [])].slice(-50); x.state = 'applying'; x.apply = { operationId: applyOp, at: now() }; phase(x, 'Applying the new drawing'); });
    if (!moved2) return finish(id, opId, refuse('This slide was not changed: it was cancelled.', 'cancelled'));
    let out;
    try {
      const artifactId = review.registerDrawnArtifact(pid, { operationId: applyOp, result: drawn });
      out = await review.replaceDrawn(pid, { revision: c.baseRevision, version: c.baseVersion, operationId: applyOp, sceneId, artifactId });
    } catch (e) {
      if (e?.code === 'conflict') return finish(id, opId, refuse(SLIDE_CONFLICT, 'conflict', { conflict: true }));
      if (e?.code === 'project_busy') return finish(id, opId, refuse('This slide was not changed: this video is busy. Nothing was applied; ask again when that finishes.', 'project_busy'));
      if (typeof e?.code === 'string' && e?.message) return finish(id, opId, refuse(String(e.message), e.code));
      return finish(id, opId, failWith(holdSentence('This slide was not changed', e), 'apply_failed'));
    }
    return finish(id, opId, (x) => {
      x.state = 'applied'; x.error = null;
      // replaceDrawn commits only on the base tokens, so the snapshot taken before the drawing is the spec before it.
      x.result = { projectRevision: out.revision, projectVersion: out.version, sceneId, kind: 'redraw', scope: 'slide', undoAvailable: !!out.history?.canUndo, changed: ['drawing'], slides: [sceneId], warnings: [],
        undo: changeRecord(snap.spec, out.spec, { revision: out.revision, projectId: pid }),
        notices: ['The slide was drawn again from the app\'s code. It is still labelled "Drawn, not captured".', ...(x.operation.cancelRequested ? ['The change was applied before the cancel arrived. Use Undo to step back.'] : [])] };
      pushEvent(x, now(), { kind: 'state', message: 'The slide was drawn again.', status: 'applied' });
    }, { truth: true });
  }

  // ---------- routes ----------
  const deduped = (prior, fp) => (prior ? (prior.fingerprint === fp ? { status: 202, body: { ...prior.ack, replayed: true } } : fail(409, 'request_mismatch', 'Nothing was done: that request id was already used for a different request.')) : null);
  const okRequestId = (v) => typeof v === 'string' && UUID.test(v);

  async function postChat(body) {
    if (typeof body.id === 'string' || body.revision !== undefined) return continueChat(body);
    const extra = exactKeys(body, ['message', 'requestId']);
    if (extra.length) return fail(400, 'bad_request', `Nothing was sent: the request has fields Studio does not use (${extra.join(', ')}).`);
    if (!okRequestId(body.requestId)) return fail(400, 'bad_request', 'Nothing was sent: the request has no valid request id.');
    const text = checkMessage(body.message);
    const fp = fingerprint({ route: 'new', message: text });
    const prior = store.readRequest(body.requestId);
    if (prior) return deduped(prior, fp);
    let id = newChatId();
    while (store.get(id)) id = newChatId();
    const ack = { ok: true, id, revision: 1, state: 'thinking' };
    store.create(blank(id, 'create', text, body.requestId, fp, ack));
    store.writeRequest(body.requestId, { fingerprint: fp, ack, chatId: id, at: now() });
    launch(id, think);
    return { status: 202, body: ack };
  }

  function continueChat(body) {
    const extra = exactKeys(body, ['id', 'message', 'revision', 'requestId']);
    if (extra.length) return fail(400, 'bad_request', `Nothing was sent: the request has fields Studio does not use (${extra.join(', ')}).`);
    if (!okRequestId(body.requestId) || !Number.isSafeInteger(body.revision) || typeof body.id !== 'string' || !CHAT_ID.test(body.id)) return fail(400, 'bad_request', 'Nothing was sent: the request does not say which conversation and version it continues.');
    const text = checkMessage(body.message);
    const fp = fingerprint({ route: 'continue', id: body.id, message: text, revision: body.revision });
    const cur = store.get(body.id);
    if (!cur || cur.kind !== 'create') return fail(404, 'not_found', 'There is no conversation with that id on this Mac.');
    const prior = deduped(cur.requests[body.requestId.toLowerCase()], fp);
    if (prior) return prior;
    if (!['clarifying', 'awaiting_approval', 'failed', 'interrupted'].includes(cur.state)) return fail(409, 'busy', `Nothing was sent: this conversation is ${cur.state === 'ready' ? 'finished; start a new one for another video' : cur.state === 'cancelled' ? 'cancelled; start a new one' : 'still working'}.`);
    if (cur.revision !== body.revision) return fail(409, 'stale', 'Nothing was sent: this conversation changed. Reload it and send your message again.', { revision: cur.revision });
    if (cur.messages.length >= MAX_MESSAGES) return fail(409, 'too_long', 'Nothing was sent: this conversation is too long. Start a new conversation for this video.');
    // Waiting on the drawn-screen limit: an explicit "draw them anyway" resumes THIS approved run (its captures are on
    // disk) with the lifted limit, for this chat only; any other message is new detail and plans again.
    const resume = cur.state === 'clarifying' && !!cur.drawPending?.run && !!cur.approval && !!cur.plan && isDrawAnyway(text);
    let ack;
    const next = store.update(body.id, (c) => {
      if (c.revision !== body.revision) throw new StoreError(409, 'stale', 'Nothing was sent: this conversation changed. Reload it and send your message again.');
      c.messages.push({ role: 'user', text, at: now() });
      if (resume) {
        const capturing = c.drawPending.run.next !== null;
        c.state = capturing ? 'capturing' : 'drawing'; c.drawLimitLifted = true; c.error = null; c.result = null; c.projectId = null; c.build = null;
        c.operation = { id: uuid(), epoch: c.operation.epoch + 1, owner: bootId, cancelRequested: false };
        c.progress = { ...c.progress, phase: capturing ? 'Continuing the capture in Hadrius Academy' : 'Drawing the screens that could not be reached' };
        pushEvent(c, now(), { kind: 'phase', message: `Drawing them anyway (up to ${DRAW_LIMIT_LIFTED} drawn screens for this video). Each one is labelled "Drawn, not captured".` });
        ack = { ok: true, id: c.id, revision: c.revision + 1, state: c.state };
        c.requests[body.requestId.toLowerCase()] = { fingerprint: fp, ack };
        return c;
      }
      Object.assign(c, { state: 'thinking', plan: null, planVersion: null, planEvidence: null, droppedSteps: null, approval: null, error: null, result: null, projectId: null, build: null, drawPending: null, drawLimitLifted: false });
      c.operation = { id: uuid(), epoch: c.operation.epoch + 1, owner: bootId, cancelRequested: false };
      c.progress = { phase: 'Reading your answer', steps: [] };
      pushEvent(c, now(), { kind: 'phase', message: 'Reading your answer' });
      ack = { ok: true, id: c.id, revision: c.revision + 1, state: 'thinking' };
      c.requests[body.requestId.toLowerCase()] = { fingerprint: fp, ack };
      return c;
    });
    launch(next.id, resume ? produce : think);
    return { status: 202, body: ack };
  }

  async function approve(id, body) {
    const extra = exactKeys(body, ['revision', 'planVersion', 'settings', 'requestId']);
    if (extra.length) return fail(400, 'bad_request', `Nothing was approved: the request has fields Studio does not use (${extra.join(', ')}).`);
    if (!okRequestId(body.requestId) || !Number.isSafeInteger(body.revision) || typeof body.planVersion !== 'string') return fail(400, 'bad_request', 'Nothing was approved: the request does not say which plan it approves.');
    const fp = fingerprint({ route: 'approve', revision: body.revision, planVersion: body.planVersion, settings: body.settings ?? null });
    const cur = store.get(id);
    if (!cur || cur.kind !== 'create') return fail(404, 'not_found', 'There is no conversation with that id on this Mac.');
    const prior = deduped(cur.requests[body.requestId.toLowerCase()], fp);
    if (prior) return prior;
    if (cur.state !== 'awaiting_approval' || !cur.plan) return fail(409, 'not_awaiting', 'Nothing was approved: there is no plan waiting for approval.');
    if (cur.revision !== body.revision || cur.planVersion !== body.planVersion) return fail(409, 'stale', 'Nothing was approved: the plan changed. Review the plan again before approving it.', { revision: cur.revision });
    if (!cur.planEvidence?.ok || cur.planEvidence.actual !== MOTION_MODEL) return fail(409, 'model_refused', `Nothing was approved: the plan was not written by ${MOTION_MODEL}.`);
    let settings;
    try { settings = validateSettings(body.settings, { voices: await voices(), pickModule }); } catch (e) { if (e instanceof PolicyError) return fail(400, 'bad_request', e.message); throw e; }
    const held = await preflight(settings);
    if (held) return fail(409, 'hold', String(held));
    let ack;
    const next = store.update(id, (c) => {
      if (c.revision !== body.revision || c.state !== 'awaiting_approval' || c.planVersion !== body.planVersion) throw new StoreError(409, 'stale', 'Nothing was approved: the plan changed. Review the plan again before approving it.');
      const operationId = uuid();
      const approvalVersion = approvalVersionOf(c.planVersion, settings);
      c.approval = { planVersion: c.planVersion, approvalVersion, settings, at: now(), operationId, model: { name: MOTION_MODEL, effort: MOTION_EFFORT, evidence: c.planEvidence } };
      c.state = 'capturing'; c.projectId = null; c.error = null; c.result = null; c.drawPending = null; c.drawLimitLifted = false;
      c.operation = { id: operationId, epoch: c.operation.epoch + 1, owner: bootId, cancelRequested: false };
      c.messages.push({ role: 'user', kind: 'approval', text: 'Approved the plan and settings.', at: now() });
      c.progress = { phase: 'Starting the capture in Hadrius Academy', steps: c.plan.steps.map((s) => ({ id: s.id, instruction: s.instruction, status: 'pending' })) };
      pushEvent(c, now(), { kind: 'phase', message: 'Approved. Starting the capture in Hadrius Academy.' });
      ack = { ok: true, id, revision: c.revision + 1, state: 'capturing', approvalVersion, projectId: null };
      c.requests[body.requestId.toLowerCase()] = { fingerprint: fp, ack };
      return c;
    });
    launch(next.id, produce);
    return { status: 202, body: ack };
  }

  function cancel(id, body) {
    const extra = exactKeys(body, ['revision', 'requestId']);
    if (extra.length) return fail(400, 'bad_request', `Nothing was cancelled: the request has fields Studio does not use (${extra.join(', ')}).`);
    if (!okRequestId(body.requestId) || !Number.isSafeInteger(body.revision)) return fail(400, 'bad_request', 'Nothing was cancelled: the request does not say which version it cancels.');
    const cur = store.get(id);
    if (!cur) return fail(404, 'not_found', 'There is no conversation with that id on this Mac.');
    const fp = fingerprint({ route: 'cancel', revision: body.revision });
    const prior = deduped(cur.requests[body.requestId.toLowerCase()], fp);
    if (prior) return { status: 200, body: prior.body };
    const answer = (c) => ({ status: 200, body: { ok: true, id: c.id, revision: c.revision, state: c.state, projectId: c.projectId } });
    if (TERMINAL.has(cur.state) || cur.state === 'cancelling') return answer(cur);   // idempotent; a ready project is kept
    if (cur.revision !== body.revision) return fail(409, 'stale', 'Nothing was cancelled: this conversation changed. Reload it first.', { revision: cur.revision });
    const job = jobs.get(id);
    const next = store.update(id, (c) => {
      if (c.revision !== body.revision) throw new StoreError(409, 'stale', 'Nothing was cancelled: this conversation changed. Reload it first.');
      const working = ACTIVE.has(c.state) && job && job.opId === c.operation.id;
      c.operation = { ...c.operation, cancelRequested: true };
      c.state = working ? 'cancelling' : 'cancelled';
      pushEvent(c, now(), { kind: 'state', message: working ? 'Stopping…' : 'Cancelled.', status: c.state });
      c.requests[body.requestId.toLowerCase()] = { fingerprint: fp, ack: { ok: true, id: c.id, revision: c.revision + 1, state: c.state, projectId: c.projectId } };
      return c;
    });
    if (next.state === 'cancelling') job.abort.abort();
    return answer(next);
  }
  async function slideChat(projectId, sceneId, body) {
    const extra = exactKeys(body, ['projectRevision', 'projectVersion', 'message', 'requestId']);
    if (extra.length) return fail(400, 'bad_request', `Nothing was sent: the request has fields Studio does not use (${extra.join(', ')}).`);
    if (!okRequestId(body.requestId) || !Number.isSafeInteger(body.projectRevision) || typeof body.projectVersion !== 'string') return fail(400, 'bad_request', 'Nothing was sent: the request does not say which version of the video it changes.');
    if (!SCENE_ID.test(sceneId)) return fail(404, 'scene_missing', 'This slide is not in this video.');
    const text = checkMessage(body.message);
    const fp = fingerprint({ route: 'slide', projectId, sceneId, projectRevision: body.projectRevision, projectVersion: body.projectVersion, message: text });
    const prior = store.readRequest(body.requestId);
    if (prior) return deduped(prior, fp);
    let snap;
    try { studio.dirOf(projectId); snap = review.snapshot(projectId); }
    catch (e) { return fail(e?.status === 409 ? 409 : 404, 'not_found', 'There is no Motion video with that id on this Mac.'); }
    if (!(Number(snap.spec?.version) >= 2)) return fail(409, 'not_review', 'This video is not edited in the review, so its slides cannot be changed here.');
    if (snap.revision !== body.projectRevision || snap.version !== body.projectVersion) return fail(409, 'conflict', 'Nothing was sent: this video changed. Reload it before asking about a slide.', { conflict: true, projectRevision: snap.revision, projectVersion: snap.version });
    if (!snap.spec.scenes.some((s) => s.id === sceneId && s.type === 'step')) return fail(404, 'scene_missing', 'This slide is not in this video.');
    const held = projectHeld(projectId) || (studio.rendering(projectId) ? 'rendering' : null);
    if (held) return fail(409, 'project_busy', `Nothing was sent: this video is busy (${held}). Try again when that finishes.`);
    let id = newChatId();
    while (store.get(id)) id = newChatId();
    const ack = { ok: true, chatId: id, revision: 1, state: 'thinking', projectId, sceneId, projectRevision: snap.revision, projectVersion: snap.version };
    const rec = blank(id, 'slide', text, body.requestId, fp, ack);
    Object.assign(rec, { projectId, sceneId, baseRevision: snap.revision, baseVersion: snap.version, progress: { phase: 'Asking Claude about this slide', steps: [] } });
    store.create(rec);
    store.writeRequest(body.requestId, { fingerprint: fp, ack, chatId: id, at: now() });
    launch(id, slideJob);
    return { status: 202, body: ack };
  }

  // POST /motion/:id/slides/:sceneId/chat/:chatId/undo { projectRevision, projectVersion, requestId }: revert exactly the
  // fields that applied change set, on the slides it touched, as a NEW review revision (review.mutate, the one writer),
  // so later unrelated edits are kept and the top-bar Undo can step back over it. Refused, with nothing applied, when
  // any of those fields changed again, a touched slide is gone, the video changed underneath (tokens) or is busy. Never
  // voices anything. Once undone the entry stays undone; a second undo is refused. requestId: an exact retry answers once.
  const undoing = new Set();
  async function undoSlideChange(projectId, sceneId, chatId, body) {
    const extra = exactKeys(body, ['projectRevision', 'projectVersion', 'requestId']);
    if (extra.length) return fail(400, 'bad_request', `Nothing was undone: the request has fields Studio does not use (${extra.join(', ')}).`);
    if (!okRequestId(body.requestId) || !Number.isSafeInteger(body.projectRevision) || typeof body.projectVersion !== 'string') return fail(400, 'bad_request', 'Nothing was undone: the request does not say which version of the video it changes.');
    const cur = CHAT_ID.test(chatId) ? store.get(chatId) : null;
    if (!cur || cur.kind !== 'slide' || cur.sceneId !== sceneId) return fail(404, 'not_found', 'There is no slide change with that id for this slide.');
    const fp = fingerprint({ route: 'undo', projectId, sceneId, projectRevision: body.projectRevision, projectVersion: body.projectVersion });
    const prior = cur.requests?.[body.requestId.toLowerCase()];
    if (prior) return prior.fingerprint === fp ? { status: 200, body: { ...prior.ack, replayed: true } } : fail(409, 'request_mismatch', 'Nothing was done: that request id was already used for a different request.');
    if (cur.projectId !== projectId) return fail(409, 'other_video', `Nothing was undone: this change was made before the video was saved under its name, so it can't be undone on its own here. ${TOP_BAR}`);
    if (cur.result?.undone) return fail(409, 'already_undone', 'Nothing was undone: this change was already undone.');
    if (cur.state !== 'applied') return fail(409, 'not_applied', 'Nothing was undone: this change was never applied.');
    const rec = undoRecordOf(cur);
    if (!rec) return fail(409, 'no_record', `Nothing was undone: Studio no longer knows what the slide looked like before this change, so it can't be undone on its own. ${TOP_BAR}`);
    if (undoing.has(chatId)) return fail(409, 'busy', 'Nothing was undone: this change is already being undone.');
    const held = projectHeld(projectId) || (studio.rendering(projectId) ? 'rendering' : null) || (typeof studio.held === 'function' ? studio.held(projectId) : null);
    if (held) return fail(409, 'project_busy', `Nothing was undone: this video is busy (${held}). Try again when that finishes.`);
    // A started undo that never answered (lost response or a restart) is finished with ITS operation id and tokens: the
    // review answers a committed one from its receipt, so the same change is never undone twice.
    const started = cur.undo?.status === 'started' && UUID.test(String(cur.undo.operationId)) ? cur.undo : null;
    const op = started || { requestId: body.requestId.toLowerCase(), operationId: uuid(), projectRevision: body.projectRevision, projectVersion: body.projectVersion, status: 'started', at: now() };
    undoing.add(chatId);
    let out;
    try {
      if (!started) store.update(chatId, (c) => { c.undo = op; return c; });
      try {
        out = await review.mutate(projectId, { revision: op.projectRevision, version: op.projectVersion, operationId: op.operationId, kind: 'slide-chat-undo' },
          ({ spec, script }) => revertChange({ spec, script }, rec, { assetOk: (ref) => !!ownedImage(ref) && drawnIntact(ref) }));
      } catch (e) {
        const known = e instanceof UndoRefusal || (typeof e?.code === 'string' && Number.isInteger(e?.status));
        if (!known) throw e;                                   // unknown: the started record stays, a retry settles it
        try { store.update(chatId, (c) => { c.undo = null; return c; }); } catch { /* the refusal still answers */ }
        if (e instanceof UndoRefusal) return fail(409, e.code, e.message);   // already says nothing changed and why
        if (e.code === 'conflict') return fail(409, 'conflict', 'Nothing was undone: this video changed. Reload it and try again.', { conflict: true });
        if (e.code === 'project_busy') return fail(409, 'project_busy', 'Nothing was undone: this video is busy. Try again when that finishes.');
        return fail(e.status >= 400 && e.status < 600 ? e.status : 409, e.code, String(e.message || 'Nothing was undone.'));
      }
    } finally { undoing.delete(chatId); }
    let ack;
    store.update(chatId, (c) => {
      ack = { ok: true, chatId, undone: true, projectId, sceneId, projectRevision: out.revision, projectVersion: out.version, revision: c.revision + 1 };
      c.undo = { ...op, status: 'done' };
      c.result = { ...c.result, undone: { at: now(), projectRevision: out.revision, projectVersion: out.version } };
      c.requests[body.requestId.toLowerCase()] = { fingerprint: fp, ack };
      pushEvent(c, now(), { kind: 'state', message: 'This change was undone.', status: 'applied' });
      return c;
    });
    return { status: 200, body: ack };
  }
  // An image under assets/drawn/ is named by its own sha256: going back to one means going back to exactly that drawing.
  function drawnIntact(ref) {
    const m = /assets\/drawn\/([0-9a-f]{64})\.png$/.exec(String(ref));
    if (!m) return true;
    try { return crypto.createHash('sha256').update(fs.readFileSync(ownedImage(ref))).digest('hex') === m[1]; } catch { return false; }
  }

  // ---------- past chats ----------
  // GET /motion/chat[?kind=create|slide][&projectId=<id>]: the conversations on this Mac, newest first, at most 50. A
  // summary only (no events, plan body or fingerprints); a damaged or linked journal is skipped, never rewritten.
  async function listChats(u) {
    const kind = u.searchParams.get('kind');
    if (kind !== null && kind !== 'create' && kind !== 'slide') return fail(400, 'bad_request', 'The kind must be create or slide.');
    const pid = u.searchParams.get('projectId');
    if (pid !== null && (!/^[\w.-]{1,120}$/.test(pid) || /^[._]/.test(pid))) return fail(400, 'bad_request', 'That is not a video id.');
    const rows = store.list()
      .filter((c) => (c.kind === 'create' || c.kind === 'slide') && typeof c.state === 'string' && !c.hidden)
      .filter((c) => (!kind || c.kind === kind) && (pid === null || c.projectId === pid))
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')) || (a.id < b.id ? 1 : -1));
    const chats = await Promise.all(rows.slice(0, LIST_MAX).map(async (c) => {
      const msgs = Array.isArray(c.messages) ? c.messages : [];
      const row = { id: c.id, kind: c.kind, title: titleOf(c), state: c.state, revision: c.revision, updatedAt: c.updatedAt || null, createdAt: c.createdAt || null,
        projectId: c.projectId || null, sceneId: c.sceneId || null, messages: msgs.length };
      if (c.kind === 'slide') {
        const first = msgs.find((m) => m?.role === 'user');
        Object.assign(row, { request: String(first?.text || '').slice(0, 2000), error: c.error?.message || null,
          changed: Array.isArray(c.result?.changed) ? c.result.changed : [], slides: Array.isArray(c.result?.slides) ? c.result.slides : [], scope: c.result?.scope || null, notices: [...(c.result?.warnings || []), ...(c.result?.notices || [])].map(String),
          undo: undoRecordOf(c), undone: c.result?.undone || null });
      }
      const video = await videoOf(c, true);
      if (video) row.video = video;
      return row;
    }));
    return { status: 200, body: { ok: true, enabled: true, chats, more: rows.length > LIST_MAX } };
  }

  // DELETE /motion/chat/:id { revision, requestId }: takes a FINISHED conversation off the list. The journal is kept (it is
  // only marked hidden) and no project, draft or recording is touched; a conversation still working or waiting is refused.
  function hide(id, body) {
    const extra = exactKeys(body, ['revision', 'requestId']);
    if (extra.length) return fail(400, 'bad_request', `Nothing was removed: the request has fields Studio does not use (${extra.join(', ')}).`);
    if (!okRequestId(body.requestId) || !Number.isSafeInteger(body.revision)) return fail(400, 'bad_request', 'Nothing was removed: the request does not say which version it removes.');
    const cur = store.get(id);
    if (!cur) return fail(404, 'not_found', 'There is no conversation with that id on this Mac.');
    const fp = fingerprint({ route: 'hide', revision: body.revision });
    const prior = cur.requests?.[body.requestId.toLowerCase()];
    if (prior) return prior.fingerprint === fp ? { status: 200, body: { ...prior.ack, replayed: true } } : fail(409, 'request_mismatch', 'Nothing was done: that request id was already used for a different request.');
    if (!TERMINAL.has(cur.state)) return fail(409, 'busy', 'Nothing was removed: this conversation is still working or waiting for you. Finish or cancel it first.');
    if (cur.revision !== body.revision) return fail(409, 'stale', 'Nothing was removed: this conversation changed. Reload the list first.', { revision: cur.revision });
    let ack;
    store.update(id, (c) => {
      if (c.revision !== body.revision || !TERMINAL.has(c.state)) throw new StoreError(409, 'stale', 'Nothing was removed: this conversation changed. Reload the list first.');
      c.hidden = true; c.hiddenAt = now();
      ack = { ok: true, id: c.id, revision: c.revision + 1, state: c.state, hidden: true };
      c.requests[body.requestId.toLowerCase()] = { fingerprint: fp, ack };
      return c;
    });
    return { status: 200, body: ack };
  }

  // ---------- dispatch ----------
  const rawParts = (u) => u.pathname.replace(/\/+$/, '').split('/').slice(2);
  function owns(u) {
    const p = rawParts(u).map((x) => { try { return decodeURIComponent(x); } catch { return '\u0000'; } });
    return p[0] === 'chat' || (p.length === 4 && p[1] === 'slides' && p[3] === 'chat') || (p.length === 6 && p[1] === 'slides' && p[3] === 'chat' && p[5] === 'undo');
  }
  async function handle(req, res, u) {
    try {
      if (!enabled()) return send(res, 200, { ok: true, enabled: false });
      let parts;
      try { parts = rawParts(u).map((x) => decodeURIComponent(x)); } catch { return send(res, 400, { ok: false, code: 'bad_request', error: 'The address is not valid.' }); }
      if (parts.some((p) => !p || p.includes('/') || p.includes('\u0000'))) return send(res, 400, { ok: false, code: 'bad_request', error: 'The address is not valid.' });
      recover();
      const m = req.method;
      const body = async () => {
        let b;
        try { b = await readBody(req); } catch (e) { return { error: fail(e.tooLarge ? 413 : 400, 'bad_request', e.tooLarge ? 'Nothing was done: the request is too large.' : 'Nothing was done: the request is not valid JSON.') }; }
        if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: fail(400, 'bad_request', 'Nothing was done: the request is not a JSON object.') };
        return { b };
      };
      let out;
      if (parts[0] === 'chat') {
        if (parts.length === 1 && m === 'POST') { const r = await body(); out = r.error || await postChat(r.b); }
        else if (parts.length === 1 && m === 'GET') out = await listChats(u);
        else if (parts.length === 2 && m === 'DELETE') {
          if (!CHAT_ID.test(parts[1])) out = fail(404, 'not_found', 'There is no conversation with that id on this Mac.');
          else { const r = await body(); out = r.error || hide(parts[1], r.b); }
        } else if (parts.length === 2 && m === 'GET') {
          if (!CHAT_ID.test(parts[1])) out = fail(404, 'not_found', 'There is no conversation with that id on this Mac.');
          else {
            const c = store.get(parts[1]);
            const after = u.searchParams.has('after') ? Number(u.searchParams.get('after')) : null;
            if (after !== null && (!Number.isSafeInteger(after) || after < 0)) out = fail(400, 'bad_request', 'The after value must be a whole number.');
            else if (!c) out = fail(404, 'not_found', 'There is no conversation with that id on this Mac.');
            else { const body = view(c, after), video = await videoOf(c, false); out = { status: 200, body: video ? { ...body, video } : body }; }
          }
        } else if (parts.length === 3 && m === 'POST' && (parts[2] === 'approve' || parts[2] === 'cancel')) {
          if (!CHAT_ID.test(parts[1])) out = fail(404, 'not_found', 'There is no conversation with that id on this Mac.');
          else { const r = await body(); out = r.error || (parts[2] === 'approve' ? await approve(parts[1], r.b) : cancel(parts[1], r.b)); }
        } else out = fail(404, 'not_found', 'not found');
      } else if (parts.length === 4 && parts[1] === 'slides' && parts[3] === 'chat') {
        if (m !== 'POST') out = fail(404, 'not_found', 'not found');
        else if (!/^[\w.-]+$/.test(parts[0]) || /^[._]/.test(parts[0])) out = fail(404, 'not_found', 'There is no Motion video with that id on this Mac.');
        else { const r = await body(); out = r.error || await slideChat(parts[0], parts[2], r.b); }
      } else if (parts.length === 6 && parts[1] === 'slides' && parts[3] === 'chat' && parts[5] === 'undo') {
        if (m !== 'POST') out = fail(404, 'not_found', 'not found');
        else if (!/^[\w.-]+$/.test(parts[0]) || /^[._]/.test(parts[0])) out = fail(404, 'not_found', 'There is no Motion video with that id on this Mac.');
        else if (!SCENE_ID.test(parts[2])) out = fail(404, 'scene_missing', 'This slide is not in this video.');
        else { const r = await body(); out = r.error || await undoSlideChange(parts[0], parts[2], parts[4], r.b); }
      } else return false;
      send(res, out.status, out.body);
      return true;
    } catch (e) {
      if (!res.headersSent) {
        if (e instanceof PolicyError) send(res, 400, { ok: false, code: e.code, error: e.message });
        else if (e instanceof StoreError) send(res, e.status, { ok: false, code: e.code, error: e.message });
        else send(res, 500, { ok: false, code: 'error', error: holdSentence('Nothing was done', e) });
      }
      return true;
    }
  }

  return { handle, owns, recover, view: (id) => { const c = store.get(id); return c ? view(c) : null; }, jobs, store };
}
