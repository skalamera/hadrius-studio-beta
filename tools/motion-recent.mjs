// Hadrius Studio Library: "Recently recorded" and the Created / Updated columns (behind KBS_STUDIO_V2=1).
//
//   GET /motion/recent?limit=5   the videos recorded or edited most recently on this Mac, newest activity first (limit
//                                1..20, default 5); each with lastActivity 'recorded'|'edited'|'published' and
//                                lastActivityAt ('published': the last change IS a Motion publish, in place or new)
//   GET /motion/times            created / updated / recorded times of every saved Motion project and local classic script
//
// Read only and fast: directory listings, stat() and small JSON files (script.json, render.json, baseline.json; spec.json
// only when script.json has no title). No ffprobe, no network, nothing is ever written. Unreadable entries are skipped.
//
// Where each time comes from (ISO strings; null when there is no evidence, never guessed):
//   recordedAt  draft / saved Motion: script.json recording.recordedAt, else the birth time of out/_recordings/<recording.id>,
//               else script.json createdAt, else the project folder's birth time.
//               classic: scripts/<name>.script.json recording.recordedAt, and only when the recording folder
//               out/_recordings/<recording.id> is on this Mac and was created during that recording (birth time between
//               6 hours before and 10 minutes after recordedAt). A folder downloaded later from Drive, or a teammate's
//               script mirrored into scripts/, has no such folder, so it is not "recorded on this Mac".
//   createdAt   Motion: the earliest of script.json createdAt and recording.recordedAt, else the project folder's birth time.
//               classic: the earliest of the script's createdAt and recording.recordedAt.
//   updatedAt   Motion: the latest of spec.json / script.json / review.json modification times (every review change,
//               save and Undo rewrites them), render.json renderedAt and baseline.json publishedAt.
//               classic: the script's updatedAt (its last save), else createdAt.
// Who (null when no file names anyone, never guessed): recordedBy = script recording.by, else this Mac's user (whoami, the
// publisher's name) only when the recording folder proves it was recorded here (recordedByThisMac: true). updatedBy =
// the review receipt `by` / baseline publishedBy / open.json by whose time is the last change. createdBy = recordedBy
// when the video was created by that recording.
import fs from 'node:fs';
import path from 'node:path';

export const DRAFT_ID = /^d[0-9a-f]{12}$/;
const NAME = /^[\w.-]+$/;
// out/_motion internals (and anything starting with _ or .) are never videos
const INTERNAL = /^(?:[._]|_?(?:chats|spend|repeat-.*|revoice-test|operations|incoming|receipts|replaced|drafts)$)/i;
const RECORDED_BEFORE_MS = 6 * 3600e3, RECORDED_AFTER_MS = 10 * 60e3;

const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); return true; };
const readJson = (p) => { try { const v = JSON.parse(fs.readFileSync(p, 'utf8')); return v && typeof v === 'object' ? v : null; } catch { return null; } };
const statOf = (p) => { try { return fs.statSync(p); } catch { return null; } };
const listDir = (p) => { try { return fs.readdirSync(p); } catch { return []; } };
const ms = (v) => { if (typeof v !== 'string' || !v) return null; const t = Date.parse(v); return Number.isFinite(t) && t > 0 ? t : null; };
const iso = (t) => (Number.isFinite(t) && t > 0 ? new Date(t).toISOString() : null);
const born = (st) => (st ? (st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs) : null);
const min = (...v) => { const x = v.filter((n) => Number.isFinite(n)); return x.length ? Math.min(...x) : null; };
const max = (...v) => { const x = v.filter((n) => Number.isFinite(n)); return x.length ? Math.max(...x) : null; };
const AUTHOR_MATCH_MS = 5e3;
// The recording folder out/_recordings/<id> was made on this Mac during the recording (not downloaded later).
const recordedOnThisMac = (st, recAt) => { const b = st?.isDirectory() ? born(st) : null; return b != null && recAt != null && b >= recAt - RECORDED_BEFORE_MS && b <= recAt + RECORDED_AFTER_MS; };
const titleOf = (spec) => (Array.isArray(spec?.scenes) ? spec.scenes.find((s) => s?.type === 'title')?.title : '') || '';

// One Motion project folder (a saved video or a draft). Null when it is not a readable project.
export function motionEntry(root, dir, id, kind, { whoami = null } = {}) {
  const folder = statOf(dir);
  if (!folder?.isDirectory()) return null;
  const specSt = statOf(path.join(dir, 'spec.json'));
  if (!specSt) return null;                                        // a build still staging, or not a project at all
  const script = readJson(path.join(dir, 'script.json')) || {};
  let title = String(script.title || '').trim(), module = String(script.module || '').trim();
  if (!title || !module) {
    const spec = readJson(path.join(dir, 'spec.json'));
    if (!spec) return null;
    title ||= String(titleOf(spec)).trim();
    module ||= String(spec.module || '').trim();
  }
  const rec = script.recording && typeof script.recording === 'object' ? script.recording : {};
  const recAt = ms(rec.recordedAt), created = ms(script.createdAt);
  const recDir = typeof rec.id === 'string' && NAME.test(rec.id) ? statOf(path.join(root, 'out', '_recordings', rec.id)) : null;
  const recordedAt = recAt ?? (recDir?.isDirectory() ? born(recDir) : null) ?? created ?? born(folder);
  const render = readJson(path.join(dir, 'render.json')), baseline = readJson(path.join(dir, 'baseline.json'));
  const live = !!baseline && baseline.status === 'live';
  const review = readJson(path.join(dir, 'review.json')), opened = readJson(path.join(dir, 'open.json'));
  const updatedAt = max(specSt.mtimeMs, statOf(path.join(dir, 'script.json'))?.mtimeMs, statOf(path.join(dir, 'review.json'))?.mtimeMs,
    ms(render?.renderedAt), ms(baseline?.publishedAt));
  // Who: only names a file records. Review receipts (`by`, written from now on), the publish baseline (publishedBy) and
  // open.json (by: converted / upgraded / downloaded here). The edit is credited to one of them only when it IS the last
  // change (within AUTHOR_MATCH_MS of updatedAt); a render records no name, so a render-last video has no editor.
  const authored = [
    ...Object.values(review?.operations && typeof review.operations === 'object' ? review.operations : {}).map((o) => [ms(o?.at), o?.by]),
    [ms(baseline?.publishedAt), baseline?.publishedBy], [ms(opened?.at), opened?.by],
  ].filter(([t, by]) => t != null && typeof by === 'string' && by.trim() && by !== 'unknown');
  const last = authored.sort((a, b) => b[0] - a[0])[0];
  const updatedBy = last && updatedAt != null && updatedAt - last[0] <= AUTHOR_MATCH_MS ? last[1] : null;
  // The last change was the publish: a live baseline whose publish started at the last change (publishedAt), or that
  // finished after every edit, save and render (baseline.json is written when the publish finishes; a publish writes
  // nothing else in the project that counts as an edit).
  const pubAt = live ? ms(baseline.publishedAt) : null;
  const edits = max(specSt.mtimeMs, statOf(path.join(dir, 'script.json'))?.mtimeMs, statOf(path.join(dir, 'review.json'))?.mtimeMs, ms(render?.renderedAt));
  const pubDone = pubAt != null ? max(pubAt, statOf(path.join(dir, 'baseline.json'))?.mtimeMs) : null;
  const publishedLast = pubAt != null && (edits == null || edits <= pubDone + AUTHOR_MATCH_MS);
  // Recorded by: script.json recording.by when a recorder wrote it; otherwise this Mac's user, only when the recording
  // folder on this Mac was made during that recording (so it was recorded here, not downloaded).
  const here = recordedOnThisMac(recDir, recAt);
  const recordedBy = typeof rec.by === 'string' && rec.by ? rec.by : here && whoami ? whoami : null;
  const createdAt = min(created, recAt) ?? born(folder);
  return {
    id, kind, engine: 'motion', title: title || id.replace(/-/g, ' '), module,
    recordedAt: iso(recordedAt), createdAt: iso(createdAt), updatedAt: iso(updatedAt),
    recordedBy, recordedByThisMac: !rec.by && !!recordedBy, createdBy: recAt != null && createdAt === recAt ? recordedBy : null, updatedBy,
    // a draft is never published; a saved video is when its Motion publish is live, unknown when it carries a classic
    // article or Drive video (the Library knows from Pylon), otherwise not
    published: kind === 'draft' ? false : live ? true : (script.pylonArticleId || script.driveVideoId) ? null : false,
    open: { editor: id }, publishedLast,
  };
}

// One local classic script. recordedHere: its recording folder was made on this Mac during the recording.
// Who: recordedBy is this Mac's user when recordedHere (or recording.by when a recorder wrote it). A local script records
// no editor (the shared library's updated_by reaches the Library through GET /pylon/articles instead).
export function classicEntry(root, file, { whoami = null } = {}) {
  const script = readJson(file);
  if (!script) return null;
  const name = String(script.name || path.basename(file).replace(/\.script\.json$/, ''));
  if (!NAME.test(name) || INTERNAL.test(name) || script.engine === 'motion') return null;
  const rec = script.recording && typeof script.recording === 'object' ? script.recording : {};
  const recAt = ms(rec.recordedAt), created = ms(script.createdAt);
  const recordedHere = !!recAt && typeof rec.id === 'string' && NAME.test(rec.id) && recordedOnThisMac(statOf(path.join(root, 'out', '_recordings', rec.id)), recAt);
  const recordedBy = recordedHere ? (typeof rec.by === 'string' && rec.by ? rec.by : whoami || null) : null;
  const createdAt = min(created, recAt);
  return {
    id: name, kind: 'classic', engine: 'classic', title: String(script.title || '').trim() || name.replace(/-/g, ' '), module: String(script.module || '').trim(),
    recordedAt: recordedHere ? iso(recAt) : null, createdAt: iso(createdAt), updatedAt: iso(ms(script.updatedAt) ?? created),
    recordedBy, recordedByThisMac: recordedHere && !rec.by && !!recordedBy, createdBy: recordedHere && createdAt === recAt ? recordedBy : null, updatedBy: null,
    published: null, open: { editor: name }, recordedHere,
  };
}

const savedEntries = (root, o) => {
  const base = path.join(root, 'out', '_motion');
  return listDir(base).filter((d) => NAME.test(d) && !INTERNAL.test(d) && !DRAFT_ID.test(d)).map((d) => motionEntry(root, path.join(base, d), d, 'saved', o)).filter(Boolean);
};
const draftEntries = (root, o) => {
  const base = path.join(root, 'out', '_motion', '_drafts');
  return listDir(base).filter((d) => DRAFT_ID.test(d)).map((d) => motionEntry(root, path.join(base, d), d, 'draft', o)).filter(Boolean);
};
const classicEntries = (root, skip, o) => listDir(path.join(root, 'scripts')).filter((f) => f.endsWith('.script.json'))
  .map((f) => classicEntry(root, path.join(root, 'scripts', f), o)).filter((e) => e && !skip.has(e.id.toLowerCase()));

export function clampLimit(raw) {
  const n = Number(raw);
  if (raw == null || raw === '' || !Number.isInteger(n)) return 5;
  return Math.min(20, Math.max(1, n));
}

// Which happened last: the recording, a publish, or an edit (any save, render, re-voice, unpublish, conversion: updatedAt).
// A save within EDIT_GRACE_MS of the recording is the recording's own save, not an edit.
const EDIT_GRACE_MS = 60e3;
export function lastActivity(e) {
  const rec = ms(e.recordedAt), upd = ms(e.updatedAt);
  if (upd != null && (rec == null || upd - rec > EDIT_GRACE_MS)) return { lastActivity: e.publishedLast ? 'published' : 'edited', lastActivityAt: iso(upd), lastActivityBy: e.updatedBy || null };
  return rec != null ? { lastActivity: 'recorded', lastActivityAt: iso(rec), lastActivityBy: e.recordedBy || null } : { lastActivity: null, lastActivityAt: null, lastActivityBy: null };
}
const strip = ({ recordedHere, publishedLast, ...rest }) => rest;
// Recent videos: recorded OR edited most recently on this Mac, newest activity first. Classic scripts take part only
// when they were recorded on this Mac (see the header); a teammate's script mirrored into scripts/ never does.
export function recentItems(root, { limit = 5, whoami = null } = {}) {
  const o = { whoami }, saved = savedEntries(root, o), drafts = draftEntries(root, o);
  const motionNames = new Set(saved.map((e) => e.id.toLowerCase()));
  const classic = classicEntries(root, motionNames, o).filter((e) => e.recordedHere && e.recordedAt);
  return [...drafts, ...saved, ...classic].map((e) => ({ ...strip(e), ...lastActivity(e) })).filter((e) => e.lastActivityAt)
    .sort((a, b) => Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt) || a.id.localeCompare(b.id))
    .slice(0, clampLimit(limit));
}

const timesOf = (e) => ({ kind: e.kind, createdAt: e.createdAt, updatedAt: e.updatedAt, recordedAt: e.recordedAt, createdBy: e.createdBy, updatedBy: e.updatedBy,
  recordedBy: e.recordedBy, recordedByThisMac: e.recordedByThisMac });
export function videoTimes(root, { whoami = null } = {}) {
  const o = { whoami }, saved = savedEntries(root, o), items = {};
  const motionNames = new Set(saved.map((e) => e.id.toLowerCase()));
  for (const e of classicEntries(root, motionNames, o)) items[e.id] = timesOf(e);
  for (const e of saved) items[e.id] = timesOf(e);
  return items;
}

export function createMotionRecent({ REPO_ROOT, enabled, whoami = null }) {
  const me = () => { const w = typeof whoami === 'function' ? whoami() : whoami; return typeof w === 'string' && w && w !== 'unknown' ? w : null; };
  const owns = (u) => u.pathname === '/motion/recent' || u.pathname === '/motion/times';
  function handle(req, res, u) {
    if (req.method !== 'GET') return send(res, 405, { ok: false, error: 'This route only reads.' });
    const recent = u.pathname === '/motion/recent';
    if (!enabled()) return send(res, 200, recent ? { ok: true, enabled: false, items: [] } : { ok: true, enabled: false, items: {} });
    try {
      return send(res, 200, recent ? { ok: true, enabled: true, me: me(), items: recentItems(REPO_ROOT, { limit: u.searchParams.get('limit'), whoami: me() }) }
        : { ok: true, enabled: true, me: me(), items: videoTimes(REPO_ROOT, { whoami: me() }) });
    } catch (e) { return send(res, 500, { ok: false, error: String(e?.message || e) }); }
  }
  return { owns, handle };
}
