// M7 P5: range kernel, derived scope from synthetic player traces, encoder guard pins, trace collection (fake browser).
// Synthetic timing/state data only: no Chromium, no render.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { frameRuns, partitionFrames, deriveMotionScope, encoderGuardProfile, playerStateTrace, ENCODER_GUARDS } from '../../tools/drift/motion-scope.mjs';
import { MotionHold, sha256 } from '../../tools/drift/motion-contracts.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const holds = (fn, code) => assert.throws(fn, (e) => e instanceof MotionHold && e.code === code, code);

test('ranges are half open, exhaustive and disjoint', () => {
  assert.deepEqual(partitionFrames(8, [2, 3, 5, 3]), { dirty: [[2, 4], [5, 6]], protected: [[0, 2], [4, 5], [6, 8]] });
  assert.deepEqual(frameRuns([]), []);
});
test('an all-frame exemption cannot certify anything', () => {
  holds(() => partitionFrames(3, [0, 1, 2]), 'motion_no_protected_frames');
  holds(() => partitionFrames(3, [3]), 'motion_scope_out_of_bounds');
  holds(() => partitionFrames(0, []), 'motion_frame_coverage_missing');
  holds(() => frameRuns([-1]), 'motion_scope_out_of_bounds');
});

// ---- synthetic world: title (1 s) + six steps of 2 s each, fps 10, scenes back to back ----
const FPS = 10;
function spec({ targets = {}, sources = {} } = {}) {
  const scenes = [{ id: 'title', type: 'title', dur: 1 }];
  for (let i = 1; i <= 6; i++) { const id = `s0${i}`; scenes.push({ id, type: 'step', source: sources[id] || 'capture', dur: 2, image: `${id}.png`, target: targets[id] === undefined ? { x: 10, y: 10, width: 40, height: 20 } : targets[id] }); }
  return { fps: FPS, scenes };
}
function trace(sp, { dirty = {}, timing = {}, transitions = {} } = {}) {
  let t = 0;
  const scenes = sp.scenes.map((s) => { const r = { id: s.id, type: s.type, start: t, end: t + s.dur, out: t + s.dur, voiceAt: null, audio: null, audioDur: 0, transition: transitions[s.id] || 'plain', transitionDur: 0, ...(timing[s.id] || {}) }; t += s.dur; return r; });
  const frames = Math.ceil(t * FPS), states = [], visible = [];
  for (let f = 0; f < frames; f++) { const k = scenes.findLastIndex((s) => s.start <= f / FPS); states.push(dirty[f] ? `d${f}` : `s${f}`); visible.push([scenes[k].id]); }
  return { schema: 1, kind: 'motion-player-trace', fps: FPS, frames, timeline: { total: t, fps: FPS, scenes }, states, visible };
}
const range = (a, b) => Object.fromEntries(Array.from({ length: b - a }, (_, i) => [a + i, true]));
const enc = { ...ENCODER_GUARDS, sha256: 'e'.repeat(64) };
const kf = (n, every = 25) => Array.from({ length: Math.ceil(n / every) }, (_, i) => i * every);
// body 130 frames; content offset 1.0 s -> 10 frames; final = 10 + 130 + 10 = 150
const base = (o = {}) => ({ baseSpec: spec(), nextSpec: spec(), encoder: enc, finalFrames: 150, keyframes: { published: kf(150), candidate: kf(150) }, contentOffset: 1, workers: 4, ...o });

test('changed screenshot: dirty = its own interval + derived encoder guard; everything else protected', () => {
  const b = trace(spec()), n = trace(spec(), { dirty: range(50, 70) });            // s03 is on screen 5..7 s = frames 50..69
  const s = deriveMotionScope({ ...base(), baseTrace: b, nextTrace: n, changed: ['s03'] });
  assert.deepEqual(s.body.visualDirty, [[50, 70]]);
  // 4 chunks of 33: [50,70) lies in chunk 1 [33,66) and chunk 2 [66,99) -> stage1 [37, 99); +10 offset +/-1 -> [46, 110); -43 -> 3; next keyframe 125
  assert.deepEqual(s.body.stage1Dirty, [[37, 99]]);
  assert.deepEqual(s.dirty, [[3, 125]]); assert.deepEqual(s.protected, [[0, 3], [125, 150]]);
  assert.deepEqual(Object.keys(s.body.attribution), ['s03: approved scene']);
  assert.match(s.policyHash, /^[a-f0-9]{64}$/);
});

test('a worker boundary extends the guard to the end of the chunk, never the whole video', () => {
  const b = trace(spec()), n = trace(spec(), { dirty: range(120, 125) });           // s06, chunk 3 [99,130)
  const s = deriveMotionScope({ ...base({ finalFrames: 300, keyframes: { published: kf(300, 100), candidate: kf(300, 100) } }), baseTrace: b, nextTrace: n, changed: ['s06'] });
  assert.deepEqual(s.body.stage1Dirty, [[107, 130]]);
  assert.deepEqual(s.dirty, [[73, 200]]);
});

test('unexplained changes, drawn/title dependencies, retiming and caller-chosen scope hold', () => {
  const b = trace(spec());
  // a frame of an unrelated hold changed
  holds(() => deriveMotionScope({ ...base(), baseTrace: b, nextTrace: trace(spec(), { dirty: { ...range(50, 70), 100: true } }), changed: ['s03'] }), 'motion_scope_expansion_required');
  // the title changed
  holds(() => deriveMotionScope({ ...base(), baseTrace: b, nextTrace: trace(spec(), { dirty: { 3: true } }), changed: ['s03'] }), 'motion_scope_expansion_required');
  // timing of any scene changed (visual-only repair)
  holds(() => deriveMotionScope({ ...base(), baseTrace: b, nextTrace: trace(spec(), { dirty: range(50, 70), timing: { s05: { voiceAt: 9.1 } } }), changed: ['s03'] }), 'motion_retime_scope_unproved');
  // altered fps / frame count
  holds(() => deriveMotionScope({ ...base(), baseTrace: b, nextTrace: { ...trace(spec()), fps: 30 }, changed: ['s03'] }), 'motion_retime_scope_unproved');
  // transition re-chosen on an unrelated scene
  holds(() => deriveMotionScope({ ...base(), baseTrace: b, nextTrace: trace(spec(), { dirty: range(50, 70), transitions: { s06: 'soft' } }), changed: ['s03'] }), 'motion_scope_expansion_required');
  // a keyframe moved outside the dirty region
  holds(() => deriveMotionScope({ ...base({ keyframes: { published: kf(150), candidate: [...kf(150), 140] } }), baseTrace: b, nextTrace: trace(spec(), { dirty: range(50, 70) }), changed: ['s03'] }), 'motion_scope_expansion_required');
  // nothing changed visually = no repair
  holds(() => deriveMotionScope({ ...base(), baseTrace: b, nextTrace: trace(spec()), changed: ['s03'] }), 'motion_noop');
  holds(() => deriveMotionScope({ ...base(), baseTrace: b, nextTrace: trace(spec()), changed: [] }), 'motion_noop');
  // every frame dirty: never certifiable
  holds(() => deriveMotionScope({ ...base({ finalFrames: 131, keyframes: { published: [0], candidate: [0] } }), baseTrace: b, nextTrace: trace(spec(), { dirty: range(10, 30) }), changed: ['s01'] }), 'motion_no_protected_frames');
  holds(() => deriveMotionScope({ ...base({ workers: 2 }), baseTrace: b, nextTrace: trace(spec(), { dirty: range(50, 70) }), changed: ['s03'] }), 'motion_workers_unpinned');
  holds(() => deriveMotionScope({ ...base({ keyframes: null }), baseTrace: b, nextTrace: trace(spec(), { dirty: range(50, 70) }), changed: ['s03'] }), 'motion_encoder_guard_unmeasured');
});

test('neighbouring transition re-chosen by the changed screenshot is an explicit, bounded chain effect', () => {
  const b = trace(spec()), n = trace(spec(), { dirty: range(50, 75), transitions: { s04: 'soft' } });   // s04 on screen 7..9 s
  const s = deriveMotionScope({ ...base(), baseTrace: b, nextTrace: n, changed: ['s03'] });
  assert.ok(Object.keys(s.body.attribution).some((k) => k.startsWith('s04: transition into s04')));
});

test('a moved box hands off the camera (next step) and the pointer (next highlighted step, skipping unboxed ones)', () => {
  const targets = { s04: null, s05: null };                                        // s04/s05 unboxed: the pointer goes to s06
  const moved = spec({ targets }); moved.scenes.find((s) => s.id === 's03').target = { x: 99, y: 10, width: 40, height: 20 };
  const b = trace(spec({ targets })), n = trace(moved, { dirty: { ...range(50, 75), ...range(110, 115) } });
  const s = deriveMotionScope({ ...base({ baseSpec: spec({ targets }), nextSpec: moved }), baseTrace: b, nextTrace: n, changed: ['s03'] });
  const why = Object.keys(s.body.attribution);
  assert.ok(why.some((k) => k === 's04: camera hand-off from s03'), why.join());
  assert.ok(why.some((k) => k === 's06: pointer path from s03'), why.join());
  // the same dirty frames without a moved box are not allowed (no chain effect to explain them)
  holds(() => deriveMotionScope({ ...base({ baseSpec: spec({ targets }), nextSpec: spec({ targets }) }), baseTrace: b, nextTrace: n, changed: ['s03'] }), 'motion_scope_expansion_required');
  // a chain effect onto a drawn slide holds the repair
  const drawnNext = spec({ targets, sources: { s04: 'drawn' } }), drawnMoved = structuredClone(drawnNext); drawnMoved.scenes.find((x) => x.id === 's03').target = { x: 99, y: 10, width: 40, height: 20 };
  holds(() => deriveMotionScope({ ...base({ baseSpec: drawnNext, nextSpec: drawnMoved }), baseTrace: b, nextTrace: n, changed: ['s03'] }), 'motion_scope_expansion_required');
});

test('encoder guard is pinned to the real renderer source; a changed encode graph is unmeasured', () => {
  const src = fs.readFileSync(path.join(REPO, 'tools', 'motion-render.mjs'), 'utf8');
  const p = encoderGuardProfile(src);
  assert.equal(p.stage1.lookahead, 10); assert.equal(p.stage2.lookahead, 40); assert.match(p.sha256, /^[a-f0-9]{64}$/);
  holds(() => encoderGuardProfile(src.replace("'-preset', 'medium'", "'-preset', 'slow'")), 'motion_encoder_guard_unmeasured');
  holds(() => encoderGuardProfile(src.replace('BUMPER_XF = 0.65', 'BUMPER_XF = 0.5')), 'motion_encoder_guard_unmeasured');
});

test('playerStateTrace reads the pinned page frame by frame and maps every image to its bytes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-trace-'));
  fs.writeFileSync(path.join(root, 'a.png'), 'A'); fs.writeFileSync(path.join(root, 'preview.html'), '<html>');
  const sp = { fps: 10, width: 4, height: 2, scenes: [{ id: 's01', type: 'step', image: 'a.png' }] };
  const url = pathToFileURL(path.join(root, 'a.png')).href;
  let seen = null;
  const fakeBrowser = (unmapped = false) => async () => ({ close: async () => {}, page: {
    goto: async () => {}, evaluate: async (fn, arg) => {
      if (!arg) return String(fn).includes('timeline') ? { total: 0.5, scenes: [{ id: 's01' }] } : true;
      seen = arg; return Array.from({ length: arg.frames }, (_, f) => [JSON.stringify(['IMG', unmapped ? `unmapped:${url}` : arg.images[url], f]), ['s01']]);
    } } });
  const t = await playerStateTrace({ previewPath: path.join(root, 'preview.html'), spec: sp, root, browserOpen: fakeBrowser() });
  assert.equal(t.frames, 5); assert.equal(seen.fps, 10); assert.equal(seen.images[url], sha256(Buffer.from('A')));
  assert.equal(new Set(t.states).size, 5); assert.deepEqual(t.visible, Array(5).fill(['s01']));
  await assert.rejects(playerStateTrace({ previewPath: path.join(root, 'preview.html'), spec: sp, root, browserOpen: fakeBrowser(true) }), (e) => e.code === 'motion_trace_invalid');
});
