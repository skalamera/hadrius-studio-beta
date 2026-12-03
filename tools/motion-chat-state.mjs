// Hadrius Studio Motion chat (M5): the durable controller journal, out/_motion/_chats/<chatId>/chat.json.
//
// A chat exists before any project does, so its state lives here, not in a project folder; it never makes GET /motion
// list a draft. Every change is one synchronous read-compare-write (one bridge process, Node is single threaded, so
// that is the critical section): a unique temp file (mode 0600) is written, fsynced, renamed over chat.json and the
// directory fsynced before the caller answers. requestIds of new conversations and slide chats (which have no chat id
// yet) are indexed in _chats/_requests/<requestId>.json so an exact retry finds its original answer.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const CHAT_ID = /^c[0-9a-f]{12}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const MAX_MESSAGES = 40;
export const MAX_EVENTS = 1000;
export const ACTIVE = new Set(['thinking', 'capturing', 'drawing', 'building', 'applying', 'cancelling']);
export const TERMINAL = new Set(['ready', 'applied', 'refused', 'cancelled', 'failed', 'interrupted']);

export const newChatId = () => `c${crypto.randomBytes(6).toString('hex')}`;
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
export const fingerprint = (v) => crypto.createHash('sha256').update(JSON.stringify(canon(v))).digest('hex');

export class StoreError extends Error {
  constructor(status, code, message) { super(message); Object.assign(this, { status, code }); }
}

// write: injectable for crash tests. Never a fixed temp name; never a partial chat.json.
export function writeAtomic(file, value, { beforeRename = null } = {}) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(file)}.${crypto.randomBytes(8).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(value, null, 1));
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    beforeRename?.();
    fs.renameSync(tmp, file);
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closing a failed write */ }
    fs.rmSync(tmp, { force: true });
  }
  try { const d = fs.openSync(dir, 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch { /* a directory fsync is best effort on some file systems */ }
}

export function createChatStore({ root, now = () => new Date().toISOString(), write = writeAtomic } = {}) {
  const base = path.join(root, 'out', '_motion', '_chats');
  const reqDir = path.join(base, '_requests');
  const fileOf = (id) => {
    if (typeof id !== 'string' || !CHAT_ID.test(id)) throw new StoreError(404, 'not_found', 'There is no conversation with that id on this Mac.');
    return path.join(base, id, 'chat.json');
  };
  const safeDir = (dir) => {
    // A symlinked chat folder or journal is never followed.
    try { if (fs.lstatSync(dir).isSymbolicLink()) throw new StoreError(409, 'damaged', 'This conversation cannot be opened: its folder is a link.'); } catch (e) { if (e instanceof StoreError) throw e; }
  };

  function get(id) {
    const f = fileOf(id);
    safeDir(path.dirname(f));
    let text;
    try { if (fs.lstatSync(f).isSymbolicLink()) throw new StoreError(409, 'damaged', 'This conversation cannot be opened: its journal is a link.'); text = fs.readFileSync(f, 'utf8'); }
    catch (e) { if (e instanceof StoreError) throw e; if (e.code === 'ENOENT') return null; throw new StoreError(409, 'damaged', 'This conversation could not be read.'); }
    try { const c = JSON.parse(text); if (c?.schema === 1 && c.id === id) return c; } catch { /* below */ }
    throw new StoreError(409, 'damaged', 'This conversation could not be read: its journal is damaged.');
  }

  function create(record) {
    const f = fileOf(record.id);
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    try { fs.mkdirSync(path.dirname(f), { mode: 0o700 }); } catch { throw new StoreError(409, 'conflict', 'That conversation id is already used.'); }
    write(f, record);
    return record;
  }

  // fn(copy) mutates/returns the next record, or throws. The revision always rises by one; the write is durable on return.
  // { quiet: true } (the live activity display only): the same single read-compare-write, but revision and updatedAt
  // stay as they were, so showing what Claude is doing never makes a cancel or an answer "stale".
  function update(id, fn, { quiet = false } = {}) {
    const cur = get(id);
    if (!cur) throw new StoreError(404, 'not_found', 'There is no conversation with that id on this Mac.');
    const next = fn(structuredClone(cur)) || null;
    if (!next) return cur;
    next.revision = quiet ? cur.revision : cur.revision + 1;
    next.updatedAt = quiet ? cur.updatedAt : now();
    if (next.messages.length > MAX_MESSAGES) next.messages = next.messages.slice(-MAX_MESSAGES);
    if (next.events.length > MAX_EVENTS) next.events = next.events.slice(-MAX_EVENTS);
    write(fileOf(id), next);
    return next;
  }

  function list() {
    let names = [];
    try { names = fs.readdirSync(base).filter((n) => CHAT_ID.test(n)); } catch { return []; }
    const out = [];
    for (const n of names) { try { const c = get(n); if (c) out.push(c); } catch { /* a damaged journal is skipped, never rewritten */ } }
    return out;
  }

  // requestId index for requests that have no chat id yet (new conversation, slide chat).
  const reqFile = (requestId) => path.join(reqDir, `${requestId.toLowerCase()}.json`);
  function readRequest(requestId) {
    try { return JSON.parse(fs.readFileSync(reqFile(requestId), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw new StoreError(409, 'damaged', 'The record of that request could not be read.'); }
  }
  function writeRequest(requestId, record) { write(reqFile(requestId), record); }

  return { base, get, create, update, list, readRequest, writeRequest };
}

// One event appended to a record (mutates it): { seq, at, kind, stepId, message, status }.
export function pushEvent(chat, at, { kind, stepId = null, message = '', status = null }) {
  const e = { seq: chat.nextSeq, at, kind, stepId, message: String(message).slice(0, 400), status };
  chat.nextSeq += 1;
  chat.events.push(e);
  return e;
}
