// Hadrius Studio Motion: a draft that REPLACES an existing classic lesson ("Replace lesson <title>").
//
// A re-shot lesson is a new Motion draft. Without a link, Save refuses the lesson's name (scripts/<name>.script.json and
// out/<name> exist) and Publish would create a new Drive file and a new Pylon article under the new title. With a link:
//   - the draft takes the lesson's NAME (the key of its shared-library script, its scripts/ mirror, the Library row, the
//     Drive/Pylon lookup and drift), so after the first publish there is ONE lesson, the Motion version;
//   - <project>/replaces.json records which lesson it replaces and the Drive/Pylon ids read from the lesson's script
//     when the link was made (the owner confirmed THAT lesson; publish refuses if the lesson moved since);
//   - Save accepts the lesson's name only for a linked draft, and only while no Motion project of that name exists here;
//   - Publish replaces the lesson's Drive video in place (same file id/link) and swaps the video inside its EXISTING Pylon
//     article (title, text and live/draft state kept), never creating either, behind an explicit confirmation.
// The link is an edit of the draft (a revision with Undo); a link whose name no longer matches the draft is ignored.
// Nothing here talks to a service: the lesson's script is read through an injected getter.
import fs from 'node:fs';
import path from 'node:path';
import { sharedFingerprint } from './motion-script.mjs';

export const REPLACES_FILE = 'replaces.json';
const NAME = /^[A-Za-z0-9][\w.-]*$/;
const DRIVE_ID = /^[A-Za-z0-9_-]{1,200}$/;
const ARTICLE_ID = /^[A-Za-z0-9_-]{1,200}$/;

export const isLessonName = (name) => typeof name === 'string' && NAME.test(name) && !name.includes('..') && !/^d[0-9a-f]{12}$/.test(name) && !/__es$/.test(name);
const driveUrlFor = (id, url) => (typeof url === 'string' && url.includes(`/d/${id}`) ? url : `https://drive.google.com/file/d/${id}/view`);

/** The lesson a draft may replace, from its shared (or local) script. Never guesses an id that is not in the script. */
export function lessonFromScript(name, script) {
  if (!isLessonName(name)) return { ok: false, code: 'bad_name', message: 'That is not a lesson name Studio can use.' };
  if (!script || typeof script !== 'object' || !Array.isArray(script.steps)) return { ok: false, code: 'lesson_not_found', message: `There is no lesson named ${name} in the shared library or on this Mac.` };
  const title = String(script.title || '').trim() || name.replace(/-/g, ' ');
  if (script.engine === 'motion') return { ok: false, code: 'lesson_is_motion', message: `"${title}" is already a Motion video. Open it in the Editor and change it there instead.` };
  const driveVideoId = typeof script.driveVideoId === 'string' && DRIVE_ID.test(script.driveVideoId) ? script.driveVideoId : null;
  if (!driveVideoId) return { ok: false, code: 'lesson_no_drive_video', message: `"${title}" has no Google Drive video in its script, so Studio cannot replace it in place. Nothing was linked.` };
  const pylonArticleId = typeof script.pylonArticleId === 'string' && ARTICLE_ID.test(script.pylonArticleId) ? script.pylonArticleId : null;
  return { ok: true, lesson: {
    name, title, module: String(script.module || ''), driveVideoId, driveVideoUrl: driveUrlFor(driveVideoId, script.driveVideoUrl),
    pylonArticleId, pylonArticleUrl: pylonArticleId && typeof script.pylonArticleUrl === 'string' ? script.pylonArticleUrl : null,
    sharedFingerprint: sharedFingerprint(script), voice: script.voice || null } };
}

export async function resolveLesson(name, { getScript }) {
  if (!isLessonName(name)) return lessonFromScript(name, null);
  let script;
  try { script = await getScript(name); } catch (e) { return { ok: false, code: 'lesson_unreadable', message: `The lesson's script could not be read (${String(e?.message || e).slice(0, 160)}). Nothing was linked; try again in a moment.` }; }
  return lessonFromScript(name, script);
}

export const replacesRecord = (lesson, { at, by = null } = {}) => ({ schema: 1, ...lesson, engine: 'classic', linkedAt: at, ...(by ? { linkedBy: by } : {}) });
/** What a receipt / baseline carries about the link (ids only). */
export const replacesSummary = (r) => (r ? { name: r.name, title: r.title, driveVideoId: r.driveVideoId, pylonArticleId: r.pylonArticleId || null } : null);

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

// ---- the suggestion: a draft titled like an existing lesson ----
const words = (s) => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').replace(/^\s*how to\s+/, '').trim();
/**
 * The lesson a draft most likely replaces: one whose name is the draft's would-be name, else one whose title reads the
 * same (case, punctuation and a leading "How to" ignored). Only a single, non-Motion match is suggested; the owner
 * still confirms it.
 */
export function suggestLesson({ title, name }, lessons) {
  const list = (lessons || []).filter((l) => l && isLessonName(l.name) && l.engine !== 'motion');
  const byName = list.filter((l) => name && l.name.toLowerCase() === String(name).toLowerCase());
  if (byName.length === 1) return { name: byName[0].name, title: byName[0].title || byName[0].name.replace(/-/g, ' '), why: 'same name' };
  const t = words(title);
  if (!t) return null;
  const byTitle = list.filter((l) => words(l.title || l.name.replace(/-/g, ' ')) === t);
  return byTitle.length === 1 ? { name: byTitle[0].name, title: byTitle[0].title || byTitle[0].name.replace(/-/g, ' '), why: 'same title' } : null;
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
    try { const s = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); out.push({ name, title: String(s?.title || ''), engine: s?.engine === 'motion' ? 'motion' : 'classic' }); }
    catch { /* unreadable: not suggested */ }
  }
  return out;
}
