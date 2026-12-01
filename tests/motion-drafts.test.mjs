// Motion drafts on the bridge: what an id opens, what counts as a video, and the build job.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createMotionStudio, freshElevenLabsCredits } from '../tools/motion-studio.mjs';

const VOICE = 'el:vTckqxNLVCsRq5sZsOrw', DRAFT = 'd0123456789ab', LINE = 'Line 1.';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const SCRIPT = { name: 'Add a branch', title: 'Add a branch', recording: { id: 'rec-1' },
  steps: [{ index: 0, action: 'navigate', route: '/branches', url: 'https://app.hadrius.com/branches', media: { pre: 'step_a.png' }, narration: '', caption: '', capture: true }] };
const spec = (dir, name) => ({ version: 2, engine: 'motion', language: 'en', output: 'video', module: 'Branches', name, captions: 'narration', voice: VOICE, music: null, bumpers: { pre: [], post: [] },
  scenes: [{ id: 'title', type: 'title', dur: 3.4, kicker: 'Branches', title: 'Add a branch' },
    { id: 's01', type: 'step', action: 'click', image: `${dir}/assets/slides/s01.png`, dur: 1.9, target: null, caption: '', narration: '', audio: null, audioDur: 0, audioText: '', route: '/branches', source: 'capture', stepId: 'step_a.png', overlays: [] }] });

async function bridge(t, over = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-drafts-'));
  const w = (rel, data) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); return p; };
  w('out/Demo/slides/slide_01.png', 'png');
  w('out/Demo/assembly.json', JSON.stringify({ slides: [{ slide: 1, step: 0, file: 'slide_01.png', action: 'click', sdur: 1.9, adur: 0, narration: '', caption: '' }] }));
  w('out/_recordings/rec-1/step_a.png', PNG);
  const py = { requests: [], gate: null, error: null };
  const runPython = async (request, { onLine = () => {}, signal } = {}) => {
    py.requests.push(request);
    onLine('[build] phase: Voicing narration'); onLine('[build] need 7 left 5000'); onLine('[build] lines 1/1');
    if (py.gate) await Promise.race([py.gate, new Promise((r) => signal?.addEventListener('abort', r, { once: true }))]);
    if (signal?.aborted) { if (py.exitGate) await py.exitGate; return { ok: false, cancelled: true, error: 'The build was cancelled.' }; }
    if (py.uncertain) {
      const doc = { version: 1, recordingId: request.recordingId, entries: [{ operationId: 'op-u', status: 'uncertain', expectedCharacters: 7, characters: null, cached: false, at: 'x', by: 'build', sceneId: 's01', voice: request.voice, model: 'm', buildId: request.buildId }] };
      fs.mkdirSync(path.dirname(request.spendFile), { recursive: true }); fs.writeFileSync(request.spendFile, JSON.stringify(doc));
      onLine('[build] spent 0 unresolved 1');
      return { ok: false, error: 'ElevenLabs timed out.' };
    }
    if (py.error) return { ok: false, error: py.error };
    for (const f of ['assets/slides/s01.png', 'assets/takes/s01-el-x.mp3', 'assets/cards/logo_card.mp4', 'assets/cards/support_card.mp4']) { const p = path.join(request.dir, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'x'); }
    const line = request.steps[0].narration;
    const doc = fs.existsSync(request.spendFile) ? JSON.parse(fs.readFileSync(request.spendFile, 'utf8')) : { version: 1, recordingId: request.recordingId, entries: [] };
    const operationId = crypto.randomUUID().replace(/-/g, '');
    doc.entries.push({ operationId, status: 'committed', expectedCharacters: line.length, characters: line.length, cached: false, at: '2026-12-01T10:00:00.000Z', by: 'build', sceneId: 's01', voice: request.voice, model: 'eleven_multilingual_v2', buildId: request.buildId });
    fs.mkdirSync(path.dirname(request.spendFile), { recursive: true }); fs.writeFileSync(request.spendFile, JSON.stringify(doc));
    onLine(`[build] spent ${line.length} unresolved 0`);
    return { ok: true, voice: request.voice, model: 'eleven_multilingual_v2', voiceFilter: '', creditsBefore: 5000, characters: line.length, moduleLabel: 'Branches',
      slides: [{ id: 's01', image: 'assets/slides/s01.png', target: null, viewport: { width: 1600, height: 900 }, narration: line, caption: line, route: '/branches', action: 'navigate', audio: 'assets/takes/s01-el-x.mp3', audioDur: 1, dur: 2.9, characters: line.length, cached: false, operationId }],
      cards: { logo: 'assets/cards/logo_card.mp4', support: 'assets/cards/support_card.mp4' } };
  };
  py.onProgress = null;
  const drafts = { hasElevenLabsKey: () => true, defaultVoice: () => VOICE, acceptVoice: async (v) => v, lookupVoice: async () => ({ name: 'Elena' }), credits: async () => ({ remaining: 5000 }),
    pickedModule: (m) => (['Branches', 'Marketing'].includes(m) ? m : null), alive: () => false, onProgress: (id, p) => py.onProgress?.(id, p), resolveModule: async () => 'Branches', fetchRecording: async () => 0, narrate: async () => [LINE], claude: async () => '{}', runPython, ...over.drafts };
  const s = createMotionStudio({ REPO_ROOT: root, exec: async () => '', drafts, ...over.studio });
  if (over.before) over.before(root, w);
  const server = http.createServer((req, res) => s.handle(req, res, new URL(req.url, 'http://x')));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body) => { const r = await fetch(base + p, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json() }; };
  const settled = async (id) => { for (let i = 0; i < 150; i++) { const b = (await call('GET', `/motion/${id}`)).body.build; if (b && b.status !== 'building') return b; await new Promise((r) => setTimeout(r, 20)); } throw new Error('the build never finished'); };
  const inDrafts = () => { try { return fs.readdirSync(path.join(root, 'out/_motion/_drafts')); } catch { return null; } };
  return { root, w, py, call, base, settled, inDrafts, s };
}
const order = () => ({ script: SCRIPT, voice: VOICE, language: 'en', output: 'video', module: 'Branches', narrate: true, operationId: crypto.randomUUID() });

test('a draft id opens its own folder, and a saved name opens its own', async (t) => {
  const { w, call, base } = await bridge(t), dir = `out/_motion/_drafts/${DRAFT}`;
  w(`${dir}/assets/slides/s01.png`, 'png'); w(`${dir}/spec.json`, JSON.stringify(spec(dir, 'Add-a-branch'), null, 1));
  const got = (await call('GET', `/motion/${DRAFT}`)).body;
  assert.deepEqual([got.id, got.video.kind, got.video.name, got.video.title, got.video.steps, got.spec.version, got.build], [DRAFT, 'draft', 'Add-a-branch', 'Add a branch', 1, 2, null]);
  assert.equal((await fetch(`${base}/motion/${DRAFT}/img/s01`)).status, 200);
  const missing = await call('GET', '/motion/dffffffffffff');
  assert.equal(missing.status, 404); assert.match(missing.body.error, /no draft with that id/);
  const list = (await call('GET', '/motion')).body;
  assert.deepEqual([list.drafts.map((d) => d.id), list.items.map((v) => v.name)], [[DRAFT], ['Demo']]);
});

test('a video exists when it has a spec, and can be converted when it has a classic render', async (t) => {
  const { w, call } = await bridge(t);
  w('out/_motion/Only-Motion/spec.json', JSON.stringify(spec('out/_motion/Only-Motion', 'Only-Motion')));
  const motion = (await call('GET', '/motion/Only-Motion')).body.video, classic = (await call('GET', '/motion/Demo')).body.video;
  assert.deepEqual([motion.kind, motion.convertible, classic.kind, classic.convertible], ['motion', false, 'classic', true]);
  const again = await call('POST', '/motion/Only-Motion');
  assert.equal(again.status, 200); assert.equal(again.body.created, false);
  const by = Object.fromEntries((await call('GET', '/motion')).body.items.map((v) => [v.name, v]));
  assert.deepEqual([by['Only-Motion'].hasSpec, by.Demo.hasSpec, by.Demo.eligible], [true, false, true]);
});

test('the rendered file is named after the video, not after the draft folder', async (t) => {
  const { w, call, base } = await bridge(t), dir = `out/_motion/_drafts/${DRAFT}`;
  w(`${dir}/spec.json`, JSON.stringify(spec(dir, 'Add-a-branch'), null, 1)); w(`${dir}/Add-a-branch.motion.mp4`, 'mp4');
  w(`${dir}/render.json`, JSON.stringify({ specVersion: 'older', duration: 5.3, renderedAt: 'then', warnings: [] }));
  assert.deepEqual((({ duration, stale }) => [duration, stale])((await call('GET', `/motion/${DRAFT}`)).body.render), [5.3, true]);
  assert.equal((await fetch(`${base}/motion/${DRAFT}/video.mp4`)).status, 200);
});

test('POST /motion/drafts builds in the background, one at a time, and reports progress', async (t) => {
  const { py, call, settled, inDrafts } = await bridge(t);
  let open; py.gate = new Promise((r) => { open = r; });
  const made = await call('POST', '/motion/drafts', order()), id = made.body.id;
  assert.equal(made.status, 200); assert.match(id, /^d[0-9a-f]{12}$/);
  assert.equal((await call('POST', '/motion/drafts', order())).status, 409);
  await new Promise((r) => setTimeout(r, 60));
  const mid = (await call('GET', `/motion/${id}`)).body;
  assert.deepEqual([mid.spec, mid.build.status, mid.build.phase, mid.build.lines, mid.build.characters, mid.build.creditsLeft], [null, 'building', 'Voicing narration', { done: 1, total: 1 }, 7, 5000]);
  assert.equal((await call('GET', `/motion/${id}/preview`)).status, 409);
  open();
  assert.deepEqual((({ status, spent }) => [status, spent])(await settled(id)), ['ready', LINE.length]);
  const ready = (await call('GET', `/motion/${id}`)).body;
  assert.deepEqual([ready.video.kind, ready.spec.scenes[1].narration, ready.spec.scenes[1].stepId, py.requests[0].steps[0].narration, inDrafts()], ['draft', LINE, 'step_a.png', LINE, [id]]);
});

test('a build that is refused leaves no draft and says what was not done', async (t) => {
  const { py, call, settled, inDrafts } = await bridge(t);
  py.error = "ElevenLabs has 3 characters left and this video's narration needs 7. Nothing was voiced.";
  const b = await settled((await call('POST', '/motion/drafts', { script: SCRIPT, voice: VOICE, operationId: crypto.randomUUID() })).body.id);
  assert.equal(b.status, 'failed'); assert.match(b.error, /^No draft was made: ElevenLabs has 3 characters left/);
  assert.deepEqual(inDrafts(), []);
  py.error = null;                                                           // and the next one may start
  assert.equal((await settled((await call('POST', '/motion/drafts', order())).body.id)).status, 'ready');
});

test('nothing starts without an ElevenLabs voice that can be paid for', async (t) => {
  const cases = [[{ hasElevenLabsKey: () => false }, 400, /no ElevenLabs key/], [{ acceptVoice: async () => 'vs:4bfebca6' }, 400, /pick an ElevenLabs voice/],
    [{ lookupVoice: async () => ({ error: 'ElevenLabs has no voice with that ID in our account.' }) }, 400, /no voice with that ID/], [{ credits: async () => ({ remaining: 0 }) }, 409, /no characters left/]];
  for (const [drafts, status, why] of cases) {
    const { py, call, inDrafts } = await bridge(t, { drafts });
    const r = await call('POST', '/motion/drafts', order());
    assert.equal(r.status, status); assert.match(r.body.error, why); assert.match(r.body.error, /^No draft was made/);
    assert.deepEqual([py.requests.length, inDrafts()], [0, null]);
  }
  const { call } = await bridge(t);
  assert.equal((await call('POST', '/motion/drafts', { script: { steps: [] }, operationId: crypto.randomUUID() })).status, 400);
});

test('a build can be cancelled, and nothing is left behind', async (t) => {
  const { py, call, settled, inDrafts } = await bridge(t);
  py.gate = new Promise(() => {});
  const { id } = (await call('POST', '/motion/drafts', order())).body;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal((await call('POST', `/motion/${id}/cancel`)).status, 200);
  assert.equal((await settled(id)).status, 'cancelled');
  assert.deepEqual(inDrafts(), []);
});

test('with Studio v2 switched off there is no drafts route', async (t) => {
  const { py, call } = await bridge(t, { studio: { enabled: () => false } });
  assert.deepEqual((await call('POST', '/motion/drafts', order())).body, { ok: true, enabled: false, items: [] });
  assert.equal(py.requests.length, 0);
});

// ---------- Phase 4 overrides and Phase 6 bridge-side hardening ----------
const until = async (fn) => { for (let i = 0; i < 200; i++) { if (await fn()) return; await new Promise((r) => setTimeout(r, 10)); } throw new Error('condition never held'); };
const fakeRender = () => { const renders = []; const spawnRender = (file, max) => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.kill = () => c.emit('close', null); renders.push(c); return c; }; return { renders, spawnRender }; };

test('the build request id makes a retry return the same build, and a different request under it is refused', async (t) => {
  const { py, call, settled, inDrafts } = await bridge(t);
  let open; py.gate = new Promise((r) => { open = r; });
  const req = order(), first = await call('POST', '/motion/drafts', req);
  const again = await call('POST', '/motion/drafts', { ...req });                  // a retry while it builds
  assert.deepEqual([again.status, again.body.id], [200, first.body.id]);
  const other = await call('POST', '/motion/drafts', { ...req, language: 'es' });
  assert.equal(other.status, 409); assert.match(other.body.error, /^No draft was made: that build request id was already used/);
  open(); await settled(first.body.id);
  assert.equal((await call('POST', '/motion/drafts', { ...req })).body.id, first.body.id);   // and after it is ready
  assert.equal(py.requests.length, 1); assert.deepEqual(inDrafts(), [first.body.id]);
  for (const bad of [{ ...order(), operationId: undefined }, { ...order(), operationId: 'not-a-uuid' }, { ...order(), extra: 1 }, { ...order(), drawn: [] }]) {
    const r = await call('POST', '/motion/drafts', bad);
    assert.equal(r.status, 400, JSON.stringify(Object.keys(bad))); assert.match(r.body.error, /^No draft was made/);
  }
  assert.equal(py.requests.length, 1);
});

test('the build request id survives a bridge restart: a retry does not start a second paid build', async (t) => {
  const { root, py, call, settled } = await bridge(t);
  const req = order(), { id } = (await call('POST', '/motion/drafts', req)).body;
  await settled(id);
  const again = createMotionStudio({ REPO_ROOT: root, exec: async () => '', drafts: { hasElevenLabsKey: () => true, defaultVoice: () => VOICE, acceptVoice: async (v) => v, lookupVoice: async () => ({}), credits: async () => ({ remaining: 5000 }), runPython: async () => { throw new Error('must not run'); } } });
  const server = http.createServer((q, r) => again.handle(q, r, new URL(q.url, 'http://x')));
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); t.after(() => server.close());
  const r = await fetch(`http://127.0.0.1:${server.address().port}/motion/drafts`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(req) });
  const body = await r.json();
  assert.deepEqual([r.status, body.id, body.build], [200, id, null]);
  assert.equal(py.requests.length, 1);
});

test('an explicit module Studio does not use is refused, not replaced by a guess', async (t) => {
  const { py, call, inDrafts } = await bridge(t);
  const r = await call('POST', '/motion/drafts', { ...order(), module: 'Astrology' });
  assert.equal(r.status, 400); assert.match(r.body.error, /^No draft was made: .*module/);
  assert.deepEqual([py.requests.length, inDrafts()], [0, null]);
});

test('an unknown or unreadable balance, or a swapped voice, refuses before anything is made', async (t) => {
  const cases = [[{ credits: async () => null }, 409, /balance could not be checked/], [{ credits: async () => { throw new Error('offline'); } }, 409, /balance could not be checked/],
    [{ credits: async () => ({ remaining: 'lots' }) }, 409, /balance could not be checked/], [{ acceptVoice: async () => 'el:AAAAAAAAAAAAAAAAAAAA' }, 400, /pick an ElevenLabs voice/],
    [{ hasElevenLabsKey: () => true, lookupVoice: async () => { throw new Error('offline'); } }, 400, /No draft was made/]];
  for (const [drafts, status, why] of cases) {
    const { py, call, inDrafts, root } = await bridge(t, { drafts });
    const r = await call('POST', '/motion/drafts', order());
    assert.equal(r.status, status); assert.match(r.body.error, why); assert.match(r.body.error, /^No draft was made/);
    assert.deepEqual([py.requests.length, inDrafts(), fs.existsSync(path.join(root, 'out/_motion/_operations'))], [0, null, false]);
  }
});

test('a cancel that arrives after the draft was put in place does not remove it', async (t) => {
  const { root, py, call, settled, inDrafts, s } = await bridge(t);
  py.onProgress = (id, p) => { if (fs.existsSync(path.join(root, 'out/_motion/_drafts', id))) s.cancel(id); };
  const { id } = (await call('POST', '/motion/drafts', order())).body;
  const b = await settled(id);
  assert.deepEqual([b.status, b.error, inDrafts()], ['ready', null, [id]]);
  assert.equal((await call('GET', `/motion/${id}`)).body.video.kind, 'draft');
  assert.equal((await call('POST', `/motion/${id}/cancel`)).status, 200);              // a cancel after ready changes nothing
  assert.deepEqual([(await call('GET', `/motion/${id}`)).body.build.status, inDrafts()], ['ready', [id]]);
});

test('a cancelled build reports cancelled only after its worker stopped', async (t) => {
  const { py, call, settled, inDrafts } = await bridge(t);
  let exit; py.exitGate = new Promise((r) => { exit = r; });
  py.gate = new Promise(() => {});
  const { id } = (await call('POST', '/motion/drafts', order())).body;
  await until(async () => py.requests.length === 1);
  assert.equal((await call('POST', `/motion/${id}/cancel`)).status, 200);
  assert.equal((await call('POST', `/motion/${id}/cancel`)).status, 200);              // idempotent
  await new Promise((r) => setTimeout(r, 40));
  assert.equal((await call('GET', `/motion/${id}`)).body.build.status, 'building');     // the worker has not stopped yet
  assert.equal((await call('POST', '/motion/drafts', order())).status, 409);           // and still holds the one build slot
  exit();
  assert.equal((await settled(id)).status, 'cancelled');
  assert.deepEqual(inDrafts(), []);
});

test('one job at a time: a build blocks Motion and classic renders, and a render blocks a build', async (t) => {
  let classic = false;
  const { renders, spawnRender } = fakeRender();
  const { w, py, call, settled, s } = await bridge(t, { studio: { classicRenderRunning: () => classic, spawnRender } });
  w('out/_motion/Saved/assets/slides/s01.png', PNG);
  w('out/_motion/Saved/spec.json', JSON.stringify(spec('out/_motion/Saved', 'Saved'), null, 1));
  const version = (await call('GET', '/motion/Saved')).body.version;
  let open; py.gate = new Promise((r) => { open = r; });
  const { id } = (await call('POST', '/motion/drafts', order())).body;
  assert.deepEqual([s.building(), s.building(id), s.building('dffffffffffff'), s.busy()], [true, true, false, true]);
  const r = await call('POST', '/motion/Saved/render', { version, confirmCharacters: 0 });
  assert.equal(r.status, 409); assert.match(r.body.error, /being built/);
  assert.equal(renders.length, 0);
  open(); await settled(id);
  assert.deepEqual([s.building(), s.busy()], [false, false]);
  // a Motion render running refuses a build
  assert.equal((await call('POST', '/motion/Saved/render', { version, confirmCharacters: 0 })).status, 200);
  assert.equal(s.busy(), true);
  const during = await call('POST', '/motion/drafts', order());
  assert.equal(during.status, 409); assert.match(during.body.error, /^No draft was made/);
  renders[0].emit('close', 0);
  // a classic render running refuses a build
  classic = true;
  const blocked = await call('POST', '/motion/drafts', order());
  assert.equal(blocked.status, 409); assert.match(blocked.body.error, /^No draft was made/);
  assert.equal(py.requests.length, 1);
});

test('with Studio v2 switched off nothing is created, swept or recovered', async (t) => {
  const stage = (root, w) => { w('out/_motion/_drafts/.d00000000000a.building/build.json', JSON.stringify({ recordingId: 'rec-1', buildId: 'd00000000000a', ownerPid: 999999 })); };
  const { root, py, call } = await bridge(t, { studio: { enabled: () => false }, before: stage });
  for (const [m, p] of [['POST', '/motion/drafts'], ['GET', '/motion'], ['GET', `/motion/${DRAFT}`], ['POST', `/motion/${DRAFT}/cancel`]]) {
    assert.deepEqual((await call(m, p, m === 'POST' ? order() : undefined)).body, { ok: true, enabled: false, items: [] }, p);
  }
  assert.equal(py.requests.length, 0);
  assert.deepEqual(fs.readdirSync(path.join(root, 'out/_motion')), ['_drafts']);
  assert.deepEqual(fs.readdirSync(path.join(root, 'out/_motion/_drafts')), ['.d00000000000a.building']);
});

test('on the first enabled request, stopped work folders are recovered only when their accounting is settled', async (t) => {
  const stage = (root, w) => {
    w('out/_motion/_drafts/.d00000000000a.building/build.json', JSON.stringify({ recordingId: 'rec-1', buildId: 'd00000000000a', ownerPid: 999999 }));
    w('out/_motion/_drafts/.d00000000000b.building/build.json', JSON.stringify({ recordingId: 'rec-2', buildId: 'd00000000000b', ownerPid: 999999 }));
    w('out/_motion/_spend/rec-2.json', JSON.stringify({ version: 1, recordingId: 'rec-2', entries: [{ operationId: 'op-x', status: 'uncertain', characters: null, expectedCharacters: 9, buildId: 'd00000000000b' }] }));
    w('out/_motion/_drafts/.d00000000000c.building/build.json', '{ broken');
  };
  const { call, inDrafts } = await bridge(t, { before: stage });
  const list = (await call('GET', '/motion')).body;
  assert.deepEqual(inDrafts().sort(), ['.d00000000000b.building', '.d00000000000c.building']);   // unresolved and unreadable are held
  assert.deepEqual(list.drafts, []);                                                             // and never listed as drafts
});

test('a failed build with an unresolved charge says so and keeps its evidence hidden', async (t) => {
  const { py, call, settled, inDrafts } = await bridge(t);
  py.uncertain = true;
  const b = await settled((await call('POST', '/motion/drafts', order())).body.id);
  assert.equal(b.status, 'failed'); assert.match(b.error, /unresolved/);
  assert.ok(b.unresolvedCharges >= 1);
  assert.equal(inDrafts().filter((d) => !d.startsWith('.')).length, 0);
  assert.equal(inDrafts().filter((d) => d.endsWith('.building')).length, 1);
  assert.deepEqual((await call('GET', '/motion')).body.drafts, []);
});

test('a damaged project is reported, never converted over or treated as empty', async (t) => {
  const { w, call, root } = await bridge(t);
  w('out/_motion/Demo/spec.json', '{ not json');
  for (const [m, p] of [['GET', '/motion/Demo'], ['POST', '/motion/Demo'], ['GET', '/motion/Demo/preview']]) {
    const r = await call(m, p, m === 'POST' ? { rebuild: true } : undefined);
    assert.equal(r.status, 409, p); assert.match(r.body.error, /damaged/);
  }
  assert.equal(fs.readFileSync(path.join(root, 'out/_motion/Demo/spec.json'), 'utf8'), '{ not json');
  const dir = `out/_motion/_drafts/${DRAFT}`;
  w(`${dir}/spec.json`, JSON.stringify({ ...spec(dir, 'X'), scenes: [{ id: 's01', type: 'step', image: '/etc/passwd' }] }));
  assert.equal((await call('GET', `/motion/${DRAFT}`)).status, 409);                       // an escaping asset is damage too
  w(`${dir}/spec.json`, JSON.stringify(spec(dir, 'X'))); w(`${dir}/costs.json`, '{ nope');
  const c = await call('GET', `/motion/${DRAFT}`);
  assert.equal(c.status, 409); assert.match(c.body.error, /costs/);
  w(`${dir}/costs.json`, JSON.stringify({ version: 1, provider: 'elevenlabs', characters: 12, entries: [] }));
  assert.equal((await call('GET', `/motion/${DRAFT}`)).body.costs.characters, 12);
  w('out/_motion/Only-Motion/spec.json', JSON.stringify(spec('out/_motion/Only-Motion', 'Only-Motion')));
  assert.equal((await call('GET', '/motion/Only-Motion')).body.costs, null);              // a project with no ledger has no costs, not zero
});

test('rebuild cannot overwrite a draft or a Motion-only project', async (t) => {
  const { w, call, root } = await bridge(t), dir = `out/_motion/_drafts/${DRAFT}`;
  w(`${dir}/spec.json`, JSON.stringify(spec(dir, 'Add-a-branch'), null, 1));
  w('out/_motion/Only-Motion/spec.json', JSON.stringify(spec('out/_motion/Only-Motion', 'Only-Motion')));
  for (const id of [DRAFT, 'Only-Motion']) {
    const before = fs.readFileSync(path.join(root, id === DRAFT ? dir : 'out/_motion/Only-Motion', 'spec.json'), 'utf8');
    const r = await call('POST', `/motion/${id}`, { rebuild: true });
    assert.deepEqual([r.status, r.body.created], [200, false]);
    assert.equal(fs.readFileSync(path.join(root, id === DRAFT ? dir : 'out/_motion/Only-Motion', 'spec.json'), 'utf8'), before);
  }
});

test('the instance exposes ids, lookup, reads and a reservation-gated store, and no unguarded writer', async (t) => {
  const { w, root, s } = await bridge(t), dir = `out/_motion/_drafts/${DRAFT}`;
  w(`${dir}/spec.json`, JSON.stringify(spec(dir, 'Add-a-branch'), null, 1));
  assert.equal(s.dirOf(DRAFT), path.join(root, dir));
  assert.equal(s.dirOf('Saved-1'), path.join(root, 'out/_motion/Saved-1'));
  for (const bad of ['../x', '.hidden', '_drafts', '', 'a/b', null]) assert.throws(() => s.dirOf(bad), /invalid/, String(bad));
  const found = s.lookup(DRAFT);
  assert.deepEqual([found.video.kind, found.cur.spec.name, found.classic, typeof found.cur.version], ['draft', 'Add-a-branch', null, 'string']);
  assert.equal(s.lookup('dffffffffffff'), null); assert.equal(s.lookup('../x'), null);
  assert.equal(s.lookup('Demo').video.kind, 'classic');
  assert.deepEqual(s.readSpec(DRAFT), found.cur);
  assert.equal(s.store.dir, s.dirOf); assert.equal(s.store.read, s.readSpec);
  const next = { ...found.cur.spec, name: 'Renamed' };
  assert.throws(() => s.store.write(DRAFT, next), /reservation/);
  assert.throws(() => s.writeSpec(DRAFT, next, { id: DRAFT, owner: 'x' }), /reservation/);
  const r = s.reserve(DRAFT, 'review');
  assert.throws(() => s.store.write('Other', next, r), /reservation/);                // a reservation is for its own project only
  const v = s.store.write(DRAFT, next, r);
  assert.equal(s.readSpec(DRAFT).version, v); assert.equal(s.readSpec(DRAFT).spec.name, 'Renamed');
  r.release();
  assert.throws(() => s.store.write(DRAFT, next, r), /reservation/);
  assert.equal(typeof s.building, 'function'); assert.equal(typeof s.rendering, 'function');
});

test('a finished build is forgotten after half an hour, even when no other build starts', async (t) => {
  let now = Date.now();
  const { py, call, settled } = await bridge(t, { studio: { now: () => now } });
  py.error = 'ElevenLabs could not voice s01.';
  const { id } = (await call('POST', '/motion/drafts', order())).body;
  assert.equal((await settled(id)).status, 'failed');
  now += 29 * 60e3;
  assert.equal((await call('GET', `/motion/${id}`)).status, 200);
  now += 2 * 60e3;
  assert.equal((await call('GET', `/motion/${id}`)).status, 404);
});

test('the rendered file is never looked for outside the project, whatever the spec calls the video', async (t) => {
  const { w, call, base } = await bridge(t), dir = `out/_motion/_drafts/${DRAFT}`;
  w(`${dir}/spec.json`, JSON.stringify(spec(dir, '../../Demo/x'), null, 1));
  w('out/Demo/x.motion.mp4', 'mp4');
  assert.equal((await fetch(`${base}/motion/${DRAFT}/video.mp4`)).status, 404);
  assert.equal((await call('GET', `/motion/${DRAFT}`)).body.render, null);
});

test('GET reports the project revision when the review keeps one, and none before', async (t) => {
  const { w, call } = await bridge(t), dir = `out/_motion/_drafts/${DRAFT}`;
  w(`${dir}/spec.json`, JSON.stringify(spec(dir, 'Add-a-branch'), null, 1));
  assert.equal((await call('GET', `/motion/${DRAFT}`)).body.revision, null);
  w(`${dir}/review.json`, JSON.stringify({ schema: 1, revision: 4, nextScene: 3, history: [], operations: [] }));
  assert.equal((await call('GET', `/motion/${DRAFT}`)).body.revision, 4);
});

test('the balance read for a draft is fresh or unknown, never an older cached number', async () => {
  let fail = false;
  const fetchImpl = async () => (fail ? { ok: false, status: 503 } : { ok: true, json: async () => ({ character_limit: 1000, character_count: 250, next_character_count_reset_unix: 0 }) });
  assert.deepEqual(await freshElevenLabsCredits({ key: 'k', fetchImpl }), { remaining: 750, limit: 1000, used: 250, resetsAt: null });
  fail = true;
  assert.equal(await freshElevenLabsCredits({ key: 'k', fetchImpl }), null);
  assert.equal(await freshElevenLabsCredits({ key: 'k', fetchImpl: async () => { throw new Error('offline'); } }), null);
  assert.equal(await freshElevenLabsCredits({ key: '', fetchImpl }), null);
  assert.equal(await freshElevenLabsCredits({ key: 'k', fetchImpl: async () => ({ ok: true, json: async () => ({}) }) }), null);
});

// The bridge itself cannot be imported in a test (importing it starts it), so its wiring is pinned by its source.
test('the bridge wires drafts to the strict Claude runner, a fresh balance and one shared busy rule', () => {
  const src = fs.readFileSync(new URL('../tools/ai-bridge.mjs', import.meta.url), 'utf8');
  const motion = src.slice(src.indexOf('const MOTION_CLAUDE_TOOLS'), src.indexOf('const server = http.createServer'));
  assert.match(motion, /const motionClaude = \(prompt, \{ signal \} = \{\}\) => runClaude\(prompt, \{ strict: true, signal, model: chatModel\(\), effort: chatEffort\(\)/);
  assert.doesNotMatch(motion, /runClaudeCli|runCodex|runAgy|claudeThenCodex|elevenLabsCredits\(/);
  assert.match(motion, /narrate: writeMotionNarration, claude: motionClaude/);
  assert.match(motion, /credits: \(\) => freshElevenLabsCredits\(/);
  assert.match(src, /isBusy: \(\) => !!render\.running \|\| motionStudio\.busy\(\)/);
  assert.match(src, /if \(motionStudio\.building\(\)\) throw new Error/);
  assert.match(src, /if \(motionStudio\.busy\(\)\) throw new Error\('a Motion render or draft build is running'\);\n\s+Object\.assign\(render, \{\n\s+running: true,/);
  assert.equal((src.match(/createMotionStudio\(/g) || []).length, 1);
});
