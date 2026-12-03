// M5 Task 12: the trusted drawn-media seam of M2's draft builder. A drawn screen becomes a slide only from Studio's own
// server-made manifest (the internal preparedDrawn dependency), never from a request body; captured steps are built
// exactly as before. Fakes only: a stand-in Python builder, no network, no TTS.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildDraft, planSlides, planChatSlides, checkDrawnRecord } from '../tools/motion-build.mjs';

const VOICE = 'el:vTckqxNLVCsRq5sZsOrw', ID = 'd0123456789ab', AT = '2026-12-02T10:00:00.000Z';
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// A minimal PNG header with a real IHDR size (the builder reads width/height from it).
const png = (w, h, salt = '') => { const b = Buffer.alloc(33); SIG.copy(b, 0); b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'latin1'); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return Buffer.concat([b, Buffer.from(salt)]); };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-chat-build-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rec = path.join(root, 'out', '_recordings', 'rec-1');
  fs.mkdirSync(rec, { recursive: true });
  for (const f of ['step_a.png', 'step_b.png']) fs.writeFileSync(path.join(rec, f), png(1600, 900, f));
  const url = 'https://app.hadrius.com/people', hint = (x, y, w, h) => ({ bbox: { x, y, w, h }, viewport: { w: 1600, h: 900 } });
  const drawnPng = png(1600, 900, 'drawn');
  const s = sha(drawnPng), key = `step_drawn_${s.slice(0, 16)}.png`;
  const record = { png: drawnPng, sha256: s, target: { x: 1400, y: 100, width: 150, height: 36 }, viewport: { width: 1600, height: 900 }, html: '<p data-target>x</p>', reason: 'The capture could not reach this screen: the dialog never opened', references: [{ kind: 'source', file: 'apps/hadrius-app/src/a.tsx', startLine: 1, endLine: 2, sha256: 'f'.repeat(64) }], label: 'Drawn, not captured', planStepId: 'p03' };
  const script = { name: 'Add an employee', title: 'Add an employee', recording: { id: 'rec-1' }, environment: { startUrl: url }, steps: [
    { index: 0, action: 'navigate', route: '/people', url, captureId: 'a', media: { pre: 'step_a.png' }, narration: 'Start here.', caption: 'Start', capture: true },
    { index: 1, action: 'click', route: '/people', url, captureId: 'b', media: { pre: 'step_b.png' }, target: { role: 'button', name: 'Add', hint: hint(10, 20, 30, 40) }, narration: 'Click Add.', caption: 'Add', capture: true },
    { index: 2, action: 'view', route: '/people/new', url, captureId: `drawn_${s.slice(0, 16)}`, capture: false, drawn: true, drawnReason: record.reason, planStepId: 'p03', narration: 'Fill in the form.', caption: 'The form' },
  ] };
  return { root, rec, script, record, key };
}
function python(calls) {
  return async (request) => {
    calls.push(request);
    const put = (rel, data) => { const p = path.join(request.dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); };
    const slides = request.steps.map((st) => {
      const from = request.drawnSources?.[st.id] ? path.join(request.dir, request.drawnSources[st.id]) : path.join(request.recordingDir, st.media.pre);
      put(`assets/slides/${st.id}.png`, fs.readFileSync(from));
      const b = st.target?.bbox || st.target?.hint?.bbox;
      return { id: st.id, image: `assets/slides/${st.id}.png`, target: b ? { x: b.x, y: b.y, width: b.w, height: b.h } : null, viewport: { width: 1600, height: 900 }, narration: st.narration || '', caption: st.caption || '', route: st.route, action: st.action, audio: null, audioDur: 0, dur: 2, characters: 0, cached: false };
    });
    put('assets/cards/logo_card.mp4', 'l'); put('assets/cards/support_card.mp4', 's');
    return { ok: true, voice: request.voice, model: 'eleven_multilingual_v2', voiceFilter: '', slides, cards: { logo: 'assets/cards/logo_card.mp4', support: 'assets/cards/support_card.mp4' } };
  };
}
const make = (root, script, calls, deps = {}, req = {}) => buildDraft({ script, voice: VOICE, language: 'en', output: 'video', module: 'People', narrate: false, operationId: crypto.randomUUID(), ...req },
  { root, id: ID, runPython: python(calls), now: () => AT, alive: () => false, ...deps });

test('captured + drawn: the drawn slide is in order, fitted from assets/drawn/<sha>.png, labelled with its provenance', async (t) => {
  const { root, script, record, key } = setup(t);
  const calls = [];
  const r = await make(root, script, calls, { preparedDrawn: new Map([[key, record]]) });
  const steps = r.spec.scenes.filter((s) => s.type === 'step');
  assert.deepEqual(steps.map((s) => [s.id, s.source]), [['s01', 'capture'], ['s02', 'capture'], ['s03', 'drawn']]);
  const d = steps[2];
  assert.equal(d.stepId, key);
  assert.deepEqual(d.target, record.target);
  assert.deepEqual(Object.keys(d.drawn).sort(), ['html', 'image', 'label', 'reason', 'references']);
  assert.equal(d.drawn.label, 'Drawn, not captured');
  assert.equal(d.drawn.reason, record.reason);
  assert.equal(d.drawn.image, `out/_motion/_drafts/${ID}/assets/drawn/${record.sha256}.png`);
  assert.equal(d.narration, 'Fill in the form.');
  assert.ok(!('accepted' in d.drawn), 'no acceptance state anywhere');
  const drawnFile = path.join(root, 'out', '_motion', '_drafts', ID, 'assets', 'drawn', `${record.sha256}.png`);
  assert.equal(sha(fs.readFileSync(drawnFile)), record.sha256);
  assert.deepEqual(calls[0].drawnSources, { s03: `assets/drawn/${record.sha256}.png` });
  // The captured steps reach the builder exactly as without a drawn screen; the drawn step carries its measured box.
  assert.deepEqual(calls[0].steps[0], { ...script.steps[0], motionSceneId: 's01', motionCapture: 'assets/captures/step_a.png', id: 's01' });
  assert.deepEqual(calls[0].steps[2].target, { bbox: { x: 1400, y: 100, w: 150, h: 36 }, viewport: { w: 1600, h: 900 } });
  // The script: the drawn step stays capture:false + drawn:true, mapped to its scene, with no original capture.
  const st = r.script.steps.find((x) => x.drawn);
  assert.equal(st.capture, false); assert.equal(st.motionSceneId, 's03'); assert.equal(st.motionSource, 'drawn'); assert.equal(st.motionCapture, undefined);
  assert.ok(fs.existsSync(path.join(root, 'out', '_motion', '_drafts', ID, 'assets', 'captures', 'step_a.png')));
});

test('a request body that merely claims a drawn step is refused (ordinary /motion/drafts never builds one)', async (t) => {
  const { root, script } = setup(t);
  await assert.rejects(make(root, script, []), /drawn screens are only built from Studio's own drawing/);
});

test('a drawn step without a matching manifest record, or a record without a step, fails rather than dropping', async (t) => {
  const { root, script, record, key } = setup(t);
  const other = { ...record, png: png(1600, 900, 'other') }; other.sha256 = sha(other.png);
  await assert.rejects(make(root, script, [], { preparedDrawn: new Map([[`step_drawn_${other.sha256.slice(0, 16)}.png`, other]]) }), /not drawn by Studio for this build/);
  const noDrawnStep = { ...script, steps: script.steps.slice(0, 2) };
  await assert.rejects(make(root, noDrawnStep, [], { preparedDrawn: new Map([[key, record]]) }), /not in the recording/);
  assert.equal(planSlides(script).length, 2, 'planSlides without the dependency is unchanged');
  assert.deepEqual(planChatSlides(script, new Map([[key, record]])).map((p) => [p.id, !!p.drawn]), [['s01', false], ['s02', false], ['s03', true]]);
});

test('a missing captured file still refuses even when a drawn record exists for another step', async (t) => {
  const { root, rec, script, record, key } = setup(t);
  fs.rmSync(path.join(rec, 'step_b.png'));
  await assert.rejects(make(root, script, [], { preparedDrawn: new Map([[key, record]]) }), /No draft was made/);
});

test('manifest records are re-proven: hash, key, size, highlight bounds, provenance', (t) => {
  const { record, key } = setup(t);
  assert.equal(checkDrawnRecord(key, record), record);
  assert.throws(() => checkDrawnRecord(key, { ...record, sha256: 'a'.repeat(64) }), /hash/);
  assert.throws(() => checkDrawnRecord('step_drawn_0000000000000000.png', record), /key/);
  assert.throws(() => checkDrawnRecord(key, { ...record, viewport: { width: 1920, height: 1080 } }), /size/);
  assert.throws(() => checkDrawnRecord(key, { ...record, target: { x: 1590, y: 0, width: 50, height: 20 } }), /outside/);
  assert.throws(() => checkDrawnRecord(key, { ...record, reason: '' }), /provenance/);
  assert.throws(() => checkDrawnRecord(key, { ...record, png: Buffer.from('nope') }), /PNG/);
});

test('an all-drawn video and a Spanish drawn video are refused', async (t) => {
  const { root, script, record, key } = setup(t);
  const allDrawn = { ...script, steps: [script.steps[2]] };
  await assert.rejects(make(root, allDrawn, [], { preparedDrawn: new Map([[key, record]]) }), /no captured slides|every slide would be drawn|at least one real capture/);
  await assert.rejects(make(root, script, [], { preparedDrawn: new Map([[key, record]]) }, { language: 'es' }), /English only/);
});

test('continued capture: several drawn screens between real captures build in plan order, each with its own drawing and line', async (t) => {
  const { root, rec, script, record, key } = setup(t);
  fs.writeFileSync(path.join(rec, 'step_c.png'), png(1600, 900, 'step_c.png'));
  const url = 'https://app.hadrius.com/people';
  const p2 = png(1600, 900, 'drawn two'), s2 = sha(p2), key2 = `step_drawn_${s2.slice(0, 16)}.png`;
  const record2 = { ...record, png: p2, sha256: s2, reason: 'The capture could not reach this screen: it comes after step 3, which changes data', planStepId: 'p05' };
  // capture, capture, DRAWN (p03), capture again after it (a continued take), DRAWN (p05)
  const steps = [...script.steps,
    { index: 3, action: 'click', route: '/people', url, captureId: 'c', media: { pre: 'step_c.png' }, narration: 'Open the list again.', caption: 'List', capture: true },
    { index: 4, action: 'view', route: '/people', url, captureId: `drawn_${s2.slice(0, 16)}`, capture: false, drawn: true, drawnReason: record2.reason, planStepId: 'p05', narration: 'See the new employee.', caption: 'Saved' }];
  const calls = [];
  const r = await make(root, { ...script, steps }, calls, { preparedDrawn: new Map([[key, record], [key2, record2]]) });
  const scenes = r.spec.scenes.filter((s) => s.type === 'step');
  assert.deepEqual(scenes.map((s) => s.source), ['capture', 'capture', 'drawn', 'capture', 'drawn']);
  assert.deepEqual(scenes.map((s) => s.narration), ['Start here.', 'Click Add.', 'Fill in the form.', 'Open the list again.', 'See the new employee.']);
  assert.deepEqual(calls[0].drawnSources, { s03: `assets/drawn/${record.sha256}.png`, s05: `assets/drawn/${s2}.png` });
  assert.ok(scenes.filter((s) => s.source === 'drawn').every((s) => s.drawn.label === 'Drawn, not captured'));
  // Still refused when every step slide would be drawn.
  const allDrawn = { ...script, steps: steps.filter((s) => s.drawn) };
  await assert.rejects(make(root, allDrawn, [], { preparedDrawn: new Map([[key, record], [key2, record2]]) }), /captured slides|every slide would be drawn/);
});
