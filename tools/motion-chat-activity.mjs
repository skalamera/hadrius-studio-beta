// Hadrius Studio Motion chat: what Claude is doing, live (the "Claude is thinking" line's status and its details list).
//
// The strict runner reports progress items while Claude works (tools/coverage-scan.mjs streamActivity: a tool it used,
// a file it read, its interim notes, thinking, a tool error, a new turn). They are kept on the chat record as
// `activity` = { operationId, items: [{ at, kind: 'tool'|'note'|'thinking'|'error', text, purpose }], counts: { files,
// searches, turns }, startedAt, updatedAt } for the chat's CURRENT operation only, capped at the last 200 items and about
// 64KB, and kept after the operation finishes or fails so the chat can still show what Claude did.
//
// Writes go through the chat store's one synchronous read-compare-write (motion-chat-state.mjs update, quiet: revision
// and updatedAt unchanged, so a cancel or an answer never turns "stale" because of it), at most once per interval (1s)
// per chat; whatever is buffered is written when the call returns or fails (flush). Only text is kept: tool names,
// repo-relative paths, queries and Claude's own words, never tool inputs, secrets or file contents.
export const ACTIVITY_MAX_ITEMS = 200;
export const ACTIVITY_MAX_BYTES = 64 * 1024;
export const ACTIVITY_INTERVAL_MS = 1000;
const KINDS = new Set(['tool', 'note', 'thinking', 'error']);
const zero = () => ({ files: 0, searches: 0, turns: 0 });

/** One runner item -> a stored item, or null (a turn marker or an empty/unknown item is not listed). */
export function activityItem(raw, purpose, at) {
  if (!raw || typeof raw !== 'object' || !KINDS.has(raw.kind)) return null;
  const text = String(raw.text ?? '').replace(/\s+/g, ' ').trim().slice(0, raw.kind === 'thinking' ? 600 : 400);
  if (!text) return null;
  const p = String(raw.purpose || purpose || '').replace(/[^\w-]/g, '').slice(0, 40);
  return { at, kind: raw.kind, text, purpose: p || null };
}

/** The last 200 items, then the oldest dropped until the whole activity is under ~64KB. */
export function capActivity(a) {
  const out = { ...a, items: (a.items || []).slice(-ACTIVITY_MAX_ITEMS) };
  while (out.items.length && JSON.stringify(out).length > ACTIVITY_MAX_BYTES) out.items = out.items.slice(Math.max(1, Math.ceil(out.items.length / 10)));
  return out;
}

/** The GET shape: only the current operation's activity (an earlier turn's would describe other work), else null. */
export function publicActivity(c) {
  const a = c?.activity;
  if (!a || !c.operation || a.operationId !== c.operation.id) return null;
  return { items: a.items || [], counts: { ...zero(), ...(a.counts || {}) }, startedAt: a.startedAt || null, updatedAt: a.updatedAt || null };
}

export function createActivity({ store, now = () => new Date().toISOString(), tick = () => Date.now(), intervalMs = ACTIVITY_INTERVAL_MS } = {}) {
  const pending = new Map();   // chatId -> { opId, items, counts, dirty, timer, last }

  function flush(id) {
    const b = pending.get(id);
    if (!b) return;
    if (b.timer) { clearTimeout(b.timer); b.timer = null; }
    if (!b.dirty) return;
    const { opId, items, counts } = b;
    Object.assign(b, { items: [], counts: zero(), dirty: false, last: tick() });
    try {
      store.update(id, (c) => {
        if (c.operation?.id !== opId) return null;               // a later operation owns the chat now
        const at = now();
        const prev = c.activity?.operationId === opId ? c.activity : { operationId: opId, items: [], counts: zero(), startedAt: items[0]?.at || at };
        const sum = { ...zero(), ...(prev.counts || {}) };
        for (const k of Object.keys(sum)) sum[k] += counts[k] || 0;
        c.activity = capActivity({ ...prev, items: [...(prev.items || []), ...items], counts: sum, updatedAt: at });
        return c;
      }, { quiet: true });
    } catch { /* the display only: a failed write never fails Claude's call */ }
  }

  /** onProgress for one call of chat `id`'s operation `opId`; items are tagged with `purpose` unless they carry one. */
  function progress(id, opId, purpose) {
    return (raw) => {
      let b = pending.get(id);
      if (b && b.opId !== opId) { flush(id); b = null; }
      if (!b) { b = { opId, items: [], counts: zero(), dirty: false, timer: null, last: 0 }; pending.set(id, b); }
      if (raw?.kind === 'turn') { b.counts.turns += 1; b.dirty = true; }
      else {
        const item = activityItem(raw, purpose, now());
        if (!item) return;
        b.items.push(item);
        if (b.items.length > ACTIVITY_MAX_ITEMS) b.items = b.items.slice(-ACTIVITY_MAX_ITEMS);
        if (raw.count === 'file') b.counts.files += 1;
        else if (raw.count === 'search') b.counts.searches += 1;
        b.dirty = true;
      }
      const wait = intervalMs - (tick() - b.last);
      if (wait <= 0) flush(id);
      else if (!b.timer) { b.timer = setTimeout(() => flush(id), wait); b.timer.unref?.(); }
    };
  }

  /** The call ended (answer, failure or cancel): write what is buffered now, before the caller's own transition. */
  function done(id) { flush(id); }

  return { progress, flush, done };
}
