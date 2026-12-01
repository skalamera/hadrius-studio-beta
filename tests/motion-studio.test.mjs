// Motion tab bridge: what it lists, what an edit may change, what it serves, and when it renders.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createMotionStudio, parseProgress } from '../tools/motion-studio.mjs';

const REAL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function repo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-studio-'));
  const w = (rel, data) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); return p; };
  const take = w('out/_cache/tts/el-aaa.mp3', 'ID3');
  w('out/Demo/slides/slide_01.png', PNG);
  w('out/Demo/report.json', JSON.stringify({ title: 'Demo video', module: 'Marketing' }));
  w('out/Demo/assembly.json', JSON.stringify({ slides: [{ slide: 1, step: 0, file: 'slide_01.png', action: 'click', sdur: 4.8, adur: 2.9, narration: 'Line one.', caption: 'Line one.', audio: take }] }));
  w('out/Clips/slides/slide_01.mp4', 'x');
  w('out/Clips/assembly.json', JSON.stringify({ slides: [{ slide: 1, file: 'slide_01.mp4', narration: '' }] }));
  w('renderer/motion/player.html', fs.readFileSync(path.join(REAL, 'renderer/motion/player.html')));
  for (const f of ['Regular', 'Medium', 'Bold']) w(`assets/fonts/Satoshi-${f}.otf`, 'font');
  return root;
}
const demoSpec = () => ({ version: 1, name: 'Demo', captions: 'narration', voice: 'el:abc', music: null, bumpers: { pre: [], post: [] },
  scenes: [{ id: 'title', type: 'title', dur: 3.4, kicker: 'Marketing', title: 'Demo video' },
    { id: 's01', type: 'step', action: 'click', image: 'out/Demo/slides/slide_01.png', dur: 4.8, target: null, caption: 'Line one.', narration: 'Line one.', audio: 'out/_cache/tts/el-aaa.mp3', audioDur: 2.9, audioText: 'Line one.', route: '/x' }] });

async function studio(t, over = {}) {
  const root = repo(), renders = [];
  const spawnRender = (specFile, maxCharacters) => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => child.emit('close', null);
    renders.push({ specFile, maxCharacters, child }); return child;
  };
  const voiceCheck = async (r) => ({ ok: true, need: r.lines.reduce((n, l) => n + l.text.length, 0), cached: [], creditsLeft: 500 });
  const s = createMotionStudio({ REPO_ROOT: root, buildSpecFor: () => demoSpec(), adopt: (spec) => spec, spawnRender, voiceCheck, exec: async () => '', ...over });
  const server = http.createServer((req, res) => s.handle(req, res, new URL(req.url, 'http://x')));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body) => { const r = await fetch(base + p, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json() }; };
  return { root, renders, base, call, s };
}

test('lists rendered videos and says why one cannot be converted', async (t) => {
  const { call } = await studio(t);
  const { body } = await call('GET', '/motion');
  const by = Object.fromEntries(body.items.map((v) => [v.name, v]));
  assert.deepEqual([body.enabled, by.Demo.eligible, by.Demo.title, by.Demo.hasSpec], [true, true, 'Demo video', false]);
  assert.equal(by.Clips.eligible, false);
  assert.match(by.Clips.reason, /video clips/);
  assert.equal((await call('POST', '/motion/Clips')).status, 409);
});

test('the tab is off unless enabled', async (t) => {
  const { call } = await studio(t, { enabled: () => false });
  assert.deepEqual((await call('GET', '/motion')).body, { ok: true, enabled: false, items: [] });
  assert.equal((await call('POST', '/motion/Demo')).body.enabled, false);
});

test('creates a version once, and saves only edits made against the current version', async (t) => {
  const { call, root } = await studio(t);
  const made = (await call('POST', '/motion/Demo')).body;
  assert.equal(made.created, true);
  assert.equal((await call('POST', '/motion/Demo')).body.created, false);
  const edit = demoSpec(); edit.scenes[1].dur = 6; edit.scenes[1].image = '/etc/passwd';
  assert.equal((await call('POST', '/motion/Demo/spec', { version: 'stale', spec: edit })).status, 409);
  const saved = await call('POST', '/motion/Demo/spec', { version: made.version, spec: edit });
  assert.equal(saved.status, 200);
  assert.notEqual(saved.body.version, made.version);
  const onDisk = JSON.parse(fs.readFileSync(path.join(root, 'out/_motion/Demo/spec.json'), 'utf8'));
  assert.deepEqual([onDisk.scenes[1].dur, onDisk.scenes[1].image], [6, 'out/Demo/slides/slide_01.png']);
  const bad = demoSpec(); bad.scenes[1].dur = 0;
  assert.match((await call('POST', '/motion/Demo/spec', { version: saved.body.version, spec: bad })).body.error, /s01: length/);
});

test('serves only what the saved spec references', async (t) => {
  const { call, base } = await studio(t);
  await call('POST', '/motion/Demo');
  const img = await fetch(`${base}/motion/Demo/img/s01`);
  assert.deepEqual([img.status, img.headers.get('content-type')], [200, 'image/png']);
  assert.equal((await fetch(`${base}/motion/Demo/take/s01`)).status, 200);
  for (const p of ['/motion/Demo/img/s99', '/motion/Demo/img/title', '/motion/..%2F..%2Fetc/img/s01', '/motion/Nope', '/motion/fonts/..%2Fmusic_bed.wav', '/motion/fonts/Other.otf']) assert.equal((await fetch(base + p)).status, 404, p);
  assert.equal((await fetch(`${base}/motion/fonts/Satoshi-Bold.otf`)).status, 200);
  const html = await (await fetch(`${base}/motion/Demo/preview?embed=1`)).text();
  assert.ok(html.includes('/motion/Demo/img/s01') && !html.includes('file://') && !html.includes('__ASSETS__'));
});

test('a render that voices edited lines needs the exact character count confirmed', async (t) => {
  const { call, renders } = await studio(t);
  let { version } = (await call('POST', '/motion/Demo')).body;
  const edit = demoSpec(); edit.scenes[1].narration = 'Line two!';
  version = (await call('POST', '/motion/Demo/spec', { version, spec: edit })).body.version;
  const n = (await call('GET', '/motion/Demo/narration')).body;
  assert.deepEqual([n.editable, n.lines, n.characters, n.creditsLeft], [true, ['s01'], 9, 500]);
  assert.equal((await call('POST', '/motion/Demo/render', { version })).status, 400);
  assert.equal((await call('POST', '/motion/Demo/render', { version, confirmCharacters: 8 })).status, 400);
  assert.equal(renders.length, 0);
  assert.equal((await call('POST', '/motion/Demo/render', { version, confirmCharacters: 9 })).status, 200);
  assert.equal(renders[0].maxCharacters, 9);
});

test('one render at a time, with progress, a result, and edits held until it ends', async (t) => {
  const { call, renders } = await studio(t);
  const { version } = (await call('POST', '/motion/Demo')).body;
  assert.equal((await call('POST', '/motion/Demo/render', { version: 'stale', confirmCharacters: 0 })).status, 409);
  assert.equal((await call('POST', '/motion/Demo/render', { version, confirmCharacters: 0 })).status, 200);
  assert.equal((await call('POST', '/motion/Demo/render', { version, confirmCharacters: 0 })).status, 409);
  assert.equal((await call('POST', '/motion/Demo/spec', { version, spec: demoSpec() })).status, 409);
  renders[0].child.stderr.emit('data', '[motion] phase: Drawing frames\n[motion] 120/240 frames\n');
  let job = (await call('GET', '/motion/Demo')).body.job;
  assert.deepEqual([job.status, job.phase, job.frames], ['rendering', 'Drawing frames', { done: 120, total: 240 }]);
  renders[0].child.stdout.emit('data', '{"duration":8.2,"warnings":[]}\n');
  renders[0].child.emit('close', 0);
  job = (await call('GET', '/motion/Demo')).body.job;
  assert.equal(job.status, 'done');
});

test('a failed render reports the renderer\'s own sentence; a cancelled one is not a failure', async (t) => {
  const { call, renders } = await studio(t);
  const { version } = (await call('POST', '/motion/Demo')).body;
  await call('POST', '/motion/Demo/render', { version, confirmCharacters: 0 });
  renders[0].child.stderr.emit('data', '[motion] 10/240 frames\nMotion render failed: ffmpeg exited 1\n');
  renders[0].child.emit('close', 1);
  assert.deepEqual((({ status, error }) => [status, error])((await call('GET', '/motion/Demo')).body.job), ['failed', 'Motion render failed: ffmpeg exited 1']);
  await call('POST', '/motion/Demo/render', { version, confirmCharacters: 0 });
  await call('POST', '/motion/Demo/cancel');
  assert.equal((await call('GET', '/motion/Demo')).body.job.status, 'cancelled');
});

test('no Motion render while Studio is rendering another video', async (t) => {
  const { call } = await studio(t, { classicRenderRunning: () => true });
  const { version } = (await call('POST', '/motion/Demo')).body;
  assert.equal((await call('POST', '/motion/Demo/render', { version, confirmCharacters: 0 })).status, 409);
});

test('frame progress lines are read, other lines are not', () => {
  assert.deepEqual(parseProgress('[motion] 1154/2623 frames'), { done: 1154, total: 2623 });
  assert.equal(parseProgress('[motion] 15 scenes, 87.41s, 2623 frames at 30fps on 4 pages'), null);
});

// §10.1 item 3: one per-project gate. Reservations are unforgeable objects; a second holder is refused.
test('a project can be reserved by one holder at a time, and only the live reservation can write its spec', async (t) => {
  const { call, s, root } = await studio(t);
  const { version } = (await call('POST', '/motion/Demo')).body;
  assert.equal(s.held('Demo'), null);
  const r = s.reserve('Demo', 'drift-publish');
  assert.equal(s.held('Demo'), 'drift-publish');
  assert.throws(() => s.reserve('Demo', 'edit'), (e) => e.code === 'BUSY' && /drift-publish/.test(e.message));
  const edit = demoSpec(); edit.scenes[1].dur = 7;
  const blocked = await call('POST', '/motion/Demo/spec', { version, spec: edit });
  assert.equal(blocked.status, 409);
  assert.throws(() => s.persistSpec({ owner: 'drift-publish', id: 'Demo' }, edit), /reservation/);
  const v2 = s.persistSpec(r, edit);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'out/_motion/Demo/spec.json'), 'utf8')).scenes[1].dur, 7);
  assert.equal(s.read('Demo').version, v2);
  r.release(); r.release();   // releasing twice is harmless
  assert.equal(s.held('Demo'), null);
  assert.throws(() => s.persistSpec(r, edit), /reservation/);   // a released reservation is dead
  assert.throws(() => s.reserve('../etc', 'edit'), /name/);
});

test('a render holds the project until it ends, and edits wait for it', async (t) => {
  const { call, s, renders } = await studio(t);
  const { version } = (await call('POST', '/motion/Demo')).body;
  await call('POST', '/motion/Demo/render', { version, confirmCharacters: 0 });
  assert.equal(s.held('Demo'), 'render');
  assert.equal(s.rendering(), true);
  renders[0].child.emit('close', 0);
  assert.equal(s.held('Demo'), null);
  assert.equal(s.rendering(), false);
  const r = s.reserve('Demo', 'edit');
  assert.equal((await call('POST', '/motion/Demo/render', { version, confirmCharacters: 0 })).status, 409);
  r.release();
});

// §10.1 item 3: for version 2 projects the review (M3) is the only writer, and the renderer never re-voices.
test('a version 2 project cannot be edited or re-voiced through this module', async (t) => {
  const v2 = () => ({ ...demoSpec(), version: 2, engine: 'motion' });
  const { call, renders, root } = await studio(t, { buildSpecFor: v2 });
  const { version } = (await call('POST', '/motion/Demo')).body;
  const edit = v2(); edit.scenes[1].narration = 'Changed.';
  const r = await call('POST', '/motion/Demo/spec', { version, spec: edit });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /review/);
  assert.equal((await call('POST', '/motion/Demo/render', { version, confirmCharacters: 0 })).status, 200);
  assert.equal(renders[0].maxCharacters, 0);
  renders[0].child.emit('close', 0);
  // A version 2 spec whose narration no longer matches its take (written by the review, not voiced yet) is not
  // voiced by a render: the review voices lines, and the render waits for it.
  fs.writeFileSync(path.join(root, 'out/_motion/Demo/spec.json'), JSON.stringify(edit, null, 1));
  const cur = (await call('GET', '/motion/Demo')).body.version;
  const refused = await call('POST', '/motion/Demo/render', { version: cur, confirmCharacters: 8 });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /review/);
  assert.equal(renders.length, 1);
});

// M2 Phase 4: the rendered file follows spec.name, the instance exposes its read helpers, and one job runs at a time.
test('the rendered file and its route follow the name in the spec', async (t) => {
  const { call, s, root, base } = await studio(t);
  await call('POST', '/motion/Demo');
  const r = s.reserve('Demo', 'edit');
  s.store.write('Demo', { ...s.readSpec('Demo').spec, name: 'Demo-video' }, r); r.release();
  fs.writeFileSync(path.join(root, 'out/_motion/Demo/Demo.motion.mp4'), 'old name');
  assert.equal((await call('GET', '/motion/Demo')).body.render, null);
  fs.writeFileSync(path.join(root, 'out/_motion/Demo/Demo-video.motion.mp4'), 'mp4');
  fs.writeFileSync(path.join(root, 'out/_motion/Demo/render.json'), JSON.stringify({ specVersion: s.readSpec('Demo').version }));
  assert.equal((await call('GET', '/motion/Demo')).body.render.stale, false);
  assert.equal(await (await fetch(`${base}/motion/Demo/video.mp4`)).text(), 'mp4');
});

test('a render makes the bridge busy, and the instance reads without writing', async (t) => {
  const { call, s, renders } = await studio(t);
  const { version } = (await call('POST', '/motion/Demo')).body;
  assert.deepEqual([s.busy(), s.building(), s.rendering()], [false, false, false]);
  await call('POST', '/motion/Demo/render', { version, confirmCharacters: 0 });
  assert.deepEqual([s.busy(), s.rendering('Demo'), s.rendering('Other')], [true, true, false]);
  renders[0].child.emit('close', 0);
  assert.equal(s.busy(), false);
  assert.deepEqual([s.lookup('Demo').video.kind, s.lookup('Demo').video.convertible, s.lookup('Nope')], ['motion', true, null]);
  assert.equal(s.readSpec('Demo').version, version);
  assert.throws(() => s.store.write('Demo', demoSpec()), /reservation/);
});

test('the list shows Motion-only projects and reports a damaged one without failing', async (t) => {
  const { call, root } = await studio(t);
  const w = (rel, data) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); };
  w('out/_motion/Only-Motion/spec.json', JSON.stringify({ ...demoSpec(), version: 2, name: 'Only-Motion' }));
  w('out/_motion/Broken/spec.json', '{');
  const by = Object.fromEntries((await call('GET', '/motion')).body.items.map((v) => [v.name, v]));
  assert.deepEqual([by['Only-Motion'].kind, by['Only-Motion'].hasSpec, by.Broken.damaged, by.Demo.kind], ['motion', true, true, 'classic']);
  assert.match(by.Broken.reason, /damaged/);
});

test('the preview wires each voiced take and the music bed, and the music route serves only the shared track or a project file', async (t) => {
  const { call, base, root } = await studio(t);
  await call('POST', '/motion/Demo');
  const file = path.join(root, 'out/_motion/Demo/spec.json');
  const put = (over) => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ...over }, null, 1));
  const w = (rel, data) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); };
  w('assets/music_upbeat.wav', 'RIFF0123456789');
  w('assets/music_bed.wav', 'RIFFother');
  w('out/_motion/Demo/bed.wav', 'RIFFown');
  w('out/Other/secret.wav', 'RIFFsecret');
  const page = async () => { const html = await (await fetch(`${base}/motion/Demo/preview`)).text(); return JSON.parse(/window\.__SPEC__ = (.*?);<\/script>/s.exec(html)[1]); };
  // music: null -> no URL and the route refuses
  let spec = await page();
  assert.match(spec.scenes[1].audioUrl, /^\/motion\/Demo\/take\/s01\?v=/);
  assert.equal('audioUrl' in spec.scenes[0], false);
  assert.equal('musicUrl' in spec, false);
  assert.equal((await fetch(`${base}/motion/Demo/music`)).status, 404);
  put({ music: 'assets/music_upbeat.wav' });
  spec = await page();
  assert.match(spec.musicUrl, /^\/motion\/Demo\/music\?v=/);
  const full = await fetch(base + spec.musicUrl);
  assert.deepEqual([full.status, full.headers.get('content-type'), await full.text()], [200, 'audio/wav', 'RIFF0123456789']);
  const part = await fetch(`${base}/motion/Demo/music`, { headers: { Range: 'bytes=4-7' } });
  assert.deepEqual([part.status, part.headers.get('content-range'), await part.text()], [206, 'bytes 4-7/14', '0123']);
  assert.equal((await fetch(`${base}/motion/Demo/music/x`)).status, 404);
  put({ music: 'out/_motion/Demo/bed.wav' });
  assert.equal(await (await fetch(`${base}/motion/Demo/music`)).text(), 'RIFFown');
  for (const music of ['assets/music_bed.wav', 'out/Other/secret.wav', 'out/_motion/Demo/missing.wav']) {
    put({ music });
    assert.equal((await fetch(`${base}/motion/Demo/music`)).status, 404, music);
    assert.equal('musicUrl' in (await page()), false, music);
  }
  // A line edited but not voiced yet keeps its old take out of the preview.
  const cur = JSON.parse(fs.readFileSync(file, 'utf8')); cur.scenes[1].narration = 'Changed, not voiced.'; fs.writeFileSync(file, JSON.stringify(cur));
  assert.equal('audioUrl' in (await page()).scenes[1], false);
});
