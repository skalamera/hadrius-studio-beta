// Past chats (tools/motion-chat.mjs): GET /motion/chat lists the conversations on this Mac, newest first, max 50, with
// kind/projectId filters; DELETE /motion/chat/:id hides a FINISHED one from that list (its journal is kept, no project is
// touched). Journals are written straight into a temporary repo; no model, browser, recorder or network is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createMotionChat, clipTitle, titleOf, LIST_MAX } from '../tools/motion-chat.mjs';
import { createChatStore } from '../tools/motion-chat-state.mjs';

const rid = () => crypto.randomUUID();
const hex = (n) => `c${n.toString(16).padStart(12, '0')}`;

async function harness(t, { enabled = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-chat-list-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const flag = { on: enabled };
  const store = createChatStore({ root });
  const asked = [];
  const studio = { dirOf: (id) => path.join(root, 'out', '_motion', '_drafts', id), lookup: () => null, rendering: () => false };
  const chat = createMotionChat({ REPO_ROOT: root, studio, review: { snapshot: () => { throw new Error('no review'); } }, enabled: () => flag.on, bootId: 'boot-1',
    ask: async () => { asked.push(1); throw new Error('no model in this test'); }, store });
  const server = http.createServer(async (req, res) => { const u = new URL(req.url, 'http://x'); if (chat.owns(u)) return chat.handle(req, res, u); res.writeHead(404); res.end('{}'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: body !== undefined ? { 'Content-Type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  let n = 0;
  const put = (over = {}) => {
    const id = over.id || hex(++n);
    const at = over.updatedAt || new Date(Date.UTC(2026, 11, 1, 0, 0, n)).toISOString();
    const rec = { schema: 1, id, revision: 3, state: 'ready', kind: 'create', projectId: null, sceneId: null, baseRevision: null, baseVersion: null,
      messages: [{ role: 'user', text: `Request ${id}`, at }], plan: null, planVersion: null, approval: null, progress: { phase: 'x', steps: [] }, modelEvidence: [],
      events: [], nextSeq: 1, requests: {}, operation: { id: rid(), epoch: 1, owner: 'boot-1', cancelRequested: false }, build: null, apply: null, result: null, error: null,
      createdAt: at, updatedAt: at, ...over };
    store.create(rec);
    return rec;
  };
  const file = (id) => path.join(root, 'out', '_motion', '_chats', id, 'chat.json');
  return { root, flag, store, call, put, file, asked };
}

test('titles: the plan title, else the first request on one line, cut near 80 characters at a word', () => {
  assert.equal(titleOf({ plan: { title: 'Add a team member' }, messages: [{ role: 'user', text: 'x' }] }), 'Add a team member');
  assert.equal(titleOf({ plan: null, messages: [{ role: 'user', text: '  How an admin\n\nadds   a member ' }] }), 'How an admin adds a member');
  assert.equal(titleOf({ plan: { title: '   ' }, messages: [{ role: 'user', kind: 'approval', text: 'Approved' }, { role: 'user', text: 'Real ask' }] }), 'Real ask');
  assert.equal(titleOf({ messages: [] }), 'Untitled conversation');
  const long = 'Show how a compliance officer reviews every pending marketing item, assigns a risk score and sends it back for changes';
  const t = clipTitle(long);
  assert.ok(t.length <= 80, t);
  assert.ok(t.endsWith('…'));
  assert.ok(long.startsWith(t.slice(0, -1)), 'cut at a word boundary');
  assert.equal(clipTitle('x'.repeat(200)).length, 80);
});

test('GET /motion/chat: newest first, max 50, kind and projectId filters, summary shape only', async (t) => {
  const h = await harness(t);
  const plan = { title: 'Assign a risk score', steps: [] };
  for (let i = 0; i < 55; i++) h.put();
  const planned = h.put({ plan, state: 'awaiting_approval', messages: [{ role: 'user', text: 'Show risk scores', at: 'x' }, { role: 'assistant', kind: 'plan', text: 'Here is the plan.', at: 'x' }] });
  const slide = h.put({ kind: 'slide', state: 'applied', projectId: 'd0123456789ab', sceneId: 's02', messages: [{ role: 'user', text: 'Zoom in on Save', at: 'x' }],
    result: { changed: ['zoom'], warnings: ['Shorter than narration.'], notices: [] } });
  const other = h.put({ kind: 'slide', state: 'refused', projectId: 'Other', sceneId: 's01', error: { code: 'refuse', message: 'This slide was not changed: no.' } });
  const before = fs.readFileSync(h.file(planned.id), 'utf8');
  const all = await h.call('GET', '/motion/chat');
  assert.equal(all.status, 200);
  assert.equal(all.body.enabled, true);
  assert.equal(all.body.chats.length, LIST_MAX);
  assert.equal(all.body.more, true);
  assert.deepEqual(all.body.chats.slice(0, 3).map((c) => c.id), [other.id, slide.id, planned.id], 'newest first');
  const times = all.body.chats.map((c) => c.updatedAt);
  assert.deepEqual([...times].sort().reverse(), times);
  const p = all.body.chats[2];
  assert.deepEqual(Object.keys(p).sort(), ['createdAt', 'id', 'kind', 'messages', 'projectId', 'revision', 'sceneId', 'state', 'title', 'updatedAt']);
  assert.deepEqual([p.title, p.state, p.messages, p.kind], ['Assign a risk score', 'awaiting_approval', 2, 'create']);
  assert.equal(fs.readFileSync(h.file(planned.id), 'utf8'), before, 'the list is read-only');
  // kind=create
  const created = await h.call('GET', '/motion/chat?kind=create');
  assert.ok(created.body.chats.every((c) => c.kind === 'create'));
  assert.equal(created.body.chats[0].id, planned.id);
  // kind=slide&projectId=
  const slides = await h.call('GET', '/motion/chat?kind=slide&projectId=d0123456789ab');
  assert.deepEqual(slides.body.chats.map((c) => [c.id, c.sceneId, c.request, c.changed, c.notices, c.error]), [[slide.id, 's02', 'Zoom in on Save', ['zoom'], ['Shorter than narration.'], null]]);
  assert.equal((await h.call('GET', '/motion/chat?kind=slide')).body.chats.length, 2);
  // bad filters
  for (const q of ['?kind=other', '?projectId=../x', '?projectId=_chats', '?projectId=']) assert.equal((await h.call('GET', `/motion/chat${q}`)).status, 400, q);
  assert.equal(h.asked.length, 0);
});

test('damaged, linked, foreign and non-chat entries are skipped, never rewritten; _requests is ignored', async (t) => {
  const h = await harness(t);
  const good = h.put();
  const base = path.join(h.root, 'out', '_motion', '_chats');
  // damaged JSON
  fs.mkdirSync(path.join(base, 'c00000000aaaa'));
  fs.writeFileSync(path.join(base, 'c00000000aaaa', 'chat.json'), '{nope');
  // a journal whose id does not match its folder
  fs.mkdirSync(path.join(base, 'c00000000bbbb'));
  fs.writeFileSync(path.join(base, 'c00000000bbbb', 'chat.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(h.file(good.id), 'utf8')), id: 'c00000000cccc' }));
  // a symlinked chat folder and a symlinked journal
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-chat-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'chat.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(h.file(good.id), 'utf8')), id: 'c00000000dddd' }));
  fs.symlinkSync(outside, path.join(base, 'c00000000dddd'));
  fs.mkdirSync(path.join(base, 'c00000000eeee'));
  fs.symlinkSync(path.join(outside, 'chat.json'), path.join(base, 'c00000000eeee', 'chat.json'));
  // unknown kind, non-chat folders, the request index
  h.put({ kind: 'other' });
  fs.mkdirSync(path.join(base, 'notes'));
  fs.mkdirSync(path.join(base, '_requests'), { recursive: true });
  fs.writeFileSync(path.join(base, '_requests', `${rid()}.json`), '{}');
  const damaged = fs.readFileSync(path.join(base, 'c00000000aaaa', 'chat.json'), 'utf8');
  const r = await h.call('GET', '/motion/chat');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.chats.map((c) => c.id), [good.id]);
  assert.equal(fs.readFileSync(path.join(base, 'c00000000aaaa', 'chat.json'), 'utf8'), damaged);
});

test('flag off: the list and the remove answer enabled:false and touch nothing', async (t) => {
  const h = await harness(t, { enabled: false });
  for (const [m, p, b] of [['GET', '/motion/chat'], ['GET', '/motion/chat?kind=create'], ['DELETE', '/motion/chat/c0123456789ab', { revision: 1, requestId: rid() }]]) {
    const r = await h.call(m, p, b);
    assert.deepEqual([r.status, r.body], [200, { ok: true, enabled: false }], `${m} ${p}`);
  }
  assert.equal(fs.existsSync(path.join(h.root, 'out', '_motion', '_chats')), false);
});

test('an empty Mac lists nothing', async (t) => {
  const h = await harness(t);
  const r = await h.call('GET', '/motion/chat?kind=create');
  assert.deepEqual([r.status, r.body], [200, { ok: true, enabled: true, chats: [], more: false }]);
});

test('DELETE hides only a finished conversation, needs revision + requestId, dedupes, and never touches a project or draft', async (t) => {
  const h = await harness(t);
  const draftDir = path.join(h.root, 'out', '_motion', '_drafts', 'd0123456789ab');
  fs.mkdirSync(draftDir, { recursive: true });
  fs.writeFileSync(path.join(draftDir, 'spec.json'), '{"version":2}');
  const ready = h.put({ state: 'ready', projectId: 'd0123456789ab', result: { projectId: 'd0123456789ab' } });
  const waiting = h.put({ state: 'awaiting_approval' });
  const working = h.put({ state: 'capturing' });
  // validation
  assert.equal((await h.call('DELETE', `/motion/chat/${ready.id}`, {})).status, 400);
  assert.equal((await h.call('DELETE', `/motion/chat/${ready.id}`, { revision: 3 })).status, 400);
  assert.equal((await h.call('DELETE', `/motion/chat/${ready.id}`, { revision: 3, requestId: rid(), force: true })).status, 400);
  assert.equal((await h.call('DELETE', '/motion/chat/nope', { revision: 3, requestId: rid() })).status, 404);
  assert.equal((await h.call('DELETE', '/motion/chat/c00000000ffff', { revision: 3, requestId: rid() })).status, 404);
  // not finished: refused
  for (const c of [waiting, working]) {
    const r = await h.call('DELETE', `/motion/chat/${c.id}`, { revision: 3, requestId: rid() });
    assert.deepEqual([r.status, r.body.code], [409, 'busy'], c.state);
  }
  // stale
  const stale = await h.call('DELETE', `/motion/chat/${ready.id}`, { revision: 2, requestId: rid() });
  assert.deepEqual([stale.status, stale.body.code, stale.body.revision], [409, 'stale', 3]);
  // hidden
  const reqId = rid();
  const ok = await h.call('DELETE', `/motion/chat/${ready.id}`, { revision: 3, requestId: reqId });
  assert.deepEqual([ok.status, ok.body.hidden, ok.body.revision], [200, true, 4]);
  const again = await h.call('DELETE', `/motion/chat/${ready.id}`, { revision: 3, requestId: reqId });
  assert.deepEqual([again.status, again.body.replayed, again.body.revision], [200, true, 4]);
  const mismatch = await h.call('DELETE', `/motion/chat/${ready.id}`, { revision: 4, requestId: reqId });
  assert.equal(mismatch.status, 409);
  const list = await h.call('GET', '/motion/chat');
  assert.ok(!list.body.chats.some((c) => c.id === ready.id), 'off the list');
  assert.equal(list.body.chats.length, 2);
  // the journal and the draft are kept
  const j = JSON.parse(fs.readFileSync(h.file(ready.id), 'utf8'));
  assert.deepEqual([j.hidden, j.state, j.projectId], [true, 'ready', 'd0123456789ab']);
  assert.equal((await h.call('GET', `/motion/chat/${ready.id}`)).status, 200, 'still readable by id');
  assert.equal(fs.readFileSync(path.join(draftDir, 'spec.json'), 'utf8'), '{"version":2}');
  // the existing routes still answer around the new ones
  assert.equal((await h.call('GET', '/motion/chat/c00000000ffff')).status, 404);
  assert.equal((await h.call('POST', '/motion/chat/c00000000ffff/delete', {})).status, 404);
  assert.equal((await h.call('DELETE', '/motion/chat', {})).status, 404);
  assert.equal((await h.call('DELETE', `/motion/chat/${ready.id}/approve`, {})).status, 404);
});
