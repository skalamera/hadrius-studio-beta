// M3 review store: paired journaled commits, history retention, recovery and spend receipts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readProject, commitProject, recoverProject, put, appendOperationSpend, HISTORY_LIMIT } from '../tools/motion-review.mjs';

function project(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'spec.json'), JSON.stringify({ name: 'Demo', scenes: [{ id: 'title', type: 'title' }, { id: 's09', type: 'step' }] }));
  fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify({ steps: [] }));
  return dir;
}

test('paired commit journals recovery and changes revision even restoring old content', (t) => {
  const dir = project(t), a = readProject(dir), b = commitProject(dir, a, { ...a.spec, name: 'New' }, a.script);
  const c = commitProject(dir, b, a.spec, a.script);
  assert.notEqual(b.version, a.version);
  assert.equal(c.revision, 2); assert.equal(c.meta.revision, 2); assert.equal(c.meta.nextScene, 10); assert.equal(c.meta.history.length, 2);
  fs.writeFileSync(path.join(dir, '.review-transaction.json'), JSON.stringify({ files: { 'spec.json': { ...c.spec, name: 'Recovered' }, 'script.json': { steps: [{ index: 0 }] }, 'review.json': c.meta } }));
  recoverProject(dir);
  assert.equal(readProject(dir).script.steps.length, 1); assert.equal(readProject(dir).spec.name, 'Recovered');
  assert.equal(fs.existsSync(path.join(dir, '.review-transaction.json')), false);
});

test('an interrupted commit recovers to the old pair or the whole new pair, at every write', (t) => {
  for (let failAt = 1; failAt <= 5; failAt++) {
    const dir = project(t), a = readProject(dir);
    let n = 0;
    const write = (p, v) => { n += 1; if (n === failAt) throw new Error('power cut'); put(p, v); };
    assert.throws(() => commitProject(dir, a, { ...a.spec, name: 'New' }, { steps: [{ index: 0, narration: 'x' }] }, { write }));
    const after = readProject(dir);
    const whole = after.spec.name === 'New' && after.script.steps.length === 1 && after.revision === 1;
    const old = after.spec.name === 'Demo' && after.script.steps.length === 0 && after.revision === 0;
    assert.ok(whole || old, `half a transaction after failure at write ${failAt}`);
    assert.equal(failAt >= 3, whole, `write ${failAt}: the journal decides which pair survives`);
  }
});

test('history keeps the newest 30 snapshots and the allocator never goes down', (t) => {
  const dir = project(t);
  let cur = readProject(dir);
  for (let i = 0; i < 31; i++) cur = commitProject(dir, cur, { ...cur.spec, name: `v${i}` }, cur.script, { meta: { ...cur.meta, nextScene: cur.meta.nextScene + (i === 3 ? 5 : 0) } });
  assert.equal(cur.meta.history.length, HISTORY_LIMIT);
  assert.equal(fs.readdirSync(path.join(dir, 'history')).length, HISTORY_LIMIT);
  assert.equal(cur.meta.nextScene, 15);
  cur = commitProject(dir, cur, cur.spec, cur.script, { meta: { ...cur.meta, nextScene: 1 } });
  assert.equal(cur.meta.nextScene, 15, 'a lower allocator is never written');
});

test('a non-history commit leaves history alone but still advances the revision', (t) => {
  const dir = project(t), a = readProject(dir), b = commitProject(dir, a, a.spec, a.script, { history: false });
  assert.equal(b.revision, 1); assert.deepEqual(b.meta.history, []);
  assert.ok(fs.existsSync(path.join(dir, 'history')));
});

test('corrupt metadata or journals refuse instead of resetting history', (t) => {
  const dir = project(t);
  fs.writeFileSync(path.join(dir, 'review.json'), '{oops');
  assert.throws(() => readProject(dir), /edit history could not be read/);
  fs.writeFileSync(path.join(dir, 'review.json'), JSON.stringify({ schema: 1, revision: -1, nextScene: 1, history: [], operations: {} }));
  assert.throws(() => readProject(dir), /edit history is invalid/);
  fs.writeFileSync(path.join(dir, 'review.json'), JSON.stringify({ schema: 1, revision: 0, nextScene: 1, history: ['../spec.json'], operations: {} }));
  assert.throws(() => readProject(dir), /edit history is invalid/);
  fs.rmSync(path.join(dir, 'review.json'));
  fs.writeFileSync(path.join(dir, '.review-transaction.json'), JSON.stringify({ files: { '../escape.json': {}, 'spec.json': {}, 'script.json': {}, 'review.json': {} } }));
  assert.throws(() => readProject(dir), /edit journal is invalid/);
  assert.equal(fs.existsSync(path.join(path.dirname(dir), 'escape.json')), false);
});

test('spend receipts: one entry per operation, cached is a zero entry, totals add, nothing double counts', (t) => {
  const dir = project(t);
  const e = (characters, cached = false) => ({ at: 'now', by: 'line', sceneId: 's01', voice: 'el:abcdefghijklmnopqrst', model: 'm', characters, cached });
  appendOperationSpend(dir, '00000000-0000-4000-8000-00000000000a', [e(9)]);
  appendOperationSpend(dir, '00000000-0000-4000-8000-00000000000a', [e(9)]);
  appendOperationSpend(dir, '00000000-0000-4000-8000-00000000000b', [e(4)]);
  const costs = appendOperationSpend(dir, '00000000-0000-4000-8000-00000000000c', [e(0, true)]);
  assert.equal(costs.characters, 9 + 4);
  assert.equal(costs.entries.length, 3);
  assert.deepEqual(costs.entries.map((x) => x.cached), [false, false, true]);
});
