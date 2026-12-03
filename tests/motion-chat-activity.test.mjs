// The chat's live activity buffer (tools/motion-chat-activity.mjs) on a real chat store in a temporary folder: throttled
// quiet writes (<= 1 per interval, revision untouched), caps (200 items, ~64KB), operation scoping and the GET shape.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChatStore } from '../tools/motion-chat-state.mjs';
import { createActivity, activityItem, capActivity, publicActivity, ACTIVITY_MAX_ITEMS, ACTIVITY_MAX_BYTES } from '../tools/motion-chat-activity.mjs';

const ID = 'c0123456789ab';
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-activity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let writes = 0;
  const store = createChatStore({ root, write: (f, v) => { writes++; fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v)); } });
  store.create({ schema: 1, id: ID, revision: 1, state: 'thinking', kind: 'create', messages: [], events: [], nextSeq: 1, requests: {}, operation: { id: 'op1', epoch: 1, owner: 'b', cancelRequested: false }, updatedAt: 'T0' });
  const clock = { t: 10_000 };
  const act = createActivity({ store, now: () => `at-${clock.t}`, tick: () => clock.t, intervalMs: 1000 });
  return { store, act, clock, writes: () => writes };
}

test('items are written at most once per interval, quietly, and the rest when the call ends', async (t) => {
  const { store, act, clock, writes } = setup(t);
  const base = writes();
  const p = act.progress(ID, 'op1', 'plan');
  p({ kind: 'tool', count: 'file', text: 'Reading a.tsx' });          // first item: written now
  assert.equal(writes() - base, 1);
  for (let i = 0; i < 20; i++) { clock.t += 10; p({ kind: 'tool', count: 'search', text: `Searching ${i}` }); }
  p({ kind: 'turn' });
  assert.equal(writes() - base, 1, 'no second write inside the interval');
  await new Promise((r) => setTimeout(r, 1100));                         // the pending timer writes once
  assert.equal(writes() - base, 2);
  clock.t += 2000;
  p({ kind: 'note', text: 'Done looking.' });
  act.done(ID);
  const c = store.get(ID);
  assert.equal(c.revision, 1, 'quiet: the revision does not move');
  assert.equal(c.updatedAt, 'T0', 'quiet: updatedAt does not move (the elapsed timer keeps its start)');
  assert.equal(c.activity.items.length, 22);
  assert.deepEqual(c.activity.counts, { files: 1, searches: 20, turns: 1 });
  assert.ok(c.activity.items.every((i) => i.purpose === 'plan'));
  assert.equal(c.activity.operationId, 'op1');
});

test('caps: the last 200 items and about 64KB', (t) => {
  const { store, act, clock } = setup(t);
  const p = act.progress(ID, 'op1', 'plan');
  for (let i = 0; i < 450; i++) { clock.t += 2000; p({ kind: 'note', text: `${i} ${'x'.repeat(390)}` }); }
  act.done(ID);
  const a = store.get(ID).activity;
  assert.ok(a.items.length <= ACTIVITY_MAX_ITEMS);
  assert.ok(JSON.stringify(a).length <= ACTIVITY_MAX_BYTES, String(JSON.stringify(a).length));
  assert.match(a.items.at(-1).text, /^449 /, 'the newest are kept');
  assert.equal(capActivity({ items: Array.from({ length: 500 }, (_, i) => ({ text: String(i) })) }).items.length, 200);
});

test('another operation\'s items never land on the chat, and GET shows only the current operation\'s activity', (t) => {
  const { store, act } = setup(t);
  act.progress(ID, 'op-old', 'plan')({ kind: 'note', text: 'stale' });
  assert.equal(store.get(ID).activity, undefined);
  act.progress(ID, 'op1', 'slide')({ kind: 'thinking', text: 'Looking at the slide.' });
  const c = store.get(ID);
  assert.deepEqual(publicActivity(c).items.map((i) => [i.kind, i.purpose]), [['thinking', 'slide']]);
  assert.equal(publicActivity({ ...c, operation: { id: 'op2' } }), null);
});

test('activityItem keeps text only, trims it, and drops unknown kinds', () => {
  assert.equal(activityItem({ kind: 'turn' }, 'plan', 'x'), null);
  assert.equal(activityItem({ kind: 'html', text: '<b>' }, 'plan', 'x'), null);
  assert.equal(activityItem({ kind: 'note', text: '   ' }, 'plan', 'x'), null);
  assert.deepEqual(activityItem({ kind: 'tool', text: ' Reading  a.tsx ', input: { token: 'secret' } }, 'plan', 'x'), { at: 'x', kind: 'tool', text: 'Reading a.tsx', purpose: 'plan' });
  assert.equal(activityItem({ kind: 'thinking', text: 'y'.repeat(900) }, 'p', 'x').text.length, 600);
  assert.equal(activityItem({ kind: 'note', text: 'n', purpose: 'draw-repair' }, 'draw', 'x').purpose, 'draw-repair');
});
