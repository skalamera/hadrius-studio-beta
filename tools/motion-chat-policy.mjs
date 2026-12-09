// Hadrius Studio Motion chat (M5): the pure rules the chat controller applies to everything Claude proposes.
// No file, network or model access here; tools/motion-chat.mjs calls these and tests call them directly.
//
//  - strict model: every new-flow answer must come from MOTION_MODEL at MOTION_EFFORT (owner decision, main plan
//    10.1 item 8); any other actual model (Codex, Agy, another Claude) is refused, never used.
//  - routes: a model-proposed route is a relative Hadrius app path only (no scheme, host, company or traversal); the
//    recorder adds Academy's company itself and its tenant fence stays the second net.
//  - plans: typed, source-cited steps with unique p01-style ids; grounding is assessed by the server.
//  - one-slide visual patch: target, zoom, dur, captionTop, transition, voiceDelay on ONE step scene. Never narration,
//    caption, voice, files, order, ids or other slides (main plan 9.3). Scope "all": only zoom, captionTop, transition,
//    voiceDelay, on every step slide in one transaction (never target or dur, which are per slide).
//  - blocked capture: only a typed, attempted, safe blocked screen can ever qualify for a drawn fallback; holds never do.
import { validateSpecEdit, specVersion } from './motion-spec.mjs';
import { assessGrounding } from './coverage-scan.mjs';

export const MOTION_MODEL = 'claude-opus-5-5';
export const MOTION_EFFORT = 'high';
export const ACADEMY = Object.freeze({ companyId: '1150', stagingBase: 'https://app.hadrius.com' });
export const DRAWN_LABEL = 'Drawn, not captured';
export const DRAW_UNAVAILABLE = 'This screen could not be captured, and drawing it is not available yet. Nothing was built.';
// Drawing progress (owner decision 2026-12-02): each drawing is ~$1.5-2.5 and 3-4 minutes, so the chat says which one
// of how many is being drawn. i/total count the screens drawn in this video; n is the approved step's number.
export const drawingPhase = (i, total) => `Drawing screen ${i} of ${total} from the app's code…`;
export const drawingEvent = (n, i, total) => `Screen ${n} could not be reached in Academy — drawing it from the app's code (${i} of ${total}).`;

// ---------- drawn screens: how many, and which later steps may still be captured ----------
// At most DRAW_LIMIT drawn screens per video. More stop BEFORE any drawing (nothing is spent) and ask the person in the
// chat; an explicit "draw them anyway" in that chat lifts the limit to DRAW_LIMIT_LIFTED for that chat only.
export const DRAW_LIMIT = 6;
export const DRAW_LIMIT_LIFTED = 15;
export const drawLimitMessage = (n) => `${n} more screens can't be reached in Academy. Drawing them would make most of this video drawn — add detail, change the plan, or ask me to draw them anyway.`;
export const drawLimitHard = (n) => `Nothing was built: ${n} screens could not be reached in Academy, more than Studio draws for one video (${DRAW_LIMIT_LIFTED}). Add detail or change the plan so more of it can be captured.`;
// The person's explicit go-ahead ("draw them anyway", "please draw it anyway"): the word "draw" and the word "anyway".
export const DRAW_ANYWAY = /\bdraw(?:ing)?\b[^.?!\n]{0,40}\banyways?\b/i;
export const isDrawAnyway = (text) => DRAW_ANYWAY.test(String(text || ''));

// Does an approved step change data in Academy (so the screens after it show its RESULT)? Used when that step could not
// be performed: then no later step is captured for real, because a real capture would show the app as if the action had
// never been needed, or would act on data the unperformed step was meant to create (owner rule: after an unperformed
// state-changing step, every remaining step is drawn; after an unreachable view/navigation-only step, real capture
// resumes). Conservative on purpose: a false "yes" only means more drawing, a false "no" could misrepresent the app.
//  - plan metadata wins when a step carries a boolean changesState;
//  - type/select/check/upload enter data the later screens would show -> yes;
//  - click/other -> yes when the label or instruction names a committing action (submit, send, save, create, delete ...);
//  - navigate/view/hover -> no.
export const COMMIT_WORDS = /\b(submit|send|save|create|add|delete|remove|publish|approve|reject|confirm|archive|unarchive|restore|upload|import|assign|unassign|invite|apply|complete|finish|sign|request|schedule|enable|disable|activate|deactivate|reopen|resolve|update|generate|run|launch|start|attest|acknowledge|certify|accept|decline|mark|move|merge|duplicate|share|export|post|transfer|link|unlink|revoke|grant|pay|reset|set|toggle|turn on|turn off)\b/i;
export function changesState(step) {
  if (!step || typeof step !== 'object') return false;
  if (typeof step.changesState === 'boolean') return step.changesState;
  if (['type', 'select', 'check', 'upload'].includes(step.action)) return true;
  if (step.action === 'click' || step.action === 'other') return COMMIT_WORDS.test(`${step.label || ''} ${step.instruction || ''}`);
  return false;
}

export class PolicyError extends Error {
  // extra: { scope: 'route' | 'steps', steps: [ungrounded step reports] } when the problem is only grounding.
  constructor(code, message, extra = null) { super(message); this.code = code; if (extra) Object.assign(this, extra); }
}
const no = (code, message) => { throw new PolicyError(code, message); };

// ---------- model evidence ----------
// meta is the runner's onMeta ({ model, turns, costUsd }); returns the journal entry. ok:false means "do not use it".
export function modelEvidence(purpose, meta, at) {
  const actual = typeof meta?.model === 'string' ? meta.model : null;
  return { purpose, requested: MOTION_MODEL, effort: MOTION_EFFORT, actual, turns: Number.isSafeInteger(meta?.turns) ? meta.turns : null, at, ok: actual === MOTION_MODEL };
}
export const modelRefusal = (what, actual) => `${what}: the answer did not come from ${MOTION_MODEL}${actual ? ` (it came from ${String(actual).slice(0, 60)})` : ' (the model that answered is unknown)'}, so it was not used.`;

// ---------- request text ----------
const SECRET = /(password|passcode|passwd|api[ _-]?key|secret|token|bearer)\s*[:=]\s*\S{4,}|\bsk-[A-Za-z0-9_-]{16,}|\bxi-api-key\b|-----BEGIN [A-Z ]*PRIVATE KEY/i;
export function checkMessage(message) {
  if (typeof message !== 'string') no('bad_request', 'Nothing was sent: the message is missing.');
  const text = message.trim();
  if (!text) no('bad_request', 'Nothing was sent: the message is empty.');
  if (text.length > 4000) no('bad_request', 'Nothing was sent: the message is longer than 4000 characters.');
  if (SECRET.test(text)) no('bad_request', 'Nothing was sent: the message looks like it contains a password or key. Never type credentials into the chat.');
  return text;
}

// ---------- routes ----------
// A relative app path: "/x/y?tab=z". Never a URL, protocol-relative path, backslash, traversal, or company override.
export function appRoute(route, { allowEmpty = false } = {}) {
  if (route === '' && allowEmpty) return '';
  if (typeof route !== 'string' || !route || route.length > 300) return null;
  if (!route.startsWith('/') || route.startsWith('//') || /[\\\s\u0000-\u001f\u007f]/.test(route) || /^[a-z][a-z0-9+.-]*:/i.test(route) || route.includes('#')) return null;
  let rawPath;
  try { rawPath = decodeURIComponent(route.split('?')[0]); } catch { return null; }
  if (rawPath.split('/').some((seg) => seg === '..' || seg === '.')) return null;
  let u;
  try { u = new URL(route, ACADEMY.stagingBase); } catch { return null; }
  if (u.origin !== ACADEMY.stagingBase) return null;
  let decoded;
  try { decoded = decodeURIComponent(u.pathname); } catch { return null; }
  if (decoded.split('/').some((seg) => seg === '..' || seg === '.')) return null;
  for (const k of u.searchParams.keys()) if (/^(company|company_id|companyid|tenant|org|org_id)$/i.test(k)) return null;
  return u.pathname + u.search;
}

// ---------- plans ----------
const ACTIONS = new Set(['navigate', 'click', 'type', 'select', 'check', 'upload', 'hover', 'view', 'other']);
const STEP_ID = /^p\d{2,}$/;
const HTMLISH = /<\s*[a-z!/?]/i;
// A step may be proven by the app's own source or by the shared design-system packages it renders (the DataTable's
// row checkbox "Select row" lives in packages/pantheon, seen live). The start route keeps its own, stricter rule.
const SOURCE_FILE = /^(?:apps\/hadrius-app|packages\/(?:pantheon|ui))\/[A-Za-z0-9_./@()[\]-]+$/;
const str = (v, max, what, { empty = false } = {}) => {
  if (typeof v !== 'string') no('invalid_plan', `${what} is missing`);
  const t = v.trim();
  if (!t && !empty) no('invalid_plan', `${what} is empty`);
  if (t.length > max) no('invalid_plan', `${what} is too long`);
  if (HTMLISH.test(t)) no('invalid_plan', `${what} contains markup`);
  return t;
};
// Display-only text (title, summary, prerequisites, instructions, completion) is shown in the plan the owner approves,
// so an over-long line is shortened at a sentence or word boundary instead of throwing away a whole grounded plan
// (seen on the first real run: a 300+ character prerequisite discarded a 15-turn plan). Spoken narration, captions and
// source labels stay strict: they are never cut.
// Display text that names a component or toast in angle brackets (<Toast>, </Button>) keeps the name and loses the
// brackets; any other '<' becomes '‹'. It is shown as text, never parsed, so this is cosmetic, not a security boundary.
const unmark = (v) => (typeof v === 'string'
  ? v.replace(/<\/?\s*([A-Za-z][\w.:-]*)[^<>]*\/?>/g, (_, name) => (/^[A-Z]/.test(name) && !/^\//.test(_.slice(1).trim()) ? name : '')).replace(/<(?=\s*[a-z!/?])/gi, '‹').replace(/ {2,}/g, ' ')
  : v);
const clip = (v, max, what, opts) => {
  const t = str(unmark(v), Number.MAX_SAFE_INTEGER, what, opts);
  if (t.length <= max) return t;
  const head = t.slice(0, max - 1);
  const sentence = head.match(/^[\s\S]*[.!?](?=\s)/);
  const cut = sentence && sentence[0].length >= max * 0.5 ? sentence[0] : head.replace(/\s+\S*$/, '').replace(/[\s,;:–—-]+$/, '') + '…';
  return cut;
};
// ---------- source evidence ----------
// Every step still needs a real quote from a real Hadrius app source file (the anti-hallucination rule); this module
// cannot re-read the source (no file access), so it checks the evidence's shape and its internal consistency.
// Quotes: Claude may quote up to QUOTE_MAX characters (a whole JSX block is common, seen live: a correct 700-character
// quote was rejected as "no quote"); the plan keeps an excerpt of at most QUOTE_KEPT characters around what it proves.
export const QUOTE_MAX = 4000;
export const QUOTE_KEPT = 500;
// Evidence kinds (owner decision 2026-12-03, "stop this from happening all the time"):
//  - literal (default): the label is written in the source; the quote contains it.
//  - computed: the label is built at runtime (`Add ${card.label.toLowerCase()}`); the quote shows the template and 1-3
//    `parts` quote where each variable value is defined ('Groups'). The label must assemble from them (any case).
//  - data: the choice is a record of the company (a template, a person); its name can never be in the code. The quote
//    shows the choices rendered from data (.map over records / options={records}); `dataNote` says which record to
//    pick. The step is flagged liveCheck: the recorder confirms the record in Academy, and a missing record is a
//    blocked screen (drawn), never a guess.
//  - server: the label is supplied by the server at run time (an integration's setup fields, a configured form), so it
//    is in no source file. The quote shows the code rendering that value ({fieldLabel(field.name)}, label={f.label});
//    `serverNote` says where it comes from. The step is flagged liveCheck with `expect` = the label: the recorder only
//    acts on a control on the live page that reads like it, and otherwise stops (never a guess).
export const EVIDENCE_KINDS = Object.freeze(['literal', 'computed', 'data', 'server']);
const flat = (t) => String(t ?? '').replace(/\s+/g, ' ').trim();
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A needle found in source text: case-insensitive, any whitespace run matches any whitespace run (JSX collapses it).
const needleRe = (n) => new RegExp(flat(n).split(' ').map(escRe).join('\\s+'), 'i');
const inText = (text, n) => !!flat(n) && needleRe(n).test(String(text ?? ''));
// The part of a long quote that proves the claim: whole lines around the first needle found, else the head.
export function quoteExcerpt(quote, needles = []) {
  const q = String(quote ?? '');
  if (q.length <= QUOTE_KEPT) return q;
  for (const n of needles) {
    if (!flat(n)) continue;
    const m = needleRe(n).exec(q);
    if (!m) continue;
    const a = m.index, b = m.index + m[0].length;
    if (b - a >= QUOTE_KEPT) return q.slice(a, a + QUOTE_KEPT);
    let s = q.lastIndexOf('\n', a - 1) + 1, e = q.indexOf('\n', b); if (e < 0) e = q.length;
    if (e - s > QUOTE_KEPT) { const pad = Math.floor((QUOTE_KEPT - (b - a)) / 2); e = Math.min(q.length, Math.max(0, a - pad) + QUOTE_KEPT); s = Math.max(0, e - QUOTE_KEPT); return q.slice(s, e); }
    for (let grew = true; grew;) {
      grew = false;
      if (s > 0) { const ps = q.lastIndexOf('\n', s - 2) + 1; if (e - ps <= QUOTE_KEPT) { s = ps; grew = true; } }
      if (e < q.length) { let ne = q.indexOf('\n', e + 1); if (ne < 0) ne = q.length; if (ne - s <= QUOTE_KEPT) { e = ne; grew = true; } }
    }
    return q.slice(s, e);
  }
  const head = q.slice(0, QUOTE_KEPT), nl = head.lastIndexOf('\n');
  return nl > QUOTE_KEPT / 2 ? head.slice(0, nl) : head;
}

// One cited source range: { file, startLine, endLine, quote } (quote untrimmed to QUOTE_MAX). `who` names it in the
// problem sentence ("its evidence", "its part 1", "the start route's evidence").
function sourceRef(e, who) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) no('ungrounded', `${who} is missing`);
  const file = typeof e.file === 'string' ? e.file.trim() : '';
  if (!file) no('ungrounded', `${who} names no source file`);
  if (!SOURCE_FILE.test(file) || file.split('/').some((p) => p === '..' || p === '.')) no('ungrounded', `${who} cites a file outside the Hadrius app and design-system source (${file.slice(0, 80)})`);
  if (!Number.isSafeInteger(e.startLine) || !Number.isSafeInteger(e.endLine) || e.startLine < 1 || e.endLine < e.startLine) no('ungrounded', `${who} cites invalid line numbers (${String(e.startLine).slice(0, 12)} to ${String(e.endLine).slice(0, 12)})`);
  if (e.endLine - e.startLine > 400) no('ungrounded', `${who} cites more than 400 lines`);
  const quote = typeof e.quote === 'string' ? e.quote.trim() : '';
  if (!quote) no('ungrounded', `${who} has no quote from the source`);
  if (quote.length > QUOTE_MAX) no('ungrounded', `${who}: its quote is too long (${quote.length} characters; at most ${QUOTE_MAX})`);
  return { file, startLine: e.startLine, endLine: e.endLine, quote };
}
const kept = (ref, needles) => { const quote = quoteExcerpt(ref.quote, needles); return { file: ref.file, startLine: ref.startLine, endLine: ref.endLine, quote, ...(quote !== ref.quote ? { quoteTrimmed: true } : {}) }; };

// The start route's proof (a route file; checked by the caller).
function routeEvidenceOf(e) {
  const ref = sourceRef(e, "the start route's evidence");
  if (e.verified !== true) no('ungrounded', `Claude could not confirm the start route in the code${reasonOf(e)}`);
  return { verified: true, ...kept(ref, []) };
}
const reasonOf = (e) => { const r = typeof e?.reason === 'string' ? flat(e.reason).replace(/[<>]/g, '') : ''; return r ? ` (${r.length > 150 ? `${r.slice(0, 149).replace(/\s+\S*$/, '')}…` : r})` : ''; };

// ----- computed labels: the templates a quote builds strings with -----
// Each template is a list of pieces: { lit } (text written in the code) or { expr } (a runtime value). Recognized:
// template literals (`Add ${x}`), JSX text with expressions (>Add {x}<) and string concatenation ("Add " + x).
function splitBraces(s, open) {   // open: '${' or '{'
  const pieces = []; let i = 0, lit = '';
  while (i < s.length) {
    if (s.startsWith(open, i)) {
      let depth = 1, j = i + open.length;
      for (; j < s.length && depth; j++) { if (s[j] === '{') depth++; else if (s[j] === '}') depth--; }
      if (depth) return null;
      if (lit) pieces.push({ lit }); lit = '';
      pieces.push({ expr: s.slice(i + open.length, j - 1) }); i = j;
    } else lit += s[i++];
  }
  if (lit) pieces.push({ lit });
  return pieces;
}
export function labelTemplates(quote) {
  const q = String(quote ?? ''), out = [];
  const add = (pieces, raw) => { if (pieces && pieces.some((p) => p.expr !== undefined) && pieces.some((p) => p.lit !== undefined ? flat(p.lit) : true)) out.push({ pieces, raw }); };
  for (const m of q.matchAll(/`((?:[^`\\]|\\.)*)`/g)) if (m[1].includes('${')) add(splitBraces(m[1], '${'), m[0]);
  const noTemplates = q.replace(/`(?:[^`\\]|\\.)*`/g, '``');
  for (const m of noTemplates.matchAll(/(?:^|>)([^<>]*\{[^<>]*\}[^<>]*)(?=<|$)/g)) {
    const text = m[1];
    if (/[=;]/.test(text.replace(/\{[^{}]*\}/g, ''))) continue;   // code, not JSX text
    add(splitBraces(text, '{'), text);
  }
  const STR = String.raw`"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'`, ID = String.raw`[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*|\([^()\n]*\))*`;
  for (const m of noTemplates.matchAll(new RegExp(`(?:${STR}|${ID})(?:\\s*\\+\\s*(?:${STR}|${ID}))+`, 'g'))) {
    const parts = m[0].split(/\s*\+\s*(?=(?:["'A-Za-z_$]))/);
    const pieces = parts.map((p) => (/^["']/.test(p) ? { lit: p.slice(1, -1) } : { expr: p }));
    if (pieces.some((p) => p.lit !== undefined)) add(pieces, m[0]);
  }
  return out;
}
// Can `label` be assembled from a template in `quote` whose variable values all appear in the part quotes (or are
// string literals inside the expression itself, as in a ternary)? -> { ok, template, values } | { ok:false, problem }.
export function assembleLabel(quote, label, partQuotes) {
  const templates = labelTemplates(quote);
  const want = flat(label);
  if (!templates.length) return { ok: false, problem: 'its quote does not show how the label is built (no template such as `Add ${name}`, JSX text such as Add {name}, or "Add " + name)' };
  let missing = null;
  for (const t of templates) {
    const re = new RegExp(`^${t.pieces.map((p) => (p.expr !== undefined ? '(.+?)' : flat(p.lit) ? `${/^\s/.test(p.lit) ? '\\s*' : ''}${flat(p.lit).split(' ').map(escRe).join('\\s+')}${/\s$/.test(p.lit) ? '\\s*' : ''}` : '\\s*')).join('')}$`, 'is');
    const m = re.exec(want);
    if (!m) continue;
    const exprs = t.pieces.filter((p) => p.expr !== undefined);
    const values = m.slice(1).map((v) => flat(v));
    const unproven = values.find((v, i) => !v || !(partQuotes.some((pq) => inText(pq, v)) || [...exprs[i].expr.matchAll(/"([^"]*)"|'([^']*)'/g)].some((x) => flat(x[1] ?? x[2]).toLowerCase() === v.toLowerCase())));
    if (unproven === undefined) return { ok: true, template: t.raw, values };
    missing = missing || unproven;
  }
  if (missing !== null) return { ok: false, problem: `its parts do not show where "${missing.slice(0, 60)}" in the label comes from` };
  return { ok: false, problem: `its label "${want.slice(0, 60)}" cannot be built from the template in its quote` };
}
// The quote of a data choice must show the choices being rendered from data, not written in the code.
// A table column's cell renderer (cell: ({ row }) => row.original.name, getValue()) renders each row from data too: a
// click on a row of a data list is a data choice (seen live: an entity-name cell was refused as "not rendered from data").
const DATA_LIST = /\.(?:map|flatMap)\s*\(|\b(?:options|items|choices|rows|data|records)\s*=\s*\{\s*[A-Za-z_$]|\brow\??\.original\b|\bcell\s*:\s*\(\s*\{[^}]*\brow\b|\b(?:getValue|renderValue)\s*\(\s*\)/;
// A value rendered from a runtime expression, in JSX text or a prop: {fieldLabel(field.name)}, label={f.label}.
const SERVER_VALUE = /\{\s*[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*|\([^(){}]*\))+\s*\}/;
// A free-text note the owner reads (dataNote, serverNote): over-long is shortened, never a reason to drop the plan.
const NOTE_MAX = 300;
const noteOf = (v, what) => { const n = typeof v === 'string' ? flat(unmark(v)) : ''; return n.length > NOTE_MAX ? clip(n, NOTE_MAX, what) : n; };

// A step's evidence, by kind. Returns the evidence kept on the plan; sets step.liveCheck for a data choice.
// Throws PolicyError('ungrounded', plain problem).
function stepEvidenceOf(e, step) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) no('ungrounded', 'it has no source evidence');
  const kind = e.kind === undefined || e.kind === null || e.kind === '' ? 'literal' : e.kind;
  if (!EVIDENCE_KINDS.includes(kind)) no('ungrounded', `its evidence kind "${String(kind).slice(0, 20)}" is not literal, computed, data or server`);
  const ref = sourceRef(e, 'its evidence');
  if (e.verified !== true) no('ungrounded', `Claude could not confirm ${step.label ? `"${step.label.slice(0, 60)}"` : 'this step'} in the code${reasonOf(e)}`);
  if (kind === 'literal') {
    // A type step's typed value is sample input (in the instruction), never looked for in the code: only the label is.
    if (step.label && !inText(ref.quote, step.label)) {
      const hint = labelTemplates(ref.quote).length ? ' (it looks built at runtime: that needs evidence kind "computed" with the part that supplies its value)' : '';
      no('ungrounded', `its label "${step.label.slice(0, 60)}" is not in its quoted source${hint}`);
    }
    return { verified: true, ...kept(ref, [step.label]) };
  }
  if (kind === 'computed') {
    if (!step.label) no('ungrounded', 'it is marked computed but has no label to build');
    if (!Array.isArray(e.parts) || e.parts.length < 1 || e.parts.length > 3) no('ungrounded', 'it is marked computed but does not quote 1 to 3 parts showing where the label\'s values come from');
    const parts = e.parts.map((p, i) => sourceRef(p, `its part ${i + 1}`));
    const a = assembleLabel(ref.quote, step.label, parts.map((p) => p.quote));
    if (!a.ok) no('ungrounded', a.problem);
    return { verified: true, kind, ...kept(ref, [a.template]), parts: parts.map((p) => kept(p, a.values)) };
  }
  if (kind === 'server') {
    if (step.action === 'navigate') no('ungrounded', 'a navigation step cannot be a server-supplied label');
    if (!step.label) no('ungrounded', 'it is marked as a server-supplied label but has no label for the recorder to find on the page');
    const shown = SERVER_VALUE.exec(ref.quote);
    if (!shown) no('ungrounded', 'it is marked as a server-supplied label but its quote does not show the label rendered from a runtime value (for example {fieldLabel(field.name)})');
    const note = noteOf(e.serverNote, 'the serverNote');
    if (note.length < 3) no('ungrounded', 'it is marked as a server-supplied label but has no serverNote saying where the label comes from');
    step.liveCheck = true;
    return { verified: true, kind, ...kept(ref, [shown[0]]), serverNote: note };
  }
  // data
  if (step.action === 'navigate') no('ungrounded', 'a navigation step cannot be a data choice');
  const shown = DATA_LIST.exec(ref.quote);
  if (!shown) no('ungrounded', 'it is marked as a data choice but its quote does not show the choices rendered from data (for example a .map over the records)');
  const note = noteOf(e.dataNote, 'the dataNote');
  if (note.length < 3) no('ungrounded', 'it is marked as a data choice but has no dataNote saying which record to pick');
  step.liveCheck = true;
  return { verified: true, kind, ...kept(ref, [shown[0]]), dataNote: note };
}

// What the recorder is given for one approved step. A data choice (liveCheck) is described, never given as an exact
// label: the recorder picks the matching record in Academy, and when there is none it stops ("fail") so the screen is
// a blocked step (drawn by the fallback), never an invented record.
export function recorderStep(s) {
  const base = { id: s.id, instruction: s.instruction, label: s.label, action: s.action, route: s.route };
  if (s.liveCheck !== true) return base;
  if (s.evidence?.kind === 'server') {
    const from = s.evidence.serverNote ? ` (${s.evidence.serverNote})` : '';
    return { ...base, liveCheck: true, expect: s.label, instruction: `${s.instruction} [Live check: the label "${s.label}" is supplied by the server${from}, not written in the code. Act only on a control on this page that reads like "${s.label}"; if there is none, reply "fail" and say it is missing.]` };
  }
  const note = s.evidence?.dataNote || 'the record this step describes';
  const like = s.label ? ` It may read like "${s.label}".` : '';
  return { ...base, label: '', liveCheck: true, instruction: `${s.instruction} [Live check: this is a record of the company, not a fixed label. Pick the one in Hadrius Academy that matches: ${note}.${like} If no such record exists here, reply "fail" and say which record is missing; never pick an unrelated record.]` };
}

// "step 5 ('Click \"Send campaign\"') could not be confirmed in the app's code (Claude could not confirm \"Send
// campaign\" in the code)"; several steps are listed (up to three by name, each with its problem). Instructions are
// plain text (never markup) and shortened.
const quoteOf = (t, max = 100) => { const x = String(t ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim(); return x.length > max ? `${x.slice(0, max - 1).replace(/\s+\S*$/, '')}…` : x; };
export function stepsSentence(steps) {
  if (steps.length === 1) return `step ${steps[0].n} ('${quoteOf(steps[0].instruction || steps[0].label || steps[0].id)}') could not be confirmed in the app's code (${steps[0].problem})`;
  const named = steps.slice(0, 3).map((s) => `${s.n} ('${quoteOf(s.instruction || s.label || s.id, 60)}': ${quoteOf(s.problem, 160)})`);
  const more = steps.length > 3 ? ` and ${steps.length - 3} more` : '';
  const list = `${named.slice(0, -1).join(', ')}${more ? ', ' : ' and '}${named.at(-1)}${more}`;
  return `steps ${list} could not be confirmed in the app's code`;
}

// Shape + grounding. `meta.turns` > 1 is the only CLI evidence that the model read the source at all (supplementary).
// Returns the normalized plan with a server-computed `grounding`. Throws PolicyError (code invalid_plan | ungrounded).
export function validatePlan(raw, { turns = null } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) no('invalid_plan', 'the plan is not an object');
  const plan = {
    title: clip(raw.title, 120, 'the title'),
    module: typeof raw.module === 'string' ? clip(raw.module, 80, 'the module', { empty: true }) : '',
    start_route: null,
    summary: clip(raw.summary, 600, 'the summary'),
    prerequisites: [],
    steps: [],
    completion: clip(raw.completion, 400, 'the completion'),
  };
  plan.start_route = appRoute(raw.start_route);
  if (!plan.start_route) no('invalid_route', 'the start route is not a relative Hadrius app path');
  if (!Array.isArray(raw.prerequisites) || raw.prerequisites.length > 12) no('invalid_plan', 'the prerequisites are not a short list');
  plan.prerequisites = raw.prerequisites.map((p, i) => clip(p, 300, `prerequisite ${i + 1}`));
  try {
    plan.start_route_evidence = routeEvidenceOf(raw.start_route_evidence);
    if (!/^apps\/hadrius-app\/(pages\/|next\.config\.js$)/.test(plan.start_route_evidence.file)) no('ungrounded', 'the start route is not proven by a route file');
  } catch (e) { if (e instanceof PolicyError) e.scope = 'route'; throw e; }
  if (!Array.isArray(raw.steps) || raw.steps.length < 1 || raw.steps.length > 30) no('invalid_plan', 'the plan needs between 1 and 30 steps');
  const ids = new Set();
  // A step whose evidence is missing, invalid, unverified or does not prove its label (stepEvidenceOf: literal, computed
  // or data) is collected (every such step,
  // not only the first) and reported once all shape checks passed, so the caller can ask for ONE grounded repair of
  // exactly those steps (tools/motion-chat.mjs repairSteps).
  const ungrounded = [];
  for (const [i, s] of raw.steps.entries()) {
    const what = `step ${i + 1}`;
    if (!s || typeof s !== 'object' || Array.isArray(s)) no('invalid_plan', `${what} is not an object`);
    if (typeof s.id !== 'string' || !STEP_ID.test(s.id) || ids.has(s.id)) no('invalid_plan', `${what} has no unique p01-style id`);
    ids.add(s.id);
    const action = typeof s.action === 'string' && ACTIONS.has(s.action) ? s.action : no('invalid_plan', `${what} has an unknown action`);
    const route = appRoute(s.route ?? '', { allowEmpty: true });
    if (route === null) no('invalid_route', `${what} names a route that is not a relative Hadrius app path`);
    const step = {
      id: s.id, instruction: clip(s.instruction, 400, `${what}'s instruction`), label: typeof s.label === 'string' ? str(s.label, 200, `${what}'s label`, { empty: true }) : '',
      action, route, narration: typeof s.narration === 'string' ? str(s.narration, 600, `${what}'s narration`, { empty: true }) : '',
      caption: typeof s.caption === 'string' ? str(s.caption, 200, `${what}'s caption`, { empty: true }) : '',
      evidence: null,
    };
    try {
      step.evidence = stepEvidenceOf(s.evidence, step);
    } catch (e) {
      if (!(e instanceof PolicyError)) throw e;
      ungrounded.push({ n: i + 1, id: s.id, instruction: step.instruction, label: step.label, problem: e.message });
    }
    plan.steps.push(step);
  }
  if (!plan.steps.some((s) => s.narration)) no('invalid_plan', 'the plan has no narration to approve');
  if (turns !== null && !(turns > 1)) no('ungrounded', 'Claude answered without reading the source code');
  if (!ungrounded.length) {
    const g = assessGrounding({ steps: plan.steps.map((s) => ({ instruction: s.instruction, evidence: s.evidence })), confidence: 'high' });
    for (const u of g.unverified) { const s = plan.steps[u.step - 1]; ungrounded.push({ n: u.step, id: s.id, instruction: s.instruction, label: s.label, problem: 'its evidence was not verified in the source' }); }
  }
  if (ungrounded.length) throw new PolicyError('ungrounded', stepsSentence(ungrounded), { scope: 'steps', steps: ungrounded });
  plan.grounding = { verified: true, steps: plan.steps.length, turns, routeFile: plan.start_route_evidence.file };
  return plan;
}

// The proof that a step repair (stepRepairPrompt) changed ONLY the named steps: every top-level field except steps is
// identical (canonical JSON, so key order alone does not count), the step ids are the original ids in the original order
// with only named ones possibly removed (no additions, no renumbering), every other step is identical, and a named step
// that stays keeps its id and route and changes only instruction/label/action/narration/caption/evidence.
// Returns null when the repair is acceptable, else a short reason.
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const sameCanon = (a, b) => JSON.stringify(canon(a ?? null)) === JSON.stringify(canon(b ?? null));
const STEP_REPAIRABLE = new Set(['instruction', 'label', 'action', 'narration', 'caption', 'evidence', 'liveCheck']);
export function stepRepairProblem(original, repaired, namedIds) {
  const named = new Set(namedIds);
  if (!repaired || typeof repaired !== 'object' || Array.isArray(repaired)) return 'the answer is not a plan';
  const keys = new Set([...Object.keys(original || {}), ...Object.keys(repaired)]);
  keys.delete('steps');
  for (const k of keys) if (!sameCanon(original?.[k], repaired[k])) return `its ${k} changed`;
  const was = Array.isArray(original?.steps) ? original.steps : [], now = Array.isArray(repaired.steps) ? repaired.steps : null;
  if (!now) return 'it has no steps';
  const byId = new Map(was.map((s) => [s?.id, s]));
  let j = 0;
  for (const s of now) {
    const id = s?.id;
    if (!byId.has(id)) return 'it added or renumbered a step';
    while (j < was.length && was[j]?.id !== id) { if (!named.has(was[j]?.id)) return `step ${was[j]?.id} was removed or moved`; j++; }
    if (j >= was.length) return 'it reordered the steps';
    const orig = was[j]; j++;
    if (!named.has(id)) { if (!sameCanon(orig, s)) return `step ${id} changed`; continue; }
    if (!s || typeof s !== 'object' || Array.isArray(s)) return `step ${id} is not an object`;
    for (const k of new Set([...Object.keys(orig || {}), ...Object.keys(s)])) {
      if (!STEP_REPAIRABLE.has(k) && !sameCanon(orig?.[k], s[k])) return `step ${id}'s ${k} changed`;
    }
  }
  for (; j < was.length; j++) if (!named.has(was[j]?.id)) return `step ${was[j]?.id} was removed`;
  return null;
}

// What is kept of a rejected plan on the chat (chat.rejectedPlan), so a failure can be read later: plain, size-capped
// text only (never the whole raw answer). err: the PolicyError it was rejected with.
export const REJECTED_PLAN_MAX = 64 * 1024;
export function rejectedPlanOf(raw, err, at) {
  const txt = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, max) : null);
  const int = (v) => (Number.isSafeInteger(v) ? v : null);
  const ref = (e) => ({ file: txt(e.file, 300), startLine: int(e.startLine), endLine: int(e.endLine), quote: txt(e.quote, 500) });
  const ev = (e) => (e && typeof e === 'object' && !Array.isArray(e)
    ? { verified: typeof e.verified === 'boolean' ? e.verified : null, ...ref(e), ...(typeof e.reason === 'string' ? { reason: txt(e.reason, 300) } : {}),
      ...(typeof e.kind === 'string' ? { kind: txt(e.kind, 20) } : {}), ...(typeof e.dataNote === 'string' ? { dataNote: txt(e.dataNote, 300) } : {}),
      ...(typeof e.serverNote === 'string' ? { serverNote: txt(e.serverNote, 300) } : {}),
      ...(Array.isArray(e.parts) ? { parts: e.parts.slice(0, 3).map((p) => (p && typeof p === 'object' && !Array.isArray(p) ? ref(p) : null)) } : {}) }
    : null);
  const p = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {
    at, code: typeof err?.code === 'string' ? err.code : 'rejected', message: txt(String(err?.message || ''), 2000) || '',
    ungrounded: Array.isArray(err?.steps) ? err.steps.map((s) => ({ n: int(s.n), id: txt(s.id, 20), problem: txt(s.problem, 300) })).slice(0, 30) : [],
    title: txt(p.title, 300), start_route: txt(p.start_route, 300), start_route_evidence: ev(p.start_route_evidence),
    steps: (Array.isArray(p.steps) ? p.steps : []).slice(0, 40).map((s) => (s && typeof s === 'object' && !Array.isArray(s)
      ? { id: txt(s.id, 20), instruction: txt(s.instruction, 600), label: txt(s.label, 300), action: txt(s.action, 40), evidence: ev(s.evidence) }
      : { id: null, instruction: null, label: null, action: null, evidence: null })),
    truncated: false,
  };
  // Size cap: drop quotes first, then trailing steps.
  const size = () => Buffer.byteLength(JSON.stringify(out));
  if (size() > REJECTED_PLAN_MAX) { out.truncated = true; for (const s of out.steps) if (s.evidence) { s.evidence.quote = s.evidence.quote ? s.evidence.quote.slice(0, 80) : s.evidence.quote; for (const p of s.evidence.parts || []) if (p?.quote) p.quote = p.quote.slice(0, 80); } }
  while (size() > REJECTED_PLAN_MAX && out.steps.length) { out.truncated = true; out.steps.pop(); }
  if (size() > REJECTED_PLAN_MAX) { out.message = out.message.slice(0, 200); out.title = null; }
  return out;
}

// Clarifying questions: one to three short questions. A question over 300 characters is shortened (at a sentence or
// word boundary), never a reason to fail the chat: seen live, a 400-character question about a changed workflow
// failed the whole conversation as "question 1 is too long".
export const QUESTION_MAX = 300;
export function validateQuestions(raw) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 3) no('invalid_reply', 'the reply did not ask one to three questions');
  return raw.map((q, i) => clip(q, QUESTION_MAX, `question ${i + 1}`));
}

// ---------- steps the person listed that the plan leaves out ----------
// The person often lists the walkthrough's steps ("1. click \"Integrations\". \"narration\""). A plan that leaves some of
// them out (Claude merging them, or a step repair removing them) must say so, never drop them silently (seen live: 3
// of 9 listed view steps vanished). A listed step counts as covered by a plan step that speaks its quoted narration,
// names one of its short quoted labels, its route, or most of its words. Returns [{ n, text }] (n = the person's own
// number), in order; [] when the person listed fewer than two steps.
const STOP = new Set('the a an and or of to in on at for with from into this that then than your you our its it is are be as by not only do does click view tick check select open type navigate show leave next step steps there here what when final slide nothing after before page tab button field'.split(' '));
const normWords = (t) => String(t || '').toLowerCase().replace(/[‘’]/g, "'").replace(/[^a-z0-9/'?=&_-]+/g, ' ').trim();
// A rough stem, so "optionally"/"optional" and "setting"/"set" count as the same word when comparing wording.
const stem = (w) => { let x = w.replace(/(?:ly|ing|ed|es|s)$/, ''); if (x.length < 3) return w; if (/([b-df-hj-np-tv-z])\1$/.test(x)) x = x.slice(0, -1); return x; };
const contentWords = (t) => [...new Set(normWords(t).split(' ').filter((w) => w.length >= 3 && !STOP.has(w)).map(stem))];
const share = (words, text) => { if (!words.length) return 0; const have = new Set(normWords(text).split(' ').map(stem)); return words.filter((w) => have.has(w)).length / words.length; };
export function listedSteps(messages) {
  const out = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (m?.role !== 'user' || typeof m.text !== 'string') continue;
    for (const line of m.text.split(/\r?\n/)) {
      const x = /^\s*(\d{1,2})[.)]\s+(\S.*)$/.exec(line);
      if (x) out.push({ n: Number(x[1]), text: x[2].trim() });
    }
  }
  // The newest numbered list wins: a later message that lists steps again replaces the earlier list.
  let start = 0;
  for (let i = 1; i < out.length; i++) if (out[i].n <= out[i - 1].n) start = i;
  const list = out.slice(start);
  return list.length >= 2 ? list : [];
}
export function droppedSteps(messages, plan) {
  const listed = listedSteps(messages);
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  if (!listed.length || !steps.length) return [];
  const quoted = (t) => [...String(t || '').matchAll(/["“]([^"“”]{1,200})["”]/g)].map((q) => normWords(q[1]));
  const hay = steps.map((s) => ({ all: normWords([s.instruction, s.label, s.route, s.narration, s.caption].join(' ')), label: normWords(s.label), narration: normWords(s.narration), names: quoted(s.instruction) }));
  const covered = (item) => {
    const quotes = [...item.text.matchAll(/["“]([^"“”]{1,600})["”]/g)].map((q) => q[1].trim()).filter(Boolean);
    for (const q of quotes) {
      const n = normWords(q);
      if (!n) continue;
      if (q.length > 60) {
        // A spoken line: the same words, or (an \"intent\" Claude rephrased) most of its words in one step's narration.
        if (hay.some((h) => h.narration && (h.narration === n || h.narration.includes(n) || n.includes(h.narration)))) return true;
        const qw = contentWords(q).filter((w) => w.length >= 4);
        if (qw.length >= 3 && hay.some((h) => share(qw, h.narration) >= 0.5)) return true;
        continue;
      }
      // A listed label is covered by a plan step that names that control: its label, or the same quoted name in its
      // instruction (\"API key\" is not covered by \"Get a Compliance API key from Claude\").
      if (hay.some((h) => h.label === n || h.names.includes(n))) return true;
    }
    const routes = [...item.text.matchAll(/(?:^|\s)(\/[A-Za-z0-9/_?=&.-]+)/g)].map((r) => r[1].replace(/[.,;]+$/, '').toLowerCase());
    if (routes.some((r) => hay.some((h) => h.all.includes(r)))) return true;
    const bare = item.text.replace(/["“][^"“”]{61,}["”]/g, ' ');
    const words = contentWords(bare);
    if (!words.length) return quotes.length === 0;
    return hay.some((h) => share(words, h.all) >= 0.5);
  };
  // A bare helper click the person listed without a line (\"click \\\"Next\\\". (no line)\") is how the app gets there,
  // not a step of the lesson: the plan may reach the same screen another way.
  const helper = (item) => /^click\s+["“](?:next|back|continue|done|close|ok)["”]\.?\s*(?:\((?:no line|silent)\))?\.?$/i.test(item.text.trim());
  return listed.filter((item) => !helper(item) && !covered(item)).map((item) => ({ n: item.n, text: item.text.length > 160 ? `${item.text.slice(0, 159).replace(/\s+\S*$/, '')}…` : item.text }));
}
export function droppedSentence(dropped, listedCount) {
  if (!dropped.length) return '';
  const one = dropped.length === 1;
  return `Your message listed ${listedCount} steps, and this plan leaves out ${one ? 'one of them' : `${dropped.length} of them`}: ${dropped.map((d) => `${d.n} (${d.text.length > 80 ? `${d.text.slice(0, 79).replace(/\s+\S*$/, '')}…` : d.text})`).join('; ')}. Reply to ask Claude to add ${one ? 'it' : 'them'} back, or approve the plan without ${one ? 'it' : 'them'}.`;
}

// Fingerprints (server-built, fixed property order).
export const planVersionOf = (plan, evidence) => specVersion(JSON.stringify({ plan, modelEvidence: evidence }));
export const approvalVersionOf = (planVersion, settings) => specVersion(JSON.stringify({ planVersion, settings: { language: settings.language, voice: settings.voice, output: settings.output, module: settings.module } }));

// ---------- the approval card (9.9) ----------
// voices: [{ value }]; pickModule(name) -> the canonical module name or null.
export function validateSettings(s, { voices = [], pickModule = () => null } = {}) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) no('bad_request', 'Nothing was approved: the settings are missing.');
  const extra = Object.keys(s).filter((k) => !['language', 'voice', 'output', 'module'].includes(k));
  if (extra.length) no('bad_request', `Nothing was approved: the settings have fields Studio does not use (${extra.join(', ')}).`);
  if (!['en', 'es'].includes(s.language)) no('bad_request', 'Nothing was approved: choose English or Spanish.');
  if (!['video', 'video+article'].includes(s.output)) no('bad_request', 'Nothing was approved: choose video only, or video and Pylon article.');
  if (s.language === 'es' && s.output !== 'video') no('bad_request', 'Nothing was approved: Spanish videos are video only. Choose video only to continue.');
  if (typeof s.voice !== 'string' || !/^el:[A-Za-z0-9]{20}$/.test(s.voice) || !voices.some((v) => v?.value === s.voice)) no('bad_request', 'Nothing was approved: pick one of the ElevenLabs voices. Motion videos are not narrated by any other voice.');
  let module = '';
  if (s.module !== undefined && s.module !== null && s.module !== '') {
    if (typeof s.module !== 'string') no('bad_request', 'Nothing was approved: the module is invalid.');
    module = pickModule(s.module.trim()) || no('bad_request', 'Nothing was approved: that module is not one Studio uses. Pick one from the list, or leave it empty.');
  }
  return { language: s.language, voice: s.voice, output: s.output, module };
}

// ---------- the approved narration onto the captured steps ----------
// Each narrated plan step goes onto the FIRST captured step the recorder tied to that plan step id; every other step is
// silent. A narrated plan step with no captured step is a hold: nothing is attached by position or guesswork.
// Approved lines go on the slide whose action performed their plan step (planStepId from the recorder). A "look" step
// (view/hover/other: nothing is clicked or typed, so the recorder takes no screenshot of its own) shows the screen that
// the NEXT captured slide starts on (each slide is the screen just before its action), so its line is spoken on that
// slide, before the action's own line; look steps after the last action go on the last slide. The approved words are
// kept exactly; only which slide speaks them follows from the plan order. An action step (click/type/select/...) with
// no slide of its own still stops the build: that is a capture problem, never guessed.
const LOOK = new Set(['view', 'hover', 'other']);
export function attachNarration(script, plan) {
  const out = structuredClone(script);
  // A drawn step (M5 Task 10: Studio's own drawing of a blocked screen, capture:false + drawn:true) is a slide too.
  const captured = (s) => s && ((s.capture !== false && s.media?.pre) || s.drawn === true);
  for (const s of out.steps) { s.narration = ''; s.caption = ''; }
  const slideOf = new Map();
  for (const p of plan.steps) { const st = out.steps.find((s) => captured(s) && s.planStepId === p.id); if (st) slideOf.set(p.id, st); }
  const missing = [], lines = new Map();
  const put = (st, p) => { if (!lines.has(st)) lines.set(st, []); lines.get(st).push(p); };
  plan.steps.forEach((p, i) => {
    if (!p.narration) return;
    let st = slideOf.get(p.id);
    if (!st && LOOK.has(p.action)) {
      for (let j = i + 1; j < plan.steps.length && !st; j++) st = slideOf.get(plan.steps[j].id);
      if (!st) { const caps = out.steps.filter(captured); st = caps[caps.length - 1]; }
    }
    if (!st) { missing.push(p.id); return; }
    put(st, p);
  });
  if (missing.length) no('unmapped', `Nothing was built: the capture did not show which slide the approved line${missing.length > 1 ? 's' : ''} for ${missing.join(', ')} belong${missing.length > 1 ? '' : 's'} to, so no narration was attached by guesswork. Review the plan before trying again.`);
  for (const [st, ps] of lines) {
    const ordered = ps.sort((a, b) => plan.steps.indexOf(a) - plan.steps.indexOf(b));
    st.narration = ordered.map((p) => p.narration).join(' ');
    const own = ordered.find((p) => slideOf.get(p.id) === st) || ordered[0];
    st.caption = own.caption || own.narration;
    st.planLines = ordered.map((p) => p.id);
  }
  out.title = plan.title; out.name = plan.title;
  return out;
}

// ---------- one-slide visual patch ----------
export const PATCH_FIELDS = Object.freeze(['target', 'zoom', 'dur', 'captionTop', 'transition', 'voiceDelay']);
// The fields one answer may set on EVERY step slide at once (scope "all"). The highlight and the length are per slide.
export const ALL_SLIDE_FIELDS = Object.freeze(['zoom', 'captionTop', 'transition', 'voiceDelay']);
const num = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;

// Zoom, as the player (renderer/motion/player.html plan()) and the review's Zoom menu (extension/review.js) read it:
// null/absent = Auto (with a highlight the camera zooms in on it, up to 1.6x; without one it shows the whole page),
// 1 = "Whole page" (no zoom), above 1 = that fixed zoom.
export function zoomMode(scene) {
  const z = scene?.zoom;
  if (z === null || z === undefined) return 'auto';
  return z === 1 ? 'none' : 'fixed';
}

// One field's value check (shared by the one-slide and the all-slides patch). Throws PolicyError.
function checkValue(key, v, bad) {
  if (key === 'zoom' && !(v === null || num(v, 1, 3))) bad('that zoom');
  if (key === 'dur' && !num(v, 1, 120)) bad('that length');
  if (key === 'captionTop' && !(v === null || typeof v === 'boolean')) bad('that caption position');
  if (key === 'transition' && ![null, 'plain', 'soft'].includes(v)) bad('that transition');
  if (key === 'voiceDelay' && !(v === null || num(v, 0, 10))) bad('that voice delay');
}

// frame: { width, height } of the scene's own screenshot (the box's coordinate space). Throws PolicyError.
export function visualPatch(scene, proposal, frame) {
  const bad = (field) => no('not_allowed', `The slide was not changed: ${field} is not something the slide chat can change.`);
  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal) || !Object.keys(proposal).length) no('not_allowed', 'The slide was not changed: the answer had no change in it.');
  if (!frame || !Number.isFinite(frame.width) || !Number.isFinite(frame.height)) no('not_allowed', 'The slide was not changed: its screenshot could not be measured.');
  const next = structuredClone(scene);
  for (const [key, v] of Object.entries(proposal)) {
    if (!PATCH_FIELDS.includes(key)) bad(key);
    checkValue(key, v, bad);
    if (key === 'target') {
      if (v !== null) {
        if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).sort().join(',') !== 'height,width,x,y') bad('that highlight');
        // Out of frame is refused, never clamped.
        if (!num(v.x, 0, frame.width) || !num(v.y, 0, frame.height) || !num(v.width, 4, frame.width) || !num(v.height, 4, frame.height)
          || v.x + v.width > frame.width || v.y + v.height > frame.height) bad('a highlight outside the screenshot');
      }
      next.target = v ? { x: v.x, y: v.y, width: v.width, height: v.height } : null;
      continue;
    }
    if (v === null) delete next[key]; else next[key] = v;
  }
  return next;
}

const PROTECTED = ['id', 'type', 'image', 'audio', 'audioDur', 'audioText', 'narration', 'caption', 'typed', 'typedTarget', 'source', 'stepId', 'sourceStepId', 'drawn', 'overlays', 'route', 'action', 'viewport'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const top = (x) => { const { scenes, ...rest } = x; return rest; };
// Why an answer that changes nothing changed nothing, in the owner's words (seen live: "remove zoom" answered zoom:null,
// which is Auto, the zoom the slides already had).
function unchangedSentence(proposal, all) {
  const what = all ? 'The slides were not changed' : 'The slide was not changed';
  if (Object.keys(proposal).length === 1 && 'zoom' in proposal && proposal.zoom === null) {
    return `${what}: ${all ? 'they already use' : 'it already uses'} Auto zoom (the camera zooms in on the highlight). To show the whole page with no zoom, ask for no zoom.`;
  }
  return `${what}: the answer asked for what ${all ? 'they already have' : 'it already has'}.`;
}
// The candidate spec for one slide's change, canonicalized by the same validator every spec edit uses (motion-spec
// validateSpecEdit), then proven to differ from `spec` only in that slide's visual fields.
export function applyOneSlide(spec, sceneId, proposal, frame) {
  const idx = spec.scenes.findIndex((s) => s.id === sceneId);
  if (idx < 0 || spec.scenes[idx].type !== 'step') no('scene_missing', 'The slide was not changed: it is no longer in this video.');
  const patched = visualPatch(spec.scenes[idx], proposal, frame);
  // Only what changes is sent through the validator (an old value that is out of today's range is not re-judged).
  const was = spec.scenes[idx], changed = { id: sceneId };
  for (const k of PATCH_FIELDS) if (!same(patched[k], was[k])) changed[k] = k in patched ? patched[k] : null;
  if (Object.keys(changed).length === 1) no('unchanged', unchangedSentence(proposal, false));
  const edit = { scenes: spec.scenes.map((s, i) => (i === idx ? changed : { id: s.id })) };
  const v = validateSpecEdit(spec, edit);
  if (!v.ok) no('not_allowed', `The slide was not changed: ${v.error}.`);
  const out = v.spec;
  // Proof, not trust: everything outside this slide's visual fields is byte-for-byte what it was.
  const strip = (s) => Object.fromEntries(Object.entries(s).filter(([k]) => !PATCH_FIELDS.includes(k)));
  if (out.scenes.length !== spec.scenes.length || out.scenes.some((s, i) => s.id !== spec.scenes[i].id)) no('not_allowed', 'The slide was not changed: the order of the slides would change.');
  for (const [i, s] of out.scenes.entries()) {
    if (i !== idx && !same(s, spec.scenes[i])) no('not_allowed', 'The slide was not changed: another slide would change.');
  }
  if (!same(strip(out.scenes[idx]), strip(spec.scenes[idx]))) no('not_allowed', 'The slide was not changed: only its highlight, zoom, length, caption position, transition and voice delay can change here.');
  for (const k of PROTECTED) if (!same(out.scenes[idx][k], spec.scenes[idx][k])) no('not_allowed', `The slide was not changed: its ${k} cannot change here.`);
  if (!same(top(out), top(spec))) no('not_allowed', 'The slide was not changed: the video settings cannot change here.');
  return out;
}

// Scope "all": the same zoom / caption position / transition / voice delay on EVERY step slide, as ONE spec (the
// caller commits it in one review transaction, so one Undo steps it all back). Never target or dur, never anything else.
// Returns { spec, slides: [scene ids that actually change], changed: [fields that change on at least one slide] }.
export function applyAllSlides(spec, proposal) {
  const bad = (field) => no('not_allowed', `The slides were not changed: ${field} is not something the slide chat can change on every slide.`);
  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal) || !Object.keys(proposal).length) no('not_allowed', 'The slides were not changed: the answer had no change in it.');
  for (const [key, v] of Object.entries(proposal)) {
    if (key === 'target' || key === 'dur') no('not_allowed', `The slides were not changed: the ${key === 'target' ? 'highlight' : 'length'} is set one slide at a time. Ask about one slide.`);
    if (!ALL_SLIDE_FIELDS.includes(key)) bad(key);
    checkValue(key, v, bad);
  }
  const fields = new Set(), slides = [];
  const edit = { scenes: spec.scenes.map((s) => {
    if (s.type !== 'step') return { id: s.id };
    const row = { id: s.id };
    for (const [key, v] of Object.entries(proposal)) {
      if (!same(v === null ? undefined : v, s[key] === null ? undefined : s[key])) { row[key] = v; fields.add(key); }
    }
    if (Object.keys(row).length > 1) slides.push(s.id);
    return row;
  }) };
  if (!slides.length) no('unchanged', unchangedSentence(proposal, true));
  const v = validateSpecEdit(spec, edit);
  if (!v.ok) no('not_allowed', `The slides were not changed: ${v.error}.`);
  const out = v.spec;
  // Proof, not trust: the order, every non-step slide, every field outside the four, and the video settings are what they were.
  if (out.scenes.length !== spec.scenes.length || out.scenes.some((s, i) => s.id !== spec.scenes[i].id)) no('not_allowed', 'The slides were not changed: the order of the slides would change.');
  const strip = (s) => Object.fromEntries(Object.entries(s).filter(([k]) => !ALL_SLIDE_FIELDS.includes(k)));
  for (const [i, s] of out.scenes.entries()) {
    const was = spec.scenes[i];
    if (was.type !== 'step' || !slides.includes(s.id)) { if (!same(s, was)) no('not_allowed', 'The slides were not changed: a slide outside the change would change.'); continue; }
    if (!same(strip(s), strip(was))) no('not_allowed', 'The slides were not changed: only zoom, caption position, transition and voice delay can change on every slide.');
    for (const k of PROTECTED) if (!same(s[k], was[k])) no('not_allowed', `The slides were not changed: a slide's ${k} cannot change here.`);
  }
  if (!same(top(out), top(spec))) no('not_allowed', 'The slides were not changed: the video settings cannot change here.');
  return { spec: out, slides, changed: ALL_SLIDE_FIELDS.filter((k) => fields.has(k)) };
}

// What a slide-chat answer is: { kind:'patch', scope:'slide'|'all', patch } | { kind:'recapture'|'redraw', reason } | { kind:'refuse', message }.
export function slideAnswer(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) no('invalid_reply', 'The slide was not changed: the answer was not understood.');
  if (raw.kind === 'patch') {
    if (raw.scope !== undefined && raw.scope !== null && raw.scope !== 'slide' && raw.scope !== 'all') no('invalid_reply', 'The slide was not changed: the answer did not say which slides it changes.');
    return { kind: 'patch', scope: raw.scope === 'all' ? 'all' : 'slide', patch: raw.patch };
  }
  if (raw.kind === 'recapture' || raw.kind === 'redraw') return { kind: raw.kind, reason: typeof raw.reason === 'string' ? raw.reason.slice(0, 300) : '' };
  if (raw.kind === 'refuse') return { kind: 'refuse', message: typeof raw.message === 'string' && raw.message.trim() ? raw.message.trim().slice(0, 400).replace(/<[^>]*>/g, '') : 'Claude could not make that change to this slide.' };
  no('invalid_reply', 'The slide was not changed: the answer was not understood.');
}

// ---------- blocked capture ----------
export const HOLD_KINDS = Object.freeze(['tenant_fence', 'login_required', 'third_party_auth', 'source_unavailable', 'model_error', 'cancelled', 'insufficient_balance']);
// Only a server-created, attempted, safe blocked screen with evidence can qualify for a drawn fallback.
export function captureFallback(report) {
  if (!report || report.kind !== 'blocked_screen' || report.safetyHold || report.attempted !== true
      || typeof report.planStepId !== 'string' || !STEP_ID.test(report.planStepId) || !report.reason || !Array.isArray(report.evidence) || !report.evidence.length) {
    no('not_drawable', 'No screen was drawn: a safe, attempted capture of this screen must be blocked first.');
  }
  return report;
}

// ---------- plain sentences for holds ----------
// What the tenant fence saw (tools/ai-record.mjs installTenantFence): "tenant fence: the browser requested company 7
// (POST /api/company/7/x/) while recording in company 1150 [on page /people/...]; the run was stopped" -> the
// request, the other company and the page it came from, so the stop can be diagnosed without the bridge log.
export function tenantDetail(message) {
  const m = /requested company (\d+) \((\w+) ([^)\s]*)\)(?: while recording in company (\d+))?(?: on page (\S+?))?(?:;|$)/.exec(String(message || ''));
  if (!m) return '';
  const route = m[3].replace(/[\u0000-\u001f]/g, '').slice(0, 120);
  return ` (a ${m[2]} request to ${route} named company ${m[1]}${m[4] ? ` instead of ${m[4]}` : ''}${m[5] ? `, from the page ${m[5].slice(0, 120)}` : ''})`;
}
export function holdSentence(what, err) {
  const m = String(err?.message || err || '');
  if (/^cancelled$/i.test(m) || err?.name === 'AbortError') return `${what}: it was cancelled.`;
  if (/company|tenant/i.test(m) && /block|another|fence|switch/i.test(m)) return `${what}: the recording tried to leave the Hadrius Academy company, so it was stopped${tenantDetail(m)}. Nothing was built.`;
  if (/not logged in|authenticat|oauth|session expired|claude auth login|isn't connected|not connected/i.test(m)) return `${what}: Claude is not signed in on this Mac. Run claude auth login, then try again.`;
  if (/usage limit|spend limit|rate.?limit|quota|overloaded|credit balance|too many requests/i.test(m)) return `${what}: Claude (${MOTION_MODEL}) is not available right now (usage limit or overload). Try again later.`;
  if (/model.*(not found|not available|unavailable|invalid)|unknown model|not_found_error/i.test(m)) return `${what}: the model ${MOTION_MODEL} is not available on this Mac.`;
  if (/sign-in|sign in/i.test(m)) return `${what}: Hadrius asked for a sign-in in the recording browser, and the sign-in did not finish.`;
  const detail = m.replace(/https?:\/\/\S+/g, '[link]').replace(/\/Users\/[^\s'"]+/g, '[path]').replace(/[A-Za-z0-9_-]{32,}/g, '[id]').replace(/\s+/g, ' ').trim().slice(0, 240);
  return `${what}${detail ? ` (${detail})` : ''}.`;
}
