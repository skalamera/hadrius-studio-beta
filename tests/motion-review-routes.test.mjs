// M3 review routes over HTTP: createMotionStudio + createMotionReview mounted the way the bridge mounts them.
// Fakes only: no ElevenLabs, no Claude, no renderer, no ffprobe, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createMotionStudio } from '../tools/motion-studio.mjs';
import { createMotionReview, applyLineTake } from '../tools/motion-review.mjs';
import { specVersion } from '../tools/motion-spec.mjs';

const REAL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VOICE = 'el:abcdefghijklmnopqrst';
const DRAFT = 'd0123456789ab';
const hex = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 32);
const takeName = (text) => `el-${hex(text)}.mp3`;
let opN = 0;
const op = () => `00000000-0000-4000-8000-${String(++opN).padStart(12, '0')}`;
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

function writeDraft(root, id = DRAFT) {
  const dir = path.join(root, 'out/_motion/_drafts', id), rel = (p) => `out/_motion/_drafts/${id}/${p}`;
  const w = (p, data) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), data); };
  for (const s of ['s01', 's02']) w(`assets/slides/${s}.png`, `fitted ${s}`);
  w('assets/captures/step_a.png', 'raw a'); w('assets/captures/step_b.png', 'raw b');
  w(`assets/takes/s01-${takeName('One.')}`, 'ID3 one'); w(`assets/takes/s02-${takeName('Two.')}`, 'ID3 two');
  w('assets/cards/logo_card.mp4', 'logo');
  const step = (id, n, text, extra = {}) => ({ id, type: 'step', source: 'capture', stepId: `step_${n}.png`, action: 'click', image: rel(`assets/slides/${id}.png`), narration: text, caption: text,
    audio: rel(`assets/takes/${id}-${takeName(text)}`), audioText: text, audioDur: 1, dur: 4, target: null, overlays: [], ...extra });
  const spec = { version: 2, engine: 'motion', name: 'Demo', language: 'en', output: 'video', module: 'Branches', voice: VOICE, captions: 'narration', music: null,
    bumpers: { pre: [rel('assets/cards/logo_card.mp4')], post: [] },
    scenes: [{ id: 'title', type: 'title', title: 'Demo', kicker: 'Branches', dur: 3.4 }, step('s01', 'a', 'One.'), step('s02', 'b', 'Two.')] };
  w('spec.json', JSON.stringify(spec, null, 1));
  w('script.json', JSON.stringify({ name: 'Demo', title: 'Demo', recording: { id: 'rec' }, steps: [
    { index: 0, action: 'navigate', captureId: 'a', media: { pre: 'step_a.png' }, narration: 'One.', capture: true, motionSceneId: 's01', motionCapture: 'assets/captures/step_a.png' },
    { index: 1, action: 'wait', capture: false, value: 1 },
    { index: 2, action: 'click', captureId: 'b', media: { pre: 'step_b.png' }, narration: 'Two.', capture: true, motionSceneId: 's02', motionCapture: 'assets/captures/step_b.png' }] }, null, 1));
  w('costs.json', JSON.stringify({ version: 1, provider: 'elevenlabs', characters: 10, entries: [{ operationId: 'build-1', at: 'x', by: 'build', sceneId: 's01', voice: VOICE, model: 'm', characters: 10, cached: false }] }));
  return dir;
}

// A fake renderer/motion_line.py: dry counts, wet writes a take + journal receipt (or fails as `mode` says).
function fakeVoice(state) {
  return async (req) => {
    state.calls.push(structuredClone(req));
    if (state.refuse) return { ok: false, error: state.refuse };
    const need = req.line.text.length;
    if (req.dry) return { ok: true, voice: req.voice, model: 'm', dry: true, need, cached: [], creditsLeft: 1000 };
    const jfile = req.journal, j = fs.existsSync(jfile) ? JSON.parse(fs.readFileSync(jfile, 'utf8')) : { version: 1, recordingId: 'motion-review', entries: [] };
    const entry = { operationId: crypto.randomUUID(), buildId: req.operationId, status: 'pending', voice: req.voice, model: 'm', characters: null, sceneId: req.line.id };
    j.entries.push(entry);
    if (state.mode === 'uncertain') { entry.status = 'uncertain'; fs.writeFileSync(jfile, JSON.stringify(j)); return { ok: false, error: 'tts timed out' }; }
    if (state.mode === 'evidence') {
      fs.writeFileSync(jfile, JSON.stringify(j));
      fs.mkdirSync(path.join(req.dir, 'takes'), { recursive: true });
      fs.writeFileSync(path.join(req.dir, 'takes', `${req.line.id}.take.json`), JSON.stringify({ text: req.line.text, voice: req.voice, model: 'm', characters: need, cached: false }));
      return { ok: false, error: 'killed' };
    }
    Object.assign(entry, { status: 'committed', characters: need });
    fs.writeFileSync(jfile, JSON.stringify(j));
    const file = path.join(req.dir, 'takes', `${req.line.id}-${takeName(req.line.text)}`);
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `ID3 ${req.line.text}`);
    if (state.mode === 'outside') return { ok: true, voice: req.voice, model: 'm', take: { id: req.line.id, path: path.join(state.root, 'evil.mp3'), cached: false, characters: need } };
    return { ok: true, voice: req.voice, model: 'm', creditsBefore: 1000, take: { id: req.line.id, path: file, cached: false, characters: need } };
  };
}

async function app(t, over = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-routes-'));
  const dir = writeDraft(root);
  fs.mkdirSync(path.join(root, 'renderer/motion'), { recursive: true });
  fs.copyFileSync(path.join(REAL, 'renderer/motion/player.html'), path.join(root, 'renderer/motion/player.html'));
  const state = { calls: [], renders: [], mode: 'ok', refuse: null, hold: false, root, renderFails: false, durationFails: false };
  // Fake render child: writes the MP4 and render.json for the spec it was given, then closes (unless held).
  const spawnRender = (specFile) => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    const finish = () => {
      if (state.renderFails) { child.stderr.emit('data', 'Motion render failed: boom\n'); return child.emit('close', 1); }
      const d = path.dirname(specFile), text = fs.readFileSync(specFile, 'utf8'), spec = JSON.parse(text);
      fs.writeFileSync(path.join(d, `${spec.name}.motion.mp4`), `mp4 of ${specVersion(text)}`);
      fs.writeFileSync(path.join(d, 'render.json'), JSON.stringify({ specVersion: specVersion(text), duration: 9 }));
      fs.writeFileSync(path.join(d, 'preview.html'), `file://${d}`);
      child.emit('close', 0);
    };
    child.kill = () => child.emit('close', null);
    child.finish = finish;
    state.renders.push(child);
    if (!state.hold) setImmediate(finish);
    return child;
  };
  const studio = createMotionStudio({ REPO_ROOT: root, enabled: over.enabled || (() => true), exec: async () => '', spawnRender, classicRenderRunning: over.classic || (() => false),
    voiceCheck: async () => { throw new Error('M1 voice check must not be used for v2'); } });
  const verified = [];
  const review = createMotionReview({ studio, REPO_ROOT: root, enabled: over.enabled || (() => true), voiceLine: fakeVoice(state),
    duration: async () => { if (state.durationFails) throw new Error('no duration'); return 2.5; },
    verifyRender: async (f) => { verified.push(f); return { ok: true, duration: 9 }; },
    imageSize: () => ({ width: 1600, height: 900 }), nameExists: over.nameExists || (() => false), ...(over.whoami ? { whoami: over.whoami } : {}),
    ...(over.getLesson ? { getLesson: over.getLesson } : {}), ...(over.lessons ? { lessons: over.lessons } : {}), ...(over.checkMotionLesson ? { checkMotionLesson: over.checkMotionLesson } : {}) });
  const server = http.createServer(async (req, res) => { const u = new URL(req.url, 'http://x'); if (await review.handle(req, res, u)) return; studio.handle(req, res, u); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => { await new Promise((r) => server.close(r)); fs.rmSync(root, { recursive: true, force: true }); });
  const call = async (method, suffix = '', body, id = DRAFT) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/motion/${id}${suffix}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const get = async (id = DRAFT) => (await call('GET', '', undefined, id)).body;
  const tokens = async (id = DRAFT) => { const g = await get(id); return { revision: g.revision, version: g.version, operationId: op() }; };
  const edit = async (fn, id = DRAFT) => { const g = await get(id); const spec = structuredClone(g.spec); fn(spec); return call('POST', '/spec', { revision: g.revision, version: g.version, operationId: op(), spec }, id); };
  const waitSave = async (id) => { for (let i = 0; i < 200; i++) { const g = await get(id); if (g.redirect || (g.save && ['done', 'failed'].includes(g.save.status) && !g.review?.busy)) return g; await new Promise((r) => setTimeout(r, 5)); } throw new Error('save never settled'); };
  return { root, dir, state, studio, review, call, get, tokens, edit, waitSave, verified };
}
const onDisk = (dir) => ({ spec: fs.readFileSync(path.join(dir, 'spec.json'), 'utf8'), script: fs.readFileSync(path.join(dir, 'script.json'), 'utf8'),
  history: fs.existsSync(path.join(dir, 'history')) ? fs.readdirSync(path.join(dir, 'history')).sort() : [], costs: fs.readFileSync(path.join(dir, 'costs.json'), 'utf8') });

// ---------------------------------------------------------------- GET and spec edits

test('GET adds script, costs, revision, history and review state to the M1 shape', async (t) => {
  const a = await app(t), g = await a.get();
  assert.equal(g.ok, true); assert.equal(g.video.kind, 'draft'); assert.equal(g.revision, 0); assert.equal(typeof g.version, 'string');
  assert.equal(g.script.steps.length, 3); assert.equal(g.costs.characters, 10);
  assert.deepEqual(g.history, { canUndo: false, count: 0 });
  assert.deepEqual(g.review, { busy: null, error: null, pending: [], uncertain: [], drawn: [] });
  assert.equal(g.save, null);
});

test('receipts name who made the change when the review knows this Mac\'s user (whoami); without it they stay as before', async (t) => {
  const a = await app(t, { whoami: 'tester' });
  const r = await a.edit((s) => { s.scenes[1].narration = 'One, by tester.'; });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ops = Object.values(JSON.parse(fs.readFileSync(path.join(a.dir, 'review.json'), 'utf8')).operations);
  assert.equal(ops.length, 1); assert.equal(ops[0].kind, 'edit'); assert.equal(ops[0].by, 'tester'); assert.equal(typeof ops[0].at, 'string');
  const b = await app(t);
  assert.equal((await b.edit((s) => { s.scenes[1].narration = 'One, anonymous.'; })).status, 200);
  const old = Object.values(JSON.parse(fs.readFileSync(path.join(b.dir, 'review.json'), 'utf8')).operations);
  assert.equal(old.length, 1); assert.equal('by' in old[0], false);
});

test('spec edit saves the paired script, history and a new revision; stale tokens and forged fields change nothing', async (t) => {
  const a = await app(t);
  const r = await a.edit((s) => { s.scenes[1].narration = 'One, edited.'; s.scenes[1].image = '/etc/passwd'; s.voice = 'el:ZZZZZZZZZZZZZZZZZZZZ'; s.scenes[2].audio = 'x.mp3'; });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.revision, 1); assert.equal(r.body.history.count, 1);
  assert.equal(r.body.spec.scenes[1].narration, 'One, edited.');
  assert.match(r.body.spec.scenes[1].image, /assets\/slides\/s01\.png$/); assert.equal(r.body.spec.voice, VOICE); assert.match(r.body.spec.scenes[2].audio, /s02-el-/);
  assert.equal(r.body.script.steps[0].narration, 'One, edited.');
  assert.deepEqual(r.body.review.pending, ['s01']);
  const before = onDisk(a.dir);
  const g = r.body, spec = structuredClone(g.spec);
  const refused = [
    ['stale version', { revision: g.revision, version: 'old', spec }],
    ['stale revision', { revision: 0, version: g.version, spec }],
    ['duplicate', { revision: g.revision, version: g.version, spec: { ...spec, scenes: [...spec.scenes, spec.scenes[1]] } }],
    ['added', { revision: g.revision, version: g.version, spec: { ...spec, scenes: [...spec.scenes, { ...spec.scenes[1], id: 's99' }] } }],
    ['title moved', { revision: g.revision, version: g.version, spec: { ...spec, scenes: [spec.scenes[1], spec.scenes[0], spec.scenes[2]] } }],
    ['title only', { revision: g.revision, version: g.version, spec: { ...spec, scenes: [spec.scenes[0]] } }],
    ['box outside', { revision: g.revision, version: g.version, spec: { ...spec, scenes: spec.scenes.map((s) => (s.id === 's02' ? { ...s, target: { x: 1500, y: 10, width: 200, height: 50 } } : s)) } }],
    ['bad length', { revision: g.revision, version: g.version, spec: { ...spec, scenes: spec.scenes.map((s) => (s.id === 's02' ? { ...s, dur: 500 } : s)) } }],
  ];
  for (const [label, body] of refused) {
    const res = await a.call('POST', '/spec', { ...body, operationId: op() });
    assert.ok(res.status === 409 || res.status === 400, `${label}: ${res.status}`);
    assert.equal(res.body.ok, false); assert.ok(res.body.code, label); assert.match(res.body.error, /\.$/, `${label}: a full sentence`);
    assert.deepEqual(onDisk(a.dir), before, `${label} left the project unchanged`);
  }
  assert.equal((await a.call('POST', '/spec', { revision: g.revision, version: 'old', spec, operationId: op() })).body.code, 'conflict');
  assert.equal((await a.call('POST', '/spec', { revision: g.revision, version: g.version, spec })).status, 400, 'no operation id');
});

test('an unchanged out-of-range value does not block an unrelated edit; a replay is idempotent', async (t) => {
  const a = await app(t);
  const p = JSON.parse(fs.readFileSync(path.join(a.dir, 'spec.json'))); p.scenes[2].dur = 400; fs.writeFileSync(path.join(a.dir, 'spec.json'), JSON.stringify(p, null, 1));
  const g = await a.get(), spec = structuredClone(g.spec); spec.scenes[1].caption = 'New caption';
  const body = { revision: g.revision, version: g.version, operationId: op(), spec };
  const r = await a.call('POST', '/spec', body);
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.spec.scenes[2].dur, 400);
  const again = await a.call('POST', '/spec', body);
  assert.equal(again.status, 200); assert.equal(again.body.replayed, true); assert.equal(again.body.revision, 1);
  const other = await a.call('POST', '/spec', { ...body, spec: { ...spec, captions: 'caption' } });
  assert.equal(other.status, 409); assert.equal(other.body.code, 'operation_mismatch');
});

test('remove and reorder keep the script in step, replay actions travelling with their capture', async (t) => {
  const a = await app(t);
  let r = await a.edit((s) => { s.scenes = [s.scenes[0], s.scenes[2], s.scenes[1]]; });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.script.steps.map((s) => s.action), ['wait', 'click', 'navigate']);
  assert.deepEqual(r.body.script.steps.map((s) => s.index), [0, 1, 2]);
  r = await a.edit((s) => { s.scenes = s.scenes.filter((x) => x.id !== 's01'); });
  assert.deepEqual(r.body.script.steps.map((s) => s.motionSceneId ?? null), [null, 's02']);
  assert.equal((await a.edit((s) => { s.scenes = s.scenes.filter((x) => x.type === 'title'); })).status, 400, 'the last slide stays');
});

// ---------------------------------------------------------------- one-line voicing

test('line refusal preserves saved text and spends nothing', async (t) => {
  const a = await app(t);
  await a.edit((s) => { s.scenes[1].narration = 'New.'; });
  a.state.refuse = 'ElevenLabs has no characters left. Nothing was voiced.';
  const r = await a.call('POST', '/voice/s01', await a.tokens());
  assert.equal(r.status, 409); assert.equal(r.body.code, 'voice_refused'); assert.match(r.body.error, /saved, but it was not voiced/);
  const after = await a.get();
  assert.equal(after.spec.scenes[1].narration, 'New.'); assert.match(after.spec.scenes[1].audio, /s01-el-/); assert.equal(after.costs.characters, 10);
  assert.deepEqual(after.review.pending, ['s01']); assert.match(after.review.error, /not voiced/);
  assert.equal(a.state.calls.length, 1); assert.equal(a.state.calls[0].dry, true);
});

test('a line is voiced in the project voice, capped at the dry count, journaled and charged once', async (t) => {
  const a = await app(t);
  await a.edit((s) => { s.scenes[1].narration = 'One, better.'; s.scenes[1].voice = 'el:YYYYYYYYYYYYYYYYYYYY'; });
  const body = await a.tokens();
  const r = await a.call('POST', '/voice/s01', { ...body, voice: 'el:XXXXXXXXXXXXXXXXXXXX', text: 'ignored', dir: '/tmp' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.voiced, true); assert.equal(r.body.characters, 'One, better.'.length);
  assert.equal(r.body.review.busy, null, 'the answer to a finished line does not say the video is still being voiced');
  const [dry, wet] = a.state.calls;
  assert.equal(dry.dry, true); assert.equal(wet.dry, false); assert.equal(wet.maxCharacters, dry.line.text.length);
  assert.equal(wet.voice, VOICE); assert.equal(wet.line.text, 'One, better.'); assert.equal(wet.operationId, body.operationId);
  assert.equal(wet.dir, path.join(a.dir, 'assets')); assert.equal(wet.journal, path.join(a.dir, 'voice-journal.json'));
  assert.deepEqual(wet.reference.map((x) => [x.id, x.text]), [['s01', 'One.'], ['s02', 'Two.']], 'every old take, the edited one included, proves the voice');
  const s01 = r.body.spec.scenes[1];
  assert.equal(s01.audioText, 'One, better.'); assert.match(s01.audio, /assets\/takes\/s01-el-/); assert.equal(s01.audioDur, 2.5);
  assert.equal(r.body.revision, 2); assert.equal(r.body.history.count, 1, 'voicing adds no undo step');
  assert.deepEqual(r.body.review.pending, []);
  const entry = r.body.costs.entries.find((e) => e.operationId === body.operationId);
  assert.deepEqual([entry.by, entry.sceneId, entry.voice, entry.characters], ['line', 's01', VOICE, 'One, better.'.length]);
  assert.equal(r.body.costs.characters, 10 + 'One, better.'.length);
  const replay = await a.call('POST', '/voice/s01', { ...body, voice: 'el:XXXXXXXXXXXXXXXXXXXX', text: 'ignored', dir: '/tmp' });
  assert.equal(replay.status, 200); assert.equal(replay.body.replayed, true); assert.equal(a.state.calls.length, 2, 'a replay pays nothing');
  assert.equal(replay.body.costs.characters, r.body.costs.characters);
  const matching = await a.call('POST', '/voice/s01', await a.tokens());
  assert.equal(matching.body.voiced, false); assert.equal(a.state.calls.length, 2);
});

test('an emptied line drops its take for free; a missing scene is 404', async (t) => {
  const a = await app(t);
  await a.edit((s) => { s.scenes[2].narration = ''; });
  const r = await a.call('POST', '/voice/s02', await a.tokens());
  assert.equal(r.status, 200); assert.equal(r.body.voiced, false); assert.equal(r.body.spec.scenes[2].audio, null);
  assert.equal(r.body.spec.scenes[2].dur, 4 - 1, 'the scene shrinks by the dropped take');
  assert.equal(a.state.calls.length, 0);
  assert.equal((await a.call('POST', '/voice/s77', await a.tokens())).status, 404);
  assert.equal((await a.call('POST', '/voice/title', await a.tokens())).status, 400);
});

test('an uncertain charge is kept, shown, and blocks every further paid line and Save', async (t) => {
  const a = await app(t);
  await a.edit((s) => { s.scenes[1].narration = 'One again.'; });
  a.state.mode = 'uncertain';
  const r = await a.call('POST', '/voice/s01', await a.tokens());
  assert.equal(r.status, 502); assert.equal(r.body.code, 'voice_uncertain');
  const g = await a.get();
  assert.equal(g.review.uncertain.length, 1); assert.equal(g.review.uncertain[0].sceneId, 's01'); assert.equal(g.costs.characters, 10, 'an unknown charge is not invented');
  a.state.mode = 'ok';
  const calls = a.state.calls.length;
  const again = await a.call('POST', '/voice/s01', await a.tokens());
  assert.equal(again.status, 409); assert.equal(again.body.code, 'voice_uncertain'); assert.equal(a.state.calls.length, calls, 'no blind paid retry');
  const save = await a.call('POST', '/save', await a.tokens());
  assert.equal(save.status, 409);
});

test('a provider receipt written by the attempt proves the charge after a failed attach', async (t) => {
  const a = await app(t);
  await a.edit((s) => { s.scenes[1].narration = 'Proven line.'; });
  a.state.mode = 'evidence';
  const r = await a.call('POST', '/voice/s01', await a.tokens());
  assert.equal(r.status, 502); assert.equal(r.body.code, 'voice_failed');
  const g = await a.get();
  assert.equal(g.costs.characters, 10 + 'Proven line.'.length); assert.deepEqual(g.review.uncertain, []);
  assert.deepEqual(g.review.pending, ['s01'], 'the old take is not played under new words');
  const j = JSON.parse(fs.readFileSync(path.join(a.dir, 'voice-journal.json')));
  assert.deepEqual(j.entries.map((e) => [e.status, e.reconciled]), [['committed', 'take-receipt']]);
});

test('a charge that cannot be attached still counts once; a take outside the project is never adopted', async (t) => {
  const a = await app(t);
  await a.edit((s) => { s.scenes[1].narration = 'Charged line.'; });
  a.state.durationFails = true;
  const r = await a.call('POST', '/voice/s01', await a.tokens());
  assert.equal(r.status, 502); assert.equal(r.body.code, 'voice_failed'); assert.match(r.body.error, /Voiced, but could not attach the take/);
  let g = await a.get();
  assert.equal(g.costs.characters, 10 + 'Charged line.'.length); assert.deepEqual(g.review.pending, ['s01']);
  a.state.durationFails = false; a.state.mode = 'outside';
  await a.edit((s) => { s.scenes[1].narration = 'Outside line.'; });
  const o = await a.call('POST', '/voice/s01', await a.tokens());
  assert.equal(o.status, 502);
  g = await a.get();
  assert.doesNotMatch(g.spec.scenes[1].audio, /evil/); assert.equal(g.costs.characters, 10 + 'Charged line.'.length + 'Outside line.'.length);
});

test('a paid line interrupted by a restart is reconciled from the journal, never retried blindly', async (t) => {
  const a = await app(t);
  await a.edit((s) => { s.scenes[1].narration = 'Interrupted.'; });
  const meta = JSON.parse(fs.readFileSync(path.join(a.dir, 'review.json')));
  const committedOp = op(), pendingOp = op();
  meta.operations[committedOp] = { kind: 'line', hash: 'h', status: 'started', at: 'x', sceneId: 's01', voice: VOICE, text: 'Interrupted.' };
  meta.operations[pendingOp] = { kind: 'line', hash: 'h2', status: 'started', at: 'y', sceneId: 's02', voice: VOICE, text: 'Two.' };
  fs.writeFileSync(path.join(a.dir, 'review.json'), JSON.stringify(meta));
  fs.writeFileSync(path.join(a.dir, 'voice-journal.json'), JSON.stringify({ version: 1, recordingId: 'motion-review', entries: [
    { buildId: committedOp, status: 'committed', characters: 12, model: 'm' }, { buildId: pendingOp, status: 'pending', characters: null }] }));
  const fresh = createMotionReview({ studio: a.studio, REPO_ROOT: a.root, voiceLine: async () => { throw new Error('no call'); } });
  const snap = fresh.snapshot(DRAFT);
  const ops = JSON.parse(fs.readFileSync(path.join(a.dir, 'review.json'))).operations;
  assert.equal(ops[committedOp].status, 'failed'); assert.equal(ops[pendingOp].status, 'uncertain');
  assert.equal(snap.costs.characters, 22);
});

// ---------------------------------------------------------------- clone, undo

test('clone copies files under a new never-reused id with its own capture, and is free', async (t) => {
  const a = await app(t);
  const hashes = Object.fromEntries(['assets/slides/s01.png', 'assets/captures/step_a.png', `assets/takes/s01-${takeName('One.')}`].map((f) => [f, sha(path.join(a.dir, f))]));
  const r = await a.call('POST', '/slides', { ...(await a.tokens()), source: 'copy', sceneId: 's01', afterId: 's02' });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.sceneId, 's03');
  const c = r.body.spec.scenes.find((s) => s.id === 's03');
  assert.deepEqual(r.body.spec.scenes.map((s) => s.id), ['title', 's01', 's02', 's03']);
  assert.equal(c.stepId, 'step_motion_s03.png'); assert.equal(c.sourceStepId, 'step_a.png');
  assert.match(c.image, /assets\/slides\/s03\.png$/); assert.match(c.audio, new RegExp(`assets/takes/s03-${takeName('One.')}$`));
  assert.equal(c.audioText, 'One.'); assert.deepEqual(r.body.review.pending, [], 'a clone keeps a provable take');
  const st = r.body.script.steps.find((s) => s.motionSceneId === 's03');
  assert.equal(st.captureId, undefined); assert.equal(st.media.pre, 'step_motion_s03.png'); assert.equal(st.motionCapture, 'assets/captures/step_motion_s03.png');
  assert.equal(fs.readFileSync(path.join(a.dir, st.motionCapture), 'utf8'), 'raw a', 'the original unpadded capture, not the fitted slide');
  for (const [f, h] of Object.entries(hashes)) assert.equal(sha(path.join(a.dir, f)), h, `${f} unchanged`);
  assert.equal(r.body.costs.characters, 10); assert.equal(a.state.calls.length, 0);
  // Remove the highest, clone again: a higher id. Undo the clone, clone again: higher still.
  await a.edit((s) => { s.scenes = s.scenes.filter((x) => x.id !== 's03'); });
  const r2 = await a.call('POST', '/slides', { ...(await a.tokens()), source: 'copy', sceneId: 's02', afterId: 'title' });
  assert.equal(r2.body.sceneId, 's04'); assert.equal(r2.body.spec.scenes[1].id, 's04');
  const u = await a.call('POST', '/undo', await a.tokens());
  assert.equal(u.status, 200); assert.ok(!u.body.spec.scenes.some((s) => s.id === 's04'));
  const r3 = await a.call('POST', '/slides', { ...(await a.tokens()), source: 'copy', sceneId: 's01', afterId: 's01' });
  assert.equal(r3.body.sceneId, 's05');
});

test('clone refusals change nothing: title, unknown, traversal, missing capture, other sources', async (t) => {
  const a = await app(t);
  const before = onDisk(a.dir);
  const tries = [{ source: 'copy', sceneId: 'title', afterId: 's01' }, { source: 'copy', sceneId: '../x', afterId: 's01' }, { source: 'copy', sceneId: 's01', afterId: 'nope' },
    { source: 'capture', artifactId: 'x', afterId: 's01' }, { source: 'drawn', artifactId: 'x', afterId: 's01' }, { source: 'file', sceneId: 's01', afterId: 's01' }];
  for (const b of tries) {
    const r = await a.call('POST', '/slides', { ...(await a.tokens()), ...b });
    assert.ok(r.status >= 400, JSON.stringify(b)); assert.deepEqual(onDisk(a.dir), before);
  }
  fs.rmSync(path.join(a.dir, 'assets/captures/step_a.png'));
  const r = await a.call('POST', '/slides', { ...(await a.tokens()), source: 'copy', sceneId: 's01', afterId: 's01' });
  assert.equal(r.status, 409); assert.equal(r.body.code, 'capture_missing');
  assert.equal(onDisk(a.dir).spec, before.spec); assert.equal(onDisk(a.dir).script, before.script);
  fs.symlinkSync(path.join(a.dir, 'assets/captures/step_b.png'), path.join(a.dir, 'assets/captures/step_a.png'));
  assert.equal((await a.call('POST', '/slides', { ...(await a.tokens()), source: 'copy', sceneId: 's01', afterId: 's01' })).body.code, 'capture_missing', 'a link is not a capture');
});

test('undo restores spec and script together, advances the revision, never refunds, and stale tokens fail (ABA)', async (t) => {
  const a = await app(t);
  assert.equal((await a.call('POST', '/undo', await a.tokens())).body.code, 'nothing_to_undo');
  const g0 = await a.get();
  await a.edit((s) => { s.scenes[1].narration = 'Changed.'; });
  await a.call('POST', '/voice/s01', await a.tokens());
  const g1 = await a.get();
  assert.equal(g1.costs.characters, 10 + 'Changed.'.length);
  const stale = { revision: g1.revision - 1, version: g1.version, operationId: op() };
  assert.equal((await a.call('POST', '/undo', stale)).body.code, 'conflict');
  const u = await a.call('POST', '/undo', await a.tokens());
  assert.equal(u.status, 200);
  assert.equal(u.body.spec.scenes[1].narration, 'One.'); assert.equal(u.body.script.steps[0].narration, 'One.');
  assert.match(u.body.spec.scenes[1].audio, new RegExp(`s01-${takeName('One.')}$`), 'the original take comes back with its words');
  assert.equal(u.body.version, g0.version, 'same content'); assert.ok(u.body.revision > g1.revision, 'but a newer revision');
  assert.equal(u.body.costs.characters, g1.costs.characters, 'Undo never refunds');
  assert.ok(fs.existsSync(path.join(a.dir, 'assets/takes', `s01-${takeName('Changed.')}`)), 'no asset is deleted');
  // A late request still holding the pre-undo version with the old revision is refused even though content matches.
  const late = await a.call('POST', '/spec', { revision: g0.revision, version: g0.version, operationId: op(), spec: g0.spec });
  assert.equal(late.status, 409); assert.equal(late.body.code, 'conflict');
});

test('typed text and its typing box persist as one edit next to the highlight; Undo restores both; out-of-frame typing box refused', async (t) => {
  const a = await app(t);
  let r = await a.edit((s) => { s.scenes[1].typed = 'alex.rivera@example.com'; s.scenes[1].target = { x: 100, y: 200, width: 300, height: 40 }; });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const g1 = await a.get();
  // The owner's sequence on the review: remove the highlight (typing keeps its box), then highlight something else.
  r = await a.edit((s) => { s.scenes[1].typedTarget = { ...s.scenes[1].target }; s.scenes[1].target = null; });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.spec.scenes[1].target, r.body.spec.scenes[1].typedTarget], [null, { x: 100, y: 200, width: 300, height: 40 }]);
  r = await a.edit((s) => { s.scenes[1].target = { x: 500, y: 600, width: 200, height: 50 }; });
  const onFile = JSON.parse(fs.readFileSync(path.join(a.dir, 'spec.json'), 'utf8')).scenes[1];
  assert.deepEqual([onFile.target, onFile.typedTarget, onFile.typed], [{ x: 500, y: 600, width: 200, height: 50 }, { x: 100, y: 200, width: 300, height: 40 }, 'alex.rivera@example.com']);
  const before = onDisk(a.dir);
  r = await a.edit((s) => { s.scenes[1].typedTarget = { x: 1500, y: 10, width: 200, height: 40 }; });
  assert.equal(r.status, 400); assert.match(r.body.error, /typing box of s01 goes outside its screenshot/);
  assert.deepEqual(onDisk(a.dir), before, 'a refused typing box changes nothing');
  // Remove typing: both keys go, the highlight stays.
  r = await a.edit((s) => { s.scenes[1].typed = null; s.scenes[1].typedTarget = null; });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal('typed' in r.body.spec.scenes[1], false); assert.equal('typedTarget' in r.body.spec.scenes[1], false);
  assert.deepEqual(r.body.spec.scenes[1].target, { x: 500, y: 600, width: 200, height: 50 });
  // Undo x3: typing back, then the old highlight-less state, then the typing riding on the original highlight.
  let u = await a.call('POST', '/undo', await a.tokens());
  assert.deepEqual([u.body.spec.scenes[1].typed, u.body.spec.scenes[1].typedTarget], ['alex.rivera@example.com', { x: 100, y: 200, width: 300, height: 40 }]);
  u = await a.call('POST', '/undo', await a.tokens());
  assert.deepEqual([u.body.spec.scenes[1].target, u.body.spec.scenes[1].typedTarget], [null, { x: 100, y: 200, width: 300, height: 40 }]);
  u = await a.call('POST', '/undo', await a.tokens());
  assert.deepEqual([u.body.spec.scenes[1].target, 'typedTarget' in u.body.spec.scenes[1]], [{ x: 100, y: 200, width: 300, height: 40 }, false], 'one Undo restores the highlight and the typing anchor together');
  assert.equal(u.body.version, g1.version);
  // A copy of the slide keeps both overlays as they are.
  await a.edit((s) => { s.scenes[1].typedTarget = { x: 100, y: 200, width: 300, height: 40 }; s.scenes[1].target = { x: 500, y: 600, width: 200, height: 50 }; });
  const c = await a.call('POST', '/slides', { ...(await a.tokens()), source: 'copy', sceneId: 's01', afterId: 's01' });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  const copy = c.body.spec.scenes.find((x) => x.id === c.body.sceneId);
  assert.deepEqual([copy.typed, copy.typedTarget, copy.target], ['alex.rivera@example.com', { x: 100, y: 200, width: 300, height: 40 }, { x: 500, y: 600, width: 200, height: 50 }]);
});

test('undo is limited to the newest 30 edits', async (t) => {
  const a = await app(t);
  for (let i = 0; i < 31; i++) await a.edit((s) => { s.scenes[1].caption = `c${i}`; });
  let n = 0;
  for (;;) { const r = await a.call('POST', '/undo', await a.tokens()); if (r.status !== 200) { assert.equal(r.body.code, 'nothing_to_undo'); break; } n += 1; }
  assert.equal(n, 30);
  assert.equal((await a.get()).spec.scenes[1].caption, 'c0');
});

// ---------------------------------------------------------------- render ownership, save, dismiss

test('Save holds the project through the render: every writer and a second render are refused until the child exits', async (t) => {
  const a = await app(t);
  a.state.hold = true;
  const s = await a.call('POST', '/save', await a.tokens());
  assert.equal(s.status, 202, JSON.stringify(s.body)); assert.deepEqual(s.body.review, { busy: 'save' }); assert.equal(s.body.save.published, false);
  const g = await a.get();
  assert.equal(g.review.busy, 'save'); assert.equal(g.job.status, 'rendering');
  const tk = { revision: g.revision, version: g.version };
  for (const [m, sfx, extra] of [['POST', '/spec', { spec: g.spec }], ['POST', '/voice/s01', {}], ['POST', '/undo', {}], ['POST', '/slides', { source: 'copy', sceneId: 's01', afterId: 's01' }], ['DELETE', '', {}]]) {
    const r = await a.call(m, sfx, { ...tk, operationId: op(), ...extra });
    assert.equal(r.status, 409, `${m} ${sfx}`);
  }
  assert.equal((await a.call('POST', '/render', { version: g.version })).status, 409, 'M1 render refused');
  a.studio.cancel(DRAFT);   // cancel signals the child, but ownership lasts until it closes
  assert.equal((await a.call('POST', '/undo', { ...tk, operationId: op() })).status, 409);
  assert.equal(a.state.renders.length, 1);
  a.state.renders[0].emit('close', null);
  const done = await a.waitSave(DRAFT);
  assert.equal(done.save.status, 'failed'); assert.match(done.save.error, /Nothing was saved/);
  assert.ok(fs.existsSync(path.join(a.dir, 'spec.json')), 'the draft stays');
});

test('draft Save renders, verifies and promotes to out/_motion/<name> with rebased paths; nothing published', async (t) => {
  const a = await app(t);
  const r0 = await a.edit((s) => { s.scenes[1].caption = 'See out/_motion/_drafts/d0123456789ab/assets/slides/s01.png'; });
  assert.equal(r0.status, 200);
  const costsBefore = fs.readFileSync(path.join(a.dir, 'costs.json'), 'utf8');
  const body = await a.tokens();
  const s = await a.call('POST', '/save', body);
  assert.equal(s.status, 202);
  const done = await a.waitSave(DRAFT);
  assert.equal(done.redirect, 'Demo'); assert.equal(done.save.status, 'done'); assert.equal(done.save.published, false);
  assert.equal(fs.existsSync(a.dir), false, 'the draft is gone after promotion');
  const dest = path.join(a.root, 'out/_motion/Demo');
  const saved = await a.get('Demo');
  assert.equal(saved.video.kind, 'motion'); assert.equal(saved.render.stale, false, 'render.json matches the rebased spec');
  for (const sc of saved.spec.scenes.filter((x) => x.type === 'step')) { assert.match(sc.image, /^out\/_motion\/Demo\/assets\//); assert.ok(fs.existsSync(path.join(a.root, sc.image))); assert.ok(fs.existsSync(path.join(a.root, sc.audio))); }
  assert.equal(saved.spec.bumpers.pre[0], 'out/_motion/Demo/assets/cards/logo_card.mp4');
  assert.equal(saved.spec.scenes[1].caption, 'See out/_motion/_drafts/d0123456789ab/assets/slides/s01.png', 'text is never rebased');
  assert.equal(fs.readFileSync(path.join(dest, 'costs.json'), 'utf8'), costsBefore);
  const rj = JSON.parse(fs.readFileSync(path.join(dest, 'render.json')));
  assert.equal(rj.specVersion, saved.version); assert.ok(rj.relocatedFromVersion);
  assert.equal(fs.existsSync(path.join(dest, 'preview.html')), false);
  assert.equal(a.state.renders.length, 1); assert.equal(a.verified.length, 1);
  assert.equal(saved.history.count, 1);
  const u = await a.call('POST', '/undo', await a.tokens('Demo'), 'Demo');
  assert.equal(u.status, 200); assert.match(u.body.spec.scenes[1].image, /^out\/_motion\/Demo\//, 'history snapshots were rebased too');
  // A lost response: the same save operation on the old id answers the receipt, never renders again.
  const again = await a.call('POST', '/save', body);
  assert.equal(again.status, 200); assert.equal(again.body.redirect, 'Demo'); assert.equal(a.state.renders.length, 1);
  assert.equal((await a.call('POST', '/save', { ...body, operationId: op() })).status, 409);
  assert.equal((await a.call('DELETE', '', await a.tokens('Demo'), 'Demo')).body.code, 'saved_project', 'a saved video is never dismissed');
});

test('saved-project Save renders in place, never promotes or deletes; a current render is reused', async (t) => {
  const a = await app(t);
  await a.call('POST', '/save', await a.tokens()); await a.waitSave(DRAFT);
  const g = await a.get('Demo');
  const s = await a.call('POST', '/save', await a.tokens('Demo'), 'Demo');
  assert.equal(s.status, 202);
  const done = await a.waitSave('Demo');
  assert.equal(done.save.status, 'done'); assert.equal(done.save.id, 'Demo'); assert.equal(done.save.published, false);
  assert.equal(a.state.renders.length, 1, 'the relocated, still-current render is reused after verification (no rerender for folder identity)');
  assert.equal(a.verified.length, 2, 'and it was verified again');
  await a.edit((sp) => { sp.scenes[1].caption = 'Changed after saving'; }, 'Demo');
  await a.call('POST', '/save', await a.tokens('Demo'), 'Demo'); await a.waitSave('Demo');
  assert.equal(a.state.renders.length, 2, 'a changed saved project renders again, in place');
  assert.equal((await a.get('Demo')).render.stale, false);
  assert.ok(fs.existsSync(path.join(a.root, 'out/_motion/Demo/spec.json')));
  assert.equal(g.video.kind, 'motion');
});

test('a draft retitle renames its save folder (English drafts only); a taken name can be fixed by retitling', async (t) => {
  const a = await app(t, { nameExists: (n) => n === 'Taken-name' });
  let r = await a.edit((s) => { s.scenes[0].title = 'Taken name'; });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.spec.name, 'Taken-name'); assert.equal(r.body.script.name, 'Taken-name'); assert.equal(r.body.script.title, 'Taken name');
  r = await a.call('POST', '/save', await a.tokens());
  assert.equal(r.body.code, 'name_taken'); assert.match(r.body.error, /Taken-name already exists/); assert.equal(a.state.renders.length, 0);
  // a caption-only edit never renames; an empty title keeps the last name
  r = await a.edit((s) => { s.scenes[1].caption = 'Only the caption.'; });
  assert.equal(r.body.spec.name, 'Taken-name');
  r = await a.edit((s) => { s.scenes[0].title = '   '; });
  assert.equal(r.body.spec.name, 'Taken-name');
  r = await a.edit((s) => { s.scenes[0].title = 'Add a team member / v2'; });
  assert.equal(r.body.spec.name, 'Add-a-team-member-v2');
  // forged names in the edit body are ignored (name is not an allowed edit)
  r = await a.edit((s) => { s.name = '../evil'; s.scenes[1].caption = 'Forged.'; });
  assert.equal(r.body.spec.name, 'Add-a-team-member-v2');
  // Undo restores the earlier name with the earlier title
  r = await a.call('POST', '/undo', await a.tokens());
  assert.equal(r.body.spec.name, 'Add-a-team-member-v2');
  r = await a.edit((s) => { s.scenes[1].caption = 'Back.'; });
  fs.writeFileSync(path.join(a.dir, 'Untitled-walkthrough.motion.mp4'), 'a render under the draft\'s first name');
  r = await a.call('POST', '/save', await a.tokens());
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const done = await a.waitSave(DRAFT);
  assert.equal(done.redirect, 'Add-a-team-member-v2');
  const saved = await a.get('Add-a-team-member-v2');
  assert.equal(saved.spec.name, 'Add-a-team-member-v2'); assert.equal(saved.video.kind === 'draft', false);
  // the saved folder keeps only its own video, not renders under the draft's earlier names
  assert.deepEqual(fs.readdirSync(path.join(a.root, 'out', '_motion', 'Add-a-team-member-v2')).filter((f) => f.endsWith('.motion.mp4')), ['Add-a-team-member-v2.motion.mp4']);
  // a saved project's title edit keeps its folder name
  r = await a.edit((s) => { s.scenes[0].title = 'Something else'; }, 'Add-a-team-member-v2');
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.spec.name, 'Add-a-team-member-v2');
});

test('a Spanish draft retitle keeps its base name', async (t) => {
  const a = await app(t);
  const p = JSON.parse(fs.readFileSync(path.join(a.dir, 'spec.json'))); p.language = 'es'; p.name = 'Demo__es'; fs.writeFileSync(path.join(a.dir, 'spec.json'), JSON.stringify(p, null, 1));
  const r = await a.edit((s) => { s.scenes[0].title = 'Demostración'; });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.spec.name, 'Demo__es');
});

test('Save refuses unvoiced lines, taken names and a failed render, keeping the draft and old video', async (t) => {
  const a = await app(t, { nameExists: (n) => n === 'Taken' });
  await a.edit((s) => { s.scenes[1].narration = 'Not voiced yet.'; });
  let r = await a.call('POST', '/save', await a.tokens());
  assert.equal(r.body.code, 'pending_narration'); assert.equal(a.state.renders.length, 0);
  await a.call('POST', '/undo', await a.tokens());
  fs.mkdirSync(path.join(a.root, 'out/Demo'), { recursive: true });
  r = await a.call('POST', '/save', await a.tokens());
  assert.equal(r.body.code, 'name_taken'); assert.match(r.body.error, /Nothing was overwritten/);
  fs.rmSync(path.join(a.root, 'out/Demo'), { recursive: true });
  const p = JSON.parse(fs.readFileSync(path.join(a.dir, 'spec.json'))); p.name = 'Taken'; fs.writeFileSync(path.join(a.dir, 'spec.json'), JSON.stringify(p, null, 1));
  assert.equal((await a.call('POST', '/save', await a.tokens())).body.code, 'name_taken');
  for (const bad of ['_x', '.x', 'd0123456789ab', 'a/../b']) {
    p.name = bad; fs.writeFileSync(path.join(a.dir, 'spec.json'), JSON.stringify(p, null, 1));
    assert.equal((await a.call('POST', '/save', await a.tokens())).status, 409, bad);
  }
  p.name = 'Demo'; fs.writeFileSync(path.join(a.dir, 'spec.json'), JSON.stringify(p, null, 1));
  a.state.renderFails = true;
  assert.equal((await a.call('POST', '/save', await a.tokens())).status, 202);
  const done = await a.waitSave(DRAFT);
  assert.equal(done.save.status, 'failed'); assert.ok(fs.existsSync(path.join(a.dir, 'spec.json'))); assert.equal(fs.existsSync(path.join(a.root, 'out/_motion/Demo')), false);
  assert.equal(fs.readdirSync(path.join(a.root, 'out/_motion')).filter((n) => n.endsWith('.saving')).length, 0);
});

test('a save interrupted after the promotion rename is finished from receipts on restart; one stopped mid-render fails cleanly', async (t) => {
  const a = await app(t);
  const body = await a.tokens();
  await a.call('POST', '/save', body); await a.waitSave(DRAFT);
  // Simulate a crash after the rename but before the old-id receipt and the draft removal.
  fs.rmSync(path.join(a.root, 'out/_motion/_receipts', `${DRAFT}.json`));
  writeDraft(a.root);
  const meta = { schema: 1, revision: 0, nextScene: 3, history: [], operations: { [body.operationId]: { kind: 'save', hash: 'h', status: 'started', at: 'x', target: 'Demo' } } };
  fs.writeFileSync(path.join(a.dir, 'review.json'), JSON.stringify(meta));
  const fresh = createMotionReview({ studio: a.studio, REPO_ROOT: a.root, voiceLine: async () => { throw new Error('no call'); } });
  const res = { status: 0, body: null, headersSent: false, writeHead(c) { this.status = c; }, end(b) { this.body = JSON.parse(b); } };
  assert.equal(await fresh.handle({ method: 'GET' }, res, new URL(`http://x/motion/${DRAFT}`)), true);
  assert.equal(res.body.redirect, 'Demo'); assert.equal(fs.existsSync(a.dir), false);
  // A draft whose save was started but never promoted (the bridge stopped mid-render): failed, draft kept.
  writeDraft(a.root, 'd0123456789ac');
  const d2 = path.join(a.root, 'out/_motion/_drafts/d0123456789ac');
  fs.writeFileSync(path.join(d2, 'review.json'), JSON.stringify({ ...meta, operations: { [op()]: { kind: 'save', hash: 'h', status: 'started', at: 'x', target: 'Other' } } }));
  const g = (await a.call('GET', '', undefined, 'd0123456789ac')).body;
  assert.equal(g.save.status, 'failed'); assert.match(g.save.error, /restarted/); assert.ok(fs.existsSync(path.join(d2, 'spec.json')));
});

test('paid lines are serialized across projects (one provider lane)', async (t) => {
  const a = await app(t);
  writeDraft(a.root, 'd0123456789ac');
  let active = 0, peak = 0;
  const slow = createMotionReview({ studio: a.studio, REPO_ROOT: a.root, duration: async () => 1, imageSize: () => ({ width: 1600, height: 900 }),
    voiceLine: async () => { active += 1; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 15)); active -= 1; return { ok: false, error: 'no credits' }; } });
  const fire = async (id) => {
    const g = slow.snapshot(id);
    const spec = structuredClone(g.spec); spec.scenes[1].narration = `Edited ${id}.`;
    await slow.mutate(id, { revision: g.revision, version: g.version, operationId: op() }, () => ({ spec }));
    const s2 = slow.snapshot(id);
    const res = { status: 0, body: null, headersSent: false, writeHead(c) { this.status = c; }, end(b) { this.body = JSON.parse(b); } };
    const req = new EventEmitter(); req.method = 'POST';
    const p = slow.handle(req, res, new URL(`http://x/motion/${id}/voice/s01`));
    setImmediate(() => { req.emit('data', JSON.stringify({ revision: s2.revision, version: s2.version, operationId: op() })); req.emit('end'); });
    await p; return res;
  };
  const [r1, r2] = await Promise.all([fire(DRAFT), fire('d0123456789ac')]);
  assert.equal(r1.status, 409); assert.equal(r2.status, 409);
  assert.equal(peak, 1, 'never two ElevenLabs checks or calls at once');
});

test('Save refuses while a classic render runs', async (t) => {
  let classic = true;
  const a = await app(t, { classic: () => classic });
  assert.equal((await a.call('POST', '/save', await a.tokens())).body.code, 'project_busy');
  classic = false;
  assert.equal((await a.call('POST', '/save', await a.tokens())).status, 202);
  await a.waitSave(DRAFT);
});

test('Dismiss deletes exactly the draft folder, only with current tokens, and nothing else', async (t) => {
  const a = await app(t);
  const keep = ['out/_recordings/rec/step_a.png', 'out/_cache/tts/el-x.mp3', 'out/Other/final.mp4', 'out/_motion/Saved/spec.json'];
  for (const f of keep) { fs.mkdirSync(path.dirname(path.join(a.root, f)), { recursive: true }); fs.writeFileSync(path.join(a.root, f), 'keep'); }
  const g = await a.get();
  assert.equal((await a.call('DELETE', '', { revision: g.revision, version: 'old', operationId: op() })).body.code, 'conflict');
  assert.ok(fs.existsSync(a.dir));
  const r = await a.call('DELETE', '', await a.tokens());
  assert.equal(r.status, 200); assert.deepEqual(r.body, { ok: true, dismissed: true, id: DRAFT });
  assert.equal(fs.existsSync(a.dir), false);
  for (const f of keep) assert.ok(fs.existsSync(path.join(a.root, f)), f);
  assert.equal((await a.call('DELETE', '', { revision: 0, version: 'x', operationId: op() })).status, 404);
  assert.equal((await a.call('DELETE', '', { revision: 0, version: 'x', operationId: op() }, 'Saved')).status, 409);
});

test('Dismiss refuses a draft folder that is a link', async (t) => {
  const a = await app(t);
  const elsewhere = path.join(a.root, 'elsewhere');
  fs.renameSync(a.dir, elsewhere); fs.symlinkSync(elsewhere, a.dir);
  const r = await a.call('DELETE', '', await a.tokens());
  assert.equal(r.status, 409); assert.ok(fs.existsSync(path.join(elsewhere, 'spec.json')));
});

test('flag off: the review answers nothing and M1 answers disabled, touching no disk', async (t) => {
  const a = await app(t, { enabled: () => false });
  const before = onDisk(a.dir);
  assert.deepEqual((await a.call('GET')).body, { ok: true, enabled: false, items: [] });
  assert.deepEqual((await a.call('POST', '/undo', { revision: 0, version: 'x', operationId: op() })).body, { ok: true, enabled: false, items: [] });
  assert.deepEqual(onDisk(a.dir), before); assert.equal(fs.existsSync(path.join(a.dir, 'review.json')), false);
});

test('read-only routes still fall through to M1', async (t) => {
  const a = await app(t);
  const img = await a.call('GET', '/narration');
  assert.equal(img.status, 200); assert.equal(img.body.editable, false, 'M1 narration route answered');
});

test('the v2 renderer never voices or writes the spec (source guard)', () => {
  const src = fs.readFileSync(path.join(REAL, 'tools/motion-render.mjs'), 'utf8');
  const guard = src.indexOf('if (Number(spec.version) >= 2 && (edits.revoice.length || edits.drop.length)');
  assert.ok(guard > 0 && guard < src.indexOf("spawnSync(py, ['-m', 'renderer.motion_voice']"), 'the v2 refusal comes before any voicing');
  assert.ok(guard < src.indexOf('fs.writeFileSync(specPath'), 'and before the only spec write');
});

// ---------------------------------------------------------------- M6 internal candidate methods

test('published candidate: register is nonmutating, install is exact-once, revert keeps ids and spend', async (t) => {
  const a = await app(t);
  await a.call('POST', '/slides', { ...(await a.tokens()), source: 'copy', sceneId: 's01', afterId: 's02' });   // nextScene -> 4
  const g = await a.get();
  const pub = path.join(a.dir, 'publish', 'p1', 'candidate');
  fs.mkdirSync(pub, { recursive: true });
  const spec = structuredClone(g.spec); spec.scenes[1].caption = 'Published caption';
  const script = structuredClone(g.script);
  fs.writeFileSync(path.join(pub, 'spec.json'), JSON.stringify(spec)); fs.writeFileSync(path.join(pub, 'script.json'), JSON.stringify(script));
  fs.writeFileSync(path.join(pub, 'manifest.json'), JSON.stringify({ publishId: 'p1', files: { 'spec.json': sha(path.join(pub, 'spec.json')), 'script.json': sha(path.join(pub, 'script.json')) } }));
  const forged = { id: DRAFT, owner: 'publish', release() {} };
  assert.throws(() => a.review.registerPublishedCandidate(DRAFT, { revision: g.revision, version: g.version, operationId: op(), publishId: 'p1', reservation: forged }), /live reservation/);
  const r = a.studio.reserve(DRAFT, 'publish');
  try {
    const before = onDisk(a.dir);
    const regOp = op();
    assert.throws(() => a.review.registerPublishedCandidate(DRAFT, { revision: g.revision, version: 'stale', operationId: regOp, publishId: 'p1', reservation: r }), /changed/);
    const reg = a.review.registerPublishedCandidate(DRAFT, { revision: g.revision, version: g.version, operationId: regOp, publishId: 'p1', reservation: r });
    assert.equal(reg.revision, g.revision + 1);
    assert.deepEqual(onDisk(a.dir), before, 'registration does not touch the live project');
    const prepared = path.join(a.dir, 'publish/p1/prepared');
    assert.equal(JSON.parse(fs.readFileSync(path.join(prepared, 'review.json'))).revision, g.revision + 1);
    assert.ok(fs.existsSync(path.join(prepared, 'history', `${g.revision + 1}.json`)));
    assert.equal(fs.existsSync(path.join(prepared, 'baseline.json')) || fs.existsSync(path.join(prepared, 'drive-live.json')), false);
    assert.throws(() => a.review.installPublishedCandidate(DRAFT, { revision: g.revision, version: g.version, operationId: op(), artifactId: 'forged', publishId: 'p1', reservation: r }), /not registered/);
    const instOp = op();
    const inst = a.review.installPublishedCandidate(DRAFT, { revision: g.revision, version: g.version, operationId: instOp, artifactId: reg.artifactId, publishId: 'p1', reservation: r });
    assert.equal(inst.revision, g.revision + 1, 'the prepared revision advances once');
    assert.deepEqual(a.review.installPublishedCandidate(DRAFT, { revision: g.revision, version: g.version, operationId: instOp, artifactId: reg.artifactId, publishId: 'p1', reservation: r }), inst);
    assert.throws(() => a.review.installPublishedCandidate(DRAFT, { revision: g.revision, version: g.version, operationId: op(), artifactId: reg.artifactId, publishId: 'p1', reservation: r }), /already used/);
    const live = JSON.parse(fs.readFileSync(path.join(a.dir, 'spec.json')));
    assert.equal(live.scenes[1].caption, 'Published caption');
    const rv = a.review.revertPublishedCandidate(DRAFT, { revision: inst.revision, version: inst.version, operationId: op(), publishId: 'p1', reservation: r });
    assert.equal(rv.reverted, true); assert.equal(rv.revision, inst.revision + 1); assert.equal(rv.version, g.version);
    const meta = JSON.parse(fs.readFileSync(path.join(a.dir, 'review.json')));
    assert.equal(meta.nextScene, 4); assert.equal(JSON.parse(fs.readFileSync(path.join(a.dir, 'costs.json'))).characters, 10);
  } finally { r.release(); }
});

test('published candidate: revert before install is a no-op that retires the artifact', async (t) => {
  const a = await app(t);
  const g = await a.get();
  const pub = path.join(a.dir, 'publish', 'p2', 'candidate');
  fs.mkdirSync(pub, { recursive: true });
  fs.writeFileSync(path.join(pub, 'spec.json'), JSON.stringify(g.spec)); fs.writeFileSync(path.join(pub, 'script.json'), JSON.stringify(g.script));
  fs.writeFileSync(path.join(pub, 'manifest.json'), JSON.stringify({ publishId: 'p2', files: { 'spec.json': sha(path.join(pub, 'spec.json')), 'script.json': sha(path.join(pub, 'script.json')) } }));
  const r = a.studio.reserve(DRAFT, 'publish');
  try {
    const reg = a.review.registerPublishedCandidate(DRAFT, { revision: g.revision, version: g.version, operationId: op(), publishId: 'p2', reservation: r });
    const before = onDisk(a.dir);
    const rv = a.review.revertPublishedCandidate(DRAFT, { revision: g.revision, version: g.version, operationId: op(), publishId: 'p2', reservation: r });
    assert.equal(rv.reverted, false); assert.deepEqual(onDisk(a.dir), before);
    assert.throws(() => a.review.installPublishedCandidate(DRAFT, { revision: g.revision, version: g.version, operationId: op(), artifactId: reg.artifactId, publishId: 'p2', reservation: r }), /already used/);
    assert.throws(() => a.review.registerPublishedCandidate(DRAFT, { revision: g.revision, version: g.version, operationId: op(), publishId: '../x', reservation: r }), /publish id/);
  } finally { r.release(); }
});

// ---------------------------------------------------------------- the real draft, copied

test('a copy of the real accepted draft: edit, voice (fake), clone, reorder, undo and save end to end', async (t) => {
  const real = path.join(REAL, 'out/_motion/_drafts/dbdee3ced694a');
  if (!fs.existsSync(path.join(real, 'spec.json'))) return t.skip('the real draft is not on this Mac');
  const before = sha(path.join(real, 'spec.json'));
  const a = await app(t);
  const id = 'dbdee3ced694a', dir = path.join(a.root, 'out/_motion/_drafts', id);
  fs.cpSync(real, dir, { recursive: true });
  const g = await a.get(id);
  assert.equal(g.spec.scenes.filter((s) => s.type === 'step').length, 5); assert.equal(g.revision, 0); assert.deepEqual(g.review.pending, []);
  const e = await a.edit((s) => { s.scenes[2].narration = 'The People directory lists everyone your firm oversees.'; }, id);
  assert.equal(e.status, 200, JSON.stringify(e.body));
  const vv = await a.call('POST', '/voice/s02', await a.tokens(id), id);
  assert.equal(vv.status, 200, JSON.stringify(vv.body)); assert.equal(vv.body.voiced, true);
  assert.deepEqual(a.state.calls.find((c) => !c.dry).reference.map((x) => x.id), ['s01', 's02', 's03', 's04', 's05'], 'the real takes prove the Elena voice');
  const c = await a.call('POST', '/slides', { ...(await a.tokens(id)), source: 'copy', sceneId: 's03', afterId: 's05' }, id);
  assert.equal(c.status, 200, JSON.stringify(c.body)); assert.equal(c.body.sceneId, 's06');
  const ro = await a.edit((s) => { const x = s.scenes.splice(1, 1)[0]; s.scenes.push(x); }, id);
  assert.equal(ro.status, 200);
  assert.deepEqual(ro.body.script.steps.filter((s) => s.motionSceneId).map((s) => s.motionSceneId), ['s02', 's03', 's04', 's05', 's06', 's01']);
  const u = await a.call('POST', '/undo', await a.tokens(id), id);
  assert.deepEqual(u.body.spec.scenes.map((s) => s.id), ['title', 's01', 's02', 's03', 's04', 's05', 's06']);
  const sv = await a.call('POST', '/save', await a.tokens(id), id);
  assert.equal(sv.status, 202, JSON.stringify(sv.body));
  const done = await a.waitSave(id);
  assert.equal(done.redirect, 'Untitled-walkthrough');
  const saved = await a.get('Untitled-walkthrough');
  for (const s of saved.spec.scenes.filter((x) => x.type === 'step')) { assert.ok(fs.existsSync(path.join(a.root, s.image)), s.image); assert.ok(fs.existsSync(path.join(a.root, s.audio)), s.audio); }
  for (const st of saved.script.steps) if (st.motionCapture) assert.ok(fs.existsSync(path.join(a.root, 'out/_motion/Untitled-walkthrough', st.motionCapture)));
  assert.equal(saved.costs.characters, 316 + 'The People directory lists everyone your firm oversees.'.length);
  assert.equal(sha(path.join(real, 'spec.json')), before, 'the real draft is untouched');
});

// ---------------------------------------------------------------- "Replace lesson" (tools/motion-replace.mjs)
const LESSON = (name = 'Demo', extra = {}) => ({ name, title: 'Demo lesson', module: 'Branches', voice: 'el:ZZZZZZZZZZZZZZZZZZZZ', driveVideoId: '1jXXKANxlDi4LwTcUyX1C-NPOC_lFMgy1',
  driveVideoUrl: 'https://drive.google.com/file/d/1vydUwJTkm20BBr4aHUWCZq35HiM5hjDQ/view', pylonArticleId: 'cf708ef6-c07a-4d3f-9c54-412983b8d250',
  pylonArticleUrl: 'https://app.usepylon.com/kb/K/articles/cf708ef6-c07a-4d3f-9c54-412983b8d250', recording: { id: 'old' }, steps: [{ index: 0, narration: 'Old.' }], ...extra });

test('Replace lesson: suggested by name, linked only on request, then Save takes the lesson\'s name over its classic script and render', async (t) => {
  const lessons = { Demo: LESSON() };
  const asked = [];
  const a = await app(t, { nameExists: (n) => n === 'Demo', getLesson: async (n) => { asked.push(n); return lessons[n] || null; },
    lessons: () => [{ name: 'Demo', title: 'Demo lesson', engine: 'classic' }, { name: 'Other', title: 'Other', engine: 'classic' }], whoami: 'stephen' });
  fs.mkdirSync(path.join(a.root, 'out/Demo'), { recursive: true });                      // the classic render folder
  let info = (await a.call('GET', '/replaces')).body;
  assert.deepEqual([info.canLink, info.linked, info.suggestion?.name, info.suggestion?.why], [true, null, 'Demo', 'same name']);
  assert.deepEqual(asked, [], 'a suggestion reads no lesson script');
  assert.equal(fs.existsSync(path.join(a.dir, 'replaces.json')), false, 'nothing is linked without the owner');
  let r = await a.call('POST', '/save', await a.tokens());
  assert.equal(r.body.code, 'name_taken');                                              // unlinked: the old rule stands
  r = await a.call('POST', '/replaces', { ...(await a.tokens()), name: 'Demo' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.replaces, { name: 'Demo', title: 'Demo lesson', driveVideoId: LESSON().driveVideoId, pylonArticleId: LESSON().pylonArticleId, module: 'Branches',
    driveVideoUrl: `https://drive.google.com/file/d/${LESSON().driveVideoId}/view`, pylonArticleUrl: LESSON().pylonArticleUrl, linkedAt: r.body.replaces.linkedAt, linkedBy: 'stephen' });
  assert.equal(r.body.revision, 0, 'the name did not change, so the spec did not either');
  info = (await a.call('GET', '/replaces')).body;
  assert.equal(info.linked.name, 'Demo'); assert.equal(info.suggestion, null);
  // a retitle keeps the lesson's name while linked
  r = await a.edit((s) => { s.scenes[0].title = 'A brand new title'; });
  assert.equal(r.body.spec.name, 'Demo');
  r = await a.call('POST', '/save', await a.tokens());
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const done = await a.waitSave(DRAFT);
  assert.equal(done.redirect, 'Demo');
  const saved = path.join(a.root, 'out/_motion/Demo');
  assert.equal(JSON.parse(fs.readFileSync(path.join(saved, 'replaces.json'), 'utf8')).driveVideoId, LESSON().driveVideoId);
  const receipt = JSON.parse(fs.readFileSync(path.join(a.root, 'out/_motion/_receipts', `${DRAFT}.json`), 'utf8'));
  assert.deepEqual(receipt.replaces, { name: 'Demo', title: 'Demo lesson', driveVideoId: LESSON().driveVideoId, pylonArticleId: LESSON().pylonArticleId });
  const ops = Object.values(JSON.parse(fs.readFileSync(path.join(saved, 'review.json'), 'utf8')).operations);
  assert.equal(ops.find((o) => o.kind === 'save').replaces.name, 'Demo');
  assert.ok(ops.some((o) => o.kind === 'replaces' && o.replaces?.name === 'Demo' && o.by === 'stephen'));
  assert.ok(fs.existsSync(path.join(a.root, 'out/Demo')), 'the classic render is untouched by Save');
  assert.equal((await a.get('Demo')).replaces.name, 'Demo');
  // a saved video cannot be (re)linked
  r = await a.call('POST', '/replaces', { ...(await a.tokens('Demo')), name: 'Demo' }, 'Demo');
  assert.equal(r.body.code, 'not_draft');
});

test('Replace lesson: linking renames the draft to the lesson (an edit Undo reverses); unlinking names it after its title again', async (t) => {
  const a = await app(t, { getLesson: async (n) => (n === 'Old-lesson' ? LESSON('Old-lesson') : null), lessons: () => [] });
  let r = await a.call('POST', '/replaces', { ...(await a.tokens()), name: 'Old-lesson' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.spec.name, r.body.script.name, r.body.revision, r.body.replaces.name], ['Old-lesson', 'Old-lesson', 1, 'Old-lesson']);
  r = await a.call('POST', '/undo', await a.tokens());
  assert.deepEqual([r.body.spec.name, r.body.replaces], ['Demo', null], 'Undo took the link back (the file stays inert)');
  r = await a.call('POST', '/replaces', { ...(await a.tokens()), name: 'Old-lesson' });
  assert.equal(r.body.spec.name, 'Old-lesson');
  r = await a.call('POST', '/replaces', { ...(await a.tokens()), name: null });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.spec.name, r.body.replaces], ['Demo', null]);
  assert.equal(fs.existsSync(path.join(a.dir, 'replaces.json')), false);
});

test('Replace lesson refuses: unknown lesson, a Motion lesson, no Drive video, a Motion project already here, a Spanish draft, no resolver', async (t) => {
  const scripts = { Gone: null, Motion: LESSON('Motion', { engine: 'motion' }), NoDrive: LESSON('NoDrive', { driveVideoId: '' }), Here: LESSON('Here') };
  const a = await app(t, { getLesson: async (n) => scripts[n] ?? null });
  fs.mkdirSync(path.join(a.root, 'out/_motion/Here'), { recursive: true });
  const before = onDisk(a.dir);
  for (const [name, code, words] of [['Gone', 'lesson_not_found', /no lesson named Gone/], ['Motion', 'lesson_is_motion', /already a Motion video/], ['NoDrive', 'lesson_no_drive_video', /no Google Drive video/],
    ['Here', 'lesson_is_motion', /already on this Mac/], ['../x', 'bad_name', /not a lesson name/]]) {
    const r = await a.call('POST', '/replaces', { ...(await a.tokens()), name });
    assert.deepEqual([r.status, r.body.code], [409, code], name); assert.match(r.body.error, words);
  }
  assert.deepEqual(onDisk(a.dir), before); assert.equal(fs.existsSync(path.join(a.dir, 'replaces.json')), false);
  const p = JSON.parse(fs.readFileSync(path.join(a.dir, 'spec.json'))); p.language = 'es'; p.name = 'Demo__es'; fs.writeFileSync(path.join(a.dir, 'spec.json'), JSON.stringify(p, null, 1));
  assert.equal((await a.call('POST', '/replaces', { ...(await a.tokens()), name: 'Here' })).body.code, 'not_english');
  const b = await app(t);
  assert.equal((await b.call('POST', '/replaces', { ...(await b.tokens()), name: 'Demo' })).body.code, 'unavailable');
  assert.equal((await b.call('GET', '/replaces')).body.canLink, false);
});

test('a linked draft is still refused when a Motion project of the lesson\'s name appears before Save', async (t) => {
  const a = await app(t, { nameExists: () => true, getLesson: async () => LESSON() });
  assert.equal((await a.call('POST', '/replaces', { ...(await a.tokens()), name: 'Demo' })).status, 200);
  fs.mkdirSync(path.join(a.root, 'out/_motion/Demo'), { recursive: true });
  const r = await a.call('POST', '/save', await a.tokens());
  assert.equal(r.body.code, 'name_taken'); assert.match(r.body.error, /a Motion video named Demo already exists/); assert.equal(a.state.renders.length, 0);
});

// ---------------------------------------------------------------- Replace lesson over an older converted copy
// /motion/open's conversion of the classic render leaves out/_motion/<lesson> with the OLD screenshots. Never published
// as Motion, it no longer blocks a re-shoot: Save moves it aside (never deleted), the receipts name where, and the saved
// video can put it back until it is published.
const SUPERSEDE_SENTENCE = 'An older converted copy of this lesson (old screenshots) will be kept aside and replaced.';
function convertedCopy(root, name = 'Demo', { how = 'converted', by = 'stephen', ops = {}, from = null } = {}) {
  const dir = path.join(root, 'out/_motion', name);
  const w = (p, data) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), typeof data === 'string' ? data : JSON.stringify(data, null, 1)); };
  w('open.json', { how, at: '2026-12-02T23:56:41.794Z', by, from });
  w('origin.json', { schema: 1, sharedFingerprint: 'abc', recordedAt: '2026-12-02T23:56:41.798Z', source: 'opened' });
  w('spec.json', { version: 2, engine: 'motion', name, scenes: [{ id: 'title', type: 'title', title: 'Old conversion' }] });
  w('script.json', { name, title: 'Demo lesson', steps: [] });
  w('review.json', { schema: 1, revision: 0, nextScene: 1, history: [], operations: { 'aaaaaaaa-0000-4000-8000-000000000001': { kind: 'save', status: 'done', at: '2026-12-02T23:57:12.291Z' }, ...ops } });
  w('assets/slides/s01.png', 'OLD SIDEBAR');
  w(`${name}.motion.mp4`, 'old classic-converted mp4');
  return dir;
}
const tree = (dir) => {
  const out = {};
  const walk = (rel) => { for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) walk(r); else out[r] = sha(path.join(dir, r)); } };
  walk('');
  return out;
};
const asides = (root) => { try { return fs.readdirSync(path.join(root, 'out/_motion/_superseded')).sort(); } catch { return []; } };

test('Replace lesson over an older CONVERTED copy: the card says so, Save keeps the old copy aside (receipts name it), and Undo puts it back byte for byte', async (t) => {
  const a = await app(t, { nameExists: (n) => n === 'Demo', getLesson: async (n) => (n === 'Demo' ? LESSON() : null), whoami: 'stephen',
    lessons: () => [{ name: 'Demo', title: 'Demo lesson', engine: 'classic' }] });
  const old = convertedCopy(a.root), before = tree(old);
  let info = (await a.call('GET', '/replaces')).body;
  assert.equal(info.suggestion?.name, 'Demo', 'an old conversion no longer hides the suggestion');
  assert.deepEqual([info.suggestion.supersedes.replaceable, info.suggestion.supersedes.how, info.suggestion.supersedes.sentence], [true, 'converted', SUPERSEDE_SENTENCE]);
  let r = await a.call('POST', '/replaces', { ...(await a.tokens()), name: 'Demo' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  info = (await a.call('GET', '/replaces')).body;
  assert.deepEqual([info.linked.name, info.linked.supersedes?.replaceable, info.linked.supersedes?.sentence], ['Demo', true, SUPERSEDE_SENTENCE]);
  assert.deepEqual(tree(old), before, 'linking moves nothing');
  r = await a.call('POST', '/save', await a.tokens());
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const done = await a.waitSave(DRAFT);
  assert.equal(done.redirect, 'Demo', JSON.stringify(done));
  // the old copy is aside, intact, with a note of why; nothing deleted
  const [aside, ...more] = asides(a.root);
  assert.deepEqual(more, []); assert.match(aside, /^Demo-\d{14}$/);
  const asideDir = path.join(a.root, 'out/_motion/_superseded', aside), moved = tree(asideDir);
  const note = JSON.parse(fs.readFileSync(path.join(asideDir, 'superseded.json'), 'utf8'));
  delete moved['superseded.json'];
  assert.deepEqual(moved, before, 'the older copy is kept byte for byte');
  assert.deepEqual([note.name, note.kind, note.how, note.convertedAt, note.by, note.replacedBy.draftId, note.lesson.name], ['Demo', 'converted-copy', 'converted', '2026-12-02T23:56:41.794Z', 'stephen', DRAFT, 'Demo']);
  // the new project holds the name; both receipts name where the old copy went
  const saved = path.join(a.root, 'out/_motion/Demo');
  assert.equal(JSON.parse(fs.readFileSync(path.join(saved, 'spec.json'), 'utf8')).scenes.length, 3);
  const rel = `out/_motion/_superseded/${aside}`;
  const receipt = JSON.parse(fs.readFileSync(path.join(a.root, 'out/_motion/_receipts', `${DRAFT}.json`), 'utf8'));
  assert.deepEqual([receipt.supersedes.path, receipt.supersedes.how, receipt.replaces.name], [rel, 'converted', 'Demo']);
  const saveOp = Object.values(JSON.parse(fs.readFileSync(path.join(saved, 'review.json'), 'utf8')).operations).find((o) => o.kind === 'save');
  assert.equal(saveOp.supersedes.path, rel);
  // the saved video offers Undo while it is not published
  info = (await a.call('GET', '/replaces', undefined, 'Demo')).body;
  assert.deepEqual([info.draft, info.superseded.path, info.superseded.canRestore, info.superseded.how], [false, rel, true, 'converted']);
  assert.match(info.superseded.sentence, /older converted copy of this lesson \(old screenshots\) was kept aside/);
  const newTree = tree(saved);
  r = await a.call('POST', '/superseded/restore', await a.tokens('Demo'), 'Demo');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.restoredFrom, rel);
  assert.deepEqual(tree(saved), before, 'the older copy is back exactly as it was');
  const back = asides(a.root);
  assert.deepEqual(back.length, 1); assert.match(back[0], /^Demo-\d{14}-replacement$/);
  const keptNew = tree(path.join(a.root, 'out/_motion/_superseded', back[0]));
  const keptNote = JSON.parse(fs.readFileSync(path.join(a.root, 'out/_motion/_superseded', back[0], 'superseded.json'), 'utf8'));
  assert.deepEqual([keptNote.kind, keptNote.restored, r.body.setAside], ['replacement', rel, `out/_motion/_superseded/${back[0]}`]);
  assert.equal(keptNew['spec.json'], newTree['spec.json'], 'the re-shoot is kept aside, not deleted');
  assert.ok(Object.values(JSON.parse(fs.readFileSync(path.join(a.root, 'out/_motion/_superseded', back[0], 'review.json'), 'utf8')).operations).some((o) => o.kind === 'restore-superseded' && o.restored === rel));
});

test('an UPGRADED (M1) copy made here qualifies too; published, shared, downloaded or teammate-edited copies keep the lesson_is_motion refusal', async (t) => {
  const cases = [
    ['upgraded here', {}, null, 200],
    ['published', {}, (d) => fs.writeFileSync(path.join(d, 'baseline.json'), '{"schema":1,"engine":"motion","status":"live"}'), /published or shared/],
    ['shared bundle', {}, (d) => fs.writeFileSync(path.join(d, 'bundle.json'), '{}'), /published or shared/],
    ['publish started', {}, (d) => fs.mkdirSync(path.join(d, 'publish')), /published or shared/],
    ['downloaded', { how: 'downloaded' }, null, /not converted from the classic video/],
    ['from a teammate', { from: { specVersion: 'x' } }, null, /not converted from the classic video/],
    ['edited by ben', { ops: { 'aaaaaaaa-0000-4000-8000-000000000009': { kind: 'edit', status: 'done', at: '2026-12-03T00:00:00Z', by: 'ben' } } }, null, /edits by ben/],
  ];
  for (const [label, opts, after, want] of cases) {
    const a = await app(t, { getLesson: async () => LESSON(), whoami: 'stephen' });
    const d = convertedCopy(a.root, 'Demo', { how: label === 'upgraded here' ? 'upgraded' : 'converted', ...opts });
    after?.(d);
    const before = tree(d);
    const r = await a.call('POST', '/replaces', { ...(await a.tokens()), name: 'Demo' });
    if (want === 200) { assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.body)}`); continue; }
    assert.deepEqual([r.status, r.body.code], [409, 'lesson_is_motion'], label); assert.match(r.body.error, want, label);
    assert.deepEqual(tree(d), before, label); assert.deepEqual(asides(a.root), [], label);
  }
});

test('the older copy is re-checked at Save (published since the link: refused, nothing moved) and while it is busy (refused); Undo stops once the re-shoot is published', async (t) => {
  const a = await app(t, { nameExists: () => true, getLesson: async () => LESSON(), whoami: 'stephen' });
  const old = convertedCopy(a.root);
  assert.equal((await a.call('POST', '/replaces', { ...(await a.tokens()), name: 'Demo' })).status, 200);
  // busy (e.g. open in a render)
  const hold = a.studio.reserve('Demo', 'render');
  let r = await a.call('POST', '/save', await a.tokens());
  assert.deepEqual([r.status, r.body.code], [409, 'project_busy']); assert.match(r.body.error, /older converted copy of Demo/);
  hold.release();
  // published as Motion after the link
  fs.writeFileSync(path.join(old, 'baseline.json'), '{"schema":1,"engine":"motion","status":"live"}');
  const before = tree(old);
  assert.equal((await a.call('GET', '/replaces')).body.linked.supersedes.replaceable, false);
  r = await a.call('POST', '/save', await a.tokens());
  assert.deepEqual([r.status, r.body.code], [409, 'name_taken']); assert.match(r.body.error, /published or shared/);
  assert.deepEqual(tree(old), before); assert.deepEqual(asides(a.root), []); assert.equal(a.state.renders.length, 0);
  // not published after all: Save goes through, then the re-shoot is published, and Undo is refused
  fs.rmSync(path.join(old, 'baseline.json'));
  r = await a.call('POST', '/save', await a.tokens());
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.equal((await a.waitSave(DRAFT)).redirect, 'Demo');
  const saved = path.join(a.root, 'out/_motion/Demo');
  fs.writeFileSync(path.join(saved, 'baseline.json'), '{"schema":1,"engine":"motion","status":"live"}');
  const info = (await a.call('GET', '/replaces', undefined, 'Demo')).body;
  assert.deepEqual([info.superseded.canRestore, /was published/.test(info.superseded.why)], [false, true]);
  const savedBefore = tree(saved), asideBefore = asides(a.root);
  r = await a.call('POST', '/superseded/restore', await a.tokens('Demo'), 'Demo');
  assert.deepEqual([r.status, r.body.code], [409, 'cannot_restore']);
  assert.deepEqual(tree(saved), savedBefore); assert.deepEqual(asides(a.root), asideBefore);
  // a draft has nothing to put back
  const b = await app(t);
  assert.equal((await b.call('POST', '/superseded/restore', await b.tokens())).body.code, 'not_saved');
});

// ---------------------------------------------------------------- re-voice: the slide length follows the new take
test('voicing a slide that had no take: its length follows the new take only (a moved line\'s copied length is not added again); a manual longer length and a re-voiced take keep the old rules', async (t) => {
  const a = await app(t);                                                // the fake take lasts 2.5 s
  const voice = async (id) => { const r = await a.call('POST', `/voice/${id}`, await a.tokens()); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.spec.scenes.find((s) => s.id === id); };
  const edit = async (id, patch) => { const r = await a.edit((s) => Object.assign(s.scenes.find((x) => x.id === id), patch)); assert.equal(r.status, 200, JSON.stringify(r.body)); };
  // drop both takes: silent slides
  await edit('s01', { narration: '' }); await voice('s01');
  await edit('s02', { narration: '' }); let s = await voice('s02');
  assert.deepEqual([s.audio, s.dur], [null, 3]);
  // the re-shoot case: a line moved onto a silent slide WITH its length (4.4 s = the 2.5 s take + 1.9)
  await edit('s02', { narration: 'Moved line.', dur: 4.4 });
  s = await voice('s02');
  assert.equal(s.dur, 4.4, 'take 2.5 + 1.9 tail, not 4.4 + 2.5 = 6.9');
  // a silent slide at the 1.9 s hold gets take + tail, as before
  await edit('s01', { narration: 'New words.', dur: 1.9 });
  s = await voice('s01');
  assert.equal(s.dur, 4.4);
  // re-voicing an existing take keeps a length the owner set by hand (moves by the difference between takes: 2.5 - 2.5)
  await edit('s01', { narration: 'Other words.', dur: 9 });
  assert.equal((await voice('s01')).dur, 9);
});

test('applyLineTake: no take before -> max(voice delay + take + 1.9, the slide\'s own length); a take before -> the old difference rule', () => {
  const silent = (extra) => ({ id: 's', narration: 'Hi.', audio: null, audioDur: 0, audioText: '', dur: 1.9, ...extra });
  assert.equal(applyLineTake(silent(), { audio: 'a.mp3', audioDur: 3 }).dur, 4.9);
  assert.equal(applyLineTake(silent({ dur: 4.9 }), { audio: 'a.mp3', audioDur: 3 }).dur, 4.9, 'a copied length is not added to');
  assert.equal(applyLineTake(silent({ dur: 12 }), { audio: 'a.mp3', audioDur: 3 }).dur, 12, 'a longer length set by hand stays');
  assert.equal(applyLineTake(silent({ voiceDelay: 0.5 }), { audio: 'a.mp3', audioDur: 3 }).dur, 5.4, 'the voice delay is part of the slide');
  assert.equal(applyLineTake(silent(), { audio: 'a.mp3', audioDur: 0.01 }).dur, 1.91);
  const voiced = { id: 's', narration: 'New.', audio: 'old.mp3', audioDur: 2, audioText: 'Old.', dur: 8 };
  assert.equal(applyLineTake(voiced, { audio: 'b.mp3', audioDur: 3 }).dur, 9, 'an existing take: length moves by the difference');
  assert.deepEqual([applyLineTake({ ...voiced }, null).dur, applyLineTake({ ...voiced }, null).audio], [6, null]);
});

// ---------------------------------------------------------------- Re-shoot over the lesson's OWN published Motion video
// A fresh draft may be linked to a lesson that is already a published Motion video (its project here): Save moves that
// published project aside (kept, restorable until the re-shoot is published) and the draft takes the lesson's name.
const RESHOOT_SENTENCE = 'This re-shoot replaces the current Motion video of "Demo lesson" (the current version is kept aside and can be restored).';
const OWN_PUBLISH = '22222222-2222-4222-8222-222222222222';
function publishedCopy(root, name = 'Demo', { ops = {}, journal = { startedAt: '2026-12-01T09:00:00Z', finished: { status: 'published' } }, driveFileId = '1jXXKANxlDi4LwTcUyX1C-NPOC_lFMgy1' } = {}) {
  const dir = path.join(root, 'out/_motion', name);
  const w = (p, data) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), typeof data === 'string' ? data : JSON.stringify(data, null, 1)); };
  const specText = JSON.stringify({ version: 2, engine: 'motion', name, scenes: [{ id: 'title', type: 'title', title: 'Published Motion' }] }, null, 1);
  w('spec.json', specText);
  w('script.json', { name, title: 'Demo lesson', engine: 'motion', steps: [] });
  w('review.json', { schema: 1, revision: 2, nextScene: 1, history: [], operations: { 'aaaaaaaa-0000-4000-8000-000000000001': { kind: 'save', status: 'done', at: '2026-12-01T08:59:00.000Z', by: 'stephen' }, ...ops } });
  w('baseline.json', { schema: 1, engine: 'motion', name, status: 'live', publishId: OWN_PUBLISH, publishedAt: '2026-12-01T09:00:00.000Z', publishedBy: 'stephen',
    spec: { version: specVersion(specText), sha256: crypto.createHash('sha256').update(specText).digest('hex') }, mp4: { sha256: 'f'.repeat(64) },
    drive: { fileId: driveFileId, md5: 'ba83281cda23e1e6b9a8a5b348ceb2bc' }, pylon: { articleId: '1b35b6e7-old', mode: 'video_src' } });
  w('bundle.json', { schema: 1, contentSha256: 'e'.repeat(64) });
  w('drive-live.json', { schema: 1, name });
  if (journal) w(`publish/${OWN_PUBLISH}/journal.json`, journal);
  w('assets/slides/s01.png', 'PUBLISHED MOTION SLIDE');
  w(`${name}.motion.mp4`, 'published motion mp4');
  return dir;
}
const MOTION_LESSON = () => LESSON('Demo', { engine: 'motion', pylonArticleId: 'e20affa9-183f-4916-b2c5-74fd064e62b0' });

test('Re-shoot over its own published Motion lesson: suggested, linked (card sentence), Save moves the published project aside, and Undo puts it back byte for byte', async (t) => {
  const asked = [];
  const a = await app(t, { nameExists: (n) => n === 'Demo', whoami: 'stephen', getLesson: async (n) => (n === 'Demo' ? MOTION_LESSON() : null),
    lessons: () => [{ name: 'Demo', title: 'Demo lesson', engine: 'motion' }], checkMotionLesson: async (n, l) => { asked.push([n, l.engine, l.pylonArticleId, l.motion.publishId]); return { ok: true }; } });
  const old = publishedCopy(a.root), before = tree(old);
  let info = (await a.call('GET', '/replaces')).body;
  assert.deepEqual([info.suggestion?.name, info.suggestion?.engine, info.suggestion?.reshoot?.sentence], ['Demo', 'motion', RESHOOT_SENTENCE]);
  let r = await a.call('POST', '/replaces', { ...(await a.tokens()), name: 'Demo' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(asked, [['Demo', 'motion', 'e20affa9-183f-4916-b2c5-74fd064e62b0', OWN_PUBLISH]], 'the service checks ran with the lesson\'s CURRENT article id');
  const link = JSON.parse(fs.readFileSync(path.join(a.dir, 'replaces.json'), 'utf8'));
  assert.deepEqual([link.engine, link.pylonArticleId, link.motion.publishId, link.motion.driveMd5, link.motion.bundleSha256, link.motion.localEdits], ['motion', 'e20affa9-183f-4916-b2c5-74fd064e62b0', OWN_PUBLISH, 'ba83281cda23e1e6b9a8a5b348ceb2bc', 'e'.repeat(64), false]);
  info = (await a.call('GET', '/replaces')).body;
  assert.deepEqual([info.linked.engine, info.linked.reshoot.sentence, info.linked.supersedes.replaceable, info.linked.supersedes.how], ['motion', RESHOOT_SENTENCE, true, 'published']);
  assert.deepEqual(tree(old), before, 'linking moves nothing');
  r = await a.call('POST', '/save', await a.tokens());
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.equal(asked.length, 2, 'Save asked the services again');
  assert.equal((await a.waitSave(DRAFT)).redirect, 'Demo');
  const [aside, ...more] = asides(a.root);
  assert.deepEqual(more, []); assert.match(aside, /^Demo-\d{14}$/);
  const asideDir = path.join(a.root, 'out/_motion/_superseded', aside), moved = tree(asideDir);
  const note = JSON.parse(fs.readFileSync(path.join(asideDir, 'superseded.json'), 'utf8'));
  delete moved['superseded.json'];
  assert.deepEqual(moved, before, 'the published project is kept byte for byte (baseline, bundle, publish journal included)');
  assert.deepEqual([note.kind, note.how, note.publishId, note.driveFileId, note.driveMd5, note.articleId, note.replacedBy.draftId, note.lesson.engine], ['published-motion', 'published', OWN_PUBLISH, '1jXXKANxlDi4LwTcUyX1C-NPOC_lFMgy1', 'ba83281cda23e1e6b9a8a5b348ceb2bc', '1b35b6e7-old', DRAFT, 'motion']);
  const saved = path.join(a.root, 'out/_motion/Demo');
  assert.equal(fs.existsSync(path.join(saved, 'baseline.json')), false, 'the re-shoot has no baseline: Publish replaces the lesson in place');
  assert.equal(JSON.parse(fs.readFileSync(path.join(saved, 'replaces.json'), 'utf8')).engine, 'motion');
  const rel = `out/_motion/_superseded/${aside}`;
  const receipt = JSON.parse(fs.readFileSync(path.join(a.root, 'out/_motion/_receipts', `${DRAFT}.json`), 'utf8'));
  assert.deepEqual([receipt.supersedes.path, receipt.supersedes.how, receipt.supersedes.publishId, receipt.replaces.engine], [rel, 'published', OWN_PUBLISH, 'motion']);
  info = (await a.call('GET', '/replaces', undefined, 'Demo')).body;
  assert.deepEqual([info.superseded.path, info.superseded.canRestore, info.superseded.how, info.superseded.publishId], [rel, true, 'published', OWN_PUBLISH]);
  assert.match(info.superseded.sentence, /previously published Motion video of this lesson was kept aside/);
  r = await a.call('POST', '/superseded/restore', await a.tokens('Demo'), 'Demo');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(tree(saved), before, 'the published version is back exactly as it was');
  const back = asides(a.root);
  assert.equal(back.length, 1); assert.match(back[0], /^Demo-\d{14}-replacement$/);
});

test('Re-shoot over its own Motion lesson refuses to link: no service check, a teammate\'s unpublished edits, an unfinished publish, Drive changed / video or article gone / teammate\'s shared version, a moved Drive file', async (t) => {
  const cases = [
    ['no service check', {}, {}, null, 'lesson_is_motion', /already a Motion video/],
    ['ben edited after the publish', { ops: { 'aaaaaaaa-0000-4000-8000-000000000009': { kind: 'edit', status: 'done', at: '2026-12-02T10:00:00.000Z', by: 'ben' } } }, {}, { ok: true }, 'unpublished_edits', /ben changed the Motion video "Demo lesson" after it was last published/],
    ['unfinished publish', { journal: { startedAt: '2026-12-01T09:00:00Z' } }, {}, { ok: true }, 'recovery_required', /did not finish \(interrupted\)/],
    ['drive changed', {}, {}, { ok: false, code: 'drive_changed', message: 'The video on Google Drive is not the one "Demo lesson" last published as Motion: someone replaced it since. Nothing was changed.' }, 'drive_changed', /someone replaced it since\. Nothing was linked\./],
    ['video gone', {}, {}, { ok: false, code: 'lesson_video_missing', message: 'The Google Drive video of the lesson "Demo lesson" is gone, so it cannot be replaced in place. Nothing was changed.' }, 'lesson_video_missing', /is gone/],
    ['article gone', {}, {}, { ok: false, code: 'lesson_article_missing', message: 'The Pylon article of the lesson "Demo lesson" is gone, so its video cannot be swapped. Nothing was changed.' }, 'lesson_article_missing', /Pylon article/],
    ['teammate shared', {}, {}, { ok: false, code: 'teammate_edits', message: 'benhuber saved a different version of "Demo lesson" for the team. Nothing was changed.' }, 'teammate_edits', /benhuber saved a different version/],
    ['drive file moved', { driveFileId: 'SomeOtherFileId' }, {}, { ok: true }, 'lesson_moved', /different Google Drive video/],
  ];
  for (const [label, copyOpts, , check, code, words] of cases) {
    const a = await app(t, { whoami: 'stephen', getLesson: async () => MOTION_LESSON(), ...(check ? { checkMotionLesson: async () => check } : {}) });
    const d = publishedCopy(a.root, 'Demo', copyOpts), before = tree(d), draftBefore = onDisk(a.dir);
    const r = await a.call('POST', '/replaces', { ...(await a.tokens()), name: 'Demo' });
    assert.deepEqual([r.status, r.body.code], [409, code], `${label}: ${JSON.stringify(r.body)}`); assert.match(r.body.error, words, label);
    assert.deepEqual(tree(d), before, label); assert.deepEqual(onDisk(a.dir), draftBefore, label);
    assert.equal(fs.existsSync(path.join(a.dir, 'replaces.json')), false, label); assert.deepEqual(asides(a.root), [], label);
  }
});

test('Re-shoot over its own Motion lesson is re-checked at Save: a service refusal or a newer publish since the link stops it and nothing is moved', async (t) => {
  let answer = { ok: true };
  const a = await app(t, { nameExists: () => true, whoami: 'stephen', getLesson: async () => MOTION_LESSON(), checkMotionLesson: async () => answer });
  const old = publishedCopy(a.root);
  assert.equal((await a.call('POST', '/replaces', { ...(await a.tokens()), name: 'Demo' })).status, 200);
  const before = tree(old);
  answer = { ok: false, code: 'drive_changed', message: 'The video on Google Drive is not the one "Demo lesson" last published as Motion: someone replaced it since. Nothing was changed.' };
  let r = await a.call('POST', '/save', await a.tokens());
  assert.deepEqual([r.status, r.body.code], [409, 'drive_changed']); assert.match(r.body.error, /^Nothing was saved: .*someone replaced it since\. Nothing was overwritten\.$/);
  assert.deepEqual(tree(old), before); assert.deepEqual(asides(a.root), []); assert.equal(a.state.renders.length, 0);
  answer = { ok: true };
  const b = JSON.parse(fs.readFileSync(path.join(old, 'baseline.json'), 'utf8')); b.publishId = '33333333-3333-4333-8333-333333333333';
  fs.writeFileSync(path.join(old, 'baseline.json'), JSON.stringify(b));
  r = await a.call('POST', '/save', await a.tokens());
  assert.deepEqual([r.status, r.body.code], [409, 'name_taken']); assert.match(r.body.error, /published again after this re-shoot was linked/);
  assert.deepEqual(asides(a.root), []); assert.equal(a.state.renders.length, 0);
});

// ---------------------------------------------------------------- re-shoot clean-up: takes follow their lines
test('moving a line to another slide (Editor spec route) moves its take: the emptied slide keeps no stale audio and Save is not blocked', async (t) => {
  const a = await app(t);
  const before = await a.get();
  const take = before.spec.scenes[1].audio;                                    // s01 says "One." (take 1 s, slide 4 s)
  // The mvline.py edit from the run: s01's line goes onto s02 (its own line removed), s02 gets the longer length.
  const r = await a.edit((s) => { s.scenes[2].narration = 'One.'; s.scenes[2].caption = 'One.'; s.scenes[1].narration = ''; s.scenes[1].caption = ''; });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const [, s01, s02] = r.body.spec.scenes;
  assert.deepEqual([s01.audio, s01.audioDur, s01.audioText], [null, 0, ''], 'the emptied slide drops its take at once');
  assert.deepEqual([s02.audio, s02.audioDur, s02.audioText], [take, 1, 'One.'], 'the moved line keeps its take');
  assert.ok(s02.dur >= 1 + 1.9, `the slide is at least take + tail (${s02.dur})`);
  assert.equal(a.state.calls.length, 0, 'nothing was voiced: no ElevenLabs characters');
  const g = await a.get();
  assert.equal((await a.call('POST', '/render', { revision: g.revision, version: g.version, operationId: op() })).body.code === 'pending_narration', false);
  const save = await a.call('POST', '/save', await a.tokens());
  assert.notEqual(save.body.code, 'pending_narration', JSON.stringify(save.body));
});

test('an emptied line drops its take in the edit itself, even without a voice call; a length the edit set is kept', async (t) => {
  const a = await app(t);
  const r = await a.edit((s) => { s.scenes[1].narration = ''; s.scenes[1].dur = 2.5; });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.spec.scenes[1].audio, r.body.spec.scenes[1].dur], [null, 2.5]);
  const plain = await a.edit((s) => { s.scenes[2].narration = ''; });
  assert.deepEqual([plain.body.spec.scenes[2].audio, plain.body.spec.scenes[2].dur], [null, 3], 'without a set length it shrinks by the dropped take');
});

test('a slide is never shorter than its take (+ the 1.9 s tail), also after a re-voice: the 1.9 s slide under a 4.3 s take', async (t) => {
  const a = await app(t);                                                   // the fake take lasts 2.5 s
  // The live case: a shortened line on a slide whose length had been set to 1.9 s, then voiced again.
  await a.edit((s) => { s.scenes[1].narration = 'One, shorter.'; s.scenes[1].dur = 1.9; });
  const r = await a.call('POST', '/voice/s01', await a.tokens());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const s01 = r.body.spec.scenes[1];
  assert.equal(s01.audioDur, 2.5);
  assert.equal(s01.dur, 4.4, 'take 2.5 + tail 1.9, never the 1.9 s it was left at');
  // A longer hand-set length stays.
  await a.edit((s) => { s.scenes[2].narration = 'Two, again.'; s.scenes[2].dur = 12; });
  assert.equal((await a.call('POST', '/voice/s02', await a.tokens())).body.spec.scenes[2].dur, 12 + 2.5 - 1);
});
