#!/usr/bin/env node
// Hadrius Studio — Motion (prototype): turn an already-rendered walkthrough into an editable motion spec.
//
//   node tools/motion-spec.mjs out/<name> [--force]   ->  out/_motion/<name>/spec.json
//
// Reads what the current renderer already saved for the video (out/<name>/assembly.json: the fitted
// 16:9 screenshots, captions, narration audio and each step's recorded target box) plus the typed
// values from scripts/<name>.script.json, and writes one JSON file that tools/motion-render.mjs
// animates. The spec is the thing you edit afterwards (captions, timings, zoom, boxes, title), so an
// existing spec is never overwritten without --force.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rel = (p) => (p && path.isAbsolute(p) && !path.relative(ROOT, p).startsWith('..') ? path.relative(ROOT, p) : p);
const round = (n) => Math.round(n * 1000) / 1000;

export const specVersion = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);

// What the panel may change, by scene type. Everything else in a saved spec (files, voice, takes, music, cards)
// is taken from the saved copy, never from the request.
// A slide has two separate overlays: the highlight (target: spotlight, outline, camera focus) and the typed text
// (typed: the TYPE chip). The chip sits on typedTarget when set, else on the highlight (specs made before typedTarget).
const STEP_EDITS = { narration: 'text', caption: 'text', typed: 'text', typedTarget: 'target', dur: 'dur', target: 'target', zoom: 'zoom', captionTop: 'flag', transition: 'transition', voiceDelay: 'delay' };
const TITLE_EDITS = { title: 'text', kicker: 'text' };
const LABEL = { narration: 'narration', caption: 'caption', typed: 'typed text', typedTarget: 'typing box', dur: 'length', target: 'highlight', zoom: 'zoom', captionTop: 'caption position', transition: 'transition', voiceDelay: 'voice delay', title: 'title', kicker: 'badge' };
const num = (v, lo, hi) => Number.isFinite(v) && v >= lo && v <= hi;
const PROBLEM = {
  text: (v) => (typeof v === 'string' && v.length <= 1200 ? null : 'must be text of at most 1200 characters'),
  dur: (v) => (num(v, 1, 120) ? null : 'must be between 1 and 120 seconds'),
  zoom: (v) => (v == null || num(v, 1, 3) ? null : 'must be between 1 and 3'),
  flag: (v) => (v == null || typeof v === 'boolean' ? null : 'must be on or off'),
  transition: (v) => (v == null || v === 'plain' || v === 'soft' ? null : 'must be plain or soft'),
  delay: (v) => (v == null || num(v, 0, 10) ? null : 'must be between 0 and 10 seconds'),
  target: (v) => (v === null || (v && ['x', 'y', 'width', 'height'].every((k) => num(v[k], 0, 20000)) && v.width >= 4 && v.height >= 4) ? null : 'must be a box of at least 4 by 4 pixels, or removed'),
};

export function validateSpecEdit(prev, next) {
  if (!next || !Array.isArray(next.scenes)) return { ok: false, error: 'the edit has no slides' };
  const byId = new Map(prev.scenes.map((s) => [s.id, s])), ids = next.scenes.map((s) => s?.id);
  if (ids.some((id) => !byId.has(id))) return { ok: false, error: 'a slide can only be added from the review, not by an edit' };
  if (new Set(ids).size !== ids.length) return { ok: false, error: 'a slide appears twice' };
  const titleId = prev.scenes.find((s) => s.type === 'title')?.id;
  if (titleId && ids[0] !== titleId) return { ok: false, error: 'the title stays first' };
  if (!ids.some((id) => byId.get(id).type === 'step')) return { ok: false, error: 'a video needs at least one slide' };
  const spec = structuredClone(prev);
  spec.scenes = ids.map((id) => structuredClone(byId.get(id)));   // the saved slides, in the order the edit asks for
  if (next.captions !== undefined) {
    if (next.captions !== 'narration' && next.captions !== 'caption') return { ok: false, error: 'captions must be "narration" or "caption"' };
    spec.captions = next.captions;
  }
  for (const [i, scene] of spec.scenes.entries()) {
    for (const [key, kind] of Object.entries(scene.type === 'title' ? TITLE_EDITS : STEP_EDITS)) {
      if (!(key in next.scenes[i])) continue;
      const v = next.scenes[i][key], problem = key === 'typed' && (v == null || v === '') ? null : PROBLEM[kind](v);   // no typed text = no TYPE chip
      if (problem) return { ok: false, error: `${scene.id}: ${LABEL[key]} ${problem}` };
      if (key === 'typed' && (v == null || v === '')) { delete scene[key]; continue; }
      if (key === 'typedTarget') { if (v) scene[key] = { x: v.x, y: v.y, width: v.width, height: v.height }; else delete scene[key]; }
      else if (kind === 'target') scene[key] = v ? { x: v.x, y: v.y, width: v.width, height: v.height } : null;
      else if (v == null) delete scene[key];
      else scene[key] = v;
    }
  }
  return { ok: true, spec };
}

// The spec for a rendered video, built from what its classic render saved. Null when it was never rendered.
// `script` (M4): the saved script to take the voice and typed values from (the shared library's copy; many rendered
// videos have no scripts/<name>.script.json on this Mac). Omitted, the local script file is read as before.
export function buildSpecForVideo(name, { root = ROOT, script } = {}) {
  const outDir = path.join('out', name), read = (p) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null);
  const assembly = read(path.join(root, outDir, 'assembly.json'));
  if (!assembly) return null;
  const spec = buildSpec({ name, assembly, report: read(path.join(root, outDir, 'report.json')) || {}, script: script !== undefined ? script : read(path.join(root, 'scripts', `${name}.script.json`)), outDir });
  for (const k of ['pre', 'post']) spec.bumpers[k] = spec.bumpers[k].filter((p) => fs.existsSync(path.resolve(root, p)));
  return spec;
}

// Copy what the spec points at into the Motion folder. A later classic render wipes out/<name>/ and the TTS cache
// prunes takes unused for 60 days; neither may change or break this version. A take keeps its file name
// (el-<hash>.mp3), which the voice check relies on. A different file already at the destination is refused, never
// silently kept or replaced.
export function adoptAssets(spec, dir, { root = ROOT } = {}) {
  const into = (sub, src) => {
    const from = path.resolve(root, src), to = path.join(dir, 'assets', sub, path.basename(src));
    if (from !== to) {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      if (!fs.existsSync(to)) fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
      else if (!fs.readFileSync(to).equals(fs.readFileSync(from))) throw new Error(`${path.relative(root, to)} already holds a different file than ${src}`);
    }
    return path.relative(root, to);
  };
  for (const s of spec.scenes) {
    if (s.type !== 'step') continue;
    s.image = into('slides', s.image);
    if (s.audio) s.audio = into('takes', s.audio);
  }
  for (const k of ['pre', 'post']) spec.bumpers[k] = spec.bumpers[k].map((p) => into('cards', p));
  return spec;
}

// A recorded box the recorder could not measure comes through as zero-size (hidden inputs behind a
// custom control, for example). Those steps get no highlight, pointer or zoom rather than a guessed one.
export const usableTarget = (t) => (t && t.width >= 4 && t.height >= 4 ? { x: t.x, y: t.y, width: t.width, height: t.height } : null);

// Which lines no longer match their take. A scene's audio is a take of its audioText: once the narration is
// edited the two differ and the line has to be voiced again; a line whose narration was deleted drops its take.
// `reference` is the lines that are staying, which is what the new takes have to sound like.
export function narrationEdits(spec) {
  const revoice = [], drop = [], reference = [];
  for (const s of spec.scenes) {
    const text = (s.narration || '').trim();
    if (!text) { if (s.audio) drop.push(s.id); continue; }
    if (s.audio && text === (s.audioText || '').trim()) reference.push({ id: s.id, text, audio: s.audio });
    else revoice.push({ id: s.id, text });
  }
  return { revoice, drop, reference };
}

// Point a scene at its new take (null = the line was removed). The scene keeps the breathing room it had
// around the old line: its length changes by exactly the difference between the two takes. It is never shorter than
// its take plus the usual tail (voice delay + take + TAKE_TAIL, as a build gives it): seen live, a shortened line
// re-voiced on a slide whose length had been set to 1.9 s left it at 1.9 s under a 4.3 s take.
const HOLD_NO_NARRATION = 1.9;
export const TAKE_TAIL = 1.9;   // renderer/assemble.py PAD_AFTER 1.1 + XF 0.8
export const minDurFor = (scene) => (scene.audio && scene.audioDur > 0 ? round((Number(scene.voiceDelay) > 0 ? Number(scene.voiceDelay) : 0) + scene.audioDur + TAKE_TAIL) : HOLD_NO_NARRATION);
export function applyTake(scene, take) {
  const was = scene.audio ? scene.audioDur || 0 : 0, now = take ? take.audioDur : 0;
  scene.dur = round(Math.max(HOLD_NO_NARRATION, scene.dur + now - was));
  scene.audio = take ? take.audio : null;
  scene.audioDur = round(now);
  scene.audioText = take ? (scene.narration || '').trim() : '';
  if (take) scene.dur = round(Math.max(scene.dur, minDurFor(scene)));
  return scene;
}

// A narration edit moves takes with their lines (POST /motion/:id/spec). The take belongs to the words, not the slide:
//  - a slide whose line was emptied drops its take at once (free; it used to keep a stale take until it was voiced
//    again, and the render refused "edited lines not voiced");
//  - a line moved to another slide (its exact words now on a slide that did not say them, and gone from the slide
//    that did) takes that slide's take along, so nothing is voiced twice and nothing stale is left behind.
// `prev` is the saved spec, `next` the edited one (changed in place). `explicitDur`: ids whose length the edit itself
// set; those keep it (never under their take). Returns { moved: [{ from, to }], dropped: [ids] }.
export function carryTakes(prev, next, { explicitDur = new Set() } = {}) {
  const said = (t) => String(t || '').trim();
  const before = new Map(prev.scenes.map((s) => [s.id, s]));
  const steps = next.scenes.filter((s) => s.type === 'step');
  const moved = [], dropped = [];
  const free = new Map();   // audioText -> the slide whose take is no longer spoken there (from the saved spec)
  for (const s of steps) {
    const was = before.get(s.id);
    if (was?.audio && said(was.audioText) && said(s.narration) !== said(was.audioText)) free.set(said(was.audioText), s.id);
  }
  const byId = new Map(steps.map((s) => [s.id, s]));
  const release = (s) => {
    const keep = explicitDur.has(s.id) ? s.dur : null;
    applyTake(s, null);
    if (keep !== null) s.dur = keep;
  };
  for (const s of steps) {
    const text = said(s.narration);
    if (!text || (s.audio && text === said(s.audioText))) continue;
    const fromId = free.get(text);
    if (!fromId || fromId === s.id) continue;
    const from = byId.get(fromId), was = before.get(fromId);
    if (!from || from.audio !== was.audio) continue;
    const take = { audio: was.audio, audioDur: was.audioDur };
    free.delete(text);
    release(from);
    const keep = explicitDur.has(s.id) ? s.dur : null, silent = !s.audio;
    applyTake(s, take);
    if (silent) s.dur = round(Math.max(minDurFor(s), keep ?? (before.get(s.id)?.dur || 0)));
    if (keep !== null) s.dur = round(Math.max(keep, minDurFor(s)));
    moved.push({ from: fromId, to: s.id });
  }
  for (const s of steps) {
    if (!said(s.narration) && s.audio) { release(s); dropped.push(s.id); }
  }
  return { moved, dropped };
}

// ---- captions that follow the narration ----
// What is spoken is what is shown. A line that fits the caption box (two lines) is shown whole, as the scene's own
// caption always was. Only a longer one is cut: into as many whole sentences as fit, and a single sentence that is
// still too long at a clause break near its middle. Each piece is then timed to when it is said.
// CUE_CHARS is what two caption lines hold. Measured in the player's caption box over every narration line of the
// 270 rendered walkthroughs: nothing up to 166 characters needs a third line.
const CUE_CHARS = 150;
const letters = (s) => (s.match(/[\p{L}\p{N}]/gu) || []).length;

function breakLong(s, max) {
  if (s.length <= max) return [s];
  const target = s.length / Math.ceil(s.length / max);
  let best = -1, bestScore = Infinity;
  for (let i = 1; i < s.length - 1 && i <= max; i++) {     // a piece never runs past what the caption box holds
    if (s[i] !== ' ') continue;
    // A clause break wins over a mid-phrase one when it is within about a third of the even split.
    const score = Math.abs(i - target) - (/[,;:)\u2014\u2013]/.test(s[i - 1]) ? target * 0.35 : 0);
    if (score < bestScore) { bestScore = score; best = i; }
  }
  return best < 0 ? [s] : [s.slice(0, best), ...breakLong(s.slice(best + 1), max)];
}

export function splitCaption(text, max = CUE_CHARS) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= max) return [clean];
  const sentences = []; let from = 0;
  for (const m of clean.matchAll(/[.!?]+["')\]]*\s+(?=["'(\[]?[A-Z0-9])/g)) { sentences.push(clean.slice(from, m.index + m[0].trimEnd().length)); from = m.index + m[0].length; }
  sentences.push(clean.slice(from));
  const out = [];
  for (const s of sentences) {
    const last = out[out.length - 1];
    if (last && last.whole && last.text.length + 1 + s.length <= max) { last.text += ` ${s}`; continue; }   // as many whole sentences as fit
    const parts = breakLong(s, max);
    for (const p of parts) out.push({ text: p, whole: parts.length === 1 });
  }
  return out.map((p) => p.text);
}

// How strongly the gap between two words suggests a pause in the voice.
const markStrength = (a, b) => (/[.!?]["')\]]*$/.test(a) ? 3 : /[:;\u2014\u2013]$/.test(a) ? 2 : /,$/.test(a) ? 1.5 : /\)$/.test(a) || /^\(/.test(b) ? 1 : 0);

// Best in-order pairing of the text's punctuation marks ({u: expected seconds of speech before it, w}) with the
// take's pauses ({s: seconds of speech before it, d: length}). Either side may go unmatched, at a cost.
function alignMarks(marks, pauses) {
  const N = marks.length, M = pauses.length;
  const best = Array.from({ length: N + 1 }, () => new Float64Array(M + 1));
  const how = Array.from({ length: N + 1 }, () => new Uint8Array(M + 1));
  for (let i = 0; i <= N; i++) for (let j = 0; j <= M; j++) {
    if (!i && !j) continue;
    let v = -Infinity, h = 0;
    if (i) { const c = best[i - 1][j] - 0.35 * marks[i - 1].w; if (c > v) { v = c; h = 1; } }
    if (j) { const c = best[i][j - 1] - 2 * Math.min(pauses[j - 1].d, 0.7); if (c > v) { v = c; h = 2; } }
    if (i && j) { const c = best[i - 1][j - 1] - Math.abs(marks[i - 1].u - pauses[j - 1].s) + 1.5 * Math.min(pauses[j - 1].d, 0.7) + 0.3 * marks[i - 1].w; if (c > v) { v = c; h = 3; } }
    best[i][j] = v; how[i][j] = h;
  }
  const pairs = new Map();
  for (let i = N, j = M; i || j;) { const h = how[i][j]; if (h === 3) { pairs.set(i - 1, j - 1); i--; j--; } else if (h === 1) i--; else j--; }
  return pairs;
}

// Caption cues for one take: [{ at: seconds into the take, text }]. `pauses` are the silences found in the take
// ([{start, end}]). Punctuation in the text is matched to those pauses, so a piece that starts after a pause
// appears as the voice starts it; a break with no pause is placed by the speaking rate between the matched ones.
// With no pauses at all the pieces are spread by their share of the letters.
export function captionCues(text, audioDur, pauses = [], max = CUE_CHARS) {
  const pieces = splitCaption(text, max);
  if (pieces.length < 2) return pieces.map((p) => ({ at: 0, text: p }));
  const P = pauses.filter((p) => p.end > p.start).sort((a, b) => a.start - b.start);
  let lead = 0, tail = audioDur;
  for (const p of P) { if (p.start <= lead + 0.03) lead = Math.max(lead, p.end); else break; }
  for (const p of [...P].reverse()) { if (p.end >= tail - 0.03) tail = Math.min(tail, p.start); else break; }
  const inner = P.filter((p) => p.start > lead + 0.03 && p.end < tail - 0.03);
  const speechAt = (t) => t - lead - inner.reduce((a, p) => a + Math.max(0, Math.min(t, p.end) - p.start), 0);   // seconds of actual speech before wall time t
  const wallAt = (u) => { let t = lead + u; for (const p of inner) { if (p.start < t) t += p.end - p.start; else break; } return t; };
  const words = pieces.join(' ').split(' ');
  const before = []; let c = 0;
  for (const w of words) { c += letters(w); before.push(c); }               // letters up to and including each word
  const C = c || 1, S = Math.max(speechAt(tail), 0.01);
  const marks = [];
  for (let k = 0; k < words.length - 1; k++) { const w = markStrength(words[k], words[k + 1]); if (w) marks.push({ gap: k, w, u: (S * before[k]) / C }); }
  const stops = inner.map((p) => ({ s: speechAt(p.start), d: p.end - p.start, p }));
  const pairs = alignMarks(marks, stops);
  const anchors = [{ c: 0, u: 0 }, ...[...pairs].map(([i, j]) => ({ c: before[marks[i].gap], u: stops[j].s })).sort((a, b) => a.c - b.c), { c: C, u: S }];
  const pauseAfter = new Map([...pairs].map(([i, j]) => [marks[i].gap, stops[j].p]));
  const cues = [{ at: 0, text: pieces[0] }];
  let gap = -1;
  for (let i = 0; i < pieces.length - 1; i++) {
    gap += pieces[i].split(' ').length;                                      // the gap after this piece's last word
    const p = pauseAfter.get(gap);
    let at;
    if (p) at = Math.max(p.start, p.end - 0.1);                               // just as the voice picks up again
    else {
      const k = anchors.findIndex((a) => a.c >= before[gap]), a = anchors[Math.max(k - 1, 0)], b = anchors[Math.max(k, 1)];
      at = wallAt(a.u + ((b.u - a.u) * (before[gap] - a.c)) / Math.max(b.c - a.c, 1));
    }
    cues.push({ at: round(Math.max(at, cues[i].at + 0.5)), text: pieces[i + 1] });
  }
  return cues;
}

export function buildSpec({ name, assembly, report = {}, script = null, outDir }) {
  const typed = new Map();
  for (const st of script?.steps || []) if (st.action === 'type' && typeof st.value === 'string') typed.set(st.index, st.value);
  // The badge above the title is the module, or the Academy's name when there is none, as on the Academy title
  // card ("Other" is the render bar's way of saying no module). An empty kicker in the spec hides the badge.
  const module = String(report.module || script?.module || '').trim();
  const scenes = [{ id: 'title', type: 'title', dur: 3.4, kicker: module && module.toLowerCase() !== 'other' ? module : 'Hadrius Academy', title: report.title || script?.title || name.replace(/-/g, ' ') }];
  for (const s of assembly.slides) {
    const target = usableTarget(s.target);
    const scene = {
      id: `s${String(s.slide).padStart(2, '0')}`,
      type: 'step',
      action: s.action,
      image: rel(path.resolve(ROOT, outDir, 'slides', s.file)),
      dur: round(s.sdur),
      target,
      caption: s.caption || '',
      narration: s.narration || '',
      audio: s.audio ? rel(s.audio) : null,
      audioDur: s.audio ? round(s.adur) : 0,
      audioText: s.audio ? (s.narration || '').trim() : '',
      route: s.route || '',
    };
    if (s.target && !target) scene.targetMissing = true;
    if (s.action === 'type' && target && typed.has(s.step)) scene.typed = typed.get(s.step);
    scenes.push(scene);
  }
  const build = path.join(outDir, '_build');
  const clip = (f) => rel(path.resolve(ROOT, build, f));
  return {
    version: 1,
    name,
    notes: 'Edit and re-render with: node tools/motion-render.mjs <this file>. Per scene: dur (seconds; later scenes reflow), caption, target {x,y,width,height} in screenshot pixels (null = no highlight), zoom (1 = whole page), captionTop, typed, voiceDelay, narration. An edited "narration" is voiced again on the next render in "voice" (ElevenLabs characters; the render stops if they run out) and the renderer then updates that scene\'s audio, audioText, audioDur and dur here. Captions follow the narration ("captions": "narration"); set "captions": "caption" to show each scene\'s caption text instead. Per scene "transition": "plain" or "soft" overrides the automatic choice (soft = a short defocus, used when the screen changes a lot).',
    fps: 30,
    width: 1920,
    height: 1080,
    crossfade: 0.6,
    camera: { maxZoom: 1.6, drift: 0.025, move: 1.1 },
    theme: { accent: '#4c3dab', glow: '#5b46d6', dim: 0.3 },
    // "narration": captions show what is spoken, cut into pieces timed to the voice. "caption": each scene's own caption text.
    captions: 'narration',
    // The voice the takes below were made with. An edited line is only ever voiced in this one.
    voice: script?.voice || null,
    voiceFilter: assembly.slides.find((s) => s.audio)?.audio_filter || '',
    music: 'assets/music_upbeat.wav',
    bumpers: { pre: [clip('logo_card.mp4')], post: [clip('support_card.mp4'), clip('logo_card.mp4')] },
    scenes,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const outDir = args.find((a) => !a.startsWith('--'));
  if (!outDir) { console.error('usage: node tools/motion-spec.mjs out/<name> [--force]'); process.exit(2); }
  const name = path.basename(path.resolve(outDir));
  const dest = path.join(ROOT, 'out', '_motion', name, 'spec.json');
  if (fs.existsSync(dest) && !args.includes('--force')) { console.error(`${rel(dest)} already exists (it may carry edits). Pass --force to rebuild it from the recording.`); process.exit(2); }
  const spec = buildSpecForVideo(name);
  if (!spec) { console.error(`no assembly.json in out/${name}: render the walkthrough once with ./render.sh first`); process.exit(2); }
  adoptAssets(spec, path.dirname(dest));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, JSON.stringify(spec, null, 1));
  const steps = spec.scenes.filter((s) => s.type === 'step');
  console.log(JSON.stringify({ spec: rel(dest), scenes: spec.scenes.length, withTarget: steps.filter((s) => s.target).length, targetMissing: steps.filter((s) => s.targetMissing).map((s) => s.id), typed: steps.filter((s) => s.typed).map((s) => s.id) }));
}
