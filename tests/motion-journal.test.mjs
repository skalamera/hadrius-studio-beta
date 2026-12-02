// M6 Phase 0A: the durable publish journal (tools/motion-journal.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openMotionJournal, listInterruptedMotionPublishes, setFsyncForTests, writeDurableJson } from '../tools/motion-journal.mjs';

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-journal-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  return { root, id, file: path.join(root, 'out/_motion/Demo/publish', id, 'journal.json') };
}

test('intent is durable before a provider fails; discovery is read-only', async (t) => {
  const x = setup(t), journal = openMotionJournal(x.file);
  journal.set('startedAt', '2026-12-01T00:00:00.000Z'); journal.set('publishId', x.id);
  journal.set('drive', { intent: 'replace', fileId: 'D1', done: false });
  let calls = 0;
  await assert.rejects(async () => { calls++; assert.equal(openMotionJournal(x.file).get('drive').intent, 'replace'); throw new Error('provider failure'); }, /provider failure/);
  assert.equal(calls, 1);
  const before = fs.readFileSync(x.file), mtime = fs.statSync(x.file).mtimeMs;
  const found = listInterruptedMotionPublishes(x.root, 'Demo');
  assert.deepEqual(found.map((f) => [f.publishId, f.status]), [[x.id, 'interrupted']]);
  assert.deepEqual(fs.readFileSync(x.file), before); assert.equal(fs.statSync(x.file).mtimeMs, mtime);
  journal.merge('drive', { done: true }); assert.equal(openMotionJournal(x.file).get('drive').done, true);
  journal.set('finished', { status: 'published' });
  assert.deepEqual(listInterruptedMotionPublishes(x.root, 'Demo'), []);
  journal.set('finished', { status: 'failed', rollback: { ok: false } });
  assert.equal(listInterruptedMotionPublishes(x.root, 'Demo')[0].status, 'recovery_required');
});

test('a corrupt journal is a hold, never an empty attempt', (t) => {
  const x = setup(t); fs.mkdirSync(path.dirname(x.file), { recursive: true }); fs.writeFileSync(x.file, '{');
  assert.throws(() => openMotionJournal(x.file));
  assert.equal(listInterruptedMotionPublishes(x.root, 'Demo')[0].status, 'corrupt');
  assert.throws(() => listInterruptedMotionPublishes(x.root, '../x'), /Invalid/);
});

test('a failed flush throws before the caller reaches its provider call, and leaves no temp file', (t) => {
  const x = setup(t);
  setFsyncForTests(() => { throw new Error('EIO: fsync failed'); });
  t.after(() => setFsyncForTests(null));
  let provider = 0;
  assert.throws(() => { openMotionJournal(x.file).set('drive', { intent: 'upload' }); provider++; }, /fsync/);
  assert.equal(provider, 0);
  assert.equal(fs.existsSync(x.file), false);
  assert.deepEqual(fs.readdirSync(path.dirname(x.file)).filter((f) => f.endsWith('.tmp')), []);
  setFsyncForTests(null);
  writeDurableJson(x.file, { ok: 1 });
  assert.deepEqual(JSON.parse(fs.readFileSync(x.file, 'utf8')), { ok: 1 });
});
