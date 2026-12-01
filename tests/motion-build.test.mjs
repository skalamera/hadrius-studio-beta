// Motion draft builder: a recording becomes a project folder, or nothing at all.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildDraft, planSlides, translateMissing, addSpend, recordSpend, parseBuildLine, sweepStaging, recoverStaging, unclaimedSpend, pythonBuild,
  validateBuildRequest, validateBuiltAssets, spendEntries, DRAFT_ID, newDraftId } from '../tools/motion-build.mjs';

const VOICE = 'el:vTckqxNLVCsRq5sZsOrw', ID = 'd0123456789ab', AT = '2026-12-01T10:00:00.000Z';
const LINES = ['We start on the Branches page.', 'Add a new branch from here.', ''];
const SPENT = LINES[0].length + LINES[1].length;
const ES_TITLE = 'Cómo agregar una sucursal';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MODEL = 'eleven_multilingual_v2', ID2 = 'd0123456789ac';

function recording(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-build-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rec = path.join(root, 'out', '_recordings', 'rec-1');
  fs.mkdirSync(rec, { recursive: true });
  for (const f of ['step_a.png', 'step_b.png', 'step_c.png']) fs.writeFileSync(path.join(rec, f), Buffer.concat([PNG, Buffer.from(`png ${f}`)]));   // a PNG signature, distinct bytes
  const url = 'https://app.hadrius.com/branches', hint = (x, y, w, h) => ({ bbox: { x, y, w, h }, viewport: { w: 800, h: 450 } });
  const script = { name: 'How to add a branch', title: 'How to add a branch', fx: true, recording: { id: 'rec-1' }, environment: { startUrl: url }, steps: [
    { index: 0, action: 'navigate', route: '/branches', url, media: { pre: 'step_a.png' }, narration: '', caption: '', capture: true },
    { index: 1, action: 'click', route: '/branches', url, media: { pre: 'step_b.png' }, target: { role: 'button', name: 'Add branch', inDialog: false, hint: hint(10, 20, 30, 40) }, narration: '', caption: '', capture: true },
    { index: 2, action: 'type', value: 'Boston', route: '/branches', url, media: { pre: 'step_c.png' }, target: { role: 'textbox', label: 'Name', inDialog: true, hint: hint(50, 60, 200, 36) }, narration: '', caption: '', capture: true }] };
  return { root, rec, script };
}

// Stands in for renderer/motion_build.py: writes what it would write (including the spend journal its journaled
// provider keeps), or refuses the way it would. No network, no TTS.
function journal(request, entry) {
  const doc = fs.existsSync(request.spendFile) ? JSON.parse(fs.readFileSync(request.spendFile, 'utf8')) : { version: 1, recordingId: request.recordingId, entries: [] };
  const e = { operationId: crypto.randomUUID().replace(/-/g, ''), status: 'committed', buildId: request.buildId, at: AT, by: 'build', voice: request.voice, model: MODEL, cached: false, ...entry };
  e.expectedCharacters ??= e.characters;
  doc.entries.push(e);
  fs.mkdirSync(path.dirname(request.spendFile), { recursive: true });
  fs.writeFileSync(request.spendFile, JSON.stringify(doc));
  return e;
}
function python(calls, { error = null, paidFirst = false, uncertainFirst = false, tamper = null } = {}) {
  return async (request, { onLine = () => {} } = {}) => {
    calls.push(request);
    const put = (rel, data) => { const p = path.join(request.dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); };
    put('worker.json', JSON.stringify({ pid: 999999 }));
    onLine('[build] phase: Fitting screenshots');
    if (paidFirst) { journal(request, { sceneId: 's01', characters: 14 }); onLine('[build] spent 14 unresolved 0'); }
    if (uncertainFirst) { journal(request, { sceneId: 's01', status: 'uncertain', characters: null, expectedCharacters: 30 }); onLine('[build] spent 0 unresolved 1'); }
    if (error) return { ok: false, error };
    onLine('[build] need 57 left 5000');
    const slides = request.steps.map((s) => {
      const line = (s.narration || '').trim(), audio = line ? `assets/takes/${s.id}-el-${s.id}.mp3` : null;
      put(`assets/slides/${s.id}.png`, 'fitted'); if (audio) put(audio, 'ID3');
      const op = line ? journal(request, { sceneId: s.id, characters: line.length }).operationId : null;
      return { id: s.id, image: `assets/slides/${s.id}.png`, target: s.target ? { x: 20, y: 40, width: 60, height: 80 } : null, viewport: { width: 1600, height: 900 }, narration: line, caption: s.caption || line,
        route: s.route, action: s.action, audio, audioDur: line ? 2.926 : 0, dur: line ? 4.826 : 1.9, characters: line.length, cached: false, operationId: op };
    });
    onLine('[build] spent 57 unresolved 0'); onLine('[build] lines 1/2');
    put('assets/cards/logo_card.mp4', 'logo'); put('assets/cards/support_card.mp4', 'support');
    const out = { ok: true, voice: request.voice, model: MODEL, voiceFilter: '', creditsBefore: 5000, characters: slides.reduce((n, s) => n + s.characters, 0),
      moduleLabel: request.language === 'es' ? 'Sucursales' : 'Branches', slides, cards: { logo: 'assets/cards/logo_card.mp4', support: 'assets/cards/support_card.mp4' } };
    return tamper ? tamper(out, request) : out;
  };
}
const make = (root, script, calls, over = {}, req = {}) => buildDraft({ script, voice: VOICE, language: 'en', output: 'video', module: 'Branches', narrate: true, operationId: crypto.randomUUID(), ...req },
  { root, id: ID, runPython: python(calls), narrate: async () => LINES, now: () => AT, alive: () => false, ...over });
const drafts = (root) => { try { return fs.readdirSync(path.join(root, 'out/_motion/_drafts')); } catch { return []; } };
const json = (root, rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
const spendOf = (root) => JSON.parse(fs.readFileSync(path.join(root, 'out/_motion/_spend/rec-1.json'), 'utf8'));
const strip = ({ status, expectedCharacters, buildId, ...e }) => e;

test('slides are the captured steps in order, each named by its screenshot', (t) => {
  const { script } = recording(t);
  script.steps[1].capture = false;
  assert.deepEqual(planSlides(script).map((p) => [p.id, p.stepId, p.step.index]), [['s01', 'step_a.png', 0], ['s02', 'step_c.png', 2]]);
  assert.match(newDraftId(), DRAFT_ID);
});

test('a recording becomes a draft folder with a version 2 spec, its script and its costs', async (t) => {
  const { root, script } = recording(t), calls = [], seen = [];
  const r = await make(root, script, calls, { onProgress: (p) => seen.push(p) }, { output: 'video+article' });
  const dir = `out/_motion/_drafts/${ID}`;
  assert.deepEqual(fs.readdirSync(path.join(root, dir)).sort(), ['assets', 'costs.json', 'script.json', 'spec.json']);
  assert.deepEqual(drafts(root), [ID]);                                      // no work folder is left beside it
  const spec = json(root, `${dir}/spec.json`), [title, s1, s2, s3] = spec.scenes;
  assert.deepEqual([spec.version, spec.engine, spec.language, spec.output, spec.module, spec.voice, spec.name, spec.captions], [2, 'motion', 'en', 'video+article', 'Branches', VOICE, 'How-to-add-a-branch', 'narration']);
  assert.deepEqual([title.type, title.title, title.kicker], ['title', 'How to add a branch', 'Branches']);
  assert.deepEqual([s2.id, s2.image, s2.audio, s2.audioText, s2.dur, s2.audioDur, s2.source, s2.stepId, s2.overlays, s2.target],
    ['s02', `${dir}/assets/slides/s02.png`, `${dir}/assets/takes/s02-el-s02.mp3`, LINES[1], 4.826, 2.926, 'capture', 'step_b.png', [], { x: 20, y: 40, width: 60, height: 80 }]);
  assert.deepEqual([s1.narration, s1.target, s3.audio, s3.dur, s3.typed], [LINES[0], null, null, 1.9, 'Boston']);
  assert.deepEqual(spec.bumpers, { pre: [`${dir}/assets/cards/logo_card.mp4`], post: [`${dir}/assets/cards/support_card.mp4`, `${dir}/assets/cards/logo_card.mp4`] });
  for (const p of [s1.image, s2.image, s3.image, s1.audio, s2.audio, ...spec.bumpers.pre, ...spec.bumpers.post]) assert.ok(fs.existsSync(path.join(root, p)), p);
  const saved = json(root, `${dir}/script.json`);
  assert.deepEqual([saved.engine, saved.name, saved.voice, saved.module, saved.fx, saved.steps[1].narration, saved.steps[1].caption, saved.steps[2].narration],
    ['motion', 'How-to-add-a-branch', VOICE, 'Branches', undefined, LINES[1], LINES[1], '']);
  const receipts = spendOf(root).entries;   // the journal is kept: costs.json claims its receipts by operation id
  assert.deepEqual(receipts.map((e) => [e.sceneId, e.status, e.characters, e.buildId]), [['s01', 'committed', LINES[0].length, ID], ['s02', 'committed', LINES[1].length, ID]]);
  assert.deepEqual(json(root, `${dir}/costs.json`), { version: 1, provider: 'elevenlabs', characters: SPENT, entries: receipts.map(strip) });
  assert.deepEqual(json(root, `${dir}/costs.json`).entries.map((e) => [e.sceneId, e.voice, e.model, e.characters, e.cached, typeof e.operationId]),
    [['s01', VOICE, MODEL, LINES[0].length, false, 'string'], ['s02', VOICE, MODEL, LINES[1].length, false, 'string']]);
  assert.equal(unclaimedSpend(root, 'rec-1').length, 0);
  assert.deepEqual([r.id, r.costs.characters, r.notices], [ID, SPENT, []]);
  assert.deepEqual([calls[0].steps.map((s) => [s.id, s.narration]), path.basename(calls[0].dir), calls[0].recordingDir], [[['s01', LINES[0]], ['s02', LINES[1]], ['s03', '']], `.${ID}.building`, path.join(root, 'out/_recordings/rec-1')]);
  assert.deepEqual([calls[0].spendFile, calls[0].recordingId, calls[0].buildId], [path.join(root, 'out/_motion/_spend/rec-1.json'), 'rec-1', ID]);
  assert.deepEqual(seen, [{ phase: 'Checking the recording' }, { phase: 'Writing narration' }, { spent: 0, unresolvedCharges: 0 }, { phase: 'Fitting screenshots' }, { characters: 57, creditsLeft: 5000 },
    { spent: 57, unresolvedCharges: 0 }, { lines: { done: 1, total: 2 } }, { phase: 'Putting the video together' }, { spent: 57, unresolvedCharges: 0 }]);
  assert.equal(spec.reviewRevision, undefined);
});

test('a Spanish draft speaks Spanish, keeps the English script, and is video only', async (t) => {
  const { root, script } = recording(t), calls = [];
  script.steps.forEach((s, i) => { s.narration = LINES[i]; s.caption = LINES[i]; });
  const claude = async () => JSON.stringify({ title: ES_TITLE, lines: { 'step_a.png': { narration: 'ES uno.' }, 'step_b.png': { narration: 'ES dos.' } } });
  const r = await make(root, script, calls, { claude, narrate: null }, { language: 'es', output: 'video+article', narrate: false });
  const spec = json(root, `out/_motion/_drafts/${ID}/spec.json`), saved = json(root, `out/_motion/_drafts/${ID}/script.json`);
  assert.deepEqual([spec.language, spec.output, spec.name, spec.scenes[0].title, spec.scenes[0].kicker, spec.scenes[1].narration, spec.scenes[2].audioText], ['es', 'video', 'How-to-add-a-branch__es', ES_TITLE, 'Sucursales', 'ES uno.', 'ES dos.']);
  assert.match(r.notices[0], /video only/);
  assert.deepEqual([saved.steps[0].narration, saved.translations.es.steps['step_a.png'].narration, saved.translations.es.voice, saved.voice, saved.name], [LINES[0], 'ES uno.', VOICE, undefined, 'How-to-add-a-branch']);
  assert.deepEqual([calls[0].language, calls[0].steps[0].narration], ['es', 'ES uno.']);
});

test('a missing screenshot stops the build before anything is made', async (t) => {
  const { root, rec, script } = recording(t), calls = [];
  fs.rmSync(path.join(rec, 'step_b.png'));
  await assert.rejects(make(root, script, calls), /^Error: No draft was made: .*step 2 has a missing or empty screenshot/);
  assert.deepEqual([calls.length, drafts(root)], [0, []]);
});

test('narration that cannot be written stops the build and says the recording is safe', async (t) => {
  const { root, script } = recording(t), calls = [];
  await assert.rejects(make(root, script, calls, { narrate: async () => { throw new Error("Claude isn't connected on this Mac."); } }), /narration could not be written.*Your recording is saved\./);
  assert.deepEqual([calls.length, drafts(root)], [0, []]);
});

test('a refusal from the voice step leaves no draft and no work folder', async (t) => {
  const { root, script } = recording(t), calls = [];
  const why = "ElevenLabs has 3 characters left and this video's narration needs 57. Nothing was voiced.";
  await assert.rejects(make(root, script, calls, { runPython: python(calls, { error: why }) }), (e) => e.refusal === true && e.message === `No draft was made: ${why}`);
  assert.deepEqual([drafts(root), fs.existsSync(path.join(root, 'out/_motion/_spend'))], [[], false]);
});

test('characters spent before a build stopped are carried into the next build of that recording', async (t) => {
  const { root, script } = recording(t), calls = [], carry = path.join(root, 'out/_motion/_spend/rec-1.json');
  await assert.rejects(make(root, script, calls, { runPython: python(calls, { error: 'ElevenLabs could not voice s02 in el:x: HTTP Error 401', paidFirst: true }) }),
    /14 ElevenLabs characters were used before it stopped\. Those lines are kept on this Mac, so building again does not pay for them twice\./);
  assert.deepEqual([drafts(root), JSON.parse(fs.readFileSync(carry, 'utf8')).entries.map((e) => [e.sceneId, e.characters])], [[], [['s01', 14]]]);
  assert.deepEqual(fs.readdirSync(path.join(root, 'out/_motion/_drafts')), []);   // all charges confirmed: the work folder is removed
  const seen = [];
  const r = await make(root, script, calls, { id: ID2, onProgress: (p) => seen.push(p) });
  assert.deepEqual([r.costs.characters, r.costs.entries.length, fs.existsSync(carry)], [14 + SPENT, 3, true]);   // the journal is kept
  assert.deepEqual(r.costs.entries[0], strip(JSON.parse(fs.readFileSync(carry, 'utf8')).entries[0]));            // the receipt is not rewritten
  assert.match(r.notices.join(' '), /14 ElevenLabs characters from an earlier build of this recording that did not finish/);
  assert.deepEqual(seen.filter((p) => 'spent' in p), [{ spent: 14, unresolvedCharges: 0 }, { spent: 14 + SPENT, unresolvedCharges: 0 }, { spent: 14 + SPENT, unresolvedCharges: 0 }]);   // carried + live subtotal
  assert.deepEqual(unclaimedSpend(root, 'rec-1'), []);
});

test('only lines that are missing or out of date are sent to be translated', async (t) => {
  const { script } = recording(t), asked = [];
  script.steps.forEach((s, i) => { s.narration = LINES[i]; s.caption = LINES[i]; });
  const reply = JSON.stringify({ title: ES_TITLE, lines: { 'step_a.png': { narration: 'ES uno.' }, 'step_b.png': { narration: 'ES dos.' } } });
  const tr = await translateMissing(script, 'es', async (p) => { asked.push(p); return reply; });
  assert.deepEqual([asked.length, tr.title, tr.steps['step_b.png'].narration], [1, ES_TITLE, 'ES dos.']);
  await translateMissing({ ...script, translations: { es: tr } }, 'es', async () => { throw new Error('nothing should be asked'); });
});

test('progress lines are read, spend adds up, and a stopped build\'s work folder is swept', (t) => {
  assert.deepEqual(parseBuildLine('[build] phase: Voicing narration'), { phase: 'Voicing narration' });
  assert.deepEqual(parseBuildLine('[build] spent 57 unresolved 1'), { spent: 57, unresolvedCharges: 1 });
  assert.deepEqual(parseBuildLine('[build] lines 3/9'), { lines: { done: 3, total: 9 } });
  assert.deepEqual(parseBuildLine('[build] slides 2/14'), { slides: { done: 2, total: 14 } });
  assert.deepEqual([parseBuildLine('[build] need 812 left 15000'), parseBuildLine('[build] need 0')], [{ characters: 812, creditsLeft: 15000 }, { characters: 0, creditsLeft: null }]);
  assert.equal(parseBuildLine('  ⚠ el TTS failed (timeout), retrying the same voice'), null);
  assert.equal(addSpend({ entries: [{ characters: 5 }] }, [{ operationId: 'a', characters: 7 }, { operationId: 'cache:x:s01', characters: 0, cached: true }]).characters, 12);
  assert.throws(() => addSpend(null, [{ operationId: 'b', characters: null }]), /charge is unknown/);
  assert.throws(() => addSpend(null, [{ characters: 3 }]), /no operation id/);
  const { root } = recording(t), dir = path.join(root, `out/_motion/_drafts/${ID}`);
  const orphan = path.join(root, 'out/_motion/_drafts/.dffffffffffff.building');
  fs.mkdirSync(path.join(orphan, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(orphan, 'build.json'), JSON.stringify({ recordingId: 'rec-1', buildId: 'dffffffffffff', ownerPid: 999999 }));
  fs.mkdirSync(dir, { recursive: true });
  recordSpend(dir, [{ operationId: 'line-1', by: 'line', characters: 9 }]);
  assert.equal(recordSpend(dir, [{ operationId: 'line-2', by: 'line', characters: 4 }]).characters, 13);
  assert.equal(recordSpend(dir, [{ operationId: 'line-2', by: 'line', characters: 4 }]).characters, 13);   // the same receipt twice counts once
  assert.deepEqual([sweepStaging(root, { alive: () => false }), drafts(root)], [1, [ID]]);
});

// ---------- main plan 10.1 item 1: the original captures travel with the project ----------

test('each captured step\'s original screenshot is copied into the draft and the script points at it', async (t) => {
  const { root, rec, script } = recording(t), calls = [];
  script.steps.push({ index: 3, action: 'click', route: '/branches', media: { pre: 'step_d.png' }, narration: '', caption: '', capture: false });
  const r = await make(root, script, calls);
  const dir = path.join(root, `out/_motion/_drafts/${ID}`), saved = json(root, `out/_motion/_drafts/${ID}/script.json`);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'assets/captures')).sort(), ['step_a.png', 'step_b.png', 'step_c.png']);
  for (const f of ['step_a.png', 'step_b.png', 'step_c.png']) assert.deepEqual(fs.readFileSync(path.join(dir, 'assets/captures', f)), fs.readFileSync(path.join(rec, f)));
  assert.deepEqual(saved.steps.map((s) => [s.motionSceneId, s.motionCapture, s.media.pre]),
    [['s01', 'assets/captures/step_a.png', 'step_a.png'], ['s02', 'assets/captures/step_b.png', 'step_b.png'], ['s03', 'assets/captures/step_c.png', 'step_c.png'], [undefined, undefined, 'step_d.png']]);
  assert.deepEqual(r.script.steps.map((s) => s.motionSceneId), ['s01', 's02', 's03', undefined]);
  assert.deepEqual(r.spec.scenes.filter((s) => s.type === 'step').map((s) => s.stepId), ['step_a.png', 'step_b.png', 'step_c.png']);
});

test('a screenshot that is not a PNG, or is a link, is refused with nothing published or voiced', async (t) => {
  for (const spoil of [(rec) => fs.writeFileSync(path.join(rec, 'step_b.png'), 'GIF89a not a png'),
    (rec, root) => { const real = path.join(root, 'elsewhere.png'); fs.renameSync(path.join(rec, 'step_b.png'), real); fs.symlinkSync(real, path.join(rec, 'step_b.png')); }]) {
    const { root, rec, script } = recording(t), calls = [];
    spoil(rec, root);
    await assert.rejects(make(root, script, calls), (e) => e.refusal === true && e.message === 'No draft was made: the original screenshot for s02 could not be copied safely.');
    assert.deepEqual([calls.length, drafts(root)], [0, []]);
  }
});

// ---------- Task 6.2: idempotent costs and recover-before-delete ----------

test('confirmed operation ids are idempotent but conflicting receipts are refused', () => {
  const entry = { operationId: 'op-one', at: AT, by: 'build', sceneId: 's01', voice: VOICE,
    model: 'eleven_multilingual_v2', characters: 7, cached: false };
  const once = addSpend(null, [entry]);
  assert.deepEqual(addSpend(once, [{ ...entry }]), once);
  assert.throws(() => addSpend(once, [{ ...entry, characters: 8 }]), /receipts conflict/);
  assert.throws(() => addSpend({ entries: [entry, { ...entry, characters: 9 }] }, []), /receipts conflict/);
});

test('promoted costs claim a receipt even if the process never cleaned up its journal', (t) => {
  const { root } = recording(t);
  const file = path.join(root, 'out/_motion/_spend/rec-1.json');
  const entry = { operationId: 'op-one', at: AT, by: 'build', sceneId: 's01', voice: VOICE,
    model: 'eleven_multilingual_v2', characters: 7, cached: false };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, recordingId: 'rec-1', entries: [
    { ...entry, status: 'committed', expectedCharacters: 7, buildId: ID }] }));
  assert.deepEqual(unclaimedSpend(root, 'rec-1'), [entry]);
  const dir = path.join(root, 'out/_motion/_drafts', ID);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'spec.json'), JSON.stringify({ version: 2, name: 'Demo' }));
  fs.writeFileSync(path.join(dir, 'costs.json'), JSON.stringify(addSpend(null, [entry])));
  assert.deepEqual(unclaimedSpend(root, 'rec-1'), []);
  assert.ok(fs.existsSync(file)); // retention is deliberate, not a failed cleanup
});

test('an uncertain attempt is not converted to zero charge or silently retried', (t) => {
  const { root } = recording(t), file = path.join(root, 'out/_motion/_spend/rec-1.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, recordingId: 'rec-1', entries: [
    { operationId: 'op-unknown', status: 'uncertain', characters: null }] }));
  assert.throws(() => unclaimedSpend(root, 'rec-1'), /earlier narration charge is unresolved/);
});

test('a corrupt, pending or foreign journal refuses before narration is written', async (t) => {
  for (const doc of ['{not json', JSON.stringify({ version: 1, recordingId: 'rec-1', entries: [{ operationId: 'p', status: 'pending', characters: null }] }),
    JSON.stringify({ version: 1, recordingId: 'rec-2', entries: [] })]) {
    const { root, script } = recording(t), calls = [];
    const file = path.join(root, 'out/_motion/_spend/rec-1.json');
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, doc);
    let asked = 0;
    await assert.rejects(make(root, script, calls, { narrate: async () => { asked++; return LINES; } }), (e) => e.refusal && /spend journal|unresolved/.test(e.message));
    assert.deepEqual([asked, calls.length, drafts(root), fs.readFileSync(file, 'utf8')], [0, 0, [], doc]);
  }
});

test('an unresolved charge in this build keeps the hidden work folder and the journal, and blocks the next build', async (t) => {
  const { root, script } = recording(t), calls = [], seen = [];
  await assert.rejects(make(root, script, calls, { runPython: python(calls, { error: 'ElevenLabs could not voice s01', uncertainFirst: true }), onProgress: (p) => seen.push(p) }),
    (e) => e.refusal && e.message === 'No draft was made: a narration charge is unresolved. Your recording is saved.');
  assert.deepEqual(drafts(root), [`.${ID}.building`]);                       // hidden, never a published draft
  assert.deepEqual(spendOf(root).entries.map((e) => [e.status, e.characters]), [['uncertain', null]]);
  assert.deepEqual(seen.filter((p) => 'unresolvedCharges' in p).at(-1), { spent: 0, unresolvedCharges: 1 });
  let asked = 0;
  await assert.rejects(make(root, script, calls, { id: ID2, narrate: async () => { asked++; return LINES; } }), /earlier build of this recording|unresolved/);
  assert.deepEqual([asked, calls.length, drafts(root)], [0, 1, [`.${ID}.building`]]);
});

test('recovery removes a dead, fully accounted work folder and holds every other one', (t) => {
  const { root } = recording(t), base = path.join(root, 'out/_motion/_drafts');
  const make1 = (id, meta, worker) => {
    const d = path.join(base, `.${id}.building`); fs.mkdirSync(d, { recursive: true });
    if (meta) fs.writeFileSync(path.join(d, 'build.json'), typeof meta === 'string' ? meta : JSON.stringify(meta));
    if (worker) fs.writeFileSync(path.join(d, 'worker.json'), JSON.stringify(worker));
  };
  make1('d000000000001', { recordingId: 'rec-1', ownerPid: 11 });            // dead owner, nothing unresolved: removed
  make1('d000000000002', { recordingId: 'rec-1', ownerPid: 22 });            // live owner: held
  make1('d000000000003', { recordingId: 'rec-1', ownerPid: 11 }, { pid: 33 }); // live worker group: held
  make1('d000000000004', null);                                             // no metadata: held, not guessed safe
  make1('d000000000005', '{broken');                                        // corrupt metadata: held
  make1('d000000000006', { recordingId: 'rec-9', ownerPid: 11 });            // dead, but its journal has an unresolved charge: held
  const j = path.join(root, 'out/_motion/_spend/rec-9.json'); fs.mkdirSync(path.dirname(j), { recursive: true });
  fs.writeFileSync(j, JSON.stringify({ version: 1, recordingId: 'rec-9', entries: [{ operationId: 'u', status: 'uncertain', characters: null }] }));
  const r = recoverStaging(root, { alive: (pid) => pid === 22 || pid === 33 });
  assert.deepEqual([r.removed, r.held.sort()], [['.d000000000001.building'], ['.d000000000002.building', '.d000000000003.building', '.d000000000004.building', '.d000000000005.building', '.d000000000006.building']]);
  assert.ok(fs.existsSync(j));
});

test('a live build of the same recording refuses a second one before anything is asked', async (t) => {
  const { root, script } = recording(t), calls = [];
  const d = path.join(root, 'out/_motion/_drafts/.d000000000002.building'); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'build.json'), JSON.stringify({ recordingId: 'rec-1', ownerPid: 22 }));
  await assert.rejects(make(root, script, calls, { alive: (pid) => pid === 22 }), /earlier build of this recording is still running/);
  assert.equal(calls.length, 0);
});

test('a take whose charge does not match its journal receipt is not promoted', async (t) => {
  const tampers = [
    (out) => ({ ...out, slides: out.slides.map((s, i) => (i === 0 ? { ...s, characters: s.characters - 1 } : s)) }),           // receipt says more
    (out) => ({ ...out, slides: out.slides.map((s, i) => (i === 0 ? { ...s, operationId: null } : s)) }),                       // paid take, no receipt
    (out) => ({ ...out, slides: out.slides.map((s, i) => (i === 0 ? { ...s, operationId: out.slides[1].operationId } : s)) }),   // another scene's receipt
  ];
  for (const tamper of tampers) {
    const { root, script } = recording(t), calls = [];
    await assert.rejects(make(root, script, calls, { runPython: python(calls, { tamper }) }), (e) => e.refusal && /charge|receipt/.test(e.message));
    assert.deepEqual(drafts(root), []);   // the journal's charges are all confirmed, so nothing hidden is kept either
    assert.equal(spendOf(root).entries.length, 2);
  }
});

test('a take copied from the TTS cache costs nothing and gets a deterministic id', (t) => {
  const built = { voice: VOICE, model: MODEL, slides: [{ id: 's01', audio: 'assets/takes/s01.mp3', characters: 0, cached: true, operationId: null }, { id: 's02', audio: null }] };
  assert.deepEqual(spendEntries(built, AT, 'build', ID), [{ operationId: `cache:${ID}:s01`, at: AT, by: 'build', sceneId: 's01', voice: VOICE, model: MODEL, characters: 0, cached: true }]);
});

// ---------- Task 6.3: validation and boundaries ----------

test('a malformed request is refused as it is, never repaired', (t) => {
  const { script } = recording(t);
  const ok = { script, voice: VOICE, operationId: crypto.randomUUID() };
  assert.equal(validateBuildRequest(ok), ok);
  const bad = [
    [{ operationId: 'nope' }, /request id is invalid/],
    [{ script: { ...script, recording: { id: 'rec/../1' } } }, /recording id is invalid/],
    [{ language: 'fr' }, /English or Spanish/],
    [{ output: 'article' }, /video output/],
    [{ narrate: 'yes' }, /narration option/],
    [{ voice: 'vs:4bfebca6' }, /pick an ElevenLabs voice/],
    [{ voice: 'mac:Samantha' }, /pick an ElevenLabs voice/],
    [{ module: 7 }, /module is invalid/],
    [{ script: { ...script, steps: script.steps.map((s) => ({ ...s, capture: false })) } }, /no captured slides/],
    [{ script: { ...script, steps: [{ ...script.steps[0], media: { pre: '' } }] } }, /screenshot reference is invalid/],
    [{ script: { ...script, steps: [{ ...script.steps[0], media: { pre: '../x.png' } }] } }, /screenshot reference is invalid/],
    [{ script: { ...script, steps: [script.steps[0], { ...script.steps[1], media: { pre: 'step_a.png' } }] } }, /repeats a capture key/],
    [{ script: { ...script, steps: [] } }, /no steps/],
  ];
  for (const [over, why] of bad) assert.throws(() => validateBuildRequest({ ...ok, ...over }), (e) => e.refusal && why.test(e.message), JSON.stringify(over));
});

test('a build without a chosen ElevenLabs voice or with a used draft id is refused before anything is asked', async (t) => {
  const { root, script } = recording(t), calls = [];
  let asked = 0;
  const narrate = async () => { asked++; return LINES; };
  await assert.rejects(make(root, script, calls, { narrate }, { voice: undefined }), /pick an ElevenLabs voice/);
  fs.mkdirSync(path.join(root, 'out/_motion/_drafts', ID), { recursive: true });
  await assert.rejects(make(root, script, calls, { narrate }), /draft id cannot be used/);
  await assert.rejects(make(root, script, calls, { narrate, id: 'D0123456789AB' }), /draft id cannot be used/);
  assert.deepEqual([asked, calls.length], [0, 0]);
});

test('what the Python builder returns is checked before it becomes a spec', async (t) => {
  const tampers = [
    [(out) => ({ ...out, voice: 'el:aaaaaaaaaaaaaaaaaaaa' }), /voice does not match/],
    [(out) => ({ ...out, slides: [out.slides[1], out.slides[0], out.slides[2]] }), /slide ids do not match/],
    [(out) => ({ ...out, slides: out.slides.slice(1) }), /built slides do not match/],
    [(out) => ({ ...out, cards: { ...out.cards, support: 'assets/cards/missing.mp4' } }), /missing or outside/],
    [(out) => ({ ...out, slides: out.slides.map((s, i) => (i ? s : { ...s, image: 'assets/../../escape.png' })) }), /asset path is invalid/],
    [(out) => ({ ...out, slides: out.slides.map((s, i) => (i ? s : { ...s, image: '/etc/hosts' })) }), /asset path is invalid/],
    [(out, req) => { fs.rmSync(path.join(req.dir, 'assets/slides/s01.png')); fs.symlinkSync(path.join(req.recordingDir, 'step_a.png'), path.join(req.dir, 'assets/slides/s01.png')); return out; }, /missing or outside/],
    [(out) => ({ ...out, slides: out.slides.map((s, i) => (i ? s : { ...s, viewport: null })) }), /no image dimensions/],
    [(out) => ({ ...out, slides: out.slides.map((s, i) => (i ? s : { ...s, dur: 0 })) }), /invalid timing/],
  ];
  for (const [tamper, why] of tampers) {
    const { root, script } = recording(t), calls = [];
    await assert.rejects(make(root, script, calls, { runPython: python(calls, { tamper }) }), (e) => e.refusal && why.test(e.message), String(why));
    assert.deepEqual(drafts(root), []);
  }
  assert.throws(() => validateBuiltAssets(os.tmpdir(), [], { voice: VOICE, model: MODEL, slides: [], cards: {} }, VOICE), /asset path is invalid/);
});

test('cancelling stops before the child, passes the signal to the writer, and never publishes a half-made draft', async (t) => {
  { // before the child: nothing is spawned
    const { root, script } = recording(t), calls = [], ac = new AbortController();
    await assert.rejects(make(root, script, calls, { signal: ac.signal, narrate: async (s, { signal }) => { assert.equal(signal, ac.signal); ac.abort(); return LINES; } }), (e) => e.cancelled === true);
    assert.deepEqual([calls.length, drafts(root)], [0, []]);
  }
  { // a writer that rejects because of the cancel is reported as a cancel
    const { root, script } = recording(t), calls = [], ac = new AbortController();
    await assert.rejects(make(root, script, calls, { signal: ac.signal, narrate: async () => { ac.abort(); throw new Error('cancelled'); } }), (e) => e.cancelled === true);
  }
  { // after the child succeeded, before the rename: no final folder; confirmed charges stay in the journal
    const { root, script } = recording(t), calls = [], ac = new AbortController();
    await assert.rejects(make(root, script, calls, { signal: ac.signal, onProgress: (p) => { if (p.phase === 'Putting the video together') ac.abort(); } }), (e) => e.cancelled === true);
    assert.deepEqual([drafts(root), spendOf(root).entries.map((e) => e.status)], [[], ['committed', 'committed']]);
    assert.equal(unclaimedSpend(root, 'rec-1').length, 2);   // carried to the next build, not lost
  }
});

// ---------- the real child runner, against a stand-in interpreter (no Python, no TTS) ----------

function fakeInterpreter(t, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-build-py-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.venv/bin'), { recursive: true });
  fs.writeFileSync(path.join(root, '.venv/bin/python'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return root;
}

test('the child runner reads split progress, forbids other voices and never trusts a nonzero exit', async (t) => {
  const ok = fakeInterpreter(t, [
    'cat > "$PWD/request.json"',
    'printf "%s %s" "$NARRATION_STRICT" "$NARRATION_VOICE" > "$PWD/env.txt"',
    'printf "[build] pha" >&2; sleep 0.05; printf "se: Voicing narration\\n[build] lines 1/2\\n[build] spent 5 unre" >&2; sleep 0.05; printf "solved 0" >&2',
    'echo \'{"ok": true, "slides": []}\''].join('\n'));
  const lines = [];
  const r = await pythonBuild(ok)({ voice: VOICE, steps: [] }, { onLine: (l) => lines.push(l) });
  assert.deepEqual([r.ok, lines], [true, ['[build] phase: Voicing narration', '[build] lines 1/2', '[build] spent 5 unresolved 0']]);
  assert.equal(fs.readFileSync(path.join(ok, 'env.txt'), 'utf8'), `1 ${VOICE}`);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ok, 'request.json'), 'utf8')), { voice: VOICE, steps: [] });
  const lies = fakeInterpreter(t, 'cat > /dev/null\necho \'{"ok": true}\'\nexit 3');
  assert.deepEqual(await pythonBuild(lies)({ voice: VOICE }), { ok: false, error: 'the builder exited 3' });
  const silent = fakeInterpreter(t, 'cat > /dev/null\necho "Traceback: boom" >&2\nexit 1');
  assert.deepEqual(await pythonBuild(silent)({ voice: VOICE }), { ok: false, error: 'Traceback: boom' });
  const slow = fakeInterpreter(t, 'cat > /dev/null\nsleep 30\necho \'{"ok": true}\'');
  const ac = new AbortController(); setTimeout(() => ac.abort(), 100);
  const started = Date.now();
  assert.equal((await pythonBuild(slow)({ voice: VOICE }, { signal: ac.signal })).cancelled, true);
  assert.ok(Date.now() - started < 10000);
});
