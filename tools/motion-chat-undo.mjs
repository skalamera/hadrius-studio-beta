// The inline "Undo" on one slide-chat change (Editor slide chat, a "Changed: …" entry): revert exactly the slide fields
// that change set, on the slides it touched, back to their values before it, as a NEW review revision through
// review.mutate (the one writer), so later unrelated edits are kept and the top-bar Undo still steps back over it.
//
// The record of a change is taken when it is applied (motion-chat.mjs keeps it on the chat as result.undo):
//   { revision, projectId, slides: [{ sceneId, fields: { <scene key>: { before?, after? } } }] }
// A missing `before` / `after` means the key was absent on that side (e.g. zoom absent = Auto). For an older chat
// without one, the record is computed from the review history (review.revisionPair) when both sides are still there.
//
// Conflict rule: every recorded field must still hold the value the change set, on every slide it touched. Anything
// else (changed again later, a slide removed, already stepped back by the top-bar Undo) is refused with a plain sentence
// and nothing is applied. Nothing here voices or calls a provider; a narration field (never set by the slide chat) would
// go back to its old text and the review's own rules (narrationEdits, POST voice) decide what needs voicing.
import { syncScript } from './motion-review.mjs';

const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

const WORDS = { target: 'highlight', zoom: 'zoom', dur: 'timing', captionTop: 'caption position', transition: 'transition', voiceDelay: 'voice delay',
  typedTarget: 'typing box', image: 'drawing', drawn: 'drawing', viewport: 'drawing', narration: 'narration', caption: 'caption' };
export const fieldWord = (k) => WORDS[k] || k;
export const TOP_BAR = 'Use Undo in the top bar.';
const SCENE_ID = /^s\d+$/;
const NEVER = new Set(['id', 'type']);
const MAX_RECORD = 512 * 1024;

export class UndoRefusal extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// Every scene field that differs between the spec before and after one change. null when the change did more than
// change slide fields (slides added/removed/moved, the video's own settings), or nothing at all.
export function changeRecord(before, after, { revision = null, projectId = null } = {}) {
  if (!Array.isArray(before?.scenes) || !Array.isArray(after?.scenes)) return null;
  const ids = (s) => s.scenes.map((x) => x?.id);
  if (!same(ids(before), ids(after))) return null;
  const top = (s) => Object.fromEntries(Object.entries(s).filter(([k]) => k !== 'scenes'));
  if (!same(top(before), top(after))) return null;
  const slides = [];
  for (const [i, a] of after.scenes.entries()) {
    const b = before.scenes[i], fields = {};
    for (const k of new Set([...Object.keys(b), ...Object.keys(a)])) {
      if (same(b[k], a[k])) continue;
      if (NEVER.has(k)) return null;
      const f = {};
      if (has(b, k) && b[k] !== undefined) f.before = structuredClone(b[k]);
      if (has(a, k) && a[k] !== undefined) f.after = structuredClone(a[k]);
      fields[k] = f;
    }
    if (Object.keys(fields).length) slides.push({ sceneId: a.id, fields });
  }
  if (!slides.length) return null;
  const rec = { revision, projectId, slides };
  return JSON.stringify(rec).length > MAX_RECORD ? null : rec;
}

// A stored record is used only when it has exactly this shape.
export function validRecord(rec) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec) || !Array.isArray(rec.slides) || !rec.slides.length) return false;
  if (!Number.isSafeInteger(rec.revision)) return false;
  return rec.slides.every((s) => s && typeof s.sceneId === 'string' && SCENE_ID.test(s.sceneId) && s.fields && typeof s.fields === 'object' && !Array.isArray(s.fields)
    && Object.keys(s.fields).length > 0 && Object.entries(s.fields).every(([k, f]) => !NEVER.has(k) && f && typeof f === 'object' && !Array.isArray(f) && Object.keys(f).every((x) => x === 'before' || x === 'after')));
}

const holds = (scene, k, f, side) => (has(f, side) ? has(scene, k) && same(scene[k], f[side]) : !has(scene, k) || scene[k] === undefined);
export const slideNumber = (spec, sceneId) => (spec?.scenes || []).filter((s) => s.type === 'step').findIndex((s) => s.id === sceneId) + 1;

// Why this change cannot be undone on its own right now (null = it can). Pure; never writes.
export function undoProblem(spec, rec) {
  if (!validRecord(rec)) return { code: 'no_record', message: `This change can't be undone on its own: Studio no longer knows what the slide looked like before it. ${TOP_BAR}` };
  let atBefore = true, changed = null;
  for (const s of rec.slides) {
    const scene = (spec?.scenes || []).find((x) => x.id === s.sceneId);
    if (!scene) return { code: 'slide_removed', message: `A slide this change touched was removed after it, so this change can't be undone on its own. ${TOP_BAR}` };
    for (const [k, f] of Object.entries(s.fields)) {
      const after = holds(scene, k, f, 'after');
      if (!holds(scene, k, f, 'before') || after) atBefore = false;
      if (!after && !changed) changed = { sceneId: s.sceneId, key: k };
    }
  }
  if (!changed) return null;
  if (atBefore) return { code: 'reverted', message: 'This change is already undone: the slide is back to how it was before it.' };
  const n = slideNumber(spec, changed.sceneId);
  return { code: 'changed_again', message: `${n ? `Slide ${n}'s` : 'The slide\'s'} ${fieldWord(changed.key)} was changed again after this, so this change can't be undone on its own. ${TOP_BAR}` };
}

// review.mutate's apply: { spec, script } -> { spec, script } with the recorded fields back at their `before` values.
// assetOk(path) -> boolean says whether an image the slide goes back to is still a real file of the project.
export function revertChange({ spec, script }, rec, { assetOk = () => true } = {}) {
  const p = undoProblem(spec, rec);
  if (p) throw new UndoRefusal(p.code, p.message);
  const drawnScenes = new Set();
  for (const s of rec.slides) {
    const scene = spec.scenes.find((x) => x.id === s.sceneId);
    for (const [k, f] of Object.entries(s.fields)) {
      if (has(f, 'before')) scene[k] = structuredClone(f.before); else delete scene[k];
    }
    // A redraw goes back to the earlier drawing: its PNG must still be in the project (assets/drawn is never overwritten).
    const images = [scene.image, scene.drawn?.image].filter((x, i) => (i === 0 ? has(s.fields, 'image') : has(s.fields, 'drawn')) && typeof x === 'string' && x);
    for (const img of images) {
      if (!assetOk(img)) {
        const n = slideNumber(spec, s.sceneId);
        throw new UndoRefusal('asset_missing', `${n ? `Slide ${n}'s` : 'The slide\'s'} earlier drawing is no longer in this project, so this change can't be undone.`);
      }
    }
    if (has(s.fields, 'drawn')) drawnScenes.add(s.sceneId);
  }
  const next = syncScript(spec, script);
  for (const st of next.steps) {
    if (!drawnScenes.has(st.motionSceneId)) continue;
    const scene = spec.scenes.find((x) => x.id === st.motionSceneId);
    if (typeof scene?.drawn?.reason === 'string') st.drawnReason = scene.drawn.reason;
  }
  return { spec, script: next };
}
