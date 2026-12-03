// Hadrius Studio Motion chat: drawing ONE screen that a real capture could not reach (M5 Task 10), or redrawing a drawn
// slide from the slide chat. Owner decisions 2026-12-02: generic sample rows, the app's real icons by name only (server
// set), Satoshi shipped with Studio, read-only company_features for Hadrius Academy (1150), and the label
// "Drawn, not captured" (never an acceptance step; it never gates Save or Publish).
//
// drawScreen(...) is the whole model -> HTML -> PNG path:
//  1. At least one REFERENCE: a capture of a DIFFERENT screen from the same run (or, for a redraw, the same video). Never
//     the screen's own capture: none exists, and a drawing copied from it would prove nothing.
//  2. The references are copied read-only into a fresh private folder (withReferenceCopies); the strict runner lets
//     Claude Read exactly those copies plus the read-only hadrius-codebase MCP tools and company_features
//     (drawRunnerOptions: allowedTools + --permission-mode dontAsk, ToolSearch kept so the MCP tools stay reachable).
//  3. The answer must come from claude-opus-5-5 (actual model from the CLI); anything else is refused.
//  4. The HTML is rendered by tools/motion-drawn.mjs (offline, JS off, allowlist, icons swapped in after validation).
//     A render refusal (unknown icon, disallowed CSS ...) gets ONE repair turn with the refusal sentence; then it stops.
// The result carries the PNG, its hash, the measured target, the validated HTML (as Claude wrote it), the server's own
// reason, and structured references (source file/lines + quote hash, capture id + PNG hash). Nothing here writes a
// project; callers hand the result to M2 (build) or M3 (an artifact handle).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { extractJson } from './coverage-scan.mjs';
import { renderDrawn, defaultDrawnFonts, pngSize, DRAWN_LABEL } from './motion-drawn.mjs';
import { iconSet, iconPromptList } from './motion-drawn-icons.mjs';
import { drawnPrompt, DRAWN_COMPANY } from './motion-chat-prompts.mjs';
import { MOTION_MODEL, modelEvidence, modelRefusal } from './motion-chat-policy.mjs';

export const DRAW_MAX_TURNS = 60;
export const DRAW_TIMEOUT_MS = 900000;
export const DRAW_MCP_TOOLS = Object.freeze([...['search_code', 'read_file', 'file_tree', 'list_directory', 'list_repos', 'get_framework', 'get_policy', 'search_by_tag']
  .map((t) => `mcp__hadrius-codebase__${t}`), 'mcp__hadrius-codebase__company_features']);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SOURCE_FILE = /^(?:apps|packages)\/[\w./-]{1,300}$/;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

export class DrawError extends Error {
  constructor(code, message, extra = {}) { super(message); Object.assign(this, { code, ...extra }); }
}

/** Claude Code's permission rule for reading one absolute file ("//" = absolute path). */
export function readRule(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || /[\s(),*?[\]{}]/.test(file)) throw new Error('a reference screenshot path cannot be scoped');
  return `Read(/${file})`;
}

/** Runner options for a drawing call: the codebase MCP (read-only) + company_features + Read of exactly these copies. */
export function drawRunnerOptions(copies, dir) {
  if (!Array.isArray(copies) || !copies.length || copies.some((f) => path.dirname(f) !== dir)) throw new Error('the reference copies are not in their own folder');
  return {
    allowedTools: [...DRAW_MCP_TOOLS, ...copies.map(readRule)].join(','), permissionMode: 'dontAsk', noSessionPersistence: true,
    cwd: dir, maxTurns: DRAW_MAX_TURNS, timeout: DRAW_TIMEOUT_MS,
  };
}

/** Copy each PNG into one fresh private folder (read-only copies, ref-1.png ...), run fn(copies, dir), always remove it. */
export async function withReferenceCopies(files, fn, { tmpRoot = os.tmpdir() } = {}) {
  if (!Array.isArray(files) || !files.length || files.length > 4) throw new Error('one to four reference screenshots are needed');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpRoot, 'kbs-drawn-refs-')));
  try {
    fs.chmodSync(dir, 0o700);
    const copies = files.map((src, i) => {
      if (typeof src !== 'string' || !path.isAbsolute(src)) throw new Error('a reference screenshot path is not absolute');
      const st = fs.lstatSync(src);
      if (!st.isFile() || st.isSymbolicLink()) throw new Error('a reference screenshot is not a file');
      const head = Buffer.alloc(8), fd = fs.openSync(src, 'r');
      try { fs.readSync(fd, head, 0, 8, 0); } finally { fs.closeSync(fd); }
      if (!head.equals(PNG_SIGNATURE)) throw new Error('a reference screenshot is not a PNG');
      const copy = path.join(dir, `ref-${i + 1}.png`);
      fs.copyFileSync(src, copy, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(copy, 0o400);
      return copy;
    });
    return await fn(copies, dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** The model's source references, kept only when they name a frontend file and plain line numbers (quote is hashed). */
export function sourceReferences(raw) {
  return (Array.isArray(raw) ? raw : []).slice(0, 30).map((r) => {
    const file = typeof r?.file === 'string' ? r.file.trim() : '';
    const a = Number(r?.startLine), b = Number(r?.endLine ?? r?.startLine);
    if (!SOURCE_FILE.test(file) || file.includes('..') || !Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 1 || b < a || b - a > 2000) return null;
    return { kind: 'source', file, startLine: a, endLine: b, sha256: sha(String(r?.quote ?? '')) };
  }).filter(Boolean);
}

/**
 * drawScreen({ blocked, source, neighbors:[{file, captureId|stepId, shows}], viewport, previousHtml?, request?, drawnBefore?, signal },
 *   drawnBefore: [{ step, html }] the screens drawn earlier in the same video, as context for consistency (drawnPrompt).
 *            { ask, render?, fonts?, icons?, now?, tmpRoot? })
 *   -> { png, sha256, target, viewport, html, reason, references, label, features, evidence:[...] }
 * Throws DrawError(code, sentence, { evidence }) with code no_reference | model_error | model_refused | refused |
 * invalid_reply | render_refused | cancelled. `evidence` lists every model call made (requested/actual model, turns, cost).
 */
export async function drawScreen(input, deps) {
  const { blocked, source = null, neighbors = [], viewport, previousHtml = null, request = null, drawnBefore = [], signal = null, onProgress = null } = input || {};
  const { ask, render = renderDrawn, now = () => new Date().toISOString(), tmpRoot } = deps || {};
  const fonts = deps?.fonts ?? defaultDrawnFonts();
  const icons = deps?.icons === undefined ? iconSet() : deps.icons;
  if (typeof ask !== 'function') throw new Error('drawScreen needs the strict model runner');
  if (!blocked || typeof blocked.reason !== 'string' || !blocked.reason.trim()) throw new DrawError('not_drawable', 'No screen was drawn: there is no server-proven reason this screen could not be captured.');
  if (!viewport || ![viewport.width, viewport.height].every((n) => Number.isInteger(n) && n >= 200 && n <= 4000)) throw new DrawError('not_drawable', 'No screen was drawn: the screen size is unknown.');
  const refs = (Array.isArray(neighbors) ? neighbors : []).filter((n) => n && typeof n.file === 'string').slice(0, 2);
  if (!refs.length) throw new DrawError('no_reference', 'No screen was drawn: no other screen of this video was captured to show what the app looks like, so a drawing could not be grounded.');
  const captureRefs = refs.map((n) => {
    let png;
    try { png = fs.readFileSync(n.file); pngSize(png); } catch { throw new DrawError('no_reference', 'No screen was drawn: a reference screenshot could not be read.'); }
    return { kind: 'capture', ...(n.captureId ? { captureId: String(n.captureId) } : {}), ...(n.stepId ? { stepId: String(n.stepId) } : {}), ...(n.sceneId ? { sceneId: String(n.sceneId) } : {}), sha256: sha(png) };
  });
  const evidence = [];
  const iconList = icons ? iconPromptList() : '(none: icons are not available)';
  const reason = `The capture could not reach this screen: ${blocked.reason.trim().slice(0, 280)}`;

  return withReferenceCopies(refs.map((n) => n.file), async (copies, dir) => {
    const references = copies.map((file, i) => ({ file, shows: refs[i].shows }));
    const call = async (prompt, purpose) => {
      if (signal?.aborted) throw new DrawError('cancelled', 'No screen was drawn: it was cancelled.', { evidence });
      let meta = null, text;
      // onProgress (optional): the chat's live activity for this drawing, each item tagged with this turn's purpose.
      try { text = await ask(prompt, { signal, onMeta: (m) => { meta = m; }, purpose, draw: drawRunnerOptions(copies, dir), ...(typeof onProgress === 'function' ? { onProgress: (item) => onProgress({ ...item, purpose }) } : {}) }); }
      catch (e) {
        if (signal?.aborted) throw new DrawError('cancelled', 'No screen was drawn: it was cancelled.', { evidence });
        throw new DrawError('model_error', `No screen was drawn: Claude could not be asked (${String(e?.message || e).slice(0, 200)}).`, { evidence, cause: e });
      }
      const ev = { ...modelEvidence(purpose, meta, now()), costUsd: Number.isFinite(meta?.costUsd) ? meta.costUsd : null };
      evidence.push(ev);
      if (!ev.ok) throw new DrawError('model_refused', modelRefusal('No screen was drawn', ev.actual), { evidence });
      let reply;
      try { reply = extractJson(String(text || '')); } catch { reply = null; }
      if (reply?.kind === 'refuse') throw new DrawError('refused', `No screen was drawn: ${String(reply.message || 'Claude could not verify this screen from the source.').replace(/<[^>]*>/g, '').slice(0, 300)}`, { evidence });
      if (reply?.kind !== 'drawn' || typeof reply.html !== 'string' || !reply.html.trim()) throw new DrawError('invalid_reply', 'No screen was drawn: Claude\'s answer was not a drawing.', { evidence });
      return reply;
    };
    const base = { blocked, source, references, viewport, icons: iconList, previousHtml, request, drawnBefore };
    let reply = await call(drawnPrompt(base), previousHtml ? 'redraw' : 'draw');
    let out;
    try { out = await render({ html: reply.html, viewport, fonts, icons, signal }); }
    catch (e) {
      if (signal?.aborted) throw new DrawError('cancelled', 'No screen was drawn: it was cancelled.', { evidence });
      if (e?.code !== 'drawn_refused') throw e;
      // ONE repair turn with the server's plain refusal (unknown icon names come with the closest real ones).
      reply = await call(drawnPrompt({ ...base, previousHtml: reply.html, feedback: e.message }), 'draw-repair');
      try { out = await render({ html: reply.html, viewport, fonts, icons, signal }); }
      catch (e2) {
        if (signal?.aborted) throw new DrawError('cancelled', 'No screen was drawn: it was cancelled.', { evidence });
        if (e2?.code === 'drawn_refused') throw new DrawError('render_refused', `No screen was drawn: ${e2.message.replace(/^The drawn screen was not rendered: /, 'the drawing was refused: ')}`, { evidence });
        throw e2;
      }
    }
    if (out.width !== viewport.width || out.height !== viewport.height) throw new DrawError('render_refused', 'No screen was drawn: the image did not come out at the screen size.', { evidence });
    const features = (Array.isArray(reply.features) ? reply.features : []).filter((f) => typeof f === 'string' && /^[\w.-]{1,80}$/.test(f)).slice(0, 40);
    return {
      png: out.png, sha256: out.sha256, target: out.target, viewport: { width: out.width, height: out.height }, html: out.sourceHtml,
      reason, label: DRAWN_LABEL, references: [...sourceReferences(reply.references), ...captureRefs], features, company: DRAWN_COMPANY, evidence,
    };
  }, { tmpRoot });
}
