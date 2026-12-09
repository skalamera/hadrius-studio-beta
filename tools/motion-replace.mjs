// Hadrius Studio Motion: a draft that REPLACES an existing classic lesson ("Replace lesson <title>").
//
// A re-shot lesson is a new Motion draft. Without a link, Save refuses the lesson's name (scripts/<name>.script.json and
// out/<name> exist) and Publish would create a new Drive file and a new Pylon article under the new title. With a link:
//   - the draft takes the lesson's NAME (the key of its shared-library script, its scripts/ mirror, the Library row, the
//     Drive/Pylon lookup and drift), so after the first publish there is ONE lesson, the Motion version;
//   - <project>/replaces.json records which lesson it replaces and the Drive/Pylon ids read from the lesson's script
//     when the link was made (the owner confirmed THAT lesson; publish refuses if the lesson moved since);
//   - Save accepts the lesson's name only for a linked draft, and only while no Motion project of that name exists here,
//     except an older CONVERSION of the classic render never published as Motion (localMotionCopy), which Save moves
//     aside to out/_motion/_superseded/ (recorded in the save receipt; POST /motion/<name>/superseded/restore undoes it);
//   - Publish replaces the lesson's Drive video in place (same file id/link) and swaps the video inside its EXISTING Pylon
//     article (title, text and live/draft state kept), never creating either, behind an explicit confirmation.
// The link is an edit of the draft (a revision with Undo); a link whose name no longer matches the draft is ignored.
// Re-shoot over its OWN published Motion lesson: a lesson whose shared script is already `engine: 'motion'` may be linked
// too, but only when its published Motion project is on this Mac (ownMotionLesson): the link then records the lesson's
// CURRENT ids from the shared script (Drive file, Pylon article, which may have been repointed since that publish) plus
// what the published version was (publishId, Drive md5, shared bundle). Save moves the published project aside to
// out/_motion/_superseded/ (never deleted; Undo puts it back until the re-shoot is published) and Publish replaces the
// video in place in the same Drive file and the same Pylon article. Refused while a teammate has unpublished edits on it,
// a publish of it is unfinished, or (bridge-side checks) its Drive file / Pylon article is gone or Drive changed since.
// Nothing here talks to a service: the lesson's script is read through an injected getter.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { sharedFingerprint } from './motion-script.mjs';
import { listInterruptedMotionPublishes } from './motion-journal.mjs';

export const REPLACES_FILE = 'replaces.json';
const NAME = /^[A-Za-z0-9][\w.-]*$/;
const DRIVE_ID = /^[A-Za-z0-9_-]{1,200}$/;
const ARTICLE_ID = /^[A-Za-z0-9_-]{1,200}$/;

export const isLessonName = (name) => typeof name === 'string' && NAME.test(name) && !name.includes('..') && !/^d[0-9a-f]{12}$/.test(name) && !/__es$/.test(name);
const driveUrlFor = (id, url) => (typeof url === 'string' && url.includes(`/d/${id}`) ? url : `https://drive.google.com/file/d/${id}/view`);
/**
 * Where a lesson's published video and article live, read from its script with the same rules as a link (Drive URL from
 * a valid driveVideoId; the Pylon URL only when the script names both the article id and its https URL). Only the keys
 * it can prove are present, so the Studio card shows a plain title when one is missing.
 */
export function lessonLinks(script) {
  const out = {};
  if (!script || typeof script !== 'object') return out;
  if (typeof script.driveVideoId === 'string' && DRIVE_ID.test(script.driveVideoId)) out.driveVideoUrl = driveUrlFor(script.driveVideoId, script.driveVideoUrl);
  if (typeof script.pylonArticleId === 'string' && ARTICLE_ID.test(script.pylonArticleId) && typeof script.pylonArticleUrl === 'string' && /^https:\/\//.test(script.pylonArticleUrl)) out.pylonArticleUrl = script.pylonArticleUrl;
  return out;
}

/**
 * The lesson a draft may replace, from its shared (or local) script. Never guesses an id that is not in the script.
 * A Motion lesson qualifies only with `motion` = ownMotionLesson(...) for it (its published project on this Mac).
 */
export function lessonFromScript(name, script, { motion = null } = {}) {
  if (!isLessonName(name)) return { ok: false, code: 'bad_name', message: 'That is not a lesson name Studio can use.' };
  if (!script || typeof script !== 'object' || !Array.isArray(script.steps)) return { ok: false, code: 'lesson_not_found', message: `There is no lesson named ${name} in the shared library or on this Mac.` };
  const title = String(script.title || '').trim() || name.replace(/-/g, ' ');
  if (script.engine === 'motion') {
    if (!motion) return { ok: false, code: 'lesson_is_motion', message: `"${title}" is already a Motion video. Open it in the Editor and change it there instead.` };
    if (!motion.ok) return { ok: false, code: motion.code, message: motion.message.replace(/<title>/g, title) };
  }
  const driveVideoId = typeof script.driveVideoId === 'string' && DRIVE_ID.test(script.driveVideoId) ? script.driveVideoId : null;
  if (!driveVideoId) return { ok: false, code: 'lesson_no_drive_video', message: `"${title}" has no Google Drive video in its script, so Studio cannot replace it in place. Nothing was linked.` };
  const pylonArticleId = typeof script.pylonArticleId === 'string' && ARTICLE_ID.test(script.pylonArticleId) ? script.pylonArticleId : null;
  const own = script.engine === 'motion';
  if (own && motion.motion.driveFileId && motion.motion.driveFileId !== driveVideoId)
    return { ok: false, code: 'lesson_moved', message: `The lesson "${title}" now points at a different Google Drive video than the Motion version on this Mac last published, so it cannot be re-shot in place from here. Nothing was linked.` };
  return { ok: true, lesson: {
    name, title, module: String(script.module || ''), driveVideoId, driveVideoUrl: driveUrlFor(driveVideoId, script.driveVideoUrl),
    pylonArticleId, pylonArticleUrl: pylonArticleId && typeof script.pylonArticleUrl === 'string' ? script.pylonArticleUrl : null,
    sharedFingerprint: sharedFingerprint(script), voice: script.voice || null, ...(own ? { engine: 'motion', motion: motion.motion } : {}) } };
}

/** ownMotion(script) -> ownMotionLesson(...) for a Motion lesson (only asked when the script says engine 'motion'). */
export async function resolveLesson(name, { getScript, ownMotion = null }) {
  if (!isLessonName(name)) return lessonFromScript(name, null);
  let script;
  try { script = await getScript(name); } catch (e) { return { ok: false, code: 'lesson_unreadable', message: `The lesson's script could not be read (${String(e?.message || e).slice(0, 160)}). Nothing was linked; try again in a moment.` }; }
  const motion = script?.engine === 'motion' && typeof ownMotion === 'function' ? ownMotion(script) : null;
  return lessonFromScript(name, script, { motion });
}

export const replacesRecord = (lesson, { at, by = null } = {}) => ({ schema: 1, ...lesson, engine: lesson.engine === 'motion' ? 'motion' : 'classic', linkedAt: at, ...(by ? { linkedBy: by } : {}) });
/** What a receipt / baseline carries about the link (ids only). */
export const replacesSummary = (r) => (r ? { name: r.name, title: r.title, driveVideoId: r.driveVideoId, pylonArticleId: r.pylonArticleId || null, ...(r.engine === 'motion' ? { engine: 'motion', publishId: r.motion?.publishId || null } : {}) } : null);
/** The card sentence for a re-shoot of the lesson's own published Motion video. */
export const reshootSentence = (title) => `This re-shoot replaces the current Motion video of "${title}" (the current version is kept aside and can be restored).`;

/** The link of a project folder, or null. With `name`, only a link to that name counts (the draft's current name). */
export function readReplaces(dir, name = undefined) {
  let r;
  try { r = JSON.parse(fs.readFileSync(path.join(dir, REPLACES_FILE), 'utf8')); } catch { return null; }
  if (!r || r.schema !== 1 || !isLessonName(r.name) || !DRIVE_ID.test(String(r.driveVideoId || '')) || (r.pylonArticleId != null && !ARTICLE_ID.test(String(r.pylonArticleId)))) return null;
  if (name !== undefined && r.name !== name) return null;
  return r;
}
export function writeReplaces(dir, record, put) { put(path.join(dir, REPLACES_FILE), record); }
export function removeReplaces(dir) { fs.rmSync(path.join(dir, REPLACES_FILE), { force: true }); }

// ---- an older converted copy of the lesson on this Mac (out/_motion/<name>, never published as Motion) ----
// /motion/open's conversion (or upgrade) of the classic render leaves a Motion project under the lesson's name that still
// shows the OLD screenshots. A linked re-shoot may take that name over: on Save the old copy is moved aside to
// out/_motion/_superseded/<name>-<time>/ (never deleted; the save receipt names it and it can be put back). Only a copy
// this Mac made from the classic render qualifies: anything published as Motion, shared with or downloaded from the team,
// or edited by someone else keeps the old refusal.
export const SUPERSEDED_DIR = '_superseded';
export const SUPERSEDED_FILE = 'superseded.json';
const CONVERTED = new Set(['converted', 'upgraded']);
const sha256Hex = (text) => crypto.createHash('sha256').update(text).digest('hex');
const readJsonOr = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
/**
 * What is at out/_motion/<name> on this Mac: null (nothing), or { replaceable: true, how, at, by } for an unpublished
 * conversion of the classic render, or { replaceable: false, why } for a real Motion project. Reads only.
 */
export function localMotionCopy(root, name, { whoami = null } = {}) {
  if (!isLessonName(name)) return null;
  const dir = path.join(root, 'out', '_motion', name);
  let st;
  try { st = fs.lstatSync(dir); } catch { return null; }
  if (!st.isDirectory() || st.isSymbolicLink()) return { replaceable: false, why: 'it is not a project folder Studio made' };
  for (const f of ['baseline.json', 'bundle.json', 'drive-live.json', 'publish']) {
    if (fs.existsSync(path.join(dir, f))) return { replaceable: false, why: 'it was published or shared as a Motion video' };
  }
  const opened = readJsonOr(path.join(dir, 'open.json'));
  if (!opened || !CONVERTED.has(opened.how) || opened.from) return { replaceable: false, why: 'it was not converted from the classic video on this Mac' };
  if (!fs.existsSync(path.join(dir, 'spec.json'))) return { replaceable: false, why: 'it is not a complete project' };
  const me = typeof whoami === 'function' ? whoami() : whoami;
  const ops = readJsonOr(path.join(dir, 'review.json'))?.operations;
  const others = [...new Set(Object.values(ops && typeof ops === 'object' ? ops : {}).map((o) => o?.by).filter((b) => typeof b === 'string' && b && b !== 'unknown'))]
    .filter((b) => !me || me === 'unknown' || b !== me);
  if (others.length) return { replaceable: false, why: `it has edits by ${others.join(', ')}` };
  return { replaceable: true, how: opened.how, at: typeof opened.at === 'string' ? opened.at : null, by: typeof opened.by === 'string' ? opened.by : null };
}
// ---- the lesson's own PUBLISHED Motion project on this Mac (re-shoot over its own Motion lesson) ----
const LIVE_STATES = new Set(['live']);
/**
 * null when out/_motion/<name> is not a live published Motion project here; else { ok: true, motion: {...} } (what the
 * published version was, recorded in the link) or { ok: false, code, message } (message may hold <title>). Reads only.
 * Refuses: an unfinished publish of it, or edits by someone else after its last publish (a teammate's unpublished work).
 * This Mac's own unpublished edits do not block it: they go aside with the project and come back with Undo.
 */
export function ownMotionLesson(root, name, { whoami = null } = {}) {
  if (!isLessonName(name)) return null;
  const dir = path.join(root, 'out', '_motion', name);
  let st;
  try { st = fs.lstatSync(dir); } catch { return null; }
  if (!st.isDirectory() || st.isSymbolicLink() || !fs.existsSync(path.join(dir, 'spec.json'))) return null;
  const b = readJsonOr(path.join(dir, 'baseline.json'));
  if (!b || b.schema !== 1 || b.engine !== 'motion' || !LIVE_STATES.has(b.status) || typeof b.publishId !== 'string' || !b.publishId) return null;
  let interrupted = [];
  try { interrupted = listInterruptedMotionPublishes(root, name); } catch { interrupted = [{ status: 'unreadable' }]; }
  if (interrupted.length) return { ok: false, code: 'recovery_required', message: `An earlier publish of the Motion video "<title>" did not finish (${interrupted.map((i) => i.status).join(', ')}). Open it in the Editor and undo that first. Nothing was linked.` };
  const me = typeof whoami === 'function' ? whoami() : whoami;
  const since = Date.parse(b.publishedAt || '') || 0;
  const ops = readJsonOr(path.join(dir, 'review.json'))?.operations;
  const others = [...new Set(Object.values(ops && typeof ops === 'object' ? ops : {})
    .filter((o) => o && typeof o.by === 'string' && o.by && o.by !== 'unknown' && (!me || me === 'unknown' || o.by !== me) && (Date.parse(o.at || '') || 0) > since + 5000)
    .map((o) => o.by))];
  if (others.length) return { ok: false, code: 'unpublished_edits', message: `${others.join(', ')} changed the Motion video "<title>" after it was last published, and those edits are not published yet. Publish or discard them first, so nobody's work is replaced. Nothing was linked.` };
  const bundle = readJsonOr(path.join(dir, 'bundle.json'));
  let specText = '';
  try { specText = fs.readFileSync(path.join(dir, 'spec.json'), 'utf8'); } catch { /* unreadable: treated as edited */ }
  const localEdits = !!b.spec?.sha256 && sha256Hex(specText) !== b.spec.sha256;
  return { ok: true, motion: { publishId: b.publishId, publishedAt: b.publishedAt || null, publishedBy: b.publishedBy || null,
    driveFileId: b.drive?.fileId || null, driveMd5: b.drive?.md5 || null, articleId: b.pylon?.articleId || null,
    bundleSha256: typeof bundle?.contentSha256 === 'string' ? bundle.contentSha256 : null, specVersion: b.spec?.version || null, localEdits } };
}

/** A fresh, unused folder under out/_motion/_superseded/ for <name> (repo-relative and absolute). */
export function supersededPath(root, name, at, suffix = '') {
  const stamp = String(at || new Date().toISOString()).replace(/\D/g, '').slice(0, 14) || 'now';
  const base = path.join(root, 'out', '_motion', SUPERSEDED_DIR);
  let n = 0, abs;
  do { abs = path.join(base, `${name}-${stamp}${suffix}${n ? `-${n}` : ''}`); n++; } while (fs.existsSync(abs));
  return { abs, rel: path.relative(root, abs).split(path.sep).join('/') };
}
/** A recorded superseded folder, checked: inside out/_motion/_superseded/, a real folder, a project of `name`. */
export function supersededFolder(root, rel, name) {
  if (typeof rel !== 'string' || !rel) return null;
  const base = path.join(root, 'out', '_motion', SUPERSEDED_DIR), abs = path.resolve(root, rel);
  if (path.dirname(abs) !== base) return null;
  try { const st = fs.lstatSync(abs); if (!st.isDirectory() || st.isSymbolicLink()) return null; } catch { return null; }
  const rec = readJsonOr(path.join(abs, SUPERSEDED_FILE));
  return rec?.name === name && fs.existsSync(path.join(abs, 'spec.json')) ? { abs, rel, record: rec } : null;
}

// ---- the suggestion: a draft titled like an existing lesson ----
const words = (s) => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').replace(/^\s*how to\s+/, '').trim();
/**
 * The lesson a draft most likely replaces: one whose name is the draft's would-be name, else one whose title reads the
 * same (case, punctuation and a leading "How to" ignored). Only a single, non-Motion match is suggested; the owner
 * still confirms it.
 */
export function suggestLesson({ title, name }, lessons, { motionOk = null } = {}) {
  // A Motion lesson is suggested only when motionOk(name) says its own published project here can be re-shot over.
  const list = (lessons || []).filter((l) => l && isLessonName(l.name) && (l.engine !== 'motion' || (typeof motionOk === 'function' && motionOk(l.name))));
  const url = (u) => typeof u === 'string' && /^https:\/\//.test(u);
  const out = (l, why) => ({ name: l.name, title: l.title || l.name.replace(/-/g, ' '), why, ...(l.engine === 'motion' ? { engine: 'motion' } : {}),
    ...(url(l.driveVideoUrl) ? { driveVideoUrl: l.driveVideoUrl } : {}), ...(url(l.pylonArticleUrl) ? { pylonArticleUrl: l.pylonArticleUrl } : {}) });
  const byName = list.filter((l) => name && l.name.toLowerCase() === String(name).toLowerCase());
  if (byName.length === 1) return out(byName[0], 'same name');
  const t = words(title);
  if (!t) return null;
  const byTitle = list.filter((l) => words(l.title || l.name.replace(/-/g, ' ')) === t);
  return byTitle.length === 1 ? out(byTitle[0], 'same title') : null;
}

/** Local classic lessons (scripts/*.script.json), name + title only, for the suggestion. Reads only. */
export function localLessons(root) {
  const dir = path.join(root, 'scripts');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.script.json')); } catch { return []; }
  const out = [];
  for (const f of files) {
    const name = f.slice(0, -'.script.json'.length);
    if (!isLessonName(name)) continue;
    try { const s = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); out.push({ name, title: String(s?.title || ''), engine: s?.engine === 'motion' ? 'motion' : 'classic', ...lessonLinks(s) }); }
    catch { /* unreadable: not suggested */ }
  }
  return out;
}
