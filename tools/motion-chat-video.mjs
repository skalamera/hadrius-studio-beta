// What became of the video a Record with Claude chat built: its CURRENT state, derived when the chat is read (never
// stored on the chat, so it cannot go stale). A chat's journal keeps result.projectId = the draft id it built; after the
// owner saves the draft it lives on under its saved name, and after a publish it has a drift baseline.
//
//   draft      the draft folder out/_motion/_drafts/<draftId> is still there (not saved yet)
//   saved      the draft's Save receipt (out/_motion/_receipts/<draftId>.json, the same reader GET /motion/<draftId> uses
//              for its `redirect`) names the saved video and out/_motion/<name>/ is a project
//   published  saved, and out/_motion/<name>/baseline.json (readMotionBaseline) is a live Motion publish
//   missing    neither: the draft was dismissed, or the saved video is no longer on this Mac
//
// Reads only (a few small JSON files and stat()s; no ffprobe, no network, nothing is ever written). Two optional injected
// readers add what only the bridge knows cheaply: publishedCurrent(name) -> bool|null (whether the current render is the
// exact published file: motion-publish's light status, hashed once per size+mtime) and pylonDraft(articleId) -> bool|null
// (a cached Pylon read; null = not known). Without them those fields are null.
import fs from 'node:fs';
import path from 'node:path';
import { readSaveReceiptAt } from './motion-review.mjs';
import { readMotionBaseline } from './motion-publish.mjs';
import { draftsDir, DRAFT_ID } from './motion-build.mjs';

const json = (p) => { try { const v = JSON.parse(fs.readFileSync(p, 'utf8')); return v && typeof v === 'object' ? v : null; } catch { return null; } };
const isProject = (dir) => { try { return fs.statSync(dir).isDirectory() && fs.statSync(path.join(dir, 'spec.json')).isFile(); } catch { return false; } };
const titleIn = (dir) => {
  const script = json(path.join(dir, 'script.json'));
  let t = String(script?.title || '').trim();
  if (!t) { const spec = json(path.join(dir, 'spec.json')); t = String((Array.isArray(spec?.scenes) ? spec.scenes.find((s) => s?.type === 'title')?.title : '') || '').trim(); }
  return t || null;
};
const text = (v) => (typeof v === 'string' && v.trim() ? v : null);

// The draft id a chat built (create chats only), else null.
export function chatDraftId(c) {
  const id = c?.kind === 'create' ? c.result?.projectId : null;
  return typeof id === 'string' && DRAFT_ID.test(id) ? id : null;
}

// { state, draftId, name, title, savedAt?, publishedAt?, publishedBy?, publishedCurrent?, links?, pylonIsDraft? }
// light: skip the injected readers (the past-chats list), so a list of 50 stays a handful of small reads per row.
export async function chatVideoState(root, draftId, { title = null, light = false, publishedCurrent = null, pylonDraft = null } = {}) {
  if (!DRAFT_ID.test(String(draftId || ''))) return null;
  const receipt = readSaveReceiptAt(root, draftId);
  if (receipt) {
    const name = receipt.id, dir = path.join(root, 'out', '_motion', name);
    let baseline = null, okName = true;
    try { baseline = readMotionBaseline(root, name); } catch { okName = false; }
    if (!okName || !isProject(dir)) return { state: 'missing', draftId, name: okName ? name : null, title: text(title), savedAt: text(receipt.at) };
    const v = { state: 'saved', draftId, name, title: titleIn(dir) || text(title) || name.replace(/-/g, ' '), savedAt: text(receipt.at) };
    if (baseline && baseline.status === 'live') {
      Object.assign(v, { state: 'published', publishedAt: text(baseline.publishedAt), publishedBy: text(baseline.publishedBy),
        links: { drive: text(baseline.drive?.url), pylon: text(baseline.pylon?.url) }, publishedCurrent: null, pylonIsDraft: null });
      if (!light && typeof publishedCurrent === 'function') {
        try { const cur = await publishedCurrent(name); v.publishedCurrent = typeof cur === 'boolean' ? cur : null; } catch { v.publishedCurrent = null; }
      }
      // "Published" means live in Pylon (owner rule): Studio leaves its Pylon article a draft, so a video whose article is
      // still a draft is 'uploaded'. The article read is cached in the bridge, so the past-chats list asks too.
      const articleId = text(baseline.pylon?.articleId);
      if (articleId && typeof pylonDraft === 'function') {
        try { const d = await pylonDraft(articleId); v.pylonIsDraft = typeof d === 'boolean' ? d : null; } catch { v.pylonIsDraft = null; }
      }
      if (v.pylonIsDraft === true) v.state = 'uploaded';
    }
    return v;
  }
  const dir = path.join(draftsDir(root), draftId);
  if (isProject(dir)) return { state: 'draft', draftId, name: null, title: titleIn(dir) || text(title) };
  return { state: 'missing', draftId, name: null, title: text(title) };
}
