// Hadrius Studio Motion (M6): what a person approves when they publish, as one hash.
// (Named motion-publish-review so it never collides with tools/motion-review.mjs, M3's project writer.)
//
// The review manifest is rebuilt by the bridge from the project on disk and fresh provider reads; a caller can never send
// its own. It binds the exact MP4 bytes, every project input (spec, script, render record, costs, review history, every
// asset), the renderer identity, the derived library script, the shared script, Drive file + permissions, the Pylon
// article state, the bundle head and the full article text. Any byte that changes changes the hash, and the publish is
// refused. A SHA-256 identifies bytes; it does not prove a human watched every frame.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { articleState, applyVideoReplacement } from './drift/publish.mjs';
import { syncFile } from './motion-journal.mjs';

export const canon = (value) => JSON.stringify(value, (key, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');
export const VIDEO_TOKEN = '__MOTION_VIDEO_URL__';
const screenshotToken = (i) => `__MOTION_SCREENSHOT_${i}_URL__`;
const RESERVED = new Set(['open', 'drafts', 'chat', 'fonts']);
// Files in a project that are never inputs: temporary writes and OS clutter.
export const ignoredEntry = (name) => name.startsWith('.') || /\.(tmp|part)$/.test(name);

export function assertMotionName(name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][\w.-]*$/.test(name) || name.includes('..') || RESERVED.has(name) || /^d[0-9a-f]{12}$/.test(name)) throw new Error('Invalid Motion project name.');
  return name;
}

/** review.json + every history snapshot it names, checked (M3's shape: main plan 10.1 item 2). Throws in words. */
export function validateReviewState(dir) {
  let review;
  try { review = JSON.parse(fs.readFileSync(path.join(dir, 'review.json'), 'utf8')); } catch { throw new Error('This project has no readable edit history (review.json).'); }
  if (review?.schema !== 1 || !Number.isSafeInteger(review.revision) || review.revision < 0 || !Number.isSafeInteger(review.nextScene) || review.nextScene < 1
    || !Array.isArray(review.history) || review.history.length > 30 || !review.operations || typeof review.operations !== 'object' || Array.isArray(review.operations)) throw new Error('This project\'s edit history (review.json) is invalid.');
  for (const name of review.history) {
    if (typeof name !== 'string' || !/^[0-9]+[.]json$/.test(name)) throw new Error('This project\'s edit history names an unsafe snapshot.');
    const file = path.join(dir, 'history', name);
    if (!fs.existsSync(file) || fs.lstatSync(file).isSymbolicLink()) throw new Error(`This project's edit history snapshot ${name} is missing or unsafe.`);
    let snapshot;
    try { snapshot = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { snapshot = null; }
    if (!snapshot?.spec || !snapshot?.script) throw new Error(`This project's edit history snapshot ${name} is incomplete.`);
  }
  return review;
}

/** A repo-relative regular file with no symlink anywhere on its path, or a throw. */
export function assertRepoFile(root, rel) {
  if (typeof rel !== 'string' || !rel || path.isAbsolute(rel) || rel.includes('\\') || rel.split('/').some((s) => !s || s === '.' || s === '..')) throw new Error('Unsafe Motion input path.');
  const resolvedRoot = path.resolve(root), file = path.resolve(root, rel);
  if (!file.startsWith(resolvedRoot + path.sep)) throw new Error('Motion input escaped the repository.');
  let at = resolvedRoot;
  for (const segment of rel.split('/')) { at = path.join(at, segment); if (fs.lstatSync(at).isSymbolicLink()) throw new Error('Motion input symlinks are forbidden.'); }
  if (!fs.statSync(file).isFile()) throw new Error('Motion input is not a regular file.');
  return file;
}
export const fileIdentity = (root, rel, kind) => {
  const file = assertRepoFile(root, rel), bytes = fs.readFileSync(file);
  return { path: rel, kind, sha256: sha(bytes), bytes: bytes.length };
};

const attr = (v) => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * The model's article text (buildKbArticlePrompt's "SCREENSHOTS: [..]\n---BODY---\n<html>" convention) as an immutable
 * template: the body with reserved tokens where the provider's attachment URLs go. slides: [{ image: repo-relative }].
 */
export function prepareArticleTemplate({ result, collectionId, title, slides, video, root }) {
  if (typeof result !== 'string' || result.includes('__MOTION_')) throw new Error('The drafted article contains reserved publication tokens.');
  const marker = result.match(/\**-{2,}\s*BODY\s*-{2,}\**/i);
  if (!marker) throw new Error('The drafted article is missing the ---BODY--- marker.');
  const list = result.slice(0, marker.index).match(/\[[\d,\s]*\]/);
  let picked = [];
  try { picked = list ? JSON.parse(list[0]) : []; } catch { throw new Error('The drafted article\'s screenshot list could not be read.'); }
  const indices = [...new Set(picked)];
  if (indices.length > 5 || indices.some((i) => !Number.isInteger(i) || i < 1 || i > slides.length)) throw new Error('The drafted article picked screenshots that are not slides of this video.');
  let body = result.slice(marker.index + marker[0].length).trim().replace(/^```(?:html)?\s*/i, '').replace(/```\s*$/, '').trim();
  if (!body || /<(script|iframe|object|embed|form|base|meta|link|style|img|video|audio|source)\b|\son\w+\s*=|javascript\s*:|data\s*:|\bsrc\s*=|\bhref\s*=\s*["']?\s*(?!https:)/i.test(body)) throw new Error('The drafted article holds HTML that is not allowed (scripts, embeds, unapproved sources or links).');
  const attachments = [{ token: VIDEO_TOKEN, role: 'video', sha256: video.sha256, path: null }];
  for (const i of indices) {
    const placeholder = `[[SCREENSHOT:${i}]]`;
    if (!body.includes(placeholder)) continue;
    const rel = slides[i - 1].image, identity = fileIdentity(root, rel, 'article-screenshot');
    const t = screenshotToken(i);
    attachments.push({ token: t, role: 'screenshot', slide: i, path: rel, sha256: identity.sha256 });
    body = body.replaceAll(placeholder, `<img src="${t}" alt="${attr(title)} — screenshot ${i}">`);
  }
  if (/\[\[SCREENSHOT:/.test(body)) throw new Error('The drafted article referenced a screenshot that was not selected.');
  body = `<video src="${VIDEO_TOKEN}" data-width="100%" class="kb-video" controls="true" preload="metadata"></video>\n${body}`;
  return { schema: 1, title, collectionId, publish: false, bodyHtml: body, attachments };
}

/** Put the provider's HTTPS URLs in at exactly the approved tokens; anything else is refused. */
export function finalizeArticleTemplate(template, replacements) {
  const expected = new Set(template.attachments.map((a) => a.token));
  if (Object.keys(replacements).some((k) => !expected.has(k)) || Object.keys(replacements).length !== expected.size) throw new Error('Unapproved article substitution.');
  let body = template.bodyHtml;
  for (const t of expected) {
    let url;
    try { url = new URL(replacements[t]); } catch { throw new Error('Unsafe provider asset URL.'); }
    if (url.protocol !== 'https:' || url.username || url.password || /[\r\n"'<>\s]/.test(replacements[t])) throw new Error('Unsafe provider asset URL.');
    body = body.replaceAll(t, attr(url.href));
  }
  if (/__MOTION_/.test(body)) throw new Error('Unresolved article substitution.');
  return body;
}
/** The template for an existing article: its exact current body with only the one video src as a token. */
export function swapArticleTemplate(swap, videoSha256) {
  const mode = swap.plan.mode;
  return { schema: 1, title: swap.article.title || null, publish: swap.state.published,
    bodyHtml: applyVideoReplacement(swap.state.body, swap.plan, VIDEO_TOKEN),
    attachments: mode === 'video_src' ? [{ token: VIDEO_TOKEN, role: 'video', sha256: videoSha256 || null, path: null }] : [] };
}

/** Every file in the project the publish reads (bundle inputs), in a stable order. */
export function projectInputs(root, name) {
  const prefix = `out/_motion/${name}/`, dir = path.join(root, prefix);
  const files = ['spec.json', 'script.json', 'render.json', 'costs.json', 'review.json'].filter((x) => fs.existsSync(path.join(dir, x))).map((x) => fileIdentity(root, prefix + x, 'project'));
  const editState = validateReviewState(dir);
  for (const key of editState.history) files.push(fileIdentity(root, `${prefix}history/${key}`, 'history'));
  const walk = (rel) => {
    const at = path.join(root, rel);
    if (!fs.existsSync(at)) return;
    for (const item of fs.readdirSync(at, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (ignoredEntry(item.name)) continue;
      const child = `${rel}/${item.name}`;
      if (item.isSymbolicLink()) throw new Error('Motion input symlinks are forbidden.');
      if (item.isDirectory()) walk(child); else if (item.isFile()) files.push(fileIdentity(root, child, 'bundle-asset'));
    }
  };
  walk(prefix + 'assets');
  return files;
}

/**
 * The review manifest. f = { name, revision, version, lang, plan, review(mp4 identity), script (library script),
 * shared, live, livePermissions, swap, wantsArticle, prepared, head }.
 */
export function bindReview(f, { root, assets, renderer, rendererFiles = [], localScript, inputs = null }) {
  const name = assertMotionName(f.name);
  const files = [...(inputs || projectInputs(root, name))];
  for (const asset of assets) {
    if (asset.shared) { files.push(fileIdentity(root, asset.path, 'shared-asset')); continue; }
    if (!asset.path.startsWith(`out/_motion/${name}/assets/`)) throw new Error('An asset of this video is not inside its Motion project.');
    files.push(fileIdentity(root, asset.path, 'asset'));
  }
  for (const rel of rendererFiles) files.push(fileIdentity(root, rel, 'renderer'));
  const localRel = path.relative(root, localScript).split(path.sep).join('/');
  if (fs.existsSync(localScript)) files.push(fileIdentity(root, localRel, 'local-mirror'));
  let template = null;
  const mode = f.plan?.article || 'none';
  if (f.swap) template = swapArticleTemplate(f.swap, f.review?.sha256);
  else if (f.wantsArticle) template = f.prepared?.template || null;
  const uniqueFiles = [...new Map(files.map((v) => [v.path, v])).values()].sort((a, b) => a.path.localeCompare(b.path));
  const article = { mode, template, sha256: sha(canon(template)) };
  const value = { schema: 2, name, projectRevision: f.revision, specVersion: f.version, language: f.lang, output: f.plan?.output || null,
    mp4: f.review ? { sha256: f.review.sha256, md5: f.review.md5, bytes: f.review.bytes, duration: f.review.duration } : null,
    files: uniqueFiles, assets, renderer, script: f.script || null, localBeforeSha256: uniqueFiles.find((x) => x.kind === 'local-mirror')?.sha256 || null,
    sharedBefore: f.shared?.script || null, driveBefore: f.live ? { file: f.live, permissions: f.livePermissions || [] } : null,
    pylonBefore: f.swap ? { articleId: f.swap.article.id, title: f.swap.article.title || null, ...articleState(f.swap.article) } : null,
    bundleBefore: f.head ? { fileId: f.head.fileId, revisionId: f.head.revisionId, contentSha256: f.head.manifest?.contentSha256 || null } : null,
    article, plan: f.plan || null,
    runtimeSubstitutions: ['provider-created ids/URLs', 'publish UUID/time/actor', 'Drive head revision', 'verified baseline/live metadata', 'manifest base/saved metadata', 'Academy cell chosen by existing exact-title lookup'] };
  return { value, sha256: sha(canon(value)) };
}
export function checkReview(expected, actual) {
  if (!/^[a-f0-9]{64}$/.test(expected || '') || expected !== actual?.sha256 || actual.sha256 !== sha(canon(actual.value))) throw new Error('What you reviewed changed (the video, the article, the script or where it goes). Review the current version again.');
}

/** Byte copies of every approved input under <jdir>/inputs/<repo path>; later edits cannot change them. */
export function freezeReviewFiles(jdir, review, root) {
  const out = {};
  for (const file of review.value.files) {
    const source = assertRepoFile(root, file.path), dest = path.join(jdir, 'inputs', file.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
    syncFile(dest);
    if (fs.statSync(dest).size !== file.bytes || sha(fs.readFileSync(dest)) !== file.sha256) throw new Error('An approved input changed while it was being frozen.');
    out[file.path] = dest;
  }
  return out;
}
