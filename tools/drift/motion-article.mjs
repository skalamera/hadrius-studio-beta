// M7 extension A: the exact Pylon article patch a certified Motion drift update may make (plan 3.3, "article binding").
//
//   motionArticlePatch(article, driveFileId, {textReplacements | textChanges})
//       the article's whole current body with exactly ONE video-src hole (VIDEO_TOKEN, the only substitution after
//       approval: the uploaded candidate's URL) and, for an approved narration repair, exact occurrence-bound text
//       replacements. Each narration replacement is applied only where the article contains the old narration text
//       verbatim (in its HTML text form) exactly once: zero places -> the article text stays as it is there; two or more,
//       inside markup or overlapping the video -> hold (motion_article_text_ambiguous). Re-run with the bound textChanges
//       (at publish / live check) it reproduces the same offsets or holds.
//   articleChangeText(release)   plain-English article diff for the approval card and Slack ("No article text changes").
//
// Pure and import-safe: no I/O, no network. Pylon reads happen in the caller through injected tools/pylon.mjs clients.
import { hold, MotionHold, sha256, articleTextForm, validateNarrationTextReplacements } from './motion-contracts.mjs';
import { articleState, planVideoReplacement, applyVideoReplacement } from './publish.mjs';
import { VIDEO_TOKEN } from '../motion-publish-review.mjs';

const occurrences = (body, needle) => { const out = []; for (let i = body.indexOf(needle); i !== -1; i = body.indexOf(needle, i + 1)) out.push(i); return out; };
const insideMarkup = (body, at) => body.lastIndexOf('<', at) > body.lastIndexOf('>', at);

/** HTML-form edits [{sceneId, old, new}] -> bound [{sceneId, at, old, new}] in `body` (sorted), or a hold. */
function bindEdits(body, edits, plan, { bound = false } = {}) {
  const out = [], unmatched = [];
  for (const e of edits) {
    const hits = occurrences(body, e.old);
    if (!hits.length) {
      if (bound) hold('motion_article_changed', `slide ${e.sceneId}: the article no longer contains the certified text`);
      unmatched.push(e.sceneId); continue;
    }
    if (hits.length > 1) hold('motion_article_text_ambiguous', `slide ${e.sceneId}: the old narration is in ${hits.length} places in the article`);
    const at = hits[0];
    if (insideMarkup(body, at)) hold('motion_article_text_ambiguous', `slide ${e.sceneId}: the old narration is inside the article's markup`);
    if (plan.mode === 'video_src' && at < plan.end && at + e.old.length > plan.start) hold('motion_article_text_ambiguous', `slide ${e.sceneId}: overlaps the video`);
    out.push({ sceneId: e.sceneId, at, old: e.old, new: e.new });
  }
  out.sort((a, b) => a.at - b.at);
  for (let i = 1; i < out.length; i++) if (out[i].at < out[i - 1].at + out[i - 1].old.length) hold('motion_article_text_ambiguous', `slides ${out[i - 1].sceneId} and ${out[i].sceneId} overlap in the article`);
  return { changes: out, unmatched };
}

/**
 * -> {articleId, bodySha256, published, pendingDraft, pendingReview, mode, templateBody, patchSha256, textChanges, unmatched}
 * patchSha256 is sha256(templateBody); with no text change it equals the classic one-hole swap template's hash.
 */
export function motionArticlePatch(article, driveFileId, { textReplacements = null, textChanges = null, allowRemoval = false } = {}) {
  if (!article || typeof article !== 'object') hold('motion_article_state_unavailable', 'no article');
  const state = articleState(article), body = String(state.body ?? '');
  if (body.includes(VIDEO_TOKEN)) hold('motion_article_shape', 'the article already contains the video placeholder');
  let plan;
  try { plan = planVideoReplacement(body, { driveFileId }); } catch (e) { hold('motion_article_shape', `the article does not hold exactly one replaceable video (${e?.code || e?.message || e})`); }
  let edits = [], boundMode = false;
  if (textChanges) {
    boundMode = true;
    edits = textChanges.map((t) => ({ sceneId: t.sceneId, old: t.old, new: t.new }));
  } else if (textReplacements?.length) {
    validateNarrationTextReplacements(textReplacements, 'textReplacements', { allowRemoval });
    edits = textReplacements.map((r) => ({ sceneId: r.sceneId, old: articleTextForm(r.old), new: articleTextForm(r.new) }));
  }
  const { changes, unmatched } = bindEdits(body, edits, plan, { bound: boundMode });
  if (boundMode) for (const t of textChanges) if (!changes.some((c) => c.sceneId === t.sceneId && c.at === t.at)) hold('motion_article_changed', `slide ${t.sceneId}: the certified text moved in the article`);
  if (changes.length && plan.mode !== 'video_src') hold('motion_article_shape', 'the article has no video of its own (it links the Drive file), so its text is not updated automatically');
  let text = body, shift = 0;
  for (const c of [...changes].reverse()) text = text.slice(0, c.at) + c.new + text.slice(c.at + c.old.length);
  for (const c of changes) if (plan.mode === 'video_src' && c.at < plan.start) shift += c.new.length - c.old.length;
  const templateBody = plan.mode === 'video_src' ? applyVideoReplacement(text, { ...plan, start: plan.start + shift, end: plan.end + shift }, VIDEO_TOKEN) : text;
  if (occurrences(templateBody, VIDEO_TOKEN).length !== (plan.mode === 'video_src' ? 1 : 0)) hold('motion_article_shape', 'the article patch does not have exactly one video hole');
  return { articleId: article.id == null ? null : String(article.id), bodySha256: sha256(body), published: !!state.published, pendingDraft: !!state.pendingDraft, pendingReview: !!state.pendingReview,
    mode: plan.mode, templateBody, patchSha256: sha256(templateBody), textChanges: changes, unmatched };
}

/** Does the current article still match a release's pylon binding? -> null (yes) | {code, detail}. Never throws. */
export function articleBindingDiffers(article, release) {
  const p = release.pylon;
  try {
    const now = motionArticlePatch(article, release.drive.fileId, { textChanges: p.textChanges || [] });
    if (now.articleId !== String(p.articleId)) return { code: 'motion_article_mismatch', detail: 'another article answered' };
    if (now.pendingDraft || now.pendingReview) return { code: 'motion_article_changed', detail: 'the article has unpublished edits or a review now' };
    if (now.published !== p.published) return { code: 'motion_article_changed', detail: now.published ? 'the article was published since certification' : 'the article was unpublished since certification' };
    if (now.bodySha256 !== p.baseBodySha256 || now.patchSha256 !== p.patchSha256) return { code: 'motion_article_changed', detail: 'the article text changed since certification' };
    return null;
  } catch (e) {
    return e instanceof MotionHold ? { code: e.code === 'motion_article_text_ambiguous' || e.code === 'motion_article_shape' ? 'motion_article_changed' : e.code, detail: e.detail } : { code: 'motion_article_changed', detail: String(e?.message || e).slice(0, 200) };
  }
}

const unhtml = (s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
/** The article part of the approval card / Slack message: the exact text diff, or "No article text changes." */
export function articleChangeText(release) {
  const p = release?.pylon;
  if (!p) return 'No Pylon article text changes (video only).';
  const state = p.published ? 'published Pylon article (it stays published)' : 'draft Pylon article (it stays a draft; nothing is published in Pylon)';
  const tc = p.textChanges || [];
  const reps = release.narration?.textReplacements || [];
  const notIn = reps.filter((r) => !tc.some((t) => t.sceneId === r.sceneId)).map((r) => r.sceneId);
  const notInText = notIn.length ? ` The changed narration of slide${notIn.length === 1 ? '' : 's'} ${notIn.join(', ')} is not word-for-word in the article, so the article text there stays as it is.` : '';
  const video = p.mode === 'drive_link' ? `The ${state} links the same Google Drive file, so it is not edited.` : `Only the video inside the ${state} changes.`;
  if (!tc.length) return `${video} No article text changes.${notInText}`;
  const lines = tc.map((t) => (t.new === '' ? `slide ${t.sceneId} (cut): − "${unhtml(t.old)}"` : `slide ${t.sceneId}: − "${unhtml(t.old)}"  + "${unhtml(t.new)}"`));
  return `The video and ${tc.length} sentence${tc.length === 1 ? '' : 's'} of the ${state} change (the same words as the new narration; nothing else in the article changes):\n${lines.join('\n')}${notInText}`;
}
