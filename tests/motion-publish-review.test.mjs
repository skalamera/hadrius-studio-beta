// M6 Phase 0B: the review manifest binds every reviewed output (tools/motion-publish-review.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { bindReview, checkReview, freezeReviewFiles, prepareArticleTemplate, finalizeArticleTemplate, assertMotionName, validateReviewState } from '../tools/motion-publish-review.mjs';

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-publish-review-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (rel, data) => { const file = path.join(root, rel); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); };
  const prefix = 'out/_motion/Demo/', dir = path.join(root, prefix), image = prefix + 'assets/slides/s01.png';
  for (const rel of ['spec.json', 'script.json', 'render.json', 'costs.json']) put(prefix + rel, '{}');
  put(prefix + 'review.json', JSON.stringify({ schema: 1, revision: 3, nextScene: 2, history: ['2.json'], operations: {} }));
  put(prefix + 'history/2.json', JSON.stringify({ spec: {}, script: {} }));
  put(image, 'approved image');
  const f = { name: 'Demo', revision: 3, version: 'v1', review: { sha256: sha('video'), md5: 'a'.repeat(32), bytes: 5, duration: 1 },
    lang: 'en', plan: { output: 'video+article', article: 'create' }, script: { name: 'Demo', steps: [] }, wantsArticle: true, prepared: null, live: { id: 'D1', md5Checksum: 'b'.repeat(32) }, livePermissions: [{ id: 'P1' }], shared: { script: { name: 'Demo' } }, head: null };
  const args = { root, assets: [{ path: image, sha256: sha('approved image'), bytes: 14, role: 'capture', scene: 's01' }], renderer: sha('renderer'), localScript: path.join(root, 'scripts/Demo.script.json') };
  const prepare = (text = '[1]\n---BODY---\n<p>Reviewed words.</p>[[SCREENSHOT:1]]') => prepareArticleTemplate({ result: text, title: 'Demo', collectionId: 'COL1', slides: [{ image }], video: f.review, root });
  f.prepared = { template: prepare() };
  return { root, dir, image, put, f, args, prepare, prefix };
}

test('approval binds article text, script, destination, permissions and publication state', (t) => {
  const x = fixture(t), original = bindReview(x.f, x.args);
  checkReview(original.sha256, original);
  const mutations = [
    (f) => { f.prepared.template.bodyHtml += '<p>Unreviewed.</p>'; },
    (f) => { f.script.title = 'New words'; },
    (f) => { f.live.id = 'D2'; },
    (f) => { f.livePermissions = []; },
    (f) => { f.prepared.template.publish = true; },
    (f) => { f.prepared.template.collectionId = 'COL2'; },
    (f) => { f.review.sha256 = sha('other video'); },
    (f) => { f.head = { fileId: 'M', revisionId: 'r1', manifest: { contentSha256: 'c'.repeat(64) } }; },
  ];
  for (const mutate of mutations) { const changed = structuredClone(x.f); mutate(changed); assert.throws(() => checkReview(original.sha256, bindReview(changed, x.args)), /changed/); }
  // Any byte of any project file changes the hash too.
  for (const rel of ['costs.json', 'history/2.json', 'assets/slides/s01.png']) {
    const keep = fs.readFileSync(path.join(x.dir, rel));
    fs.writeFileSync(path.join(x.dir, rel), Buffer.concat([keep, Buffer.from(' ')]));
    assert.throws(() => checkReview(original.sha256, bindReview(x.f, x.args)), /changed/, rel);
    fs.writeFileSync(path.join(x.dir, rel), keep);
  }
  checkReview(original.sha256, bindReview(x.f, x.args));
});

test('only declared HTTPS attachment substitutions are accepted', (t) => {
  const x = fixture(t), template = x.prepare();
  const urls = Object.fromEntries(template.attachments.map((a, i) => [a.token, `https://cdn.example/${i}?a=1&b=2`]));
  const body = finalizeArticleTemplate(template, urls);
  assert.match(body, /Reviewed words/); assert.doesNotMatch(body, /__MOTION_/); assert.match(body, /&amp;/);
  assert.throws(() => finalizeArticleTemplate(template, { ...urls, forged: 'https://cdn.example/x' }), /Unapproved/);
  urls[template.attachments[0].token] = 'javascript:alert(1)';
  assert.throws(() => finalizeArticleTemplate(template, urls), /Unsafe/);
  urls[template.attachments[0].token] = 'http://cdn.example/plain';
  assert.throws(() => finalizeArticleTemplate(template, urls), /Unsafe/);
});

test('untrusted model output cannot inject scripts, tokens, sources or unselected screenshots', (t) => {
  const x = fixture(t);
  for (const body of ['<script>x()</script>', '<p onclick="x()">x</p>', '__MOTION_VIDEO_URL__', '[[SCREENSHOT:99]]', '<img src="https://x/y.png">', '<a href="javascript:x">x</a>', '<iframe></iframe>']) assert.throws(() => x.prepare('[]\n---BODY---\n' + body), Error, body);
  assert.throws(() => x.prepare('[7]\n---BODY---\n<p>x</p>'), /not slides/);
  assert.throws(() => x.prepare('<p>no marker</p>'), /BODY/);
});

test('frozen inputs are copies; source edits cannot change them', (t) => {
  const x = fixture(t), review = bindReview(x.f, x.args), frozen = freezeReviewFiles(path.join(x.dir, 'publish/test'), review, x.root);
  x.put(x.image, 'changed image');
  assert.equal(fs.readFileSync(frozen[x.image], 'utf8'), 'approved image');
  assert.throws(() => freezeReviewFiles(path.join(x.dir, 'publish/other'), review, x.root), /changed/);
});

test('scope forgery, traversal, broken history and symlinked assets fail closed', (t) => {
  const x = fixture(t), review = bindReview(x.f, x.args);
  review.value.files = []; assert.throws(() => checkReview(review.sha256, review), /changed/);
  assert.throws(() => checkReview(null, review), /changed/);
  for (const name of ['../Demo', '_drafts', 'open', 'Demo/other', 'd0123456789ab', '.x']) assert.throws(() => assertMotionName(name), Error, name);
  fs.rmSync(path.join(x.dir, 'history/2.json'));
  assert.throws(() => validateReviewState(x.dir), /2\.json is missing/);
  x.put(x.prefix + 'history/2.json', JSON.stringify({ spec: {}, script: {} }));
  fs.unlinkSync(path.join(x.root, x.image)); fs.symlinkSync(path.join(x.dir, 'spec.json'), path.join(x.root, x.image));
  assert.throws(() => bindReview(x.f, x.args), /symlinks/);
});
