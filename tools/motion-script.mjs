// Hadrius Studio Motion (M6): the regular script a published Motion video keeps in the shared library.
// The weekly drift check replays that script and compares each step's capture, so it stays a regular script: the same
// step fields, steps in slide order, and a drawn slide's step made inert (nothing to click, nothing to compare).
// Slides join script steps by motionSceneId (main plan 10.1 item 1), never by array position or filename alone.
import crypto from 'node:crypto';
import { stepKey } from './translation.mjs';

const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((kk) => [kk, x[kk]])) : x));
// Fields other writers patch onto a saved script afterwards (links, timestamps, the publish stamp). A change there is
// not "the script changed".
const VOLATILE = ['updatedAt', 'updated_by', 'driveVideoId', 'driveVideoUrl', 'pylonArticleId', 'pylonArticleUrl', 'translations', 'motionPublish'];
export const sharedFingerprint = (script) => (script ? crypto.createHash('sha256').update(canon(Object.fromEntries(Object.entries(script).filter(([k]) => !VOLATILE.includes(k))))).digest('hex') : null);

// What drift's detection reads from a script (weekly.mjs, capture.mjs, classify.mjs). Tests pin them.
export const DRIFT_SCRIPT_FIELDS = Object.freeze({ top: ['name', 'title', 'recording', 'environment', 'steps'], step: ['index', 'action', 'url', 'route', 'value', 'key', 'media', 'dpr', 'target', 'narration'] });
export const DRAWN_LABEL = 'Drawn, not captured';

const slidesOf = (spec) => (spec?.scenes || []).filter((s) => s.type === 'step');
const stepsFor = (script, scene) => (script?.steps || []).filter((st) => st.motionSceneId === scene.id);
const routeOf = (u) => { try { const x = new URL(u); return x.pathname + x.search; } catch { return null; } };

/** Drawn slides, for the label the publish sheet shows. They never gate a publish (owner decision, 10.1 item 9). */
export const drawnSlides = (spec) => slidesOf(spec).map((s, i) => ({ s, i })).filter(({ s }) => s.source === 'drawn')
  .map(({ s, i }) => ({ slide: i + 1, sceneId: s.id, label: DRAWN_LABEL, reason: s.drawn?.reason || null }));

// Why this spec and script cannot be published together, in sentences the panel shows as they are. Empty = fine.
export function scriptProblems(spec, script) {
  const steps = script?.steps, out = [], used = new Set();
  if (!Array.isArray(steps)) return ['This video has no script, so drift could not check it later.'];
  if (!script.environment?.startUrl) out.push('The script has no start page, so the weekly check could not open it.');
  let last = -1;
  slidesOf(spec).forEach((s, i) => {
    const found = stepsFor(script, s);
    if (s.source === 'drawn') { if (found.length === 1) used.add(found[0]); else if (found.length > 1) out.push(`Slide ${i + 1} is tied to more than one step of the script.`); return; }
    if (found.length !== 1) { out.push(`Slide ${i + 1} is not tied to exactly one step of the script.`); return; }
    const st = found[0], at = steps.indexOf(st);
    if (st.capture === false || !st.media?.pre) out.push(`Slide ${i + 1} is a captured slide, but its step has no capture.`);
    else if (stepKey(st) !== String(st.media.pre).split('/').pop() || s.stepId !== stepKey(st)) out.push(`Slide ${i + 1}'s screenshot does not match its step in the script.`);
    if (typeof st.motionCapture !== 'string' || !/^assets\/captures\/[\w.-]+\.png$/.test(st.motionCapture)) out.push(`Slide ${i + 1} has no original screenshot in this project.`);
    if (at <= last) out.push(`Slide ${i + 1} comes before an earlier slide in the script.`);
    last = Math.max(last, at); used.add(st);
  });
  steps.forEach((st, i) => { if (!used.has(st) && st.capture !== false && st.media?.pre) out.push(`Step ${i + 1} of the script has a capture, but no slide uses it.`); });
  if (slidesOf(spec).some((s) => s.source !== 'drawn') && !script.recording?.id) out.push('The script does not say which recording its captures belong to.');
  return out;
}

/** -> { ok: true, script } | { ok: false, problems }. Strips project-only fields (motionCapture, motionSource). */
export function libraryScriptFor(spec, script) {
  const problems = scriptProblems(spec, script);
  if (problems.length) return { ok: false, problems };
  const slides = slidesOf(spec), stepOf = new Map(slides.map((s) => [s, stepsFor(script, s)[0] || null]));
  const slideOf = new Map([...stepOf].filter(([, st]) => st).map(([s, st]) => [st, s]));
  // A drawn slide with no step of its own goes right after the step of the slide before it.
  const loose = new Map(); let prev = null;
  for (const s of slides) { if (stepOf.get(s)) prev = stepOf.get(s); else loose.set(prev, [...(loose.get(prev) || []), s]); }
  let page = { url: script.environment.startUrl, route: routeOf(script.environment.startUrl) };
  const text = (s) => ({ narration: s.narration || '', caption: s.caption || '' });
  // No capture exists: the replay only looks at the page it is already on.
  const inert = (s) => ({ index: 0, action: 'view', url: page.url, route: page.route, capture: false, drawn: true, drawnReason: s.drawn?.reason || '', motionSceneId: s.id, ...text(s) });
  const steps = [], addLoose = (key) => { for (const s of loose.get(key) || []) steps.push(inert(s)); };
  addLoose(null);
  for (const st of script.steps) {
    const { motionCapture: _capture, motionSource: _source, ...sharedStep } = st;
    const s = slideOf.get(st);
    steps.push(!s ? { ...sharedStep } : s.source === 'drawn' ? inert(s) : { ...sharedStep, ...text(s) });
    if (st.url && s?.source !== 'drawn') page = { url: st.url, route: st.route ?? routeOf(st.url) };
    addLoose(st);
  }
  steps.forEach((st, i) => { st.index = i; });
  const title = spec.scenes.find((s) => s.type === 'title')?.title || script.title || spec.name;
  return { ok: true, script: { ...script, name: spec.name, title, ...(spec.module ? { module: spec.module } : {}), ...(spec.voice ? { voice: spec.voice } : {}),
    captionsFromNarration: (spec.captions || 'narration') === 'narration', engine: 'motion', steps } };
}

// A classic render writes out/<name>/ and replaces the Drive file: for a Motion video that would strand its baseline.
export const classicRenderRefusal = (saved) => (saved?.engine === 'motion'
  ? `"${saved.title || saved.name}" is a Motion video, so the classic render was not started. Open it in the Studio Editor to change it.` : null);
