// M4 (Edit tab, bridge side): /motion/open and /motion/:id/revoice-all over the real M1 studio and M3 review, mounted
// the way the bridge mounts them. Fakes only: no ElevenLabs, no Claude, no library, no Drive, no renderer, no network.
// The last two tests read REAL project/classic data on this Mac and run only on COPIES in os.tmpdir().
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createMotionStudio } from '../tools/motion-studio.mjs';
import { createMotionReview } from '../tools/motion-review.mjs';
import { createMotionOpen, classifyClassic, narrationState, createQuoteBook, asVersion2, pythonVoicer } from '../tools/motion-open.mjs';
import { specVersion, buildSpecForVideo, adoptAssets } from '../tools/motion-spec.mjs';

const REAL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const A = 'el:AAAAAAAAAAAAAAAAAAAA', B = 'el:BBBBBBBBBBBBBBBBBBBB';
const VOICES = [{ value: A, label: 'Elena' }, { value: B, label: 'Josh' }];
const hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
const takeName = (text, voice) => `el-${hex(`${voice}|${text}`).slice(0, 32)}.mp3`;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake png body')]);
const sha = (f) => hex(fs.readFileSync(f));
let opN = 0;
const op = () => `00000000-0000-4000-8000-${String(++opN).padStart(12, '0')}`;

const step = (over = {}) => ({ index: 0, action: 'click', capture: true, media: { pre: 'step_a.png' }, narration: 'Line one.', caption: 'Line one.', ...over });
const script = (over = {}) => ({ name: 'Demo', title: 'Demo video', module: 'Marketing', voice: A, recording: { id: 'rec-1' },
  steps: [step(), { index: 1, action: 'wait', capture: false, value: 1 }, step({ index: 2, media: { pre: 'step_b.png' }, narration: 'Line two.', caption: 'Line two.' })], ...over });

function repo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-open-'));
  const w = (rel, data) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); return p; };
  const t1 = w(`out/_cache/tts/${takeName('Line one.', A)}`, 'ID3 one'), t2 = w(`out/_cache/tts/${takeName('Line two.', A)}`, 'ID3 two');
  w('out/Demo/slides/slide_01.png', PNG); w('out/Demo/slides/slide_02.png', PNG);
  w('out/Demo/report.json', JSON.stringify({ title: 'Demo video', module: 'Marketing' }));
  w('out/Demo/_build/logo_card.mp4', 'card'); w('out/Demo/_build/support_card.mp4', 'card'); w('assets/music_upbeat.wav', 'music');
  const slide = (n, src, text, audio) => ({ slide: n, step: n === 1 ? 0 : 2, file: `slide_0${n}.png`, src, action: 'click', sdur: 4.8, adur: 2.9, narration: text, caption: text, audio, target: { x: 1, y: 1, width: 40, height: 20 } });
  w('out/Demo/assembly.json', JSON.stringify({ slides: [slide(1, 'step_a.png', 'Line one.', t1), slide(2, 'step_b.png', 'Line two.', t2)] }));
  w('out/_recordings/rec-1/step_a.png', PNG);                        // step_b's original is not on this Mac
  w('out/Clips/slides/slide_01.mp4', 'x');
  w('out/Clips/assembly.json', JSON.stringify({ slides: [{ slide: 1, step: 0, file: 'slide_01.mp4', narration: '' }] }));
  return { root, w };
}

// A stand-in for renderer/motion_voice.py with the same rules: a take proves its voice by its file name.
function fakeVoicer(state) {
  return async (r, onLine = () => {}) => {
    state.log.push(structuredClone(r));
    const base = (l) => { const n = path.basename(l.audio || ''); return n.startsWith(`${l.id}-`) ? n.slice(l.id.length + 1) : n; };
    if (r.mode === 'price') {
      const voices = r.voices.filter((v) => /^el:[A-Za-z0-9]{20}$/.test(v)).map((voice) => {
        const kept = [], cached = []; let characters = 0;
        for (const l of r.lines) {
          if (l.audio && base(l) === takeName(l.text, voice) && fs.existsSync(l.audio)) kept.push(l.id);
          else if (state.cache.has(`${voice}|${l.text}`)) cached.push(l.id);
          else characters += l.text.length;
        }
        return { voice, characters, kept, cached };
      });
      return { ok: true, model: 'm', lines: r.lines.length, voices, creditsLeft: r.balance === false || !voices.some((v) => v.characters) ? null : state.credits, problem: null };
    }
    if (r.mode === 'verify') {
      for (const l of r.lines) if (!l.audio || !fs.existsSync(l.audio) || base(l) !== takeName(l.text, r.voice)) return { ok: false, error: `the take for ${l.id} does not match its voice and text` };
      return { ok: true, voice: r.voice, model: r.model, checked: r.lines.map((l) => ({ id: l.id, duration: 3.5 })) };
    }
    if (state.hold) await state.hold;
    const journal = fs.existsSync(r.journal) ? JSON.parse(fs.readFileSync(r.journal, 'utf8')) : { version: 1, recordingId: 'motion-review', entries: [] };
    const takes = [], kept = []; let spent = 0, n = 0;
    for (const l of r.lines) {
      if (l.audio && base(l) === takeName(l.text, r.voice) && fs.existsSync(l.audio)) { kept.push(l.id); continue; }
      const entry = { operationId: hex(`${r.operationId}${l.id}`).slice(0, 32), status: 'pending', buildId: r.operationId, at: '2026-12-01T00:00:00Z', by: 'build', sceneId: l.id, voice: r.voice, model: 'm', characters: null, cached: false };
      journal.entries.push(entry);
      fs.mkdirSync(path.dirname(r.journal), { recursive: true }); fs.writeFileSync(r.journal, JSON.stringify(journal));
      if (state.whole === 'uncertain' && n === 1) { entry.status = 'uncertain'; fs.writeFileSync(r.journal, JSON.stringify(journal)); return { ok: false, error: 'ElevenLabs could not voice s02: timed out.', spent, uncertain: true }; }
      if (state.whole === 'fail' && n === 1) { journal.entries.pop(); fs.writeFileSync(r.journal, JSON.stringify(journal)); return { ok: false, error: 'ElevenLabs has 3 characters left and the next line needs 9.', spent, uncertain: false }; }
      const file = path.join(r.dir, 'takes', `${l.id}-${takeName(l.text, r.voice)}`);
      fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `ID3 ${r.voice} ${l.text}`);
      Object.assign(entry, { status: 'committed', characters: l.text.length });
      fs.writeFileSync(r.journal, JSON.stringify(journal));
      spent += l.text.length; n++;
      onLine(`[voice] ${n}/${r.lines.length} ${l.id} ${l.text.length}`);
      takes.push({ id: l.id, path: file, cached: false, characters: l.text.length, operationId: entry.operationId });
    }
    if (state.whole === 'wrong-voice') return { ok: true, voice: A, model: 'm', takes, kept, spent, voiceFilter: '' };
    return { ok: true, voice: r.voice, model: 'm', takes, kept, spent, voiceFilter: 'treble=g=7' };
  };
}

async function app(t, over = {}) {
  const { root, w } = repo();
  const state = { log: [], cache: new Set(), credits: 500, whole: 'ok', hold: null, scripts: { Demo: script(), Clips: script({ name: 'Clips' }), Away: script({ name: 'Away', title: 'Away' }) }, libraryDown: false };
  const studio = createMotionStudio({ REPO_ROOT: root, enabled: () => true, exec: async () => '',
    buildSpecFor: (n) => buildSpecForVideo(n, { root }), adopt: (spec, dir) => adoptAssets(spec, dir, { root }), voiceCheck: async () => { throw new Error('M1 voice check must not be used for v2'); },
    spawnRender: () => { throw new Error('no render in these tests'); } });
  const review = createMotionReview({ studio, REPO_ROOT: root, enabled: () => true, duration: async () => 2.5, verifyRender: async () => ({ ok: true }), imageSize: () => ({ width: 1600, height: 900 }),
    voiceLine: async (req) => { state.lines = (state.lines || 0) + 1; return req.dry ? { ok: true, need: req.line.text.length, voice: req.voice, model: 'm', cached: [] } : { ok: false, error: 'not in this test' }; } });
  const open = createMotionOpen({ REPO_ROOT: root, studio, review, enabled: over.enabled || (() => true), whoami: 'me',
    getScript: async (n) => { if (state.libraryDown) throw new Error('the library did not answer'); return structuredClone(state.scripts[n] ?? null); },
    voices: async () => VOICES, defaultVoice: A, voicer: fakeVoicer(state), now: () => '2026-12-01T00:00:00.000Z', ...over });
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    if (open.owns(u)) return open.handle(req, res, u);
    if (await open.guard(req, res, u)) return undefined;
    if (await review.handle(req, res, u)) return undefined;
    return studio.handle(req, res, u);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => { await new Promise((r) => server.close(r)); fs.rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body) => { const r = await fetch(base + p, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json() }; };
  const until = async (p, done) => { for (let i = 0; i < 300; i++) { const r = (await call('GET', p)).body; if (done(r)) return r; await new Promise((ok) => setTimeout(ok, 5)); } throw new Error(`timed out waiting on ${p}`); };
  const read = (rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
  const quote = async (voice, id = 'Demo') => { const q = (await call('GET', `/motion/${id}/revoice-all`)).body; const row = q.voices.find((v) => v.value === voice); return { revision: q.revision, version: q.version, voice, confirmCharacters: row.characters, quote: row.quote }; };
  const onDisk = (dir) => Object.fromEntries(['spec.json', 'script.json', 'review.json'].map((f) => [f, fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : null]).concat([['history', fs.existsSync(path.join(dir, 'history')) ? fs.readdirSync(path.join(dir, 'history')).sort().join(',') : '']]));
  return { root, w, state, studio, review, open, call, until, read, quote, onDisk };
}

// ------------------------------------------------------------------ opening

test('the Edit routes are off unless enabled, and the guard lets everything through', async (t) => {
  const a = await app(t, { enabled: () => false });
  assert.deepEqual((await a.call('GET', '/motion/open')).body, { ok: true, enabled: false });
  assert.deepEqual((await a.call('POST', '/motion/open', { name: 'Demo' })).body, { ok: true, enabled: false });
  assert.deepEqual((await a.call('GET', '/motion/Demo/revoice-all')).body, { ok: true, enabled: false });
  assert.equal(fs.existsSync(path.join(a.root, 'out/_motion')), false);
});

test('a classic video rendered on this Mac converts for free into its own folder, and the review opens it', async (t) => {
  const a = await app(t);
  const assembly = fs.readFileSync(path.join(a.root, 'out/Demo/assembly.json'), 'utf8');
  const seen = (await a.call('GET', '/motion/open?name=Demo')).body;
  assert.deepEqual([seen.outcome, seen.reason, seen.script, seen.binding], ['convert', 'convert', undefined, undefined]);
  assert.equal(fs.existsSync(path.join(a.root, 'out/_motion')), false, 'looking changes nothing');
  const made = await a.call('POST', '/motion/open', { name: 'Demo' });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.deepEqual([made.body.outcome, made.body.id, made.body.base, made.body.revision], ['converted', 'Demo', null, 0]);
  assert.match(made.body.sentence, /now a Motion project on this Mac\. The published video has not changed\./);
  assert.match(made.body.notices[0], /1 original screenshot of the recording is not on this Mac/);
  const spec = a.read('out/_motion/Demo/spec.json');
  assert.equal(made.body.version, specVersion(fs.readFileSync(path.join(a.root, 'out/_motion/Demo/spec.json'), 'utf8')));
  assert.deepEqual([spec.version, spec.engine, spec.language, spec.output, spec.module, spec.voice], [2, 'motion', 'en', 'video', 'Marketing', A]);
  assert.deepEqual(spec.scenes.slice(1).map((s) => [s.id, s.source, s.stepId, s.overlays.length]), [['s01', 'capture', 'step_a.png', 0], ['s02', 'capture', 'step_b.png', 0]]);
  for (const s of spec.scenes.slice(1)) { assert.match(s.image, /^out\/_motion\/Demo\/assets\/slides\//); assert.match(s.audio, /^out\/_motion\/Demo\/assets\/takes\/el-/); assert.ok(fs.existsSync(path.join(a.root, s.image))); }
  assert.ok(spec.bumpers.pre.every((p) => p.startsWith('out/_motion/Demo/assets/cards/')));
  const sc = a.read('out/_motion/Demo/script.json');
  assert.deepEqual(sc.steps.filter((s) => s.motionSceneId).map((s) => [s.motionSceneId, s.motionCapture ?? null]), [['s01', 'assets/captures/step_a.png'], ['s02', null]]);
  assert.equal(sc.steps.length, 3, 'the wait step travels with its slide');
  assert.ok(fs.readFileSync(path.join(a.root, 'out/_motion/Demo/assets/captures/step_a.png')).equals(PNG));
  assert.deepEqual(a.read('out/_motion/Demo/costs.json'), { version: 1, provider: 'elevenlabs', characters: 0, entries: [] });
  assert.equal(a.read('out/_motion/Demo/open.json').how, 'converted');
  assert.equal(fs.readFileSync(path.join(a.root, 'out/Demo/assembly.json'), 'utf8'), assembly, 'the classic render is untouched');
  assert.equal(fs.existsSync(path.join(a.root, 'scripts')), false, 'nothing is written to scripts/');
  assert.deepEqual(fs.readdirSync(path.join(a.root, 'out/_motion/_incoming')), [], 'no stage is left behind');
  const g = await a.call('GET', '/motion/Demo');
  assert.deepEqual([g.status, g.body.revision, g.body.review.pending, g.body.script.steps.length], [200, 0, [], 3]);
  assert.deepEqual((await a.call('GET', '/motion/open')).body.projects, ['Demo']);
  assert.equal((await a.call('GET', '/motion/open?name=Demo')).body.outcome, 'ready');
  assert.deepEqual((await a.call('POST', '/motion/open', { name: 'Demo' })).body.outcome, 'opened');
  // A review edit works on the converted project, and the converted script stays in step.
  const e = await a.call('POST', '/motion/Demo/spec', { revision: 0, version: g.body.version, operationId: op(), spec: { ...g.body.spec, scenes: g.body.spec.scenes.map((s) => (s.id === 's02' ? { ...s, caption: 'New caption.' } : s)) } });
  assert.equal(e.status, 200, JSON.stringify(e.body));
  assert.equal(e.body.script.steps[2].caption, 'New caption.');
});

test('videos that cannot be converted say why, and nothing is created', async (t) => {
  const a = await app(t);
  const clips = (await a.call('GET', '/motion/open?name=Clips')).body;
  assert.equal(clips.outcome, 'cannot');
  assert.match(clips.sentence, /1 slide of this video is a video clip.*It was not opened\./);
  const refused = await a.call('POST', '/motion/open', { name: 'Clips' });
  assert.deepEqual([refused.status, refused.body.error], [409, clips.sentence]);
  a.w('out/Demo/report.json', JSON.stringify({ title: 'Demo video', no_title: true }));
  assert.match((await a.call('GET', '/motion/open?name=Demo')).body.sentence, /without a title card or captions/);
  for (const bad of ['Nope', '..%2Fetc', '_drafts', 'open', 'd0123456789ab', '.hidden']) assert.equal((await a.call('GET', `/motion/open?name=${bad}`)).status, 404, bad);
  assert.equal((await a.call('POST', '/motion/open', { name: '../x' })).status, 404);
  a.state.libraryDown = true;
  a.w('out/Demo/report.json', JSON.stringify({ title: 'Demo video' }));
  const down = (await a.call('GET', '/motion/open?name=Demo')).body;
  assert.match(down.sentence, /could not be read from the shared library \(the library did not answer\)\. It was not opened\./);
  assert.equal((await a.call('POST', '/motion/open', { name: 'Demo' })).status, 409, 'an unreadable library never falls back to a stale local copy');
  a.state.libraryDown = false;
  a.state.scripts.Demo = script({ engine: 'motion' });
  assert.match((await a.call('GET', '/motion/open?name=Demo')).body.sentence, /could not check whether a teammate already saved a Motion version/);
  assert.equal(fs.existsSync(path.join(a.root, 'out/_motion')), false);
});

test('a render older than the saved script is never converted; with no rebuild adapter it is refused plainly', async (t) => {
  const a = await app(t);
  a.state.scripts.Demo = script({ steps: [step({ narration: 'A newer line.' }), step({ index: 2, media: { pre: 'step_b.png' }, narration: 'Line two.', caption: 'Line two.' })] });
  const seen = (await a.call('GET', '/motion/open?name=Demo')).body;
  assert.deepEqual([seen.outcome, seen.reason], ['cannot', 'older_than_script']);
  assert.match(seen.sentence, /older than the saved script\. Rebuilding a video from its recording is not available in this version of Studio yet\. It was not opened\./);
  const away = (await a.call('GET', '/motion/open?name=Away')).body;
  assert.deepEqual([away.outcome, away.reason], ['cannot', 'not_rendered']);
});

test('case d: a video not rendered here is rebuilt only after its exact, quoted cost is confirmed (fake adapter)', async (t) => {
  const asked = [];
  let fetchOk = false;
  const rebuild = async (r) => {
    asked.push(structuredClone({ ...r, onProgress: undefined }));
    if (r.dry) return { characters: 42, creditsLeft: 500, lines: 2, model: 'm' };
    // The adapter installs a whole project into the absent folder (fake: a minimal valid v2 project).
    fs.mkdirSync(path.join(r.dir, 'assets/slides'), { recursive: true });
    fs.writeFileSync(path.join(r.dir, 'assets/slides/s01.png'), PNG);
    fs.writeFileSync(path.join(r.dir, 'spec.json'), JSON.stringify({ version: 2, name: 'Away', voice: r.voice, scenes: [{ id: 'title', type: 'title', title: 'Away', dur: 3 }, { id: 's01', type: 'step', image: `out/_motion/Away/assets/slides/s01.png`, narration: '', dur: 2, source: 'capture', stepId: 'step_a.png', overlays: [] }] }));
    fs.writeFileSync(path.join(r.dir, 'script.json'), JSON.stringify({ name: 'Away', steps: [{ index: 0, media: { pre: 'step_a.png' }, capture: true, motionSceneId: 's01' }] }));
    r.onProgress(1, 1);
    return { characters: 42, lines: 2 };
  };
  const a = await app(t, { rebuild, fetchRecording: async () => { if (fetchOk) { fs.mkdirSync(path.join(a.root, 'out/_recordings/rec-1'), { recursive: true }); fs.writeFileSync(path.join(a.root, 'out/_recordings/rec-1/step_b.png'), PNG); } return 0; } });
  const seen = (await a.call('GET', `/motion/open?name=Away&voice=${B}`)).body;
  assert.deepEqual([seen.outcome, seen.voice, seen.cost], ['voice', B, { characters: 42, lines: 2, creditsLeft: 500, enough: true }]);
  assert.match(seen.sentence, /has not been rendered on this Mac\..*voices 2 lines again.*uses 42 ElevenLabs characters \(500 left\)/);
  assert.equal(typeof seen.quote, 'string');
  for (const body of [{ name: 'Away', voice: B, quote: seen.quote }, { name: 'Away', voice: B, confirmCharacters: 41, quote: seen.quote }, { name: 'Away', voice: A, confirmCharacters: 42, quote: seen.quote }]) {
    const r = await a.call('POST', '/motion/open', body);
    assert.ok([400, 409].includes(r.status), JSON.stringify(r.body));   // another voice than the quoted one: the quote no longer matches
    assert.match(r.body.error, /uses 42 ElevenLabs characters.*Nothing was voiced\./);
  }
  assert.equal((await a.call('POST', '/motion/open', { name: 'Away', voice: B, confirmCharacters: 42, quote: 'forged' })).status, 409, 'a forged quote spends nothing');
  // The screenshots are neither here nor in Drive: it stops before anything is voiced.
  let q = (await a.call('GET', `/motion/open?name=Away&voice=${B}`)).body.quote;
  assert.equal((await a.call('POST', '/motion/open', { name: 'Away', voice: B, confirmCharacters: 42, quote: q })).body.outcome, 'working');
  const failed = await a.until('/motion/open?name=Away', (r) => r.outcome !== 'working');
  assert.match(failed.failed, /1 screenshot of its recording is not on this Mac or in Drive.*Nothing was voiced\./);
  assert.deepEqual(asked.filter((r) => !r.dry), []);
  assert.equal((await a.call('POST', '/motion/open', { name: 'Away', voice: B, confirmCharacters: 42, quote: q })).status, 409, 'a quote is single use');
  fetchOk = true;
  q = (await a.call('GET', `/motion/open?name=Away&voice=${B}`)).body.quote;
  assert.equal((await a.call('POST', '/motion/open', { name: 'Away', voice: B, confirmCharacters: 42, quote: q })).body.outcome, 'working');
  assert.equal((await a.until('/motion/open?name=Away', (r) => r.outcome !== 'working')).outcome, 'ready');
  const real = asked.find((r) => !r.dry);
  assert.deepEqual([real.voice, real.maxCharacters, real.name, real.dir], [B, 42, 'Away', path.join(a.root, 'out/_motion/Away')]);
  assert.equal(a.read('out/_motion/Away/open.json').how, 'rebuilt');
});

test('case d refuses when the saved script changed after the price was shown', async (t) => {
  const asked = [];
  const a = await app(t, { rebuild: async (r) => { asked.push(r); return { characters: 10, creditsLeft: 50, lines: 1, model: 'm' }; }, fetchRecording: async () => { fs.mkdirSync(path.join(a.root, 'out/_recordings/rec-1'), { recursive: true }); fs.writeFileSync(path.join(a.root, 'out/_recordings/rec-1/step_b.png'), PNG); a.state.scripts.Away = script({ name: 'Away', title: 'Changed' }); return 1; } });
  const q = (await a.call('GET', `/motion/open?name=Away&voice=${A}`)).body.quote;
  await a.call('POST', '/motion/open', { name: 'Away', voice: A, confirmCharacters: 10, quote: q });
  const done = await a.until('/motion/open?name=Away', (r) => r.outcome !== 'working');
  assert.match(done.failed, /saved script changed after the price was shown.*Nothing was voiced/);
  assert.deepEqual(asked.filter((r) => !r.dry), []);
});

test('M6 hooks: unknown published state refuses, a teammate project downloads through a stage, and behind needs a choice', async (t) => {
  let published = { specVersion: 'v1', publishedAt: '2026-12-01T15:02:00.000Z', publishedBy: 'ben' }, reachable = true, downloads = 0;
  const bundle = {
    info: async (n) => { if (!reachable) throw new Error('the shared files did not answer'); return n === 'Demo' ? published : null; },
    download: async (n, dir) => { downloads++; fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'spec.json'), JSON.stringify({ version: 2, name: n, scenes: [{ id: 'title', type: 'title', title: 'x', dur: 3 }] })); fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify({ name: n, steps: [] })); },
  };
  const a = await app(t, { bundle, buildSpecFor: () => { throw new Error('converted a Motion video'); } });
  reachable = false;
  assert.match((await a.call('GET', '/motion/open?name=Demo')).body.sentence, /could not check whether a teammate.*the shared files did not answer.*It was not opened\./);
  reachable = true;
  const seen = (await a.call('GET', '/motion/open?name=Demo')).body;
  assert.deepEqual([seen.outcome, seen.published.publishedBy], ['download', 'ben']);
  assert.equal((await a.call('POST', '/motion/open', { name: 'Demo' })).body.outcome, 'working');
  assert.equal((await a.until('/motion/open?name=Demo', (r) => r.outcome !== 'working')).outcome, 'ready');
  assert.deepEqual(a.read('out/_motion/Demo/open.json').from, published);
  published = { ...published, specVersion: 'v2' };
  const behind = (await a.call('GET', '/motion/open?name=Demo')).body;
  assert.deepEqual([behind.outcome, behind.base], ['behind', 'v1']);
  assert.match(behind.sentence, /ben published a newer version/);
  assert.deepEqual([(await a.call('POST', '/motion/open', { name: 'Demo' })).status], [409]);
  const mine = (await a.call('POST', '/motion/open', { name: 'Demo', take: 'mine' })).body;
  assert.deepEqual([mine.outcome, mine.base], ['opened', 'v1']);
  assert.equal((await a.call('POST', '/motion/open', { name: 'Demo', take: 'latest' })).body.outcome, 'working');
  await a.until('/motion/open?name=Demo', (r) => r.outcome === 'ready');
  assert.equal(a.read('out/_motion/Demo/open.json').from.specVersion, 'v2');
  assert.equal(fs.readdirSync(path.join(a.root, 'out/_motion/_replaced')).length, 1, 'the older copy is set aside, not deleted');
  assert.equal(downloads, 2);
});

test('an M1 version 1 project opens in the review with its edits kept', async (t) => {
  const a = await app(t);
  const r = await a.call('POST', '/motion/Demo', {});                      // M1 makes a version 1 project from the classic render
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const dir = path.join(a.root, 'out/_motion/Demo'), v1 = JSON.parse(fs.readFileSync(path.join(dir, 'spec.json'), 'utf8'));
  v1.scenes[2].caption = 'An M1 edit.'; fs.writeFileSync(path.join(dir, 'spec.json'), JSON.stringify(v1, null, 1));
  const seen = (await a.call('GET', '/motion/open?name=Demo')).body;
  assert.deepEqual([seen.outcome, seen.upgrade], ['convert', true]);
  const made = await a.call('POST', '/motion/open', { name: 'Demo' });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const spec = a.read('out/_motion/Demo/spec.json');
  assert.deepEqual([spec.version, spec.scenes[2].caption, spec.scenes[2].stepId], [2, 'An M1 edit.', 'step_b.png']);
  assert.equal(a.read('out/_motion/Demo/spec.before-upgrade.json').version, 1);
  assert.equal((await a.call('GET', '/motion/Demo')).body.revision, 0);
});

// ------------------------------------------------------------------ voicing the whole video again

async function converted(t, over = {}) {
  const a = await app(t, over);
  const made = await a.call('POST', '/motion/open', { name: 'Demo' });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  return a;
}

test('voicing the whole video again is priced for every voice, with a single-use quote each', async (t) => {
  const a = await converted(t);
  const v = (await a.call('GET', '/motion/Demo/revoice-all')).body;
  assert.deepEqual([v.lock, v.suggested, v.lines, v.creditsLeft, v.current, v.revision], [null, A, 2, 500, { voice: A, label: 'Elena' }, 0]);
  assert.deepEqual(v.voices.map(({ quote, ...x }) => x), [{ value: A, label: 'Elena', characters: 0, kept: 2, cached: 0 }, { value: B, label: 'Josh', characters: 18, kept: 0, cached: 0 }]);
  assert.ok(v.voices.every((x) => typeof x.quote === 'string'));
  assert.deepEqual([v.spent, v.uncertain, v.blocked, v.job], [0, [], null, { status: 'idle' }]);
  assert.equal(await a.open.lockOf('Demo'), null);
});

test('a video with no voice on its script is locked; the bridge refuses a line voice while it is locked', async (t) => {
  const a = await app(t);
  a.state.scripts.Demo = script({ voice: undefined });
  await a.call('POST', '/motion/open', { name: 'Demo' });
  const v = (await a.call('GET', '/motion/Demo/revoice-all')).body;
  assert.deepEqual([v.lock, v.suggested, v.detected], ['no_voice', A, A]);
  assert.match(v.sentence, /does not say which voice narrates it\. Every line on this Mac is in Elena's voice, so choosing Elena costs nothing\..*cannot be changed line by line/);
  const g = (await a.call('GET', '/motion/Demo')).body;
  const voiced = await a.call('POST', '/motion/Demo/voice/s01', { revision: g.revision, version: g.version, operationId: op() });
  assert.deepEqual([voiced.status, voiced.body.code, voiced.body.lock], [409, 'voice_locked', 'no_voice']);
  assert.match(voiced.body.error, /^This line was not voiced\. This video's script does not say/);
  assert.equal(a.state.lines, undefined, 'the review never started a voice check');
  // Captions still work while locked.
  const e = await a.call('POST', '/motion/Demo/spec', { revision: g.revision, version: g.version, operationId: op(), spec: { ...g.spec, scenes: g.spec.scenes.map((s) => (s.id === 's01' ? { ...s, caption: 'Still editable.' } : s)) } });
  assert.equal(e.status, 200, JSON.stringify(e.body));
  // Choosing the voice the audio is already in costs nothing and unlocks the video.
  const body = await a.quote(A);
  assert.equal(body.confirmCharacters, 0);
  const go = await a.call('POST', '/motion/Demo/revoice-all', body);
  assert.equal(go.status, 200, JSON.stringify(go.body));
  const done = (await a.until('/motion/Demo/revoice-all', (r) => r.job.status !== 'voicing')).job;
  assert.deepEqual([done.status, done.spent], ['done', 0], done.error);
  assert.equal(a.read('out/_motion/Demo/spec.json').voice, A);
  assert.equal(await a.open.lockOf('Demo'), null);
  assert.equal(a.state.log.filter((r) => r.mode === 'whole')[0].maxCharacters, 0);
});

test('after one exact confirmation every take, slide length and the voice change in one review transaction, and the spend is recorded', async (t) => {
  const a = await converted(t);
  const dir = path.join(a.root, 'out/_motion/Demo');
  const before = a.onDisk(dir), body = await a.quote(B);
  // Refusals: a stale version, a voice not in the picker, a changed count, a forged or reused quote. None voices anything.
  assert.equal((await a.call('POST', '/motion/Demo/revoice-all', { ...body, version: 'stale' })).status, 409);
  const fresh = await a.quote(B);
  assert.equal((await a.call('POST', '/motion/Demo/revoice-all', { ...fresh, voice: 'el:CCCCCCCCCCCCCCCCCCCC' })).status, 400);
  const short = await a.call('POST', '/motion/Demo/revoice-all', { ...(await a.quote(B)), confirmCharacters: 17 });
  assert.equal(short.status, 409);
  assert.match(short.body.error, /quote changed or expired\. Voicing this video again in Josh's voice uses 18 ElevenLabs characters\..*Nothing was voiced\./);
  assert.equal((await a.call('POST', '/motion/Demo/revoice-all', { ...(await a.quote(B)), quote: crypto.randomUUID() })).status, 409);
  a.state.credits = 17;
  const poor = await a.call('POST', '/motion/Demo/revoice-all', await a.quote(B));
  assert.deepEqual([poor.status, /ElevenLabs has 17 characters left/.test(poor.body.error)], [400, true]);
  a.state.credits = null;
  const unknown = await a.call('POST', '/motion/Demo/revoice-all', await a.quote(B));
  assert.deepEqual([unknown.status, /could not be read, even after retrying/.test(unknown.body.error)], [400, true]);
  a.state.credits = 500;
  assert.equal(a.state.log.filter((r) => r.mode === 'whole').length, 0);
  assert.deepEqual(a.onDisk(dir), before, 'refusals change nothing');
  const ok = await a.call('POST', '/motion/Demo/revoice-all', await a.quote(B));
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const done = (await a.until('/motion/Demo/revoice-all', (r) => r.job.status !== 'voicing')).job;
  assert.deepEqual([done.status, done.spent, done.done, done.revision], ['done', 18, 2, 1], done.error);
  const run = a.state.log.find((r) => r.mode === 'whole');
  assert.deepEqual([run.voice, run.maxCharacters, run.dir, run.journal], [B, 18, path.join(dir, 'assets'), path.join(dir, 'voice-journal.json')]);
  const spec = a.read('out/_motion/Demo/spec.json'), s = spec.scenes[1];
  assert.deepEqual([spec.voice, spec.voiceFilter, s.audio, s.audioDur, s.audioText, s.dur], [B, 'treble=g=7', `out/_motion/Demo/assets/takes/s01-${takeName('Line one.', B)}`, 3.5, 'Line one.', 5.4]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'spec.before-revoice.json'), 'utf8')).voice, A);
  assert.equal(a.read('out/_motion/Demo/script.json').voice, B);
  const costs = a.read('out/_motion/Demo/costs.json');
  assert.equal(costs.characters, 18);
  assert.deepEqual(costs.entries.map((e) => [e.by, e.sceneId, e.characters]), [['revoice-all', 's01', 9], ['revoice-all', 's02', 9]]);
  const g = (await a.call('GET', '/motion/Demo')).body;
  assert.deepEqual([g.revision, g.history.canUndo, g.review.uncertain, g.version], [1, false, [], done.version], 'one revision; Undo does not cross a voice change');
  assert.equal(g.spec.voice, B);
  assert.equal(a.open.held('Demo'), null, 'the reservation is released');
  assert.equal(await a.open.lockOf('Demo'), null);
  // Replaying the receipts changes nothing (idempotent by operation id).
  assert.equal(a.read('out/_motion/Demo/costs.json').entries.length, 2);
});

test('a voicing that fails changes nothing in the spec, script or history, and still records what it spent', async (t) => {
  const a = await converted(t);
  const dir = path.join(a.root, 'out/_motion/Demo'), before = a.onDisk(dir);
  a.state.whole = 'fail';
  assert.equal((await a.call('POST', '/motion/Demo/revoice-all', await a.quote(B))).status, 200);
  const job = (await a.until('/motion/Demo/revoice-all', (r) => r.job.status !== 'voicing')).job;
  assert.equal(job.status, 'failed');
  assert.match(job.error, /3 characters left.*The video still has the voice it had\. 9 confirmed characters were used/);
  const after = a.onDisk(dir);
  assert.deepEqual([after['spec.json'], after['script.json'], after.history], [before['spec.json'], before['script.json'], before.history]);
  assert.equal(a.read('out/_motion/Demo/review.json').revision, 0);
  assert.deepEqual(a.read('out/_motion/Demo/costs.json').entries.map((e) => [e.by, e.sceneId, e.characters]), [['revoice-all', 's01', 9]]);
  const g = (await a.call('GET', '/motion/Demo')).body;
  assert.deepEqual([g.revision, g.version, g.spec.voice, g.costs.characters], [0, specVersion(before['spec.json']), A, 9]);
  // The take that was paid for is kept: trying again does not pay for s01 twice.
  a.state.whole = 'ok';
  const again = await a.call('GET', '/motion/Demo/revoice-all');
  assert.equal(again.body.voices.find((v) => v.value === B).characters, 18, 'the spec still names the old takes, so the price is unchanged');
  assert.equal(a.open.held('Demo'), null);
});

test('an uncertain charge stays visible and blocks voicing again, line voices and Save', async (t) => {
  const a = await converted(t);
  const dir = path.join(a.root, 'out/_motion/Demo'), before = a.onDisk(dir);
  a.state.whole = 'uncertain';
  assert.equal((await a.call('POST', '/motion/Demo/revoice-all', await a.quote(B))).status, 200);
  const job = (await a.until('/motion/Demo/revoice-all', (r) => r.job.status !== 'voicing')).job;
  assert.deepEqual([job.status, job.uncertain, job.spent], ['failed', true, 9]);
  assert.match(job.error, /could not be confirmed; voicing this video again is blocked/);
  assert.deepEqual(a.onDisk(dir)['spec.json'], before['spec.json']);
  const g = (await a.call('GET', '/motion/Demo')).body;
  assert.equal(g.review.uncertain.length, 1);
  const v = (await a.call('GET', '/motion/Demo/revoice-all')).body;
  assert.equal(v.uncertain.length, 1);
  a.state.whole = 'ok';
  const again = await a.call('POST', '/motion/Demo/revoice-all', await a.quote(B));
  assert.deepEqual([again.status, /could not be confirmed/.test(again.body.error)], [409, true]);
  const save = await a.call('POST', '/motion/Demo/save', { revision: g.revision, version: g.version, operationId: op() });
  assert.deepEqual([save.status, save.body.code], [409, 'voice_uncertain']);
  assert.equal(a.state.log.filter((r) => r.mode === 'whole').length, 1);
});

test('the project is held while it is voiced: every non-GET is refused, GETs still work', async (t) => {
  const a = await converted(t);
  let release;
  a.state.hold = new Promise((r) => { release = r; });
  assert.equal((await a.call('POST', '/motion/Demo/revoice-all', await a.quote(B))).status, 200);
  assert.equal(a.open.held('Demo'), 'revoice-all');
  const g = await a.call('GET', '/motion/Demo');
  assert.equal(g.status, 200);
  for (const [p, body] of [['/motion/Demo/spec', { revision: 0, version: g.body.version, operationId: op(), spec: g.body.spec }], ['/motion/Demo/undo', { revision: 0, version: g.body.version, operationId: op() }],
    ['/motion/Demo/render', { version: g.body.version }], ['/motion/Demo/voice/s01', { revision: 0, version: g.body.version, operationId: op() }]]) {
    const r = await a.call('POST', p, body);
    assert.deepEqual([r.status, r.body.code], [409, 'project_busy'], p);
  }
  const twice = await a.call('GET', '/motion/Demo/revoice-all');
  assert.equal(twice.body.job.status, 'voicing');
  const second = await a.call('POST', '/motion/Demo/revoice-all', { revision: twice.body.revision, version: twice.body.version, voice: B, confirmCharacters: 18, quote: twice.body.voices[1].quote });
  assert.equal(second.status, 409, 'one voicing at a time');
  release();
  await a.until('/motion/Demo/revoice-all', (r) => r.job.status !== 'voicing');
  assert.equal(a.open.held('Demo'), null);
});

test('a worker that answers in the wrong voice installs nothing', async (t) => {
  const a = await converted(t);
  const dir = path.join(a.root, 'out/_motion/Demo'), before = a.onDisk(dir);
  a.state.whole = 'wrong-voice';
  await a.call('POST', '/motion/Demo/revoice-all', await a.quote(B));
  const job = (await a.until('/motion/Demo/revoice-all', (r) => r.job.status !== 'voicing')).job;
  assert.equal(job.status, 'failed');
  assert.match(job.error, /not the one that was picked/);
  assert.deepEqual(a.onDisk(dir)['spec.json'], before['spec.json']);
  assert.equal(a.read('out/_motion/Demo/costs.json').characters, 18, 'the paid takes are still on the ledger');
});

test('startup recovery settles a voicing that was running when the bridge stopped', async (t) => {
  const a = await converted(t);
  const dir = path.join(a.root, 'out/_motion/Demo');
  const run = crypto.randomUUID();
  const meta = fs.existsSync(path.join(dir, 'review.json')) ? a.read('out/_motion/Demo/review.json') : { schema: 1, revision: 0, nextScene: 3, history: [], operations: {} };
  meta.operations[run] = { kind: 'revoice-all', status: 'started', at: 'x', voice: B, characters: 18, revision: 0 };
  fs.writeFileSync(path.join(dir, 'review.json'), JSON.stringify(meta));
  fs.writeFileSync(path.join(dir, 'voice-journal.json'), JSON.stringify({ version: 1, recordingId: 'motion-review', entries: [
    { operationId: 'a1', status: 'committed', buildId: run, at: 'x', sceneId: 's01', voice: B, model: 'm', characters: 9, cached: false },
    { operationId: 'a2', status: 'pending', buildId: run, at: 'x', sceneId: 's02', voice: B, model: 'm', characters: null, cached: false }] }));
  const fresh = createMotionOpen({ REPO_ROOT: a.root, studio: a.studio, review: a.review, voices: async () => VOICES, voicer: fakeVoicer(a.state) });
  fresh.recover();
  const rec = a.read('out/_motion/Demo/review.json').operations[run];
  assert.deepEqual([rec.status, rec.characters], ['uncertain', 9]);
  assert.match(rec.error, /stopped when Studio restarted/);
  assert.deepEqual(a.read('out/_motion/Demo/costs.json').entries.map((e) => e.operationId), ['a1']);
  fresh.recover();                                                          // once per process
  createMotionOpen({ REPO_ROOT: a.root, studio: a.studio, review: a.review }).recover();
  assert.equal(a.read('out/_motion/Demo/costs.json').characters, 9, 'settling twice never counts twice');
});

test('the review writes for a held reservation only: no reservation, a stale revision or a used operation id change nothing', async (t) => {
  const a = await converted(t);
  const dir = path.join(a.root, 'out/_motion/Demo'), before = a.onDisk(dir), g = (await a.call('GET', '/motion/Demo')).body;
  const apply = ({ spec }) => { spec.voice = B; return { spec }; };
  assert.throws(() => a.review.commitHeld('Demo', { revision: 0, version: g.version, operationId: op(), kind: 'revoice-all' }, apply), /live reservation/);
  assert.throws(() => a.review.noteHeld('Demo', { operationId: op(), record: { kind: 'revoice-all', status: 'started' } }), /live reservation/);
  const r = a.studio.reserve('Demo', 'test');
  try {
    assert.throws(() => a.review.commitHeld('Demo', { reservation: r, revision: 5, version: g.version, operationId: op(), kind: 'revoice-all' }, apply), /changed/);
    assert.throws(() => a.review.commitHeld('Other', { reservation: r, revision: 0, version: g.version, operationId: op(), kind: 'revoice-all' }, apply), /live reservation/);
    assert.deepEqual(a.onDisk(dir), before);
    const id = op();
    a.review.noteHeld('Demo', { reservation: r, operationId: id, record: { kind: 'revoice-all', status: 'started' } });
    assert.throws(() => a.review.commitHeld('Demo', { reservation: r, revision: 0, version: g.version, operationId: id, kind: 'edit' }, apply), /different request/);
    const done = a.review.commitHeld('Demo', { reservation: r, revision: 0, version: g.version, operationId: id, kind: 'revoice-all', boundary: true }, apply);
    assert.equal(done.revision, 1);
    assert.deepEqual(a.review.commitHeld('Demo', { reservation: r, revision: 0, version: g.version, operationId: id, kind: 'revoice-all' }, apply).replayed, true, 'a replay changes nothing');
    assert.equal(a.read('out/_motion/Demo/review.json').revision, 1);
  } finally { r.release(); }
});

// ------------------------------------------------------------------ pure parts

// The bridge cannot be imported in a test (importing it starts it), so its M4 wiring is pinned by its source.
test('the bridge mounts one motionOpen over the same studio and review, before the review handlers, with read-only deps', () => {
  const src = fs.readFileSync(new URL('../tools/ai-bridge.mjs', import.meta.url), 'utf8');
  assert.equal((src.match(/createMotionOpen\(/g) || []).length, 1);
  assert.equal((src.match(/createMotionReview\(/g) || []).length, 1);
  const block = src.slice(src.indexOf('async function motionSavedScript'), src.indexOf('const server = http.createServer'));
  assert.match(block, /studio: motionStudio, review: motionReview, enabled: \(\) => repoEnv\('KBS_STUDIO_V2'\) === '1'/);
  assert.doesNotMatch(block, /refreshCustomVoices|mirrorCustomVoices|writeFileSync|libraryGetByName|\/library\?/);
  assert.match(block, /if \(!\/not found\/i\.test\(String\(e\?\.message\)\)\) throw e;/, 'a library error is never read as "no script"');
  const dispatch = src.slice(src.indexOf("if (u.pathname === '/motion' || u.pathname.startsWith('/motion/'))"));
  const at = (s) => dispatch.indexOf(s);
  assert.ok(at('motionOpen.owns(u)') > 0 && at('motionOpen.owns(u)') < at('motionOpen.guard(req, res, u)') && at('motionOpen.guard(req, res, u)') < at('motionReview.handle(req, res, u)') && at('motionReview.handle(req, res, u)') < at('motionStudio.handle(req, res, u)'));
  for (const name of ['LIBRARY_SECRET', 'libraryFetch', 'safeName', 'NARRATION_VOICES', 'customVoices', 'WHOAMI', 'DEFAULT_NARRATION_VOICE', 'fetchRecordingFromDrive', 'repoEnv', 'motionStudio', 'motionReview']) {
    const decl = new RegExp(`^(?:async )?(?:function ${name}\\b|(?:const|let) ${name}\\b)`, 'm').exec(src);
    assert.ok(decl && decl.index < src.indexOf('const motionOpen = createMotionOpen('), `${name} is declared above the motionOpen construction`);
  }
});

test('mixed and mismatched voices are named in plain words; a line waiting for its own take never locks', () => {
  const spec = { voice: A, scenes: [1, 2, 3].map((n) => ({ id: `s0${n}`, type: 'step', narration: `Line ${n}`, audio: `t${n}.mp3`, audioText: `Line ${n}` })) };
  const label = (v) => ({ [A]: 'Elena', [B]: 'Josh' }[v]);
  const priced = (abc, xyz) => ({ lines: 3, voices: [{ voice: A, characters: 0, kept: abc, cached: [] }, { voice: B, characters: 0, kept: xyz, cached: [] }] });
  assert.equal(narrationState(spec, priced(['s01', 's02', 's03'], []), label).lock, null);
  const other = narrationState(spec, priced([], ['s01', 's02', 's03']), label);
  assert.deepEqual([other.lock, other.detected], ['other_voice', B]);
  assert.match(other.sentence, /script says Elena narrates this video, but the audio on this Mac is in Josh's voice/);
  const mixed = narrationState(spec, priced(['s01'], ['s02']), label);
  assert.equal(mixed.lock, 'mixed');
  assert.match(mixed.sentence, /1 in Elena's, 1 in Josh's, 1 in a voice Studio does not know/);
  assert.equal(narrationState(spec, priced([], []), label).lock, 'unknown');
  assert.equal(narrationState({ ...spec, voice: 'vs:4bfebca6' }, priced([], []), label).lock, 'not_elevenlabs');
  const edited = structuredClone(spec); edited.scenes[2].narration = 'New words';
  assert.equal(narrationState(edited, priced(['s01', 's02'], []), label).lock, null);
});

test('a quote binds the exact text, revision, voice and count, expires, and is used once', () => {
  let now = 0;
  const quotes = createQuoteBook({ now: () => now, ttl: 10 });
  const binding = (over = {}) => ({ id: 'Demo', revision: 1, version: 'v', voice: B, model: 'm', lines: [{ id: 's01', text: 'Alpha', audio: null }], characters: 5, kept: [], cached: [], ...over });
  for (const change of [{ revision: 2 }, { version: 'w' }, { voice: A }, { model: 'm2' }, { lines: [{ id: 's01', text: 'Bravo', audio: null }] }, { characters: 6 }, { cached: ['s01'] }]) {
    assert.equal(quotes.consume(quotes.issue(binding()), binding(change)), false, JSON.stringify(change));
  }
  const token = quotes.issue(binding());
  assert.equal(quotes.consume(token, binding()), true);
  assert.equal(quotes.consume(token, binding()), false);
  const late = quotes.issue(binding()); now = 11;
  assert.equal(quotes.consume(late, binding()), false);
});

test('why a classic video converts, is rebuilt, or cannot be opened', (t) => {
  const { root, w } = repo();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(classifyClassic(root, 'Demo', script()), { outcome: 'convert', reason: 'convert' });
  assert.equal(classifyClassic(root, 'Demo', null).reason, 'no_script');
  assert.equal(classifyClassic(root, 'Away', script()).reason, 'not_rendered');
  assert.match(classifyClassic(root, 'Away', script({ recording: null })).sentence, /no recorded screenshots to rebuild it from\. It was not opened\./);
  assert.equal(classifyClassic(root, 'Demo', script({ title: 'Renamed' })).reason, 'older_than_script');
  fs.rmSync(path.join(root, 'out/Demo/_build/support_card.mp4'));
  assert.equal(classifyClassic(root, 'Demo', script()).reason, 'missing_cards');
  fs.rmSync(path.join(root, 'out/_cache/tts', takeName('Line one.', A)));
  assert.match(classifyClassic(root, 'Demo', script()).why, /1 narration line of the render on this Mac has no audio any more/);
  w('out/Demo/slides/slide_02.png', ''); fs.rmSync(path.join(root, 'out/Demo/slides/slide_02.png'));
  assert.equal(classifyClassic(root, 'Demo', script()).reason, 'missing_screenshots');
  assert.throws(() => asVersion2({ version: 1, scenes: [{ id: 's09', type: 'step' }] }, script(), { slides: [] }), /no slide/);
});

// ------------------------------------------------------------------ real data, on copies

const python = path.join(REAL, '.venv', 'bin', 'python');
// The REAL renderer/motion_voice.py in price and verify modes only, with the balance never read (no network).
const realPriceOnly = (state) => { const real = pythonVoicer(REAL); return async (r, onLine) => { state.log.push(r.mode); if (r.mode === 'whole') throw new Error('no paid run in this test'); return real({ ...r, balance: false }, onLine); }; };

test('REAL: a copy of the accepted saved project (Elena) opens ready, prices and is not locked', async (t) => {
  const real = path.join(REAL, 'out/_motion/Add-a-new-team-member');
  if (!fs.existsSync(path.join(real, 'spec.json')) || !fs.existsSync(python)) return t.skip('the accepted project is not on this Mac');
  const before = sha(path.join(real, 'spec.json'));
  const state = { log: [] };
  const a = await app(t, { voicer: realPriceOnly(state), voices: async () => [{ value: 'el:vTckqxNLVCsRq5sZsOrw', label: 'Elena' }, { value: 'el:ZoiZ8fuDWInAcwPXaVeq', label: 'Josh' }] });
  fs.cpSync(real, path.join(a.root, 'out/_motion/Add-a-new-team-member'), { recursive: true });
  // The spec names repo-relative assets; the copy lives at the same relative place under the temp root.
  const seen = (await a.call('GET', '/motion/open?name=Add-a-new-team-member')).body;
  assert.equal(seen.outcome, 'ready', JSON.stringify(seen));
  const v = (await a.call('GET', '/motion/Add-a-new-team-member/revoice-all')).body;
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.deepEqual([v.lock, v.current.label, v.lines], [null, 'Elena', 5]);
  const elena = v.voices.find((x) => x.label === 'Elena'), josh = v.voices.find((x) => x.label === 'Josh');
  assert.deepEqual([elena.characters, elena.kept], [0, 5], 'every real take proves the Elena voice');
  assert.ok(josh.characters > 0 && josh.kept === 0);
  assert.equal(await a.open.lockOf('Add-a-new-team-member'), null);
  assert.equal(sha(path.join(real, 'spec.json')), before, 'the real project is untouched');
});

test('REAL: a classic render with a matching local script converts on a copy, and its real takes prove its voice', async (t) => {
  const name = 'Adding-Tests-to-the-Compliance-Calendar';
  const out = path.join(REAL, 'out', name), sfile = path.join(REAL, 'scripts', `${name}.script.json`);
  if (!fs.existsSync(path.join(out, 'assembly.json')) || !fs.existsSync(sfile) || !fs.existsSync(python)) return t.skip('that classic video is not on this Mac');
  const src = JSON.parse(fs.readFileSync(sfile, 'utf8'));
  const hashes = [path.join(out, 'assembly.json'), sfile].map(sha);
  const state = { log: [] };
  const a = await app(t, { voicer: realPriceOnly(state), voices: async () => [{ value: 'el:vTckqxNLVCsRq5sZsOrw', label: 'Elena' }, { value: 'el:ZoiZ8fuDWInAcwPXaVeq', label: 'Josh' }],
    getScript: async (n) => (n === name ? structuredClone(src) : null) });
  for (const f of ['assembly.json', 'report.json']) if (fs.existsSync(path.join(out, f))) fs.cpSync(path.join(out, f), path.join(a.root, 'out', name, f));
  fs.cpSync(path.join(out, 'slides'), path.join(a.root, 'out', name, 'slides'), { recursive: true });
  for (const f of ['logo_card.mp4', 'support_card.mp4']) fs.cpSync(path.join(out, '_build', f), path.join(a.root, 'out', name, '_build', f));
  // The render's takes live in the real TTS cache (absolute paths in assembly.json): copy them to the same relative place.
  for (const s of JSON.parse(fs.readFileSync(path.join(out, 'assembly.json'), 'utf8')).slides) if (s.audio) fs.cpSync(path.resolve(REAL, s.audio), path.join(a.root, path.relative(REAL, path.resolve(REAL, s.audio))));
  const seen = (await a.call('GET', `/motion/open?name=${name}`)).body;
  assert.equal(seen.outcome, 'convert', JSON.stringify(seen));
  const made = await a.call('POST', '/motion/open', { name });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const g = (await a.call('GET', `/motion/${name}`)).body;
  assert.equal(g.spec.scenes.filter((s) => s.type === 'step').length, JSON.parse(fs.readFileSync(path.join(out, 'assembly.json'), 'utf8')).slides.length);
  const v = (await a.call('GET', `/motion/${name}/revoice-all`)).body;
  assert.equal(v.ok, true, JSON.stringify(v));
  t.diagnostic(`real classic ${name}: voice ${v.current.label}, lock ${v.lock}, ${v.lines} lines, prices ${JSON.stringify(v.voices.map(({ quote, ...x }) => x))}`);
  assert.equal(v.lines, g.spec.scenes.filter((s) => (s.narration || '').trim()).length);
  assert.deepEqual([path.join(out, 'assembly.json'), sfile].map(sha), hashes, 'the real classic render and script are untouched');
  assert.ok(!state.log.includes('whole'));
});

test('the Python worker answers the price mode with one JSON line (real module, nothing voiced, no balance read)', { skip: !fs.existsSync(python) }, () => {
  const r = spawnSync(python, ['-m', 'renderer.motion_voice'], { cwd: REAL, input: JSON.stringify({ mode: 'price', balance: false, voices: [A, 'vs:x'], lines: [{ id: 's01', text: 'Hello.', audio: null }] }), encoding: 'utf8' });
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.deepEqual([out.ok, out.lines, out.voices.length, out.voices[0].characters, out.creditsLeft], [true, 1, 1, 6, null]);
});
