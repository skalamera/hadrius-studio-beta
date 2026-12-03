// What became of a Record with Claude chat's video (tools/motion-chat-video.mjs): GET /motion/chat/:id and the past-chats
// list carry `video` = draft / saved / published / missing, derived when the chat is read, never stored. The draft is
// saved through the REAL review Save (createMotionStudio + createMotionReview, fake renderer), so draft -> saved is the
// same receipt GET /motion/<draftId> answers `redirect` from. Fakes only: no Claude, ElevenLabs, renderer or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createMotionStudio } from '../tools/motion-studio.mjs';
import { createMotionReview, readSaveReceiptAt } from '../tools/motion-review.mjs';
import { createMotionChat } from '../tools/motion-chat.mjs';
import { createChatStore } from '../tools/motion-chat-state.mjs';
import { chatVideoState, chatDraftId } from '../tools/motion-chat-video.mjs';
import { specVersion } from '../tools/motion-spec.mjs';

const REAL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VOICE = 'el:abcdefghijklmnopqrst';
const DRAFT = 'd0123456789ab', OTHER = 'd0123456789ac', NEVER = 'd00000000000f';
const hex = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 32);
const takeName = (text) => `el-${hex(text)}.mp3`;
let opN = 0;
const op = () => `00000000-0000-4000-8000-${String(++opN).padStart(12, '0')}`;
const rid = () => crypto.randomUUID();

function writeDraft(root, id, name = 'Demo', title = 'Demo video') {
  const dir = path.join(root, 'out/_motion/_drafts', id), rel = (p) => `out/_motion/_drafts/${id}/${p}`;
  const w = (p, data) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), data); };
  w('assets/slides/s01.png', 'fitted s01'); w('assets/captures/step_a.png', 'raw a'); w(`assets/takes/s01-${takeName('One.')}`, 'ID3 one');
  const spec = { version: 2, engine: 'motion', name, language: 'en', output: 'video', module: 'Branches', voice: VOICE, captions: 'narration', music: null, bumpers: { pre: [], post: [] },
    scenes: [{ id: 'title', type: 'title', title, kicker: 'Branches', dur: 3.4 },
      { id: 's01', type: 'step', source: 'capture', stepId: 'step_a.png', action: 'click', image: rel('assets/slides/s01.png'), narration: 'One.', caption: 'One.',
        audio: rel(`assets/takes/s01-${takeName('One.')}`), audioText: 'One.', audioDur: 1, dur: 4, target: null, overlays: [] }] };
  w('spec.json', JSON.stringify(spec, null, 1));
  w('script.json', JSON.stringify({ name, title, recording: { id: 'rec' }, steps: [
    { index: 0, action: 'click', captureId: 'a', media: { pre: 'step_a.png' }, narration: 'One.', capture: true, motionSceneId: 's01', motionCapture: 'assets/captures/step_a.png' }] }, null, 1));
  w('costs.json', JSON.stringify({ version: 1, provider: 'elevenlabs', characters: 4, entries: [{ operationId: 'build-1', at: 'x', by: 'build', sceneId: 's01', voice: VOICE, model: 'm', characters: 4, cached: false }] }));
  return dir;
}

// Every file under out/ with its bytes and mtime: a read must leave this identical.
function snapshot(root) {
  const out = {};
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else { const st = fs.statSync(p); out[path.relative(root, p)] = `${st.mtimeMs}:${crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')}`; } } };
  walk(path.join(root, 'out'));
  return out;
}

async function app(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-video-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeDraft(root, DRAFT); writeDraft(root, OTHER, 'Other', 'Other video');
  fs.mkdirSync(path.join(root, 'renderer/motion'), { recursive: true });
  fs.copyFileSync(path.join(REAL, 'renderer/motion/player.html'), path.join(root, 'renderer/motion/player.html'));
  const spawnRender = (specFile) => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => child.emit('close', null);
    setImmediate(() => {
      const d = path.dirname(specFile), text = fs.readFileSync(specFile, 'utf8'), spec = JSON.parse(text);
      fs.writeFileSync(path.join(d, `${spec.name}.motion.mp4`), `mp4 of ${specVersion(text)}`);
      fs.writeFileSync(path.join(d, 'render.json'), JSON.stringify({ specVersion: specVersion(text), duration: 9 }));
      child.emit('close', 0);
    });
    return child;
  };
  const studio = createMotionStudio({ REPO_ROOT: root, enabled: () => true, exec: async () => '', spawnRender, classicRenderRunning: () => false, voiceCheck: async () => { throw new Error('no M1 voice'); } });
  const review = createMotionReview({ studio, REPO_ROOT: root, enabled: () => true, voiceLine: async () => ({ ok: false, error: 'no voice' }), duration: async () => 2.5,
    verifyRender: async () => ({ ok: true, duration: 9 }), imageSize: () => ({ width: 1600, height: 900 }) });
  const readers = { current: null, draft: null, currentCalls: [], draftCalls: [] };
  const store = createChatStore({ root });
  const chat = createMotionChat({ REPO_ROOT: root, studio, review, enabled: () => true, bootId: 'boot-1', store,
    ask: async () => { throw new Error('no model in this test'); },
    publishedCurrent: async (name) => { readers.currentCalls.push(name); return readers.current; },
    pylonDraft: async (id) => { readers.draftCalls.push(id); return readers.draft; } });
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    if (chat.owns(u)) return chat.handle(req, res, u);
    if (await review.handle(req, res, u)) return;
    studio.handle(req, res, u);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body) => { const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  let n = 0;
  const put = (over = {}) => {
    const id = `c${(++n).toString(16).padStart(12, '0')}`, at = new Date(Date.UTC(2026, 11, 3, 0, 0, n)).toISOString();
    store.create({ schema: 1, id, revision: 3, state: 'ready', kind: 'create', projectId: null, sceneId: null, baseRevision: null, baseVersion: null,
      messages: [{ role: 'user', text: 'How to demo', at }], plan: { title: 'Demo plan title', steps: [] }, planVersion: null, approval: null, progress: { phase: 'x', steps: [] }, modelEvidence: [],
      events: [], nextSeq: 1, requests: {}, operation: { id: rid(), epoch: 1, owner: 'boot-1', cancelRequested: false }, build: null, apply: null, result: null, error: null,
      createdAt: at, updatedAt: at, ...over });
    return id;
  };
  const tokens = async (id) => { const g = (await call('GET', `/motion/${id}`)).body; return { revision: g.revision, version: g.version, operationId: op() }; };
  const save = async (id) => {
    assert.equal((await call('POST', `/motion/${id}/save`, await tokens(id))).status, 202);
    for (let i = 0; i < 400; i++) { const g = (await call('GET', `/motion/${id}`)).body; if (g.redirect) return g; await new Promise((r) => setTimeout(r, 5)); }
    throw new Error('save never settled');
  };
  return { root, call, put, save, tokens, readers };
}

const BASELINE = (name, over = {}) => ({ schema: 1, engine: 'motion', name, status: 'live', publishId: '1e7dfbb4-e6ec-43b4-aa41-884fdeffbbf0', publishedAt: '2026-12-03T05:28:24.261Z',
  publishedBy: 'stephenskalamera', language: 'en', output: 'video+article', spec: { version: 'x' }, mp4: { sha256: 'a'.repeat(64) },
  drive: { fileId: 'F1', url: 'https://drive.google.com/file/d/F1/view' }, pylon: { articleId: 'b204d704-f55b-4a8c-a003-ed8ed4323abc', url: 'https://app.usepylon.com/kb/k/articles/b204', mode: 'created' }, replaces: null, ...over });

test('a chat follows its draft: draft -> saved (the real Save receipt) -> published; reads write nothing', async (t) => {
  const a = await app(t);
  const id = a.put({ result: { projectId: DRAFT, spent: 10, notices: [] } });
  const slide = a.put({ kind: 'slide', state: 'applied', projectId: DRAFT, sceneId: 's01', result: { changed: ['zoom'] } });
  const planning = a.put({ state: 'awaiting_approval', result: null });

  // draft: not saved yet
  let g = (await a.call('GET', `/motion/chat/${id}`)).body;
  assert.deepEqual(g.video, { state: 'draft', draftId: DRAFT, name: null, title: 'Demo video' });
  assert.equal(g.result.projectId, DRAFT, 'the stored result is unchanged');
  assert.equal((await a.call('GET', `/motion/chat/${planning}`)).body.video, undefined, 'no draft built yet: no video');
  assert.equal((await a.call('GET', `/motion/chat/${slide}`)).body.video, undefined, 'slide chats carry none');
  let before = snapshot(a.root);
  await a.call('GET', `/motion/chat/${id}`); await a.call('GET', `/motion/chat/${id}?after=0`); await a.call('GET', '/motion/chat?kind=create');
  assert.deepEqual(snapshot(a.root), before, 'reading a draft chat writes nothing');

  // saved through the review's own Save; GET /motion/<draftId> redirects, and the chat says the same name
  const redirected = await a.save(DRAFT);
  assert.equal(redirected.redirect, 'Demo');
  const receipt = readSaveReceiptAt(a.root, DRAFT);
  assert.equal(receipt.id, 'Demo');
  g = (await a.call('GET', `/motion/chat/${id}`)).body;
  assert.deepEqual(g.video, { state: 'saved', draftId: DRAFT, name: 'Demo', title: 'Demo video', savedAt: receipt.at });
  assert.equal(a.readers.currentCalls.length, 0, 'an unpublished video never asks whether it is current');

  // published: the drift baseline; the readers say edited since publishing and the Pylon article is still a draft
  fs.writeFileSync(path.join(a.root, 'out/_motion/Demo/baseline.json'), JSON.stringify(BASELINE('Demo')));
  a.readers.current = false; a.readers.draft = true;
  before = snapshot(a.root);
  g = (await a.call('GET', `/motion/chat/${id}`)).body;
  assert.deepEqual(g.video, { state: 'uploaded', draftId: DRAFT, name: 'Demo', title: 'Demo video', savedAt: receipt.at, publishedAt: '2026-12-03T05:28:24.261Z',
    publishedBy: 'stephenskalamera', links: { drive: 'https://drive.google.com/file/d/F1/view', pylon: 'https://app.usepylon.com/kb/k/articles/b204' }, publishedCurrent: false, pylonIsDraft: true });
  assert.deepEqual(a.readers.currentCalls, ['Demo']); assert.deepEqual(a.readers.draftCalls, ['b204d704-f55b-4a8c-a003-ed8ed4323abc']);
  a.readers.current = true; a.readers.draft = null;
  g = (await a.call('GET', `/motion/chat/${id}`)).body;
  assert.equal(g.video.publishedCurrent, true); assert.equal(g.video.pylonIsDraft, null, 'not known stays null');
  assert.equal(g.video.state, 'published', 'an article not known to be a draft keeps published');

  // the list: a light badge (no render hashing; the cached Pylon state is asked so a Pylon draft never says Published)
  const calls = a.readers.currentCalls.length;
  const list = (await a.call('GET', '/motion/chat')).body.chats;
  const row = list.find((c) => c.id === id);
  assert.equal(row.video.state, 'published'); assert.equal(row.video.name, 'Demo'); assert.equal(row.video.publishedCurrent, null);
  assert.equal(a.readers.currentCalls.length, calls, 'the list never hashes renders');
  assert.equal(list.find((c) => c.id === planning).video, undefined);
  assert.equal(list.find((c) => c.id === slide).video, undefined);
  assert.deepEqual(snapshot(a.root), before, 'reading a published chat writes nothing');
  assert.equal(JSON.parse(fs.readFileSync(path.join(a.root, 'out/_motion/_chats', id, 'chat.json'), 'utf8')).video, undefined, 'never stored on the chat');

  // a baseline that is not live (or not a Motion baseline) is not "published"
  fs.writeFileSync(path.join(a.root, 'out/_motion/Demo/baseline.json'), JSON.stringify(BASELINE('Demo', { status: 'withdrawn' })));
  assert.equal((await a.call('GET', `/motion/chat/${id}`)).body.video.state, 'saved');
  fs.writeFileSync(path.join(a.root, 'out/_motion/Demo/baseline.json'), '{broken');
  assert.equal((await a.call('GET', `/motion/chat/${id}`)).body.video.state, 'saved');
});

test('a dismissed draft, a never-built id and a saved video deleted later are "missing"', async (t) => {
  const a = await app(t);
  const dismissed = a.put({ result: { projectId: OTHER, spent: 1, notices: [] } });
  assert.equal((await a.call('GET', `/motion/chat/${dismissed}`)).body.video.state, 'draft');
  const d = await a.call('DELETE', `/motion/${OTHER}`, await a.tokens(OTHER));
  assert.equal(d.status, 200, JSON.stringify(d.body));
  assert.deepEqual((await a.call('GET', `/motion/chat/${dismissed}`)).body.video, { state: 'missing', draftId: OTHER, name: null, title: 'Demo plan title' });
  const never = a.put({ result: { projectId: NEVER } });
  assert.equal((await a.call('GET', `/motion/chat/${never}`)).body.video.state, 'missing');
  // saved, then the saved folder removed by hand: the receipt still names it, but it is not on this Mac
  const saved = a.put({ result: { projectId: DRAFT } });
  await a.save(DRAFT);
  fs.rmSync(path.join(a.root, 'out/_motion/Demo'), { recursive: true });
  const v = (await a.call('GET', `/motion/chat/${saved}`)).body.video;
  assert.equal(v.state, 'missing'); assert.equal(v.name, 'Demo');
  // a non-draft result is never treated as a video
  assert.equal(chatDraftId({ kind: 'create', result: { projectId: '../x' } }), null);
  assert.equal(chatDraftId({ kind: 'slide', result: { projectId: DRAFT } }), null);
  assert.equal(await chatVideoState(a.root, 'Demo'), null);
});

test('the bridge wires the readers to the publisher light status and a cached Pylon read (source-pinned, not imported)', () => {
  const src = fs.readFileSync(path.join(REAL, 'tools/ai-bridge.mjs'), 'utf8');
  const block = src.slice(src.indexOf('const motionChat = createMotionChat({'), src.indexOf('});', src.indexOf('const motionChat = createMotionChat({')));
  assert.match(block, /publishedCurrent: async \(name\) => \{ const p = \(await motionPublish\.status\(name, \{ light: true \}\)\)\?\.published; return p \? !!p\.current : null; \}/);
  assert.match(block, /pylonDraft: \(articleId\) => pylonArticleDraft\(articleId\)/);
  assert.match(src, /async function pylonArticleDraft\(articleId\) \{[\s\S]{0,700}pylonGetArticle\(articleId\)[\s\S]{0,300}setTimeout\(r, 1500\)/);
});
