// Hadrius Studio Motion (M6): the durable journal a publish writes before and after every outside change.
// Import-safe: nothing is written until a function is called. Every write is a temp file + fsync + rename + directory
// fsync, so a crash leaves the old journal or the new one, never half of one. A journal that cannot be read is an
// operational hold (manual reconciliation), never an empty "nothing happened" attempt.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const NAME = /^[A-Za-z0-9][\w.-]*$/;
const PUBLISH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// fsync is injectable so a test can prove a failed flush stops a publish before any provider call.
let fsyncImpl = (fd) => fs.fsyncSync(fd);
export function setFsyncForTests(fn) { fsyncImpl = fn || ((fd) => fs.fsyncSync(fd)); }

export function syncFile(file) {
  const fd = fs.openSync(file, 'r');
  try { fsyncImpl(fd); } finally { fs.closeSync(fd); }
}
export function syncDir(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fsyncImpl(fd); } finally { fs.closeSync(fd); }
}
/** Bytes (string or Buffer) written durably. */
export function writeDurable(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temp, 'wx', 0o600);
    try { fs.writeFileSync(fd, data); fsyncImpl(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
  syncDir(path.dirname(file));
}
export const writeDurableJson = (file, value) => writeDurable(file, JSON.stringify(value, null, 2) + '\n');

export function openMotionJournal(file, { now = () => new Date().toISOString() } = {}) {
  let state = {};
  if (fs.existsSync(file)) {
    state = JSON.parse(fs.readFileSync(file, 'utf8'));          // throws on a truncated journal: a hold
    if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('This publish journal is not valid, so it needs a manual check before anything else is done.');
  }
  const save = () => { state.updatedAt = now(); writeDurableJson(file, state); };
  return {
    file,
    get state() { return state; },
    get: (key) => state[key],
    set(key, value) { state[key] = value; save(); return value; },
    merge(key, value) { state[key] = { ...(state[key] || {}), ...value }; save(); return state[key]; },
  };
}

/** Read-only: publishes of this project that did not finish, or whose undo did not finish. GET-safe. */
export function listInterruptedMotionPublishes(root, name) {
  if (typeof name !== 'string' || !NAME.test(name)) throw new Error('Invalid Motion name.');
  const dir = path.join(root, 'out', '_motion', name, 'publish');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((id) => PUBLISH_ID.test(id)).flatMap((id) => {
    const file = path.join(dir, id, 'journal.json');
    if (!fs.existsSync(file)) return [];
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!j.startedAt) return [];
      if (!j.finished) return [{ publishId: id, startedAt: j.startedAt, status: 'interrupted' }];
      if (j.finished.status === 'failed' && j.finished.rollback && !j.finished.rollback.ok) return [{ publishId: id, startedAt: j.startedAt, status: 'recovery_required' }];
      // A certified (drift) publish waiting for promotion, or one that could not be promoted: other publishes hold.
      if (['awaiting_promotion', 'published-but-unpromoted'].includes(j.finished.status)) return [{ publishId: id, startedAt: j.startedAt, status: j.finished.status }];
      return [];
    } catch { return [{ publishId: id, status: 'corrupt', requiresManualReconciliation: true }]; }
  }).sort((a, b) => String(a.startedAt || '').localeCompare(String(b.startedAt || '')));
}
