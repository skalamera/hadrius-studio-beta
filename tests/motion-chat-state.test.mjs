// M5 chat journal: atomic durable writes, revision CAS, request index, bounds and path safety. Temp folders only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChatStore, writeAtomic, pushEvent, fingerprint, newChatId, CHAT_ID, MAX_EVENTS, MAX_MESSAGES } from '../tools/motion-chat-state.mjs';

const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-chat-state-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const record = (id, over = {}) => ({ schema: 1, id, revision: 1, state: 'thinking', kind: 'create', messages: [], events: [], nextSeq: 1, requests: {}, operation: { id: 'op', epoch: 1, owner: 'b', cancelRequested: false }, ...over });

test('chat ids are c + 12 hex; malformed ids never become paths', (t) => {
  assert.match(newChatId(), CHAT_ID);
  const s = createChatStore({ root: tmp(t) });
  for (const bad of ['../x', 'c0123', 'C0123456789AB', 'c0123456789ab/..', '', null]) assert.throws(() => s.get(bad), /no conversation/);
});

test('a crash before the rename leaves the old journal whole; after it, the new one; temp names are unique and 0600', (t) => {
  const root = tmp(t), file = path.join(root, 'a', 'chat.json');
  writeAtomic(file, { v: 1 });
  assert.throws(() => writeAtomic(file, { v: 2 }, { beforeRename: () => { throw new Error('power cut'); } }));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 1 });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['chat.json'], 'no temp file is left behind');
  writeAtomic(file, { v: 3 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 3 });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('update is a compare-and-write: revision rises by one; a throwing update writes nothing', (t) => {
  const s = createChatStore({ root: tmp(t), now: () => 'T' });
  const id = newChatId();
  s.create(record(id));
  assert.throws(() => s.create(record(id)), /already used/);
  const next = s.update(id, (c) => { c.state = 'clarifying'; return c; });
  assert.equal(next.revision, 2);
  assert.equal(s.get(id).updatedAt, 'T');
  assert.throws(() => s.update(id, () => { throw new Error('stale'); }), /stale/);
  assert.equal(s.get(id).revision, 2);
  assert.equal(s.update(id, () => null).revision, 2, 'no change, no write');
});

test('events keep sequence numbers across reloads and are bounded; messages are bounded', (t) => {
  const s = createChatStore({ root: tmp(t) });
  const id = newChatId();
  s.create(record(id));
  s.update(id, (c) => { for (let i = 0; i < MAX_EVENTS + 5; i++) pushEvent(c, 'T', { kind: 'phase', message: `e${i}` }); for (let i = 0; i < MAX_MESSAGES + 3; i++) c.messages.push({ role: 'user', text: `${i}` }); return c; });
  const c = createChatStore({ root: s.base.split('/out/')[0] }).get(id);
  assert.equal(c.events.length, MAX_EVENTS);
  assert.equal(c.events.at(-1).seq, MAX_EVENTS + 5);
  assert.equal(c.nextSeq, MAX_EVENTS + 6);
  assert.equal(c.messages.length, MAX_MESSAGES);
});

test('the request index answers exact retries; fingerprints ignore key order', (t) => {
  const s = createChatStore({ root: tmp(t) });
  const r = '4b1f6a52-9c1d-4f7e-8a2b-1c3d5e7f9a0b';
  assert.equal(s.readRequest(r), null);
  s.writeRequest(r, { fingerprint: fingerprint({ a: 1, b: 2 }), chatId: 'c0123456789ab' });
  assert.equal(s.readRequest(r.toUpperCase()).fingerprint, fingerprint({ b: 2, a: 1 }));
});

test('a symlinked or damaged journal is refused, never followed or rewritten', (t) => {
  const root = tmp(t), s = createChatStore({ root });
  const id = newChatId(), outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'chat.json'), JSON.stringify(record(id)));
  fs.mkdirSync(s.base, { recursive: true });
  fs.symlinkSync(outside, path.join(s.base, id));
  assert.throws(() => s.get(id), /link/);
  const id2 = newChatId();
  fs.mkdirSync(path.join(s.base, id2));
  fs.writeFileSync(path.join(s.base, id2, 'chat.json'), '{oops');
  assert.throws(() => s.get(id2), /damaged/);
  assert.equal(s.list().length, 0);
  assert.equal(fs.readFileSync(path.join(s.base, id2, 'chat.json'), 'utf8'), '{oops');
});
