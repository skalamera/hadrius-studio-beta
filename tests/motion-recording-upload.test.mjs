// M6: original captures are shared under their replay key (media.pre) from the frozen project copy, and read back.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMotionRecordingUploader } from '../tools/motion-recording-upload.mjs';

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-recording-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const drive = new Map(), writes = [];
  const upload = createMotionRecordingUploader({
    uploadRecording: async (id, dir, files) => { for (const f of files) { writes.push(f); drive.set(f, fs.readFileSync(path.join(dir, f))); } },
    downloadRecording: async (id, dir, files) => { fs.mkdirSync(dir, { recursive: true }); for (const f of files) fs.writeFileSync(path.join(dir, f), drive.get(f)); },
  });
  return { root, drive, writes, upload };
}
const script = { name: 'Demo', recording: { id: 'rec-test' }, steps: [{ media: { pre: 'step_motion_s03.png' }, motionSceneId: 's03', motionCapture: 'assets/captures/step_motion_s03.png' }, { media: { pre: 'step_x.png' }, capture: false }] };

test('a copied slide\'s capture is materialized from its project-owned original and read back', async (t) => {
  const x = setup(t), raw = Buffer.from('synthetic PNG bytes'), source = path.join(x.root, 'frozen.png');
  fs.writeFileSync(source, raw);
  const r = await x.upload(script, { jdir: path.join(x.root, 'job'), snapshot: { 'out/_motion/Demo/assets/captures/step_motion_s03.png': source }, name: 'Demo' });
  assert.deepEqual([r.files, x.writes], [1, ['step_motion_s03.png']]);
  assert.deepEqual(x.drive.get('step_motion_s03.png'), raw);
});

test('a missing original fails before any recording-store write; a bad readback fails loudly', async (t) => {
  const x = setup(t);
  await assert.rejects(x.upload(script, { jdir: path.join(x.root, 'job'), snapshot: {}, name: 'Demo' }), /not part of what was reviewed/);
  assert.equal(x.writes.length, 0);
  const source = path.join(x.root, 'frozen.png'); fs.writeFileSync(source, 'a');
  const bad = createMotionRecordingUploader({ uploadRecording: async () => {}, downloadRecording: async (id, dir, files) => { fs.mkdirSync(dir, { recursive: true }); for (const f of files) fs.writeFileSync(path.join(dir, f), 'other'); } });
  await assert.rejects(bad(script, { jdir: path.join(x.root, 'job2'), snapshot: { 'out/_motion/Demo/assets/captures/step_motion_s03.png': source }, name: 'Demo' }), /did not read back intact/);
});
