// M5 chat controller end to end with fakes only: strict Claude (fake runner), the recorder (fake, writes PNGs into a
// temporary repo), M2's real buildDraft with a fake Python builder, M3's real review service. No model, browser,
// ElevenLabs, Drive, MCP or network call is made; every file lives under os.tmpdir().
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createMotionStudio } from '../tools/motion-studio.mjs';
import { createMotionReview } from '../tools/motion-review.mjs';
import { createMotionChat, INTERRUPTED, SLIDE_CONFLICT, SLIDE_NO_RECAPTURE, SLIDE_NOT_DRAWN } from '../tools/motion-chat.mjs';
import { DRAW_UNAVAILABLE } from '../tools/motion-chat-policy.mjs';

const VOICE = 'el:vTckqxNLVCsRq5sZsOrw';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const OPUS = { model: 'claude-opus-5-5', turns: 6 };
const rid = () => crypto.randomUUID();
const settle = (ms = 10) => new Promise((r) => setTimeout(r, ms));

function plan(over = {}) {
  return {
    title: 'Assign a risk score', module: 'Marketing', start_route: '/marketing',
    start_route_evidence: { verified: true, file: 'apps/hadrius-app/pages/marketing/index.tsx', startLine: 1, endLine: 2, quote: 'export { default } from "src/pages/coreloop/marketing"' },
    summary: 'Assign a risk score to a marketing item.', prerequisites: [],
    steps: [
      { id: 'p01', instruction: 'Open the marketing list.', label: '', action: 'navigate', route: '/marketing', narration: 'Start on the marketing list.', caption: 'Marketing list',
        evidence: { verified: true, file: 'apps/hadrius-app/src/pages/coreloop/marketing/List.tsx', startLine: 10, endLine: 12, quote: '<PageTitle>Marketing</PageTitle>' } },
      { id: 'p02', instruction: 'Click Assign risk.', label: 'Assign risk', action: 'click', route: '', narration: 'Click Assign risk to score the item.', caption: 'Assign risk',
        evidence: { verified: true, file: 'apps/hadrius-app/src/pages/coreloop/marketing/Item.tsx', startLine: 40, endLine: 41, quote: '<Button>Assign risk</Button>' } },
    ],
    completion: 'A toast says Risk score saved.', ...over,
  };
}
const planReply = (p = plan()) => JSON.stringify({ kind: 'plan', plan: p });

async function harness(t, over = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-chat-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const flag = { on: over.enabled ?? true };
  // ---- fake Claude (strict runner) ----
  const asks = [];
  const replies = [];
  const ask = async (prompt, opts) => {
    asks.push({ prompt, opts });
    const r = replies.shift();
    if (!r) throw new Error('no fake reply queued');
    if (r.gate) await r.gate;
    if (opts.signal?.aborted) throw new Error('cancelled');
    for (const it of r.progress || []) opts.onProgress?.(it);   // the runner's live activity items (stream-json)
    if (r.error) throw r.error;
    opts.onMeta?.(r.meta || OPUS);
    return r.text;
  };
  // ---- fake recorder: real-shaped { script } with PNGs on disk ----
  const records = [];
  const rec = { mode: 'ok', gate: null, models: ['claude-opus-5-5'] };
  const record = async (item, opts) => {
    records.push({ item, opts });
    for (const m of rec.models) opts.modelOptions?.onMeta?.({ model: m, turns: 1 });
    if (rec.gate) await Promise.race([rec.gate, new Promise((r) => opts.signal.addEventListener('abort', r, { once: true }))]);
    if (opts.signal.aborted) throw new Error('cancelled');
    const id = crypto.randomUUID(), dir = path.join(root, 'out', '_recordings', id);
    fs.mkdirSync(dir, { recursive: true });
    const steps = [];
    const shot = (fields) => {
      const captureId = crypto.randomBytes(6).toString('hex'), file = `step_${captureId}.png`;
      fs.writeFileSync(path.join(dir, file), Buffer.concat([PNG, Buffer.from(file)]));
      const s = { index: steps.length, ...fields, url: `https://app.hadrius.com${fields.route || '/marketing'}?company_id=1150`, route: fields.route || '/marketing', title: '', ts: 1, capture: true, captureId, media: { pre: file } };
      steps.push(s);
      opts.onCapture?.({ captureId, file, action: s.action, index: s.index, planStepId: s.planStepId ?? null });
    };
    shot({ action: 'navigate', planStepId: 'p01' });
    if (rec.mode === 'blocked' || rec.mode === 'login') {
      const reason = rec.mode === 'login' ? 'the Hadrius session expired during the take' : 'the Assign risk dialog never opened';
      opts.onBlocked?.({ kind: rec.mode === 'login' ? 'login_required' : 'blocked_screen', attempted: true, planStepId: 'p02', reason, safetyHold: rec.mode === 'login', neighbors: [steps[0].captureId], lastSafeRoute: '/marketing',
        partial: { recordingId: id, startUrl: 'https://app.hadrius.com/marketing?company_id=1150', steps: rec.noPartialSteps ? [] : structuredClone(steps) } });
      throw new Error(reason);
    }
    if (rec.mode === 'tenant') throw new Error('tenant fence: the browser requested company 7 (GET /x) while recording in company 1150; the run was stopped');
    shot({ action: 'click', target: { name: 'Item' } });                       // a helper action: silent
    // 'already': the recorder found the control already in the asked state and captured it without clicking.
    shot({ action: rec.mode === 'already' ? 'view' : 'click', target: { name: 'Assign risk' }, planStepId: rec.mode === 'unmapped' ? undefined : 'p02', ...(rec.mode === 'already' ? { alreadySet: true } : {}) });
    shot({ action: 'view', endFrame: true });
    return { script: { name: item.title, title: item.title, recording: { id, recordedAt: 'x' }, environment: { startUrl: 'https://app.hadrius.com/marketing?company_id=1150' }, steps } };
  };
  // ---- fake M2 Python builder ----
  const py = { requests: [], gate: null };
  const runPython = async (request, { onLine = () => {}, signal } = {}) => {
    py.requests.push(request);
    onLine('[build] phase: Voicing narration');
    if (py.gate) await Promise.race([py.gate, new Promise((r) => signal?.addEventListener('abort', r, { once: true }))]);
    if (signal?.aborted) return { ok: false, cancelled: true, error: 'The build was cancelled.' };
    const doc = fs.existsSync(request.spendFile) ? JSON.parse(fs.readFileSync(request.spendFile, 'utf8')) : { version: 1, recordingId: request.recordingId, entries: [] };
    const slides = request.steps.map((st) => {
      const image = `assets/slides/${st.id}.png`;
      fs.mkdirSync(path.join(request.dir, 'assets', 'slides'), { recursive: true });
      fs.writeFileSync(path.join(request.dir, image), PNG);
      const line = (st.narration || '').trim();
      const s = { id: st.id, image, target: { x: 10, y: 10, width: 40, height: 20 }, viewport: { width: 1600, height: 900 }, narration: line, caption: st.caption || line, route: st.route || '', action: st.action, audio: null, audioDur: 0, dur: 3, characters: 0, cached: false };
      if (line) {
        s.audio = `assets/takes/${st.id}-el-${'a'.repeat(16)}.mp3`;
        fs.mkdirSync(path.join(request.dir, 'assets', 'takes'), { recursive: true });
        fs.writeFileSync(path.join(request.dir, s.audio), 'mp3');
        s.audioDur = 2; s.characters = line.length; s.operationId = crypto.randomUUID().replace(/-/g, '');
        doc.entries.push({ operationId: s.operationId, status: 'committed', expectedCharacters: line.length, characters: line.length, cached: false, at: 'x', by: 'build', sceneId: st.id, voice: request.voice, model: 'eleven_multilingual_v2', buildId: request.buildId });
      }
      return s;
    });
    for (const f of ['assets/cards/logo_card.mp4', 'assets/cards/support_card.mp4']) { fs.mkdirSync(path.dirname(path.join(request.dir, f)), { recursive: true }); fs.writeFileSync(path.join(request.dir, f), 'x'); }
    fs.mkdirSync(path.dirname(request.spendFile), { recursive: true }); fs.writeFileSync(request.spendFile, JSON.stringify(doc));
    return { ok: true, voice: request.voice, model: 'eleven_multilingual_v2', voiceFilter: '', moduleLabel: 'Marketing', slides, cards: { logo: 'assets/cards/logo_card.mp4', support: 'assets/cards/support_card.mp4' } };
  };
  const narrate = async () => { throw new Error('narration must not be rewritten for an approved chat video'); };
  const studio = createMotionStudio({ REPO_ROOT: root, enabled: () => flag.on, exec: async () => '', drafts: {
    hasElevenLabsKey: () => true, defaultVoice: () => VOICE, acceptVoice: async (v) => v, lookupVoice: async () => ({ name: 'Elena' }), credits: async () => ({ remaining: 5000 }),
    pickedModule: (m) => (m === 'Marketing' ? m : null), alive: () => false, resolveModule: async () => 'Marketing', fetchRecording: async () => 0, narrate, claude: async () => '{}', runPython } });
  const review = createMotionReview({ studio, REPO_ROOT: root, enabled: () => flag.on, imageSize: () => ({ width: 1920, height: 1080 }), voiceLine: async () => ({ ok: false, error: 'no voice in tests' }), duration: async () => 1, verifyRender: async () => ({ ok: true }) });
  const slots = { taken: 0 };
  const deps = {
    REPO_ROOT: root, studio, review, enabled: () => flag.on, ask, sourceReachable: async () => over.source ?? true, record,
    recorderSlot: async () => { slots.taken++; return { profileDir: path.join(root, 'profile'), release: () => { slots.taken--; } }; },
    voices: async () => [{ value: VOICE }], pickModule: (m) => (m === 'Marketing' ? 'Marketing' : null), imageSize: () => ({ width: 1920, height: 1080 }),
    bootId: over.bootId || 'boot-1', ...over.deps,
  };
  const chat = createMotionChat(deps);
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    if (chat.owns(u)) return chat.handle(req, res, u);
    if (await review.handle(req, res, u)) return undefined;
    return studio.handle(req, res, u);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body, raw) => {
    const r = await fetch(base + p, { method, headers: body !== undefined ? { 'Content-Type': 'application/json' } : {}, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) });
    return { status: r.status, body: await r.json() };
  };
  const until = async (id, pred, n = 300) => { for (let i = 0; i < n; i++) { const g = (await call('GET', `/motion/chat/${id}`)).body; if (pred(g)) return g; await settle(10); } throw new Error(`state never reached; last ${JSON.stringify((await call('GET', `/motion/chat/${id}`)).body.state)}`); };
  const stateIs = (...s) => (g) => s.includes(g.state);
  return { root, flag, asks, replies, records, rec, py, studio, review, chat, call, until, stateIs, slots, deps };
}

const SETTINGS = { language: 'en', voice: VOICE, output: 'video', module: 'Marketing' };
async function toApproval(h) {
  h.replies.push({ text: planReply() });
  const a = await h.call('POST', '/motion/chat', { message: 'Show how to assign a risk score.', requestId: rid() });
  assert.equal(a.status, 202);
  const g = await h.until(a.body.id, h.stateIs('awaiting_approval', 'failed'));
  assert.equal(g.state, 'awaiting_approval', JSON.stringify(g.error));
  return g;
}
async function toReady(h) {
  const g = await toApproval(h);
  const ap = await h.call('POST', `/motion/chat/${g.id}/approve`, { revision: g.revision, planVersion: g.planVersion, settings: SETTINGS, requestId: rid() });
  assert.equal(ap.status, 202, JSON.stringify(ap.body));
  const done = await h.until(g.id, h.stateIs('ready', 'failed', 'cancelled'));
  assert.equal(done.state, 'ready', JSON.stringify(done.error));
  return done;
}

test('flag off: every chat route answers enabled:false and nothing is written or asked', async (t) => {
  const h = await harness(t, { enabled: false });
  for (const [m, p, b] of [['POST', '/motion/chat', { message: 'x', requestId: rid() }], ['GET', '/motion/chat/c0123456789ab'], ['POST', '/motion/chat/c0123456789ab/approve', {}], ['POST', '/motion/chat/c0123456789ab/cancel', {}], ['POST', '/motion/Demo/slides/s01/chat', {}]]) {
    const r = await h.call(m, p, b);
    assert.deepEqual([r.status, r.body], [200, { ok: true, enabled: false }], p);
  }
  assert.equal(fs.existsSync(path.join(h.root, 'out', '_motion', '_chats')), false);
  assert.equal(h.asks.length, 0);
});

test('describe -> clarify -> answer -> grounded plan; nothing is captured before approval', async (t) => {
  const h = await harness(t);
  h.replies.push({ text: JSON.stringify({ kind: 'clarify', questions: ['Should this start as an admin?'] }) });
  const a = await h.call('POST', '/motion/chat', { message: 'Show how to assign a risk score.', requestId: rid() });
  assert.equal(a.status, 202);
  assert.deepEqual(Object.keys(a.body).sort(), ['id', 'ok', 'revision', 'state']);
  assert.match(a.body.id, /^c[0-9a-f]{12}$/);
  assert.equal(a.body.state, 'thinking');
  let g = await h.until(a.body.id, h.stateIs('clarifying'));
  assert.equal(g.messages.at(-1).kind, 'questions');
  assert.deepEqual(g.messages.at(-1).questions, ['Should this start as an admin?']);
  assert.equal(h.asks[0].opts.purpose, 'plan');
  assert.equal(h.asks[0].opts.tools, true);
  assert.match(h.asks[0].prompt, /GROUNDING CONTRACT/);
  h.replies.push({ text: planReply() });
  const c = await h.call('POST', '/motion/chat', { id: g.id, message: 'Yes, as an admin.', revision: g.revision, requestId: rid() });
  assert.equal(c.status, 202);
  g = await h.until(g.id, h.stateIs('awaiting_approval'));
  assert.match(h.asks[1].prompt, /Show how to assign a risk score\..*Yes, as an admin\./s, 'the follow-up carries the whole conversation');
  assert.equal(g.plan.steps.length, 2);
  assert.match(g.planVersion, /^[0-9a-f]{16}$/);
  assert.deepEqual(g.modelEvidence.map((e) => [e.purpose, e.actual, e.effort, e.ok]), [['plan', 'claude-opus-5-5', 'high', true], ['plan', 'claude-opus-5-5', 'high', true]]);
  assert.equal(h.records.length, 0, 'no capture before approval');
  assert.equal(fs.existsSync(path.join(h.root, 'out', '_motion', '_drafts')), false, 'no draft folder');
  const list = await h.call('GET', '/motion');
  assert.deepEqual(list.body.drafts, [], 'a conversation is not a draft');
  // GET is read-only and paged by seq.
  const before = fs.readFileSync(path.join(h.root, 'out', '_motion', '_chats', g.id, 'chat.json'), 'utf8');
  const paged = await h.call('GET', `/motion/chat/${g.id}?after=${g.lastSeq - 1}`);
  assert.equal(paged.body.events.length, 1);
  assert.equal(fs.readFileSync(path.join(h.root, 'out', '_motion', '_chats', g.id, 'chat.json'), 'utf8'), before);
  assert.equal(paged.body.requests, undefined, 'request fingerprints are not shown');
  const past = (await h.call('GET', '/motion/chat?kind=create')).body;
  assert.deepEqual(past.chats.map((c) => [c.id, c.title, c.state, c.messages]), [[g.id, 'Assign a risk score', 'awaiting_approval', g.messages.length]]);
  assert.equal(fs.readFileSync(path.join(h.root, 'out', '_motion', '_chats', g.id, 'chat.json'), 'utf8'), before, 'the list is read-only');
});

test('requestId: an exact retry answers once; the same id with another body is a conflict', async (t) => {
  const h = await harness(t);
  const gate = { open: null };
  h.replies.push({ text: planReply(), gate: new Promise((r) => { gate.open = r; }) });
  const id = rid();
  const a = await h.call('POST', '/motion/chat', { message: 'Make a video.', requestId: id });
  const b = await h.call('POST', '/motion/chat', { message: 'Make a video.', requestId: id });
  assert.equal(b.status, 202);
  assert.equal(b.body.id, a.body.id);
  assert.equal(b.body.replayed, true);
  const c = await h.call('POST', '/motion/chat', { message: 'Something else.', requestId: id });
  assert.equal(c.status, 409);
  assert.equal(c.body.code, 'request_mismatch');
  gate.open();
  await h.until(a.body.id, h.stateIs('awaiting_approval'));
  assert.equal(h.asks.length, 1, 'one model call');
});

test('strict model: an answer from any other model is refused and recorded, never used', async (t) => {
  for (const model of ['gpt-6.1-sol', 'gemini-4-hydrogen-medium', 'claude-sonnet-5']) {
    const h = await harness(t);
    h.replies.push({ text: planReply(), meta: { model, turns: 5 } });
    const a = await h.call('POST', '/motion/chat', { message: 'Make a video.', requestId: rid() });
    const g = await h.until(a.body.id, h.stateIs('failed'));
    assert.equal(g.plan, null);
    assert.equal(g.error.code, 'model_refused');
    assert.match(g.error.message, /did not come from claude-opus-5-5/);
    assert.equal(g.modelEvidence[0].actual, model);
    assert.equal(g.modelEvidence[0].ok, false);
  }
});

test('operational holds: no source access means no plan and no model call; a Claude outage is a plain hold', async (t) => {
  const h = await harness(t, { source: false });
  const a = await h.call('POST', '/motion/chat', { message: 'Make a video.', requestId: rid() });
  const g = await h.until(a.body.id, h.stateIs('failed'));
  assert.equal(g.error.code, 'source_unavailable');
  assert.equal(h.asks.length, 0);
  const h2 = await harness(t);
  h2.replies.push({ error: new Error('Not logged in · Please run /login') });
  const b = await h2.call('POST', '/motion/chat', { message: 'Make a video.', requestId: rid() });
  const g2 = await h2.until(b.body.id, h2.stateIs('failed'));
  assert.match(g2.error.message, /^Nothing was planned: Claude is not signed in on this Mac/);
});

test('an ungrounded plan or one naming a page outside the app never reaches approval', async (t) => {
  for (const [p, code] of [[plan({ start_route: 'https://evil.example/x' }), 'invalid_route'], [plan({ steps: [{ ...plan().steps[1], evidence: { ...plan().steps[1].evidence, quote: 'nothing' } }] }), 'ungrounded']]) {
    const h = await harness(t);
    h.replies.push({ text: planReply(p) });
    const a = await h.call('POST', '/motion/chat', { message: 'Make a video.', requestId: rid() });
    const g = await h.until(a.body.id, h.stateIs('failed'));
    assert.equal(g.error.code, code);
    assert.equal(g.plan, null);
  }
  const h = await harness(t);
  h.replies.push({ text: planReply(), meta: { model: 'claude-opus-5-5', turns: 1 } });
  const a = await h.call('POST', '/motion/chat', { message: 'Make a video.', requestId: rid() });
  assert.equal((await h.until(a.body.id, h.stateIs('failed'))).error.code, 'ungrounded', 'one turn: the source was never read');
});

test('a grounded plan with a shape problem gets ONE tool-free repair turn; evidence must come back unchanged', async (t) => {
  const bad = () => { const p = plan(); p.steps[0].caption = 'x '.repeat(150); return p; };   // caption too long (strict field)
  // repaired: same evidence, fixed caption -> awaiting approval, both answers recorded
  {
    const h = await harness(t);
    const fixed = plan();
    h.replies.push({ text: planReply(bad()) }, { text: planReply(fixed) });
    const a = await h.call('POST', '/motion/chat', { message: 'Make a video.', requestId: rid() });
    const g = await h.until(a.body.id, h.stateIs('awaiting_approval'));
    assert.equal(h.asks.length, 2);
    assert.deepEqual([h.asks[1].opts.purpose, h.asks[1].opts.tools], ['plan-repair', false]);
    assert.match(h.asks[1].prompt, /caption is too long/);
    assert.equal(g.plan.steps[0].caption, fixed.steps[0].caption);
    assert.deepEqual(g.modelEvidence.map((e) => e.purpose), ['plan', 'plan-repair']);
  }
  // a repair that changes any evidence is not used
  {
    const h = await harness(t);
    const forged = plan(); forged.steps[1].evidence = { ...forged.steps[1].evidence, startLine: forged.steps[1].evidence.startLine + 1, endLine: forged.steps[1].evidence.endLine + 1 };
    h.replies.push({ text: planReply(bad()) }, { text: planReply(forged) });
    const a = await h.call('POST', '/motion/chat', { message: 'Make a video.', requestId: rid() });
    const g = await h.until(a.body.id, h.stateIs('failed'));
    assert.equal(g.error.code, 'invalid_plan'); assert.equal(g.plan, null);
  }
  // a repair from another model is not used; a still-broken repair fails with the original reason
  for (const r of [{ text: planReply(plan()), meta: { model: 'claude-sonnet-x', turns: 1 } }, { text: planReply(bad()) }]) {
    const h = await harness(t);
    h.replies.push({ text: planReply(bad()) }, r);
    const a = await h.call('POST', '/motion/chat', { message: 'Make a video.', requestId: rid() });
    const g = await h.until(a.body.id, h.stateIs('failed'));
    assert.match(g.error.message, /caption is too long/); assert.equal(h.asks.length, 2);
  }
  // ungrounded or off-app plans are never repaired (no second ask)
  {
    const h = await harness(t);
    h.replies.push({ text: planReply(plan({ start_route: 'https://evil.example/x' })) });
    const a = await h.call('POST', '/motion/chat', { message: 'Make a video.', requestId: rid() });
    await h.until(a.body.id, h.stateIs('failed'));
    assert.equal(h.asks.length, 1);
  }
  // markup in display text (a toast name) is cleaned, not a failure, and needs no repair
  {
    const h = await harness(t);
    h.replies.push({ text: planReply(plan({ completion: 'A <Toast> saying <b>Member added</b> appears.' })) });
    const a = await h.call('POST', '/motion/chat', { message: 'Make a video.', requestId: rid() });
    const g = await h.until(a.body.id, h.stateIs('awaiting_approval'));
    assert.equal(g.plan.completion, 'A Toast saying Member added appears.');
    assert.equal(h.asks.length, 1);
  }
});

test('a start route proven by a non-route file gets one grounded route repair; steps must come back unchanged', async (t) => {
  const srcRoute = () => { const p = plan(); p.start_route_evidence = { ...p.start_route_evidence, file: 'apps/hadrius-app/src/config/nav.ts' }; return p; };
  {
    const h = await harness(t);
    h.replies.push({ text: planReply(srcRoute()) }, { text: planReply(plan()), meta: { model: 'claude-opus-5-5', turns: 4 } });
    const a = await h.call('POST', '/motion/chat', { message: 'Make a video.', requestId: rid() });
    const g = await h.until(a.body.id, h.stateIs('awaiting_approval'));
    assert.deepEqual([h.asks[1].opts.purpose, h.asks[1].opts.tools], ['plan-route', true]);
    assert.match(h.asks[1].prompt, /pages\/\*\*/);
    assert.match(g.plan.start_route_evidence.file, /^apps\/hadrius-app\/pages\//);
    assert.deepEqual(g.modelEvidence.map((e) => e.purpose), ['plan', 'plan-route']);
  }
  {
    const h = await harness(t);
    const changed = plan(); changed.steps[0].narration = 'Something else entirely.';
    h.replies.push({ text: planReply(srcRoute()) }, { text: planReply(changed), meta: { model: 'claude-opus-5-5', turns: 4 } });
    const a = await h.call('POST', '/motion/chat', { message: 'Make a video.', requestId: rid() });
    const g = await h.until(a.body.id, h.stateIs('failed'));
    assert.equal(g.error.code, 'ungrounded'); assert.equal(g.plan, null);
  }
});

// The reported failure (chat c36e74a622873): a five-step plan whose step 5 evidence came back verified:false.
function campaignPlan() {
  const p = plan({ title: 'Send an attestation campaign' });
  const ev = (line, quote) => ({ verified: true, file: 'apps/hadrius-app/src/pages/coreloop/attestations/Campaigns.tsx', startLine: line, endLine: line + 1, quote });
  p.steps = [
    { id: 'p01', instruction: 'Open the attestation campaigns.', label: '', action: 'navigate', route: '/marketing', narration: 'Start on the campaigns list.', caption: 'Campaigns', evidence: ev(10, '<PageTitle>Campaigns</PageTitle>') },
    { id: 'p02', instruction: 'Click New campaign.', label: 'New campaign', action: 'click', route: '', narration: 'Click New campaign.', caption: 'New campaign', evidence: ev(20, '<Button>New campaign</Button>') },
    { id: 'p03', instruction: 'Type a campaign name.', label: 'Name', action: 'type', route: '', narration: 'Name the campaign.', caption: 'Name it', evidence: ev(30, '<Input label="Name" />') },
    { id: 'p04', instruction: 'Pick the recipients.', label: 'Recipients', action: 'select', route: '', narration: 'Choose who receives it.', caption: 'Recipients', evidence: ev(40, '<Select label="Recipients" />') },
    { id: 'p05', instruction: 'Click "Send campaign"', label: 'Send campaign', action: 'click', route: '', narration: 'Send the campaign.', caption: 'Send', evidence: { ...ev(50, '<Button>Send campaign</Button>'), verified: false } },
  ];
  return p;
}
const fixedStep5 = () => { const p = campaignPlan(); p.steps[4].evidence = { ...p.steps[4].evidence, verified: true, file: 'apps/hadrius-app/src/pages/coreloop/attestations/SendDialog.tsx', startLine: 77, endLine: 78 }; return p; };
const journal = (h, id) => JSON.parse(fs.readFileSync(path.join(h.root, 'out', '_motion', '_chats', id, 'chat.json'), 'utf8'));
const stepsData = (prompt) => JSON.parse(prompt.match(/\nSTEPS_DATA\n([\s\S]*?)\nEND_STEPS_DATA/)[1]);

test('an ungrounded step gets ONE grounded step repair (tools, strict model); fixed evidence -> plan ready', async (t) => {
  const h = await harness(t);
  h.replies.push({ text: planReply(campaignPlan()) }, { text: planReply(fixedStep5()), meta: { model: 'claude-opus-5-5', turns: 5 } });
  const a = await h.call('POST', '/motion/chat', { message: 'How to send an attestation campaign', requestId: rid() });
  const g = await h.until(a.body.id, h.stateIs('awaiting_approval', 'failed'));
  assert.equal(g.state, 'awaiting_approval', JSON.stringify(g.error));
  assert.equal(h.asks.length, 2);
  assert.deepEqual([h.asks[1].opts.purpose, h.asks[1].opts.tools], ['plan-step-repair', true]);
  const data = stepsData(h.asks[1].prompt);
  assert.deepEqual(data.map((s) => [s.step, s.id, s.instruction, s.label]), [[5, 'p05', 'Click "Send campaign"', 'Send campaign']]);
  assert.equal(data[0].evidence.verified, false);
  assert.equal(data[0].problem, 'Claude could not confirm "Send campaign" in the code');
  assert.equal(g.plan.steps[4].evidence.file, 'apps/hadrius-app/src/pages/coreloop/attestations/SendDialog.tsx');
  assert.deepEqual(g.plan.steps.slice(0, 4), validatedSteps(campaignPlan()).slice(0, 4), 'the other steps are untouched');
  assert.deepEqual(g.modelEvidence.map((e) => [e.purpose, e.ok]), [['plan', true], ['plan-step-repair', true]]);
  assert.equal(g.rejectedPlan, null);
});
test('an answer that is not the required JSON gets ONE tool-free format turn; still unreadable -> failed, the answer is kept', async (t) => {
  const h = await harness(t);
  const plan = fixedStep5();
  h.replies.push({ text: `Here is my plan for the video:\n${JSON.stringify({ kind: 'plan', plan }).slice(0, 400)}` }, { text: planReply(plan), meta: { model: 'claude-opus-5-5', turns: 1 } });
  let a = await h.call('POST', '/motion/chat', { message: 'How to send an attestation campaign', requestId: rid() });
  let g = await h.until(a.body.id, h.stateIs('awaiting_approval', 'failed'));
  assert.equal(g.state, 'awaiting_approval', JSON.stringify(g.error));
  assert.deepEqual([h.asks.length, h.asks[1].opts.purpose, h.asks[1].opts.tools], [2, 'plan-format', false]);
  assert.match(h.asks[1].prompt, /Here is my plan for the video/);
  assert.deepEqual(g.modelEvidence.map((e) => [e.purpose, e.ok]), [['plan', true], ['plan-format', true]]);
  // still prose after the format turn: fails once, no loop, and the answer is readable afterwards
  h.replies.push({ text: 'I could not finish the plan because the campaign send flow is behind a feature flag.' }, { text: 'Sorry, still prose.' });
  a = await h.call('POST', '/motion/chat', { message: 'How to send an attestation campaign', requestId: rid() });
  g = await h.until(a.body.id, h.stateIs('awaiting_approval', 'failed'));
  assert.equal(g.state, 'failed');
  assert.equal(g.error.code, 'invalid_reply');
  assert.match(g.error.message, /even after it was asked to send it again in the required format/);
  assert.equal(h.asks.length, 4);
  assert.match(journal(h, a.body.id).rejectedReply.text, /behind a feature flag/);
});

const validatedSteps = (p) => p.steps.map((s) => ({ id: s.id, instruction: s.instruction, label: s.label, action: s.action, route: s.route, narration: s.narration, caption: s.caption, evidence: { verified: true, file: s.evidence.file, startLine: s.evidence.startLine, endLine: s.evidence.endLine, quote: s.evidence.quote } }));

test('a step repair may rewrite or remove the named step, never touch another step, add steps or change the plan', async (t) => {
  // removing the named step is accepted
  {
    const h = await harness(t);
    const removed = campaignPlan(); removed.steps.splice(4, 1);
    h.replies.push({ text: planReply(campaignPlan()) }, { text: planReply(removed) });
    const a = await h.call('POST', '/motion/chat', { message: 'Make a video.', requestId: rid() });
    const g = await h.until(a.body.id, h.stateIs('awaiting_approval', 'failed'));
    assert.equal(g.state, 'awaiting_approval', JSON.stringify(g.error));
    assert.deepEqual(g.plan.steps.map((s) => s.id), ['p01', 'p02', 'p03', 'p04']);
    assert.equal(h.asks.length, 2);
  }
  // rewriting the named step to what the source shows (new label + verified quote) is accepted
  {
    const h = await harness(t);
    const rewritten = campaignPlan();
    Object.assign(rewritten.steps[4], { instruction: 'Click Send now.', label: 'Send now', narration: 'Click Send now.', caption: 'Send now', evidence: { verified: true, file: 'apps/hadrius-app/src/pages/coreloop/attestations/SendDialog.tsx', startLine: 90, endLine: 90, quote: '<Button>Send now</Button>' } });
    h.replies.push({ text: planReply(campaignPlan()) }, { text: planReply(rewritten) });
    const a = await h.call('POST', '/motion/chat', { message: 'Make a video.', requestId: rid() });
    const g = await h.until(a.body.id, h.stateIs('awaiting_approval', 'failed'));
    assert.equal(g.state, 'awaiting_approval', JSON.stringify(g.error));
    assert.equal(g.plan.steps[4].label, 'Send now');
  }
  // refused: another step changed, a step added, a step renumbered, the title changed, the named step's route changed
  const mutations = {
    'another step changed': (p) => { p.steps[1].narration = 'Something else.'; },
    'a new step': (p) => { p.steps.push({ ...structuredClone(p.steps[4]), id: 'p06' }); },
    'renumbered': (p) => { p.steps.splice(3, 1); p.steps[3].id = 'p04'; },
    'an unnamed step removed': (p) => { p.steps.splice(1, 1); },
    'the title': (p) => { p.title = 'Another title'; },
    'the start route evidence': (p) => { p.start_route_evidence = { ...p.start_route_evidence, startLine: 3, endLine: 3 }; },
    'the named step route': (p) => { p.steps[4].route = '/marketing'; },
  };
  for (const [what, mutate] of Object.entries(mutations)) {
    const h = await harness(t);
    const bad = fixedStep5(); mutate(bad);
    h.replies.push({ text: planReply(campaignPlan()) }, { text: planReply(bad) });
    const a = await h.call('POST', '/motion/chat', { message: 'Make a video.', requestId: rid() });
    const g = await h.until(a.body.id, h.stateIs('awaiting_approval', 'failed'));
    assert.equal(g.state, 'failed', what);
    assert.equal(g.error.code, 'ungrounded', what);
    assert.match(g.error.message, /^Nothing was planned: step 5 \('Click "Send campaign"'\) could not be confirmed in the app's code/, what);
    assert.equal(h.asks.length, 2, `${what}: one repair turn, no loop`);
    assert.equal(g.plan, null);
  }
});

test('a step repair that is still ungrounded fails naming the step; the rejected plan is kept on the chat', async (t) => {
  const h = await harness(t);
  h.replies.push({ text: planReply(campaignPlan()) }, { text: planReply(campaignPlan()) }, { text: planReply(fixedStep5()) });
  const a = await h.call('POST', '/motion/chat', { message: 'How to send an attestation campaign', requestId: rid() });
  const g = await h.until(a.body.id, h.stateIs('failed'));
  assert.equal(h.asks.length, 2, 'one step repair, never a second');
  assert.equal(g.error.code, 'ungrounded');
  assert.equal(g.error.message, 'Nothing was planned: step 5 (\'Click "Send campaign"\') could not be confirmed in the app\'s code (Claude could not confirm "Send campaign" in the code), even after Claude was asked to check it in the code again. Add detail about that step and send it again.');
  assert.deepEqual(g.error.steps, [{ n: 5, id: 'p05', instruction: 'Click "Send campaign"', problem: 'Claude could not confirm "Send campaign" in the code' }]);
  for (const r of [g.rejectedPlan, journal(h, g.id).rejectedPlan]) {
    assert.equal(r.code, 'ungrounded');
    assert.deepEqual(r.ungrounded.map((u) => u.id), ['p05']);
    assert.deepEqual(r.steps.map((s) => s.id), ['p01', 'p02', 'p03', 'p04', 'p05']);
    assert.deepEqual(Object.keys(r.steps[4]).sort(), ['action', 'evidence', 'id', 'instruction', 'label']);
    assert.equal(r.steps[4].evidence.verified, false);
    assert.equal(r.steps[4].instruction, 'Click "Send campaign"');
    assert.ok(JSON.stringify(r).length < 64 * 1024);
  }
  assert.deepEqual(g.modelEvidence.map((e) => [e.purpose, e.ok]), [['plan', true], ['plan-step-repair', true]]);
  // several ungrounded steps are named together, in one repair turn
  const h2 = await harness(t);
  const two = campaignPlan(); two.steps[1].evidence = { ...two.steps[1].evidence, quote: 'nothing here' };
  h2.replies.push({ text: planReply(two) }, { text: planReply(two) });
  const b = await h2.call('POST', '/motion/chat', { message: 'Make a video.', requestId: rid() });
  const g2 = await h2.until(b.body.id, h2.stateIs('failed'));
  assert.equal(h2.asks.length, 2);
  assert.deepEqual(stepsData(h2.asks[1].prompt).map((s) => s.id), ['p02', 'p05']);
  assert.match(g2.error.message, /^Nothing was planned: steps 2 \('Click New campaign\.': its label "New campaign" is not in its quoted source\) and 5 \('Click "Send campaign"': Claude could not confirm "Send campaign" in the code\) could not be confirmed in the app's code, even after Claude was asked to check them/);
  assert.deepEqual(g2.error.steps.map((s) => s.n), [2, 5]);
});

test('a step repair from another model is refused and recorded; nothing is used', async (t) => {
  const h = await harness(t);
  h.replies.push({ text: planReply(campaignPlan()) }, { text: planReply(fixedStep5()), meta: { model: 'claude-sonnet-5', turns: 5 } });
  const a = await h.call('POST', '/motion/chat', { message: 'Make a video.', requestId: rid() });
  const g = await h.until(a.body.id, h.stateIs('failed'));
  assert.equal(h.asks.length, 2);
  assert.equal(g.plan, null);
  assert.match(g.error.message, /step 5 \('Click "Send campaign"'\)/);
  assert.deepEqual(g.modelEvidence.map((e) => [e.purpose, e.actual, e.ok]), [['plan', 'claude-opus-5-5', true], ['plan-step-repair', 'claude-sonnet-5', false]]);
  assert.equal(g.rejectedPlan.steps[4].evidence.verified, false);
});

test('repairs combine: route then steps, shape then steps, at most one turn of each kind', async (t) => {
  const badRoute = (p) => { p.start_route_evidence = { ...p.start_route_evidence, file: 'apps/hadrius-app/src/config/nav.ts' }; return p; };
  // route repair (only the route changes) -> step repair -> ready
  {
    const h = await harness(t);
    h.replies.push({ text: planReply(badRoute(campaignPlan())) }, { text: planReply(campaignPlan()) }, { text: planReply(fixedStep5()) });
    const a = await h.call('POST', '/motion/chat', { message: 'Make a video.', requestId: rid() });
    const g = await h.until(a.body.id, h.stateIs('awaiting_approval', 'failed'));
    assert.equal(g.state, 'awaiting_approval', JSON.stringify(g.error));
    assert.deepEqual(h.asks.map((x) => [x.opts.purpose, x.opts.tools]), [['plan', true], ['plan-route', true], ['plan-step-repair', true]]);
    assert.deepEqual(g.modelEvidence.map((e) => e.purpose), ['plan', 'plan-route', 'plan-step-repair']);
  }
  // shape repair (evidence identical) -> step repair -> ready
  {
    const h = await harness(t);
    const shape = campaignPlan(); shape.steps[0].caption = 'x '.repeat(150);
    h.replies.push({ text: planReply(shape) }, { text: planReply(campaignPlan()) }, { text: planReply(fixedStep5()) });
    const a = await h.call('POST', '/motion/chat', { message: 'Make a video.', requestId: rid() });
    const g = await h.until(a.body.id, h.stateIs('awaiting_approval', 'failed'));
    assert.equal(g.state, 'awaiting_approval', JSON.stringify(g.error));
    assert.deepEqual(h.asks.map((x) => [x.opts.purpose, x.opts.tools]), [['plan', true], ['plan-repair', false], ['plan-step-repair', true]]);
  }
  // a step repair that breaks the route again is not repaired a second time
  {
    const h = await harness(t);
    h.replies.push({ text: planReply(badRoute(campaignPlan())) }, { text: planReply(campaignPlan()) }, { text: planReply(badRoute(fixedStep5())) }, { text: planReply(fixedStep5()) });
    const a = await h.call('POST', '/motion/chat', { message: 'Make a video.', requestId: rid() });
    const g = await h.until(a.body.id, h.stateIs('failed'));
    assert.equal(h.asks.length, 3, 'the step repair changed the route, so it was refused; no fourth turn');
    assert.equal(g.error.code, 'ungrounded');
  }
  // never read the source (one turn): no repair at all
  {
    const h = await harness(t);
    h.replies.push({ text: planReply(campaignPlan()), meta: { model: 'claude-opus-5-5', turns: 1 } });
    const a = await h.call('POST', '/motion/chat', { message: 'Make a video.', requestId: rid() });
    const g = await h.until(a.body.id, h.stateIs('failed'));
    assert.equal(h.asks.length, 1);
    assert.match(g.error.message, /without reading the source code/);
  }
});

test('approve -> Academy capture -> M2 build (narrate:false, approved lines) -> ready draft in the shared review', async (t) => {
  const h = await harness(t);
  const g = await toApproval(h);
  const stale = await h.call('POST', `/motion/chat/${g.id}/approve`, { revision: g.revision - 1, planVersion: g.planVersion, settings: SETTINGS, requestId: rid() });
  assert.equal(stale.status, 409);
  const wrongPlan = await h.call('POST', `/motion/chat/${g.id}/approve`, { revision: g.revision, planVersion: '0000000000000000', settings: SETTINGS, requestId: rid() });
  assert.equal(wrongPlan.status, 409);
  const es = await h.call('POST', `/motion/chat/${g.id}/approve`, { revision: g.revision, planVersion: g.planVersion, settings: { ...SETTINGS, language: 'es', output: 'video+article' }, requestId: rid() });
  assert.equal(es.status, 400);
  assert.match(es.body.error, /Spanish videos are video only/);
  const smuggle = await h.call('POST', `/motion/chat/${g.id}/approve`, { revision: g.revision, planVersion: g.planVersion, settings: SETTINGS, plan: plan(), requestId: rid() });
  assert.equal(smuggle.status, 400, 'no plan text is accepted in an approval');
  h.py.gate = new Promise(() => {});      // hold the build to see the building state, then release below
  let release; h.py.gate = new Promise((r) => { release = r; });
  const reqId = rid();
  const [ap, twice] = await Promise.all([
    h.call('POST', `/motion/chat/${g.id}/approve`, { revision: g.revision, planVersion: g.planVersion, settings: SETTINGS, requestId: reqId }),
    h.call('POST', `/motion/chat/${g.id}/approve`, { revision: g.revision, planVersion: g.planVersion, settings: SETTINGS, requestId: rid() }),
  ]);
  assert.deepEqual([ap.status, twice.status].sort(), [202, 409], 'two approvals: one operation');
  const first = ap.status === 202 ? ap : twice;
  assert.equal(first.body.state, 'capturing');
  assert.equal(first.body.projectId, null);
  assert.match(first.body.approvalVersion, /^[0-9a-f]{16}$/);
  const building = await h.until(g.id, h.stateIs('building', 'failed'));
  assert.equal(building.state, 'building', JSON.stringify(building.error));
  release();
  const done = await h.until(g.id, h.stateIs('ready', 'failed'));
  assert.equal(done.state, 'ready', JSON.stringify(done.error));
  assert.equal(h.records.length, 1, 'one capture');
  const { item, opts } = h.records[0];
  assert.deepEqual([opts.companyId, opts.stagingBase, item.start_route], ['1150', 'https://app.hadrius.com', '/marketing']);
  assert.deepEqual({ strict: opts.modelOptions.strict, model: opts.modelOptions.model, effort: opts.modelOptions.effort }, { strict: true, model: 'claude-opus-5-5', effort: 'high' });
  assert.equal(opts.lockPlan, true);
  assert.equal(opts.plan.planStepIds, true);
  assert.deepEqual(opts.plan.steps.map((s) => s.id), ['p01', 'p02']);
  assert.equal(opts.endFrame, true);
  // M2 built it with the approved lines only (narrate:false: the narration writer would have thrown).
  const id = done.projectId;
  assert.match(id, /^d[0-9a-f]{12}$/);
  assert.deepEqual(done.result.projectId, id);
  const py = h.py.requests[0];
  assert.equal(py.voice, VOICE);
  assert.deepEqual(py.steps.map((s) => s.narration), ['Start on the marketing list.', '', 'Click Assign risk to score the item.', '']);
  const view = await h.call('GET', `/motion/${id}`);
  assert.equal(view.status, 200);
  assert.equal(view.body.spec.version, 2);
  assert.equal(view.body.spec.voice, VOICE);
  assert.deepEqual(view.body.spec.scenes.filter((s) => s.type === 'step').map((s) => s.source), ['capture', 'capture', 'capture', 'capture']);
  assert.equal(view.body.costs.characters, 'Start on the marketing list.'.length + 'Click Assign risk to score the item.'.length);
  const snap = JSON.parse(fs.readFileSync(path.join(h.root, 'out', '_motion', '_drafts', id, 'chat.json'), 'utf8'));
  assert.equal(snap.chatId, g.id);
  assert.equal(snap.approval.settings.voice, VOICE);
  assert.equal(snap.approval.model.name, 'claude-opus-5-5');
  assert.ok(done.events.some((e) => e.kind === 'capture' && e.stepId === 'p02'));
  assert.equal(h.slots.taken, 0, 'the recorder browser slot is returned');
  // Replaying the original approval answers the original acknowledgement and starts nothing.
  const replay = await h.call('POST', `/motion/chat/${g.id}/approve`, { revision: g.revision, planVersion: g.planVersion, settings: SETTINGS, requestId: ap.status === 202 ? reqId : JSON.parse(JSON.stringify(reqId)) });
  if (ap.status === 202) { assert.equal(replay.status, 202); assert.equal(replay.body.replayed, true); }
  assert.equal(h.records.length, 1);
});

test('the recorder answering with any other model stops the capture; nothing is built', async (t) => {
  const h = await harness(t);
  h.rec.models = ['claude-opus-5-5', 'gpt-6.1-sol'];
  const g = await toApproval(h);
  await h.call('POST', `/motion/chat/${g.id}/approve`, { revision: g.revision, planVersion: g.planVersion, settings: SETTINGS, requestId: rid() });
  const done = await h.until(g.id, h.stateIs('failed', 'ready'));
  assert.equal(done.error.code, 'model_refused');
  assert.equal(h.py.requests.length, 0);
  const ev = done.modelEvidence.find((e) => e.purpose === 'capture');
  assert.equal(ev.ok, false);
  assert.deepEqual(ev.models, ['claude-opus-5-5', 'gpt-6.1-sol']);
});

test('a safe blocked screen stops with the plain no-drawing sentence; holds never count as blocked screens', async (t) => {
  const h = await harness(t);
  h.rec.mode = 'blocked';
  const g = await toApproval(h);
  await h.call('POST', `/motion/chat/${g.id}/approve`, { revision: g.revision, planVersion: g.planVersion, settings: SETTINGS, requestId: rid() });
  const done = await h.until(g.id, h.stateIs('failed', 'ready'));
  assert.equal(done.error.message, DRAW_UNAVAILABLE);
  assert.equal(done.error.code, 'draw_unavailable');
  assert.equal(done.progress.steps.find((s) => s.id === 'p02').status, 'blocked');
  assert.equal(h.py.requests.length, 0, 'nothing was built');
  assert.equal(done.projectId, null);
  for (const mode of ['login', 'tenant']) {
    const h2 = await harness(t);
    h2.rec.mode = mode;
    const g2 = await toApproval(h2);
    await h2.call('POST', `/motion/chat/${g2.id}/approve`, { revision: g2.revision, planVersion: g2.planVersion, settings: SETTINGS, requestId: rid() });
    const d2 = await h2.until(g2.id, h2.stateIs('failed', 'ready'));
    assert.notEqual(d2.error.message, DRAW_UNAVAILABLE, mode);
    assert.equal(h2.py.requests.length, 0);
    if (mode === 'tenant') assert.match(d2.error.message, /Hadrius Academy company/);
  }
});

test('a capture whose actions cannot be tied to the approved steps holds instead of guessing narration', async (t) => {
  const h = await harness(t);
  h.rec.mode = 'unmapped';
  const g = await toApproval(h);
  await h.call('POST', `/motion/chat/${g.id}/approve`, { revision: g.revision, planVersion: g.planVersion, settings: SETTINGS, requestId: rid() });
  const done = await h.until(g.id, h.stateIs('failed', 'ready'));
  assert.equal(done.error.code, 'unmapped');
  assert.equal(h.py.requests.length, 0);
});

test('cancel during the capture stops it (cancelling -> cancelled); cancel is idempotent; nothing is built', async (t) => {
  const h = await harness(t);
  h.rec.gate = new Promise(() => {});
  const g = await toApproval(h);
  const ap = await h.call('POST', `/motion/chat/${g.id}/approve`, { revision: g.revision, planVersion: g.planVersion, settings: SETTINGS, requestId: rid() });
  await h.until(g.id, () => h.records.length === 1);
  const stale = await h.call('POST', `/motion/chat/${g.id}/cancel`, { revision: ap.body.revision - 1, requestId: rid() });
  assert.equal(stale.status, 409);
  const cur = (await h.call('GET', `/motion/chat/${g.id}`)).body;
  const c = await h.call('POST', `/motion/chat/${g.id}/cancel`, { revision: cur.revision, requestId: rid() });
  assert.equal(c.status, 200);
  assert.equal(c.body.state, 'cancelling');
  assert.equal(h.records[0].opts.signal.aborted, true, 'the recorder was told to stop');
  const done = await h.until(g.id, h.stateIs('cancelled', 'failed', 'ready'));
  assert.equal(done.state, 'cancelled');
  const again = await h.call('POST', `/motion/chat/${g.id}/cancel`, { revision: 0, requestId: rid() });
  assert.deepEqual([again.status, again.body.state], [200, 'cancelled']);
  assert.equal(h.py.requests.length, 0);
  assert.equal(h.slots.taken, 0);
  // A cancelled conversation does not take new messages.
  const more = await h.call('POST', '/motion/chat', { id: g.id, message: 'again', revision: done.revision, requestId: rid() });
  assert.equal(more.status, 409);
});

test('after a restart an active job is marked interrupted and never replayed; a finished build is reconciled from its receipt', async (t) => {
  const h = await harness(t);
  h.rec.gate = new Promise(() => {});
  const g = await toApproval(h);
  await h.call('POST', `/motion/chat/${g.id}/approve`, { revision: g.revision, planVersion: g.planVersion, settings: SETTINGS, requestId: rid() });
  await h.until(g.id, () => h.records.length === 1);
  // A second bridge (new boot id) over the same folder: the first one "died" mid-capture.
  const chat2 = createMotionChat({ ...h.deps, bootId: 'boot-2', record: async () => { throw new Error('must not be called'); } });
  const res = { writeHead() {}, end(b) { this.body = JSON.parse(b); }, headersSent: false };
  await chat2.handle({ method: 'GET', on() {} }, res, new URL(`http://x/motion/chat/${g.id}`));
  assert.equal(res.body.state, 'interrupted');
  assert.equal(res.body.error.message, INTERRUPTED);
  // building + M2 receipt + draft spec -> ready; building without them -> interrupted.
  const store = chat2.store;
  const fake = (state, extra) => {
    const id = `c${crypto.randomBytes(6).toString('hex')}`;
    store.create({ schema: 1, id, revision: 1, state, kind: 'create', projectId: null, sceneId: null, baseRevision: null, baseVersion: null, messages: [], plan: null, planVersion: null, approval: null,
      progress: { phase: '', steps: [] }, modelEvidence: [], events: [], nextSeq: 1, requests: {}, operation: { id: rid(), epoch: 1, owner: 'boot-0', cancelRequested: false }, build: null, apply: null, result: null, error: null, ...extra });
    return id;
  };
  const draftRoot = h.root;
  const op = rid();
  const draftId = 'd0123456789ab';
  fs.mkdirSync(path.join(draftRoot, 'out', '_motion', '_operations'), { recursive: true });
  fs.writeFileSync(path.join(draftRoot, 'out', '_motion', '_operations', `${op}.json`), JSON.stringify({ operationId: op, hash: 'h', id: draftId }));
  const ddir = path.join(draftRoot, 'out', '_motion', '_drafts', draftId);
  fs.mkdirSync(ddir, { recursive: true });
  fs.writeFileSync(path.join(ddir, 'spec.json'), JSON.stringify({ version: 2, name: 'X', scenes: [{ id: 'title', type: 'title', title: 'X' }] }));
  const withReceipt = fake('building', { build: { operationId: op } });
  const without = fake('building', { build: { operationId: rid() } });
  const chat3 = createMotionChat({ ...h.deps, bootId: 'boot-3' });
  chat3.recover();
  assert.equal(chat3.view(withReceipt).state, 'ready');
  assert.equal(chat3.view(withReceipt).projectId, draftId);
  assert.equal(chat3.view(without).state, 'interrupted');
});

test('route matrix: unknown sub-routes, malformed ids and encodings, extra fields and oversized bodies are refused', async (t) => {
  const h = await harness(t);
  const cases = [
    ['GET', '/motion/chat/nope', undefined, 404], ['GET', '/motion/chat/c0123456789ab', undefined, 404], ['GET', '/motion/chat/c0123456789ab/extra', undefined, 404],
    ['POST', '/motion/chat/c0123456789ab/delete', {}, 404], ['GET', '/motion/chat', undefined, 200], ['GET', '/motion/chat?kind=nope', undefined, 400], ['DELETE', '/motion/chat', {}, 404],
    ['DELETE', '/motion/chat/c0123456789ab', { revision: 1, requestId: rid() }, 404], ['PUT', '/motion/chat/c0123456789ab', {}, 404], ['POST', '/motion/chat/%E0%A4%A/approve', {}, 400],
    ['POST', '/motion/chat', { message: 'x', requestId: 'not-a-uuid' }, 400], ['POST', '/motion/chat', { message: 'x', requestId: rid(), voice: VOICE }, 400],
    ['POST', '/motion/chat', { message: '', requestId: rid() }, 400], ['POST', '/motion/chat', { message: 'token: abcdefghijkl', requestId: rid() }, 400],
    ['GET', '/motion/Demo/slides/s01/chat', undefined, 404], ['POST', '/motion/Nope/slides/s01/chat', { projectRevision: 0, projectVersion: 'x', message: 'm', requestId: rid() }, 404],
  ];
  for (const [m, p, b, status] of cases) assert.equal((await h.call(m, p, b)).status, status, `${m} ${p}`);
  assert.equal((await h.call('POST', '/motion/chat', undefined, '[1]')).status, 400);
  assert.equal((await h.call('POST', '/motion/chat', undefined, '{bad')).status, 400);
  assert.equal((await h.call('POST', '/motion/chat', undefined, JSON.stringify({ message: 'x'.repeat(70000), requestId: rid() }))).status, 413);
  assert.equal(h.asks.length, 0);
});

// ---------------- the per-slide chat ----------------
async function slideSetup(t) {
  const h = await harness(t);
  const done = await toReady(h);
  const id = done.projectId;
  const v = (await h.call('GET', `/motion/${id}`)).body;
  return { h, id, v };
}
const ask1 = (h, id, v, message, over = {}) => h.call('POST', `/motion/${id}/slides/s03/chat`, { projectRevision: v.revision, projectVersion: v.version, message, requestId: rid(), ...over });

test('slide chat: one visual patch through M3 (revision+1, Undo available); narration, caption, voice, order and other slides untouched', async (t) => {
  const { h, id, v } = await slideSetup(t);
  h.replies.push({ text: JSON.stringify({ kind: 'patch', patch: { zoom: 2, target: { x: 100, y: 120, width: 300, height: 60 }, captionTop: true } }) });
  const r = await ask1(h, id, v, 'Zoom in on the Assign risk button.');
  assert.equal(r.status, 202);
  assert.deepEqual(Object.keys(r.body).sort(), ['chatId', 'ok', 'projectId', 'projectRevision', 'projectVersion', 'revision', 'sceneId', 'state']);
  assert.deepEqual([r.body.projectId, r.body.sceneId, r.body.projectRevision, r.body.projectVersion, r.body.state], [id, 's03', v.revision, v.version, 'thinking']);
  const g = await h.until(r.body.chatId, h.stateIs('applied', 'refused', 'failed'));
  assert.equal(g.state, 'applied', JSON.stringify(g.error));
  assert.equal(g.kind, 'slide');
  assert.equal(h.asks.at(-1).opts.tools, false);
  assert.equal(h.asks.at(-1).opts.purpose, 'slide');
  // Claude is shown this slide's own screenshot (the real file the review serves), and the slide's zoom mode.
  const s03 = v.spec.scenes.find((s) => s.id === 's03');
  assert.equal(h.asks.at(-1).opts.image, fs.realpathSync(path.join(h.root, s03.image)));
  assert.match(h.asks.at(-1).prompt, /"zoomMode":"auto"/);
  assert.match(h.asks.at(-1).prompt, /You can see this slide/);
  assert.deepEqual([g.result.scope, g.result.slides, g.result.changed], ['slide', ['s03'], ['zoom', 'target', 'captionTop']]);
  const after = (await h.call('GET', `/motion/${id}`)).body;
  assert.deepEqual([g.result.projectRevision, g.result.projectVersion, g.result.kind, g.result.undoAvailable], [after.revision, after.version, 'patch', true]);
  assert.equal(after.revision, v.revision + 1);
  const s0 = v.spec.scenes, s1 = after.spec.scenes;
  assert.deepEqual(s1.map((s) => s.id), s0.map((s) => s.id), 'order unchanged');
  for (const [i, s] of s1.entries()) if (s.id !== 's03') assert.deepEqual(s, s0[i], `${s.id} unchanged`);
  const a = s0.find((s) => s.id === 's03'), b = s1.find((s) => s.id === 's03');
  for (const k of ['narration', 'caption', 'audio', 'audioText', 'image', 'stepId', 'source']) assert.deepEqual(b[k], a[k], k);
  assert.deepEqual([b.zoom, b.captionTop, b.target], [2, true, { x: 100, y: 120, width: 300, height: 60 }]);
  assert.equal(after.spec.voice, v.spec.voice);
  assert.deepEqual(after.script.steps.map((s) => [s.narration, s.caption]), v.script.steps.map((s) => [s.narration, s.caption]));
  // Undo is M3's own route.
  const u = await h.call('POST', `/motion/${id}/undo`, { revision: after.revision, version: after.version, operationId: rid() });
  assert.equal(u.status, 200);
  assert.deepEqual(u.body.spec.scenes, v.spec.scenes);
});

test('slide chat: a patch that touches narration, caption, voice or files is refused and nothing changes', async (t) => {
  const { h, id, v } = await slideSetup(t);
  for (const patch of [{ narration: 'New words' }, { caption: 'x' }, { zoom: 2, voice: 'el:AAAAAAAAAAAAAAAAAAAA' }, { image: '/etc/passwd' }, { overlays: [] }]) {
    h.replies.push({ text: JSON.stringify({ kind: 'patch', patch }) });
    const r = await ask1(h, id, v, 'Change it.');
    const g = await h.until(r.body.chatId, h.stateIs('applied', 'refused', 'failed'));
    assert.equal(g.state, 'refused', JSON.stringify(patch));
  }
  const after = (await h.call('GET', `/motion/${id}`)).body;
  assert.deepEqual([after.revision, after.version], [v.revision, v.version]);
});

test('slide chat: stale tokens are refused up front; an edit made while Claude answers turns the answer into a conflict, never replayed', async (t) => {
  const { h, id, v } = await slideSetup(t);
  const stale = await ask1(h, id, v, 'Zoom in.', { projectVersion: '0000000000000000' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.conflict, true);
  let open;
  h.replies.push({ text: JSON.stringify({ kind: 'patch', patch: { zoom: 2 } }), gate: new Promise((r) => { open = r; }) });
  const r = await ask1(h, id, v, 'Zoom in.');
  await h.until(r.body.chatId, () => h.asks.length >= 1 && h.asks.at(-1).opts.purpose === 'slide');
  // The person edits the caption of another slide in the review meanwhile.
  const spec = structuredClone(v.spec);
  spec.scenes.find((s) => s.id === 's02').dur = 4.5;
  const e = await h.call('POST', `/motion/${id}/spec`, { revision: v.revision, version: v.version, operationId: rid(), spec });
  assert.equal(e.status, 200, JSON.stringify(e.body));
  open();
  const g = await h.until(r.body.chatId, h.stateIs('applied', 'refused', 'failed'));
  assert.equal(g.state, 'refused');
  assert.equal(g.error.message, SLIDE_CONFLICT);
  const after = (await h.call('GET', `/motion/${id}`)).body;
  assert.equal(after.revision, v.revision + 1, 'only the person\'s edit landed');
  assert.equal(after.spec.scenes.find((s) => s.id === 's03').zoom, v.spec.scenes.find((s) => s.id === 's03').zoom);
});

test('slide chat: other models, recapture/redraw and refusals change nothing; requestId dedupes', async (t) => {
  const { h, id, v } = await slideSetup(t);
  h.replies.push({ text: JSON.stringify({ kind: 'patch', patch: { zoom: 2 } }), meta: { model: 'gpt-6.1-sol', turns: 1 } });
  let g = await h.until((await ask1(h, id, v, 'Zoom.')).body.chatId, h.stateIs('applied', 'refused', 'failed'));
  assert.equal(g.error.code, 'model_refused');
  h.replies.push({ text: JSON.stringify({ kind: 'redraw', reason: 'x' }) });
  g = await h.until((await ask1(h, id, v, 'Redraw it.')).body.chatId, h.stateIs('applied', 'refused', 'failed'));
  assert.equal(g.error.message, SLIDE_NOT_DRAWN, 'a real capture is never redrawn');
  h.replies.push({ text: JSON.stringify({ kind: 'recapture', reason: 'x' }) });
  g = await h.until((await ask1(h, id, v, 'Capture it again.')).body.chatId, h.stateIs('applied', 'refused', 'failed'));
  assert.equal(g.error.message, SLIDE_NO_RECAPTURE);
  h.replies.push({ text: JSON.stringify({ kind: 'refuse', message: 'Narration is edited in the review.' }) });
  g = await h.until((await ask1(h, id, v, 'Change the narration.')).body.chatId, h.stateIs('applied', 'refused', 'failed'));
  assert.equal(g.error.message, 'This slide was not changed: Narration is edited in the review.');
  const after = (await h.call('GET', `/motion/${id}`)).body;
  assert.deepEqual([after.revision, after.version], [v.revision, v.version]);
  const reqId = rid();
  h.replies.push({ text: JSON.stringify({ kind: 'patch', patch: { zoom: 2 } }) });
  const a = await h.call('POST', `/motion/${id}/slides/s03/chat`, { projectRevision: v.revision, projectVersion: v.version, message: 'Zoom.', requestId: reqId });
  const b = await h.call('POST', `/motion/${id}/slides/s03/chat`, { projectRevision: v.revision, projectVersion: v.version, message: 'Zoom.', requestId: reqId });
  assert.equal(b.body.chatId, a.body.chatId);
  const c = await h.call('POST', `/motion/${id}/slides/s03/chat`, { projectRevision: v.revision, projectVersion: v.version, message: 'Zoom more.', requestId: reqId });
  assert.equal(c.status, 409);
  const done = await h.until(a.body.chatId, h.stateIs('applied', 'refused', 'failed'));
  assert.equal(done.state, 'applied');
  const missing = await h.call('POST', `/motion/${id}/slides/s99/chat`, { projectRevision: done.result.projectRevision, projectVersion: done.result.projectVersion, message: 'Zoom.', requestId: rid() });
  assert.equal(missing.status, 404);
});

test('slide chat: a busy project (whole-video voicing, render) is refused before Claude is asked', async (t) => {
  const { h, id, v } = await slideSetup(t);
  const chat = createMotionChat({ ...h.deps, projectHeld: () => 'revoice-all' });
  const res = { writeHead(s) { this.status = s; }, end(b) { this.body = JSON.parse(b); }, headersSent: false };
  const body = JSON.stringify({ projectRevision: v.revision, projectVersion: v.version, message: 'Zoom.', requestId: rid() });
  const req = { method: 'POST', on(ev, fn) { if (ev === 'data') fn(body); if (ev === 'end') fn(); } };
  const before = h.asks.length;
  await chat.handle(req, res, new URL(`http://x/motion/${id}/slides/s03/chat`));
  assert.equal(res.status, 409);
  assert.match(res.body.error, /busy \(revoice-all\)/);
  assert.equal(h.asks.length, before);
});

test('slide chat scope all: zoom on every step slide in ONE review transaction; one Undo reverts all of them', async (t) => {
  const { h, id, v } = await slideSetup(t);
  const steps = v.spec.scenes.filter((s) => s.type === 'step').map((s) => s.id);
  assert.ok(steps.length >= 3, 'the fake video has several slides');
  h.replies.push({ text: JSON.stringify({ kind: 'patch', scope: 'all', patch: { zoom: 1 } }) });
  const r = await ask1(h, id, v, 'Remove all zooming on all slides.');
  const g = await h.until(r.body.chatId, h.stateIs('applied', 'refused', 'failed'));
  assert.equal(g.state, 'applied', JSON.stringify(g.error));
  assert.match(h.asks.at(-1).prompt, new RegExp(`every one of the video's ${steps.length} step slides`));
  assert.deepEqual([g.result.scope, g.result.changed, g.result.slides, g.result.undoAvailable], ['all', ['zoom'], steps, true]);
  assert.ok(g.events.some((e) => e.message === `Changed on ${steps.length} slides.`), JSON.stringify(g.events.map((e) => e.message)));
  const after = (await h.call('GET', `/motion/${id}`)).body;
  assert.equal(after.revision, v.revision + 1, 'one transaction');
  for (const [i, s] of after.spec.scenes.entries()) {
    const was = v.spec.scenes[i];
    if (s.type !== 'step') { assert.deepEqual(s, was); continue; }
    assert.equal(s.zoom, 1, s.id);
    const { zoom, ...rest } = s, { zoom: _z, ...wasRest } = was;
    assert.deepEqual(rest, wasRest, `${s.id}: only the zoom changed`);
  }
  assert.deepEqual(after.script.steps.map((s) => [s.narration, s.caption]), v.script.steps.map((s) => [s.narration, s.caption]));
  const listed = (await h.call('GET', `/motion/chat?kind=slide&projectId=${id}`)).body.chats.find((c) => c.id === r.body.chatId);
  assert.deepEqual([listed.scope, listed.slides, listed.changed], ['all', steps, ['zoom']]);
  // One Undo steps every slide back.
  const u = await h.call('POST', `/motion/${id}/undo`, { revision: after.revision, version: after.version, operationId: rid() });
  assert.equal(u.status, 200);
  assert.deepEqual(u.body.spec.scenes, v.spec.scenes);
});

test('slide chat scope all: target, dur or any other field is refused and nothing changes; "remove zoom" answered null says it is Auto', async (t) => {
  const { h, id, v } = await slideSetup(t);
  for (const patch of [{ target: null }, { dur: 4 }, { zoom: 1, target: { x: 1, y: 1, width: 10, height: 10 } }, { zoom: 1, narration: 'x' }, { captionTop: true, caption: 'x' }]) {
    h.replies.push({ text: JSON.stringify({ kind: 'patch', scope: 'all', patch }) });
    const g = await h.until((await ask1(h, id, v, 'Change every slide.')).body.chatId, h.stateIs('applied', 'refused', 'failed'));
    assert.equal(g.state, 'refused', JSON.stringify(patch));
    assert.match(g.error.message, /^The slides were not changed: /);
  }
  h.replies.push({ text: JSON.stringify({ kind: 'patch', scope: 'everything', patch: { zoom: 1 } }) });
  let g = await h.until((await ask1(h, id, v, 'x')).body.chatId, h.stateIs('applied', 'refused', 'failed'));
  assert.equal(g.error.code, 'invalid_reply');
  h.replies.push({ text: JSON.stringify({ kind: 'patch', patch: { zoom: null } }) });
  g = await h.until((await ask1(h, id, v, 'Remove zoom.')).body.chatId, h.stateIs('applied', 'refused', 'failed'));
  assert.equal(g.error.code, 'unchanged');
  assert.match(g.error.message, /already uses Auto zoom \(the camera zooms in on the highlight\)\. To show the whole page with no zoom, ask for no zoom\./);
  const after = (await h.call('GET', `/motion/${id}`)).body;
  assert.deepEqual([after.revision, after.version], [v.revision, v.version]);
});

test('slide chat: a screenshot that is not a real file in out/ (a symlink) is never shown to Claude', async (t) => {
  const { h, id, v } = await slideSetup(t);
  const img = path.join(h.root, v.spec.scenes.find((s) => s.id === 's03').image);
  const elsewhere = path.join(h.root, 'elsewhere.png');
  fs.renameSync(img, elsewhere);
  fs.symlinkSync(elsewhere, img);
  const before = h.asks.length;
  const g = await h.until((await ask1(h, id, v, 'Highlight Save.')).body.chatId, h.stateIs('applied', 'refused', 'failed'));
  assert.equal(g.state, 'failed');
  assert.equal(g.error.code, 'unmeasured');
  assert.equal(h.asks.length, before, 'Claude was not asked');
});

// ---------------- source pins ----------------
test('a draft cannot be saved under a name the /motion routes keep (chat, drafts, fonts, open)', async (t) => {
  const { h, id, v } = await slideSetup(t);
  const spec = structuredClone(v.spec);
  spec.scenes[0].title = 'Chat';
  const e = await h.call('POST', `/motion/${id}/spec`, { revision: v.revision, version: v.version, operationId: rid(), spec });
  assert.equal(e.status, 200, JSON.stringify(e.body));
  assert.equal(e.body.spec.name, 'Chat');
  const s = await h.call('POST', `/motion/${id}/save`, { revision: e.body.revision, version: e.body.version, operationId: rid() });
  assert.equal(s.status, 409);
  assert.match(s.body.error, /keeps for itself/);
});

test('motion-chat never writes a project\'s spec, script, review, costs or assets directly', () => {
  const src = fs.readFileSync(new URL('../tools/motion-chat.mjs', import.meta.url), 'utf8');
  for (const f of ['spec.json', 'script.json', 'costs.json']) assert.ok(!src.includes(`'${f}'`), f);
  assert.ok(!/writeFileSync|copyFileSync|renameSync|rmSync|persistSpec|writeSpec|commitHeld|noteHeld|addSlide/.test(src), 'no direct project writes');
  assert.equal((src.match(/writeAtomic\(/g) || []).length, 1, 'one write: the draft\'s private chat.json');
  assert.match(src, /writeAtomic\(path\.join\(studio\.dirOf\(projectId\), 'chat\.json'\)/);
  assert.match(src, /review\.mutate\(pid, \{ revision: c\.baseRevision, version: c\.baseVersion/);
  assert.match(src, /narrate: false/);
  assert.ok(!/ai-bridge/.test(src));
});

test('the bridge mounts the chat first, wires strict Claude and Academy, and declares everything before use', () => {
  const src = fs.readFileSync(new URL('../tools/ai-bridge.mjs', import.meta.url), 'utf8');
  const dispatch = src.indexOf("if (u.pathname === '/motion' || u.pathname.startsWith('/motion/')) {");
  assert.ok(dispatch > 0);
  const block = src.slice(dispatch, src.indexOf('\n  }\n', dispatch));
  const order = ['motionChat.owns(u)', 'motionOpen.owns(u)', 'motionOpen.guard(', 'motionReview.handle(', 'motionStudio.handle('].map((s) => block.indexOf(s));
  assert.ok(order.every((i) => i > 0), JSON.stringify(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'chat before open, guard, review and studio');
  const make = src.indexOf('const motionChat = createMotionChat(');
  assert.ok(make > src.indexOf('const motionOpen = createMotionOpen('), 'built after the one studio/review/open');
  const wiring = src.slice(make, src.indexOf('\n});', make));
  for (const name of ['motionStudio', 'motionReview', 'motionOpen', 'motionChatAsk', 'motionRecorderSlot', 'motionVoiceList', 'explicitModule', 'codebaseReachable', 'loadAiRecord']) {
    assert.ok(wiring.includes(name), `${name} is wired`);
    const decl = new RegExp(`(const|let|function|async function|import \\{[^}]*)\\s*\\b${name}\\b`).exec(src);
    assert.ok(decl && decl.index < make, `${name} is declared before the chat is built`);
  }
  const ask = src.slice(src.indexOf('const motionChatAsk'), src.indexOf('\n', src.indexOf('const motionChatAsk')) + 400);
  assert.match(ask, /strict: true/);
  assert.match(ask, /MOTION_MODEL/);
  assert.match(ask, /MOTION_EFFORT/);
  assert.doesNotMatch(ask, /fallback/i);
});

// ---------- Task 10: the blocked screen is drawn from the app's code, then built with the real captures ----------
const sizedPng = (w, h, salt) => { const b = Buffer.alloc(33); PNG.copy(b, 0, 0, 16); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return Buffer.concat([b, Buffer.from(salt)]); };
function fakeDraw(calls, { fail = null } = {}) {
  return async (input) => {
    calls.push(input);
    if (fail) throw Object.assign(new Error(fail.message), { code: fail.code, evidence: [{ purpose: 'draw', requested: 'claude-opus-5-5', effort: 'high', actual: 'claude-opus-5-5', ok: true, turns: 30 }] });
    const vp = { width: 160, height: 90 };   // the harness captures are 1x1 stand-ins; a drawing has a real size
    const png = sizedPng(vp.width, vp.height, `drawn ${calls.length}`);
    const sha256 = crypto.createHash('sha256').update(png).digest('hex');
    return { png, sha256, target: { x: 10, y: 10, width: 60, height: 20 }, viewport: vp, html: '<p data-target>Assign risk</p>',
      reason: `The capture could not reach this screen: ${input.blocked.reason}`, label: 'Drawn, not captured', references: [{ kind: 'source', file: 'apps/hadrius-app/src/pages/coreloop/marketing/Item.tsx', startLine: 40, endLine: 41, sha256: 'a'.repeat(64) }],
      evidence: [{ purpose: 'draw', requested: 'claude-opus-5-5', effort: 'high', actual: 'claude-opus-5-5', ok: true, turns: 31, costUsd: 1.5 }] };
  };
}
async function approveAndWait(h, states = ['ready', 'failed', 'cancelled']) {
  const g = await toApproval(h);
  await h.call('POST', `/motion/chat/${g.id}/approve`, { revision: g.revision, planVersion: g.planVersion, settings: SETTINGS, requestId: rid() });
  return h.until(g.id, h.stateIs(...states));
}

test('a server-proven blocked screen is drawn once, from a same-run capture of a different screen, and built as a labelled drawn slide', async (t) => {
  const draws = [];
  const h = await harness(t, { deps: { draw: fakeDraw(draws) } });
  h.rec.mode = 'blocked';
  const done = await approveAndWait(h);
  assert.equal(done.state, 'ready', JSON.stringify(done.error));
  assert.equal(draws.length, 1);
  const d = draws[0];
  // The reference is the p01 capture of this run (a different screen), never the blocked screen's own capture (none exists).
  assert.equal(d.neighbors.length, 1);
  assert.match(d.neighbors[0].file, /out\/_recordings\/[^/]+\/step_[0-9a-f]{12}\.png$/);
  assert.equal(d.blocked.reason, 'the Assign risk dialog never opened');
  assert.equal(d.blocked.step.id, 'p02');
  assert.match(d.blocked.screen, /just BEFORE that action: nothing from that action has happened yet/);
  assert.match(d.blocked.target, /"Assign risk"/);
  assert.deepEqual(d.source.evidence, [{ file: 'apps/hadrius-app/src/pages/coreloop/marketing/Item.tsx', startLine: 40, endLine: 41 }]);
  // Progress said so in plain words, and the step is marked drawn.
  assert.ok(done.events.some((e) => e.kind === 'drawing' && e.message === "Screen 2 could not be reached in Academy — drawing it from the app's code (1 of 1)."), JSON.stringify(done.events.map((e) => e.message)));
  assert.ok(done.events.some((e) => e.kind === 'phase' && e.message === "Drawing screen 1 of 1 from the app's code…"));
  assert.equal(done.progress.steps.find((s) => s.id === 'p02').status, 'drawn');
  assert.ok(done.modelEvidence.some((e) => e.purpose === 'draw' && e.actual === 'claude-opus-5-5'));
  assert.ok(done.result.notices.some((n) => /drawn, not captured/.test(n)));
  // The draft: one real capture slide and the drawn slide, with its provenance and the approved narration.
  const spec = JSON.parse(fs.readFileSync(path.join(h.root, 'out', '_motion', '_drafts', done.projectId, 'spec.json'), 'utf8'));
  const steps = spec.scenes.filter((s) => s.type === 'step');
  assert.deepEqual(steps.map((s) => s.source), ['capture', 'drawn']);
  assert.equal(steps[1].drawn.label, 'Drawn, not captured');
  assert.match(steps[1].drawn.reason, /never opened/);
  assert.equal(steps[1].narration, 'Click Assign risk to score the item.');
  assert.ok(!('accepted' in steps[1].drawn));
  assert.ok(fs.existsSync(path.join(h.root, steps[1].drawn.image)));
  assert.equal(h.py.requests.length, 1);
  assert.deepEqual(Object.keys(h.py.requests[0].drawnSources), ['s02']);
  // The review lists it as drawn (the label the strip, Editor and publish sheet show).
  const rv = await h.call('GET', `/motion/${done.projectId}`);
  assert.deepEqual(rv.body.review.drawn.map((x) => x.label), ['Drawn, not captured']);
  assert.equal(h.slots.taken, 0, 'the recording browser was given back');
});

test('holds never draw: login, tenant fence, wrong model; a finished capture never draws', async (t) => {
  for (const mode of ['login', 'tenant', 'ok']) {
    const draws = [];
    const h = await harness(t, { deps: { draw: fakeDraw(draws) } });
    h.rec.mode = mode;
    const done = await approveAndWait(h);
    assert.equal(draws.length, 0, mode);
    if (mode === 'ok') assert.equal(done.state, 'ready'); else assert.equal(done.state, 'failed');
  }
  const draws = [];
  const h = await harness(t, { deps: { draw: fakeDraw(draws) } });
  h.rec.mode = 'blocked'; h.rec.models = ['claude-opus-5-5', 'gpt-6.1-sol'];
  const done = await approveAndWait(h);
  assert.equal(done.error.code, 'model_refused');
  assert.equal(draws.length, 0, 'a capture answered by another model is never drawn');
});

test('no same-run reference capture: nothing is drawn or built', async (t) => {
  const draws = [];
  const h = await harness(t, { deps: { draw: fakeDraw(draws) } });
  h.rec.mode = 'blocked'; h.rec.noPartialSteps = true;
  const done = await approveAndWait(h);
  assert.equal(done.state, 'failed');
  assert.equal(done.error.code, 'no_reference');
  assert.equal(draws.length, 0);
  assert.equal(h.py.requests.length, 0);
});

test('a drawing that is refused stops with its plain sentence and the model evidence; nothing is built', async (t) => {
  const draws = [];
  const h = await harness(t, { deps: { draw: fakeDraw(draws, { fail: { code: 'refused', message: 'No screen was drawn: the dialog component could not be found in the source.' } }) } });
  h.rec.mode = 'blocked';
  const done = await approveAndWait(h);
  assert.equal(done.state, 'failed');
  assert.equal(done.error.message, 'No screen was drawn: the dialog component could not be found in the source. Nothing was built or published.');
  assert.ok(done.modelEvidence.some((e) => e.purpose === 'draw'));
  assert.equal(h.py.requests.length, 0);
});

test('a blocked state-changing step: the step after it is drawn too (never captured as if it had happened) and keeps its approved line', async (t) => {
  const draws = [];
  const h = await harness(t, { deps: { draw: fakeDraw(draws) } });
  h.rec.mode = 'blocked';
  const three = plan({ steps: [...plan().steps, { id: 'p03', instruction: 'Click Save.', label: 'Save', action: 'click', route: '', narration: 'Save the score.', caption: 'Save',
    evidence: { verified: true, file: 'apps/hadrius-app/src/pages/coreloop/marketing/Item.tsx', startLine: 50, endLine: 51, quote: '<Button>Save</Button>' } }] });
  h.replies.push({ text: planReply(three) });
  const a = await h.call('POST', '/motion/chat', { message: 'Show how to assign a risk score.', requestId: rid() });
  const g = await h.until(a.body.id, h.stateIs('awaiting_approval'));
  await h.call('POST', `/motion/chat/${g.id}/approve`, { revision: g.revision, planVersion: g.planVersion, settings: SETTINGS, requestId: rid() });
  const done = await h.until(g.id, h.stateIs('ready', 'failed'));
  assert.equal(done.state, 'ready', JSON.stringify(done.error));
  assert.equal(h.records.length, 1, '"Assign risk" changes data: no take continues after it');
  assert.equal(draws.length, 2);
  assert.deepEqual(draws.map((d) => d.blocked.step.id), ['p02', 'p03']);
  assert.match(draws[1].blocked.reason, /comes after step 2 .* changes data and could not be performed in Academy/);
  assert.deepEqual(done.progress.steps.map((s) => s.status), ['done', 'drawn', 'drawn']);
  assert.ok(!done.progress.steps.some((s) => s.status === 'not_recorded'));
  assert.ok(done.result.notices.some((n) => /Step 2 changes data and could not be performed in Academy/.test(n)));
  const spec = JSON.parse(fs.readFileSync(path.join(h.root, 'out', '_motion', '_drafts', done.projectId, 'spec.json'), 'utf8'));
  const steps = spec.scenes.filter((s) => s.type === 'step');
  assert.deepEqual(steps.map((s) => s.source), ['capture', 'drawn', 'drawn']);
  assert.deepEqual(steps.map((s) => s.narration), ['Start on the marketing list.', 'Click Assign risk to score the item.', 'Save the score.']);
});

test('slide chat redraw: a DRAWN slide is drawn again from its own HTML + the request, through an M3 artifact handle; one Undo restores it', async (t) => {
  const draws = [];
  const h = await harness(t, { deps: { draw: fakeDraw(draws) } });
  h.rec.mode = 'blocked';
  const done = await approveAndWait(h);
  assert.equal(done.state, 'ready', JSON.stringify(done.error));
  const id = done.projectId;
  const v = (await h.call('GET', `/motion/${id}`)).body;
  const before = v.spec.scenes.find((s) => s.id === 's02');
  assert.equal(before.source, 'drawn');
  h.replies.push({ text: JSON.stringify({ kind: 'redraw', reason: 'show five sample rows' }) });
  const r2 = await h.call('POST', `/motion/${id}/slides/s02/chat`, { projectRevision: v.revision, projectVersion: v.version, message: 'Show five sample rows in the table.', requestId: rid() });
  const g = await h.until(r2.body.chatId, h.stateIs('applied', 'refused', 'failed'));
  assert.equal(g.state, 'applied', JSON.stringify(g.error));
  assert.equal(g.result.kind, 'redraw');
  assert.ok(g.modelEvidence.some((e) => e.purpose === 'draw'));
  const d = draws.at(-1);
  assert.equal(draws.length, 2, 'one draw for the capture fallback, one for the redraw');
  assert.equal(d.previousHtml, before.drawn.html);
  assert.equal(d.request, 'Show five sample rows in the table.');
  assert.deepEqual(d.neighbors.map((n) => n.sceneId), ['s01'], 'a real capture of ANOTHER slide, never the drawn one');
  const after = (await h.call('GET', `/motion/${id}`)).body;
  const s02 = after.spec.scenes.find((s) => s.id === 's02');
  assert.notEqual(s02.image, before.image);
  assert.match(s02.image, /assets\/drawn\/[0-9a-f]{64}\.png$/);
  assert.equal(s02.drawn.label, 'Drawn, not captured');
  assert.equal(s02.narration, before.narration);
  assert.equal(s02.dur, before.dur);
  assert.deepEqual(after.spec.scenes.find((s) => s.id === 's01'), v.spec.scenes.find((s) => s.id === 's01'));
  assert.ok(after.history.canUndo);
  const u = await h.call('POST', `/motion/${id}/undo`, { revision: after.revision, version: after.version, operationId: rid() });
  assert.equal(u.status, 200, JSON.stringify(u.body));
  assert.deepEqual(u.body.spec.scenes.find((s) => s.id === 's02'), before, 'Undo restores the previous drawing and its paths');
  assert.ok(fs.existsSync(path.join(h.root, before.image)), 'the earlier image is kept');
});

// ---------- the inline Undo of ONE slide-chat change (POST /motion/:id/slides/:sceneId/chat/:chatId/undo) ----------
const undoCall = (h, id, sceneId, chatId, tok, over = {}) => h.call('POST', `/motion/${id}/slides/${sceneId}/chat/${chatId}/undo`, { projectRevision: tok.revision, projectVersion: tok.version, requestId: rid(), ...over });
async function applyPatch(h, id, tok, patch, { sceneId = 's03', scope } = {}) {
  h.replies.push({ text: JSON.stringify({ kind: 'patch', patch, ...(scope ? { scope } : {}) }) });
  const r = await h.call('POST', `/motion/${id}/slides/${sceneId}/chat`, { projectRevision: tok.revision, projectVersion: tok.version, message: 'Change it.', requestId: rid() });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const g = await h.until(r.body.chatId, h.stateIs('applied', 'refused', 'failed'));
  assert.equal(g.state, 'applied', JSON.stringify(g.error));
  return g;
}
const project = async (h, id) => (await h.call('GET', `/motion/${id}`)).body;
function filesOf(dir) {
  const out = {};
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else out[path.relative(dir, f)] = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex') + fs.statSync(f).mtimeMs; } };
  walk(dir);
  return out;
}

test('inline undo of the latest change: the same slides as the top-bar Undo, as a NEW revision; recorded before-values; idempotent; second undo refused', async (t) => {
  const { h, id, v } = await slideSetup(t);
  const g = await applyPatch(h, id, v, { zoom: 2, target: { x: 100, y: 120, width: 300, height: 60 }, captionTop: true });
  // The change's before-values are recorded on the entry when it is applied.
  const was = v.spec.scenes.find((s) => s.id === 's03');
  assert.equal(g.result.undo.revision, g.result.projectRevision);
  assert.equal(g.result.undo.projectId, id);
  assert.deepEqual(g.result.undo.slides.map((s) => s.sceneId), ['s03']);
  assert.deepEqual(Object.keys(g.result.undo.slides[0].fields).sort(), ['captionTop', 'target', 'zoom']);
  assert.deepEqual(g.result.undo.slides[0].fields.target, { before: was.target, after: { x: 100, y: 120, width: 300, height: 60 } });
  assert.ok(!('before' in g.result.undo.slides[0].fields.zoom), 'zoom was absent (Auto) before');
  const mid = await project(h, id);
  const reqId = rid();
  const u = await undoCall(h, id, 's03', g.id, mid, { requestId: reqId });
  assert.equal(u.status, 200, JSON.stringify(u.body));
  assert.deepEqual([u.body.undone, u.body.projectRevision], [true, mid.revision + 1]);
  const after = await project(h, id);
  assert.deepEqual([after.revision, after.version], [u.body.projectRevision, u.body.projectVersion]);
  // Equal to what the top-bar Undo gives (the existing slide-chat test proves top-bar Undo === the spec before).
  assert.deepEqual(after.spec.scenes, v.spec.scenes);
  assert.deepEqual(after.script.steps, v.script.steps);
  assert.ok(after.history.canUndo, 'recorded as a new revision: the top-bar Undo can step back over it');
  // The same request again answers once; nothing more changes.
  const again = await undoCall(h, id, 's03', g.id, mid, { requestId: reqId });
  assert.deepEqual([again.status, again.body.replayed, again.body.projectRevision], [200, true, u.body.projectRevision]);
  assert.equal((await project(h, id)).revision, after.revision);
  // The entry says it is undone; a second undo is refused.
  const c = (await h.call('GET', `/motion/chat/${g.id}`)).body;
  assert.equal(c.result.undone.projectRevision, after.revision);
  const second = await undoCall(h, id, 's03', g.id, after);
  assert.deepEqual([second.status, second.body.code], [409, 'already_undone']);
  const listed = (await h.call('GET', `/motion/chat?kind=slide&projectId=${id}`)).body.chats.find((x) => x.id === g.id);
  assert.ok(listed.undone && listed.undo);
  // The top-bar Undo still works normally: it steps back over the inline undo (the change is back).
  const top = await h.call('POST', `/motion/${id}/undo`, { revision: after.revision, version: after.version, operationId: rid() });
  assert.equal(top.status, 200);
  assert.equal(top.body.spec.scenes.find((s) => s.id === 's03').zoom, 2);
});

test('inline undo of an OLDER change keeps later unrelated edits; refused (nothing applied) when the same field changed later', async (t) => {
  const { h, id, v } = await slideSetup(t);
  const a = await applyPatch(h, id, v, { zoom: 2 });
  // Later, unrelated: another slide's length in the review, and this slide's caption position from the chat.
  let cur = await project(h, id);
  const spec = structuredClone(cur.spec);
  spec.scenes.find((s) => s.id === 's02').dur = 4.5;
  const e = await h.call('POST', `/motion/${id}/spec`, { revision: cur.revision, version: cur.version, operationId: rid(), spec });
  assert.equal(e.status, 200, JSON.stringify(e.body));
  await applyPatch(h, id, e.body, { captionTop: true });
  cur = await project(h, id);
  const u = await undoCall(h, id, 's03', a.id, cur);
  assert.equal(u.status, 200, JSON.stringify(u.body));
  const after = await project(h, id);
  const s03 = after.spec.scenes.find((s) => s.id === 's03');
  assert.equal(s03.zoom, v.spec.scenes.find((s) => s.id === 's03').zoom, 'zoom back to before the change');
  assert.equal(s03.captionTop, true, 'the later caption change is kept');
  assert.equal(after.spec.scenes.find((s) => s.id === 's02').dur, 4.5, 'the later review edit is kept');
  assert.equal(after.revision, cur.revision + 1);
  // Conflict: a change whose field was changed again later.
  const b = await applyPatch(h, id, after, { zoom: 2 });
  const c = await applyPatch(h, id, await project(h, id), { zoom: 3 });
  assert.ok(c.result.undo);
  const before = await project(h, id);
  const r = await undoCall(h, id, 's03', b.id, before);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'changed_again');
  const n = before.spec.scenes.filter((s) => s.type === 'step').findIndex((s) => s.id === 's03') + 1;
  assert.equal(r.body.error, `Slide ${n}'s zoom was changed again after this, so this change can't be undone on its own. Use Undo in the top bar.`);
  const still = await project(h, id);
  assert.deepEqual([still.revision, still.version], [before.revision, before.version], 'nothing applied');
  assert.ok(!(await h.call('GET', `/motion/chat/${b.id}`)).body.result.undone);
  // The video changed underneath (stale tokens): refused like the other review routes.
  const stale = await undoCall(h, id, 's03', c.id, { revision: before.revision, version: '0000000000000000' });
  assert.deepEqual([stale.status, stale.body.code, stale.body.conflict], [409, 'conflict', true]);
  // Stepped back by the top-bar Undo already: refused plainly.
  const top = await h.call('POST', `/motion/${id}/undo`, { revision: before.revision, version: before.version, operationId: rid() });
  const rv = await undoCall(h, id, 's03', c.id, top.body);
  assert.deepEqual([rv.status, rv.body.code], [409, 'reverted']);
  // A touched slide that was removed: refused.
  const d = await applyPatch(h, id, top.body, { zoom: 1.5 }, { sceneId: 's02' });
  cur = await project(h, id);
  const removed = { ...structuredClone(cur.spec), scenes: cur.spec.scenes.filter((s) => s.id !== 's02') };
  const rm = await h.call('POST', `/motion/${id}/spec`, { revision: cur.revision, version: cur.version, operationId: rid(), spec: removed });
  assert.equal(rm.status, 200, JSON.stringify(rm.body));
  const gone = await undoCall(h, id, 's02', d.id, rm.body);
  assert.deepEqual([gone.status, gone.body.code], [409, 'slide_removed']);
});

test('inline undo of a scope "all" change reverts every slide it touched, in one new revision', async (t) => {
  const { h, id, v } = await slideSetup(t);
  const steps = v.spec.scenes.filter((s) => s.type === 'step').map((s) => s.id);
  const g = await applyPatch(h, id, v, { zoom: 1 }, { scope: 'all' });
  assert.deepEqual(g.result.undo.slides.map((s) => s.sceneId), steps);
  let cur = await project(h, id);
  const spec = structuredClone(cur.spec);
  spec.scenes.find((s) => s.id === 's02').dur = 5;
  const e = await h.call('POST', `/motion/${id}/spec`, { revision: cur.revision, version: cur.version, operationId: rid(), spec });
  const u = await undoCall(h, id, 's03', g.id, e.body);
  assert.equal(u.status, 200, JSON.stringify(u.body));
  cur = await project(h, id);
  for (const s of cur.spec.scenes) {
    const was = v.spec.scenes.find((x) => x.id === s.id);
    assert.deepEqual(s.zoom, was.zoom, s.id);
    if (s.id !== 's02') assert.deepEqual(s, was, s.id);
  }
  assert.equal(cur.spec.scenes.find((s) => s.id === 's02').dur, 5);
  assert.equal(cur.revision, e.body.revision + 1);
});

test('inline undo of a redraw restores the earlier drawing; refused while that image is gone', async (t) => {
  const draws = [];
  const h = await harness(t, { deps: { draw: fakeDraw(draws) } });
  h.rec.mode = 'blocked';
  const done = await approveAndWait(h);
  assert.equal(done.state, 'ready', JSON.stringify(done.error));
  const id = done.projectId;
  const v = await project(h, id);
  const before = v.spec.scenes.find((s) => s.id === 's02');
  h.replies.push({ text: JSON.stringify({ kind: 'redraw', reason: 'five rows' }) });
  const r2 = await h.call('POST', `/motion/${id}/slides/s02/chat`, { projectRevision: v.revision, projectVersion: v.version, message: 'Show five rows.', requestId: rid() });
  const g = await h.until(r2.body.chatId, h.stateIs('applied', 'refused', 'failed'));
  assert.equal(g.state, 'applied', JSON.stringify(g.error));
  assert.ok(g.result.undo.slides[0].fields.image && g.result.undo.slides[0].fields.drawn);
  const cur = await project(h, id);
  const old = path.join(h.root, before.image), hidden = `${old}.away`;
  fs.renameSync(old, hidden);
  const refused = await undoCall(h, id, 's02', g.id, cur);
  assert.deepEqual([refused.status, refused.body.code], [409, 'asset_missing']);
  assert.match(refused.body.error, /earlier drawing is no longer in this project/);
  assert.equal((await project(h, id)).revision, cur.revision, 'nothing applied');
  fs.renameSync(hidden, old);
  const u = await undoCall(h, id, 's02', g.id, cur);
  assert.equal(u.status, 200, JSON.stringify(u.body));
  const after = await project(h, id);
  assert.deepEqual(after.spec.scenes.find((s) => s.id === 's02'), before, 'the earlier drawing, highlight and provenance');
  assert.deepEqual(after.script.steps, v.script.steps, 'the script step (drawn reason) is back too');
});
test('inline undo: busy video refused before anything is written; GET writes nothing; an older entry without a record uses the review history or hides', async (t) => {
  const { h, id, v } = await slideSetup(t);
  const g = await applyPatch(h, id, v, { zoom: 2 });
  const cur = await project(h, id);
  // Busy: whole-video voicing (M4 hold) and a held review reservation. Nothing is written (chat or project).
  const chats = path.join(h.root, 'out', '_motion', '_chats'), before0 = [filesOf(h.studio.dirOf(id)), filesOf(chats)];
  const chat = createMotionChat({ ...h.deps, projectHeld: () => 'revoice-all' });
  const res = { writeHead(s) { this.status = s; }, end(b) { this.body = JSON.parse(b); }, headersSent: false };
  const body = JSON.stringify({ projectRevision: cur.revision, projectVersion: cur.version, requestId: rid() });
  const req = { method: 'POST', on(ev, fn) { if (ev === 'data') fn(body); if (ev === 'end') fn(); } };
  await chat.handle(req, res, new URL(`http://x/motion/${id}/slides/s03/chat/${g.id}/undo`));
  assert.deepEqual([res.status, res.body.code], [409, 'project_busy']);
  const held = h.studio.reserve(id, 'test');
  const busy = await undoCall(h, id, 's03', g.id, cur);
  held.release();
  assert.deepEqual([busy.status, busy.body.code], [409, 'project_busy']);
  assert.deepEqual([filesOf(h.studio.dirOf(id)), filesOf(chats)], before0, 'a busy refusal writes nothing');
  assert.equal((await project(h, id)).revision, cur.revision);
  assert.equal((await h.call('GET', `/motion/chat/${g.id}`)).body.result.undone, null);
  // An entry from before this feature: no record kept on it. GET computes it from the review history, writing nothing.
  const file = path.join(h.root, 'out', '_motion', '_chats', g.id, 'chat.json');
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const kept = doc.result.undo;
  delete doc.result.undo;
  fs.writeFileSync(file, JSON.stringify(doc));
  const dir = h.studio.dirOf(id);
  const snap = [filesOf(dir), filesOf(path.join(h.root, 'out', '_motion', '_chats'))];
  const got = (await h.call('GET', `/motion/chat/${g.id}`)).body.result.undo;
  assert.equal(got.computed, true);
  assert.deepEqual(got.slides, kept.slides);
  await h.call('GET', `/motion/chat?kind=slide&projectId=${id}`);
  assert.deepEqual([filesOf(dir), filesOf(path.join(h.root, 'out', '_motion', '_chats'))], snap, 'GET wrote nothing');
  // Bad or unknown ids answer plainly.
  assert.equal((await undoCall(h, id, 's03', 'c000000000000', cur)).status, 404);
  assert.equal((await undoCall(h, id, 's02', g.id, cur)).status, 404, 'the change belongs to another slide');
  assert.equal((await h.call('POST', `/motion/${id}/slides/s03/chat/${g.id}/undo`, { projectRevision: cur.revision })).status, 400);
  // Undo it from the computed record; then make the history unusable for another older entry -> no record, hidden.
  const u = await undoCall(h, id, 's03', g.id, cur);
  assert.equal(u.status, 200, JSON.stringify(u.body));
  const g2 = await applyPatch(h, id, await project(h, id), { captionTop: true });
  const doc2 = JSON.parse(fs.readFileSync(path.join(h.root, 'out', '_motion', '_chats', g2.id, 'chat.json'), 'utf8'));
  delete doc2.result.undo;
  fs.writeFileSync(path.join(h.root, 'out', '_motion', '_chats', g2.id, 'chat.json'), JSON.stringify(doc2));
  const top = await project(h, id);
  await h.call('POST', `/motion/${id}/undo`, { revision: top.revision, version: top.version, operationId: rid() });   // removes history/<R>.json
  assert.equal((await h.call('GET', `/motion/chat/${g2.id}`)).body.result.undo, null);
  const none = await undoCall(h, id, 's03', g2.id, await project(h, id));
  assert.deepEqual([none.status, none.body.code], [409, 'no_record']);
});

test('inline undo: a commit whose answer was lost (Studio stopped before the chat recorded it) is settled from the review receipt, never undone twice', async (t) => {
  const { h, id, v } = await slideSetup(t);
  const g = await applyPatch(h, id, v, { zoom: 2 });
  const mid = await project(h, id);
  const u = await undoCall(h, id, 's03', g.id, mid);
  assert.equal(u.status, 200, JSON.stringify(u.body));
  const after = await project(h, id);
  // As if the bridge stopped right after the review commit: the chat still says "started", nothing else.
  const file = path.join(h.root, 'out', '_motion', '_chats', g.id, 'chat.json');
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  doc.undo.status = 'started'; delete doc.result.undone;
  for (const k of Object.keys(doc.requests)) if (doc.requests[k].ack?.undone) delete doc.requests[k];
  fs.writeFileSync(file, JSON.stringify(doc));
  const again = await undoCall(h, id, 's03', g.id, after);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  const now = await project(h, id);
  assert.deepEqual([now.revision, now.version], [after.revision, after.version], 'the review answered from its receipt: no second revision');
  assert.ok((await h.call('GET', `/motion/chat/${g.id}`)).body.result.undone);
});

test('M3 drawn artifacts: a forged, foreign or reused handle never adds or replaces a slide; a real one adds a labelled drawn slide', async (t) => {
  const { h, id, v } = await slideSetup(t);
  const bogus = await h.call('POST', `/motion/${id}/slides`, { revision: v.revision, version: v.version, operationId: rid(), source: 'drawn', afterId: 's02', artifactId: 'a' + '0'.repeat(24) });
  assert.equal(bogus.status, 409); assert.equal(bogus.body.code, 'artifact_unknown');
  const png = sizedPng(160, 90, 'add'), sha256 = crypto.createHash('sha256').update(png).digest('hex');
  const result = { png, sha256, target: { x: 10, y: 10, width: 40, height: 20 }, viewport: { width: 160, height: 90 }, html: '<p data-target>x</p>', reason: 'The capture could not reach this screen: x', references: [] };
  assert.throws(() => h.review.registerDrawnArtifact(id, { operationId: rid(), result: { ...result, sha256: 'b'.repeat(64) } }), /hash/);
  assert.throws(() => h.review.registerDrawnArtifact(id, { operationId: rid(), result: { ...result, viewport: { width: 160, height: 100 } } }), /size/);
  const op = rid();
  const art = h.review.registerDrawnArtifact(id, { operationId: op, result });
  const wrongOp = await h.call('POST', `/motion/${id}/slides`, { revision: v.revision, version: v.version, operationId: rid(), source: 'drawn', afterId: 's02', artifactId: art });
  assert.equal(wrongOp.body.code, 'artifact_unknown', 'the handle is bound to its operation id');
  const ok = await h.call('POST', `/motion/${id}/slides`, { revision: v.revision, version: v.version, operationId: op, source: 'drawn', afterId: 's02', artifactId: art });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const added = ok.body.spec.scenes.find((s) => s.id === ok.body.sceneId);
  assert.equal(added.source, 'drawn'); assert.equal(added.drawn.label, 'Drawn, not captured'); assert.equal(added.narration, '');
  assert.ok(ok.body.review.drawn.some((x) => x.sceneId === added.id));
  const step = ok.body.script.steps.find((s) => s.motionSceneId === added.id);
  assert.deepEqual([step.capture, step.drawn], [false, true]);
  const again = await h.call('POST', `/motion/${id}/slides`, { revision: ok.body.revision, version: ok.body.version, operationId: rid(), source: 'drawn', afterId: 's02', artifactId: art });
  assert.equal(again.body.code, 'artifact_unknown', 'single use');
  await assert.rejects(h.review.replaceDrawn(id, { revision: ok.body.revision, version: ok.body.version, operationId: rid(), sceneId: added.id, artifactId: art }), (e) => e.code === 'artifact_unknown');
  const op2 = rid(), art2 = h.review.registerDrawnArtifact(id, { operationId: op2, result });
  await assert.rejects(h.review.replaceDrawn(id, { revision: ok.body.revision, version: ok.body.version, operationId: op2, sceneId: 's01', artifactId: art2 }), (e) => e.code === 'not_drawn');
});

test('the bridge wires drawing: drawScreen with the strict runner; the draw branch keeps ToolSearch (no --tools) and adds only the given permissions', () => {
  const src = fs.readFileSync(new URL('../tools/ai-bridge.mjs', import.meta.url), 'utf8');
  assert.match(src, /import \{ drawScreen \} from '\.\/motion-chat-drawn\.mjs';/);
  const make = src.indexOf('const motionChat = createMotionChat(');
  const wiring = src.slice(make, src.indexOf('\n});', make));
  assert.match(wiring, /draw: \(input\) => drawScreen\(input, \{ ask: motionChatAsk \}\)/);
  const ask = src.slice(src.indexOf('const motionChatAsk'), src.indexOf('async function motionRecorderSlot'));
  const branch = ask.slice(ask.indexOf(': draw ?'), ask.indexOf('\n  : runClaude(prompt, { strict: true, model: MOTION_MODEL, effort: MOTION_EFFORT, signal, onMeta,\n    ...(tools'));
  assert.match(branch, /strict: true, model: MOTION_MODEL, effort: MOTION_EFFORT/);
  assert.match(branch, /allowedTools: draw\.allowedTools, permissionMode: draw\.permissionMode/);
  assert.doesNotMatch(branch, /builtinTools|restricted|strictMcp|fallback/i);
});

// ---------- continuing past an unreachable screen (owner decision 2026-12-02) ----------
// A scripted recorder: one entry per take. Each take writes its PNGs into its recording (a continued take into the
// SAME folder, as runAiRecord continueRecording does), reports its captures, then either finishes (end frame) or reports
// a blocked screen with its partial captures, exactly like the real recorder's onBlocked.
function scriptedRecord(root, takes, seen) {
  return async (item, opts) => {
    const take = takes[seen.length];
    seen.push({ item, opts });
    opts.modelOptions?.onMeta?.({ model: 'claude-opus-5-5', turns: 1 });
    if (!take) throw new Error('no take scripted');
    if (take.gate) await Promise.race([take.gate, new Promise((r) => opts.signal.addEventListener('abort', r, { once: true }))]);
    if (opts.signal.aborted) throw new Error('cancelled');
    const id = opts.continueRecording || crypto.randomUUID(), dir = path.join(root, 'out', '_recordings', id);
    if (opts.continueRecording) assert.ok(fs.statSync(dir).isDirectory(), 'a continued take writes into the existing recording');
    fs.mkdirSync(dir, { recursive: true });
    const steps = [];
    const shot = (fields) => {
      const captureId = crypto.randomBytes(6).toString('hex'), file = `step_${captureId}.png`;
      fs.writeFileSync(path.join(dir, file), Buffer.concat([PNG, Buffer.from(file)]));
      const route = fields.route || item.start_route;
      const s = { index: steps.length, ...fields, url: `https://app.hadrius.com${route}?company_id=1150`, route, title: '', ts: 1, capture: true, captureId, media: { pre: file } };
      steps.push(s);
      opts.onCapture?.({ captureId, file, action: s.action, index: s.index, planStepId: s.planStepId ?? null });
    };
    for (const c of take.captures || []) shot(c);
    if ('blockedAt' in take) {
      const reason = take.reason || 'the control was not on the page';
      opts.onBlocked?.({ kind: 'blocked_screen', attempted: true, planStepId: take.blockedAt, reason, safetyHold: false, neighbors: steps.map((s) => s.captureId), lastSafeRoute: take.lastSafeRoute || `${item.start_route}?company_id=1150`,
        partial: { recordingId: id, startUrl: `https://app.hadrius.com${item.start_route}?company_id=1150`, steps: structuredClone(steps) } });
      throw new Error(reason);
    }
    shot({ action: 'view', endFrame: true });
    return { script: { name: item.title, title: item.title, recording: { id, recordedAt: 'x' }, environment: { startUrl: `https://app.hadrius.com${item.start_route}?company_id=1150` }, steps } };
  };
}
const EV = (label, line = 60) => ({ verified: true, file: 'apps/hadrius-app/src/pages/coreloop/marketing/Item.tsx', startLine: line, endLine: line + 1, quote: `<Button>${label}</Button>` });
const pstep = (n, action, label, extra = {}) => ({ id: `p${String(n).padStart(2, '0')}`, instruction: `${action === 'type' ? 'Type into' : action === 'view' ? 'Look at' : 'Click'} ${label}.`, label, action, route: '',
  narration: `Line for step ${n}.`, caption: `Caption ${n}`, evidence: EV(label, 10 + n * 5), ...extra });
const multiPlan = (steps) => plan({ steps: [{ ...plan().steps[0], narration: 'Line for step 1.' }, ...steps] });
async function runPlan(h, p) {
  h.replies.push({ text: planReply(p) });
  const a = await h.call('POST', '/motion/chat', { message: 'Show the workflow.', requestId: rid() });
  const g = await h.until(a.body.id, h.stateIs('awaiting_approval', 'failed'));
  assert.equal(g.state, 'awaiting_approval', JSON.stringify(g.error));
  await h.call('POST', `/motion/chat/${g.id}/approve`, { revision: g.revision, planVersion: g.planVersion, settings: SETTINGS, requestId: rid() });
  return g.id;
}
const specOf = (h, done) => JSON.parse(fs.readFileSync(path.join(h.root, 'out', '_motion', '_drafts', done.projectId, 'spec.json'), 'utf8'));
// Every drawing's references are real captures of OTHER steps (never one tied to the drawn step) from this run.
function assertReferences(h, draws) {
  for (const d of draws) {
    assert.ok(d.neighbors.length >= 1 && d.neighbors.length <= 2);
    for (const n of d.neighbors) {
      assert.match(n.file, /out\/_recordings\/[^/]+\/step_[0-9a-f]{12}\.png$/);
      const tagged = h.takes.flatMap((t) => t.captured).find((c) => c.captureId === n.captureId);
      assert.ok(tagged, 'a reference is a capture of this run');
      assert.notEqual(tagged.planStepId, d.blocked.step.id, 'never the drawn step\'s own capture');
    }
  }
}
async function contHarness(t, takes, over = {}) {
  const draws = [], seen = [];
  const h0 = { root: null };
  const record = (item, opts) => {
    const captured = [];
    const wrapped = { ...opts, onCapture: (e) => { captured.push(e); opts.onCapture?.(e); } };
    h0.takes.push({ item, opts, captured });
    return h0.record(item, wrapped);
  };
  h0.takes = [];
  const h = await harness(t, { ...over, deps: { draw: fakeDraw(draws, over.drawOpts), record, ...(over.deps || {}) } });
  h0.record = scriptedRecord(h.root, takes, seen);
  return Object.assign(h, { draws, seen, takes: h0.takes });
}

test('a blocked VIEW/navigation step: it is drawn and the capture continues for real in a new take into the same recording', async (t) => {
  const takes = [
    { captures: [{ action: 'navigate', planStepId: 'p01' }], blockedAt: 'p01', lastSafeRoute: '/marketing?tab=list&company_id=1150', reason: 'the Details tab was not on the page' },
    { captures: [{ action: 'navigate' }, { action: 'click', planStepId: 'p03', target: { name: 'Export' } }] },
  ];
  const h = await contHarness(t, takes);
  const id = await runPlan(h, multiPlan([pstep(2, 'click', 'Details', { route: '' }), pstep(3, 'click', 'Open preview')]));
  const done = await h.until(id, h.stateIs('ready', 'failed', 'clarifying'));
  assert.equal(done.state, 'ready', JSON.stringify(done.error));
  // Two takes: the second resumes at step 3, into the first take's recording, on the last route reached (tenant removed).
  assert.equal(h.seen.length, 2);
  const [first, second] = h.seen;
  assert.equal(first.opts.continueRecording, undefined, 'the first take is a fresh recording');
  assert.equal(first.opts.plan.notes, '');
  assert.deepEqual(first.opts.plan.steps.map((s) => s.id), ['p01', 'p02', 'p03']);
  assert.match(second.opts.continueRecording, /^[0-9a-f-]{36}$/);
  assert.ok(fs.existsSync(path.join(h.root, 'out', '_recordings', second.opts.continueRecording)));
  assert.equal(second.item.start_route, '/marketing?tab=list');
  assert.deepEqual(second.opts.plan.steps.map((s) => s.id), ['p03']);
  assert.match(second.opts.plan.notes, /do not repeat them/);
  assert.equal(second.opts.lockPlan, true);
  // One drawing (step 2), referenced on real captures before AND after it.
  assert.equal(h.draws.length, 1);
  assert.equal(h.draws[0].blocked.step.id, 'p02');
  assert.equal(h.draws[0].neighbors.length, 2);
  assert.match(h.draws[0].neighbors[0].shows, /before this screen/);
  assert.match(h.draws[0].neighbors[1].shows, /after this screen/);
  assertReferences(h, h.draws);
  assert.deepEqual(done.progress.steps.map((s) => s.status), ['done', 'drawn', 'done']);
  assert.ok(done.result.notices.includes('Captured in Academy: steps 1 and 3. Drawn, not captured: step 2.'), JSON.stringify(done.result.notices));
  assert.ok(done.events.some((e) => e.message === 'Step 2 will be drawn. Continuing the capture in Academy from step 3.'));
  // The draft: real captures and the drawn slide in plan order, every approved line on its slide.
  const steps = specOf(h, done).scenes.filter((s) => s.type === 'step');
  assert.deepEqual(steps.map((s) => s.source), ['capture', 'drawn', 'capture', 'capture', 'capture']);
  assert.deepEqual(steps.map((s) => s.narration), ['Line for step 1.', 'Line for step 2.', '', 'Line for step 3.', '']);
  assert.equal(h.py.requests.length, 1);
  assert.equal(h.py.requests[0].recordingId, first.opts.continueRecording ?? second.opts.continueRecording);
});

test('a blocked state-changing step (typing a value): every remaining step is drawn, none captured; drawings stay consistent with earlier ones', async (t) => {
  const takes = [{ captures: [{ action: 'navigate', planStepId: 'p01' }], blockedAt: 'p01', reason: 'the Title field never appeared' }];
  const h = await contHarness(t, takes);
  const id = await runPlan(h, multiPlan([pstep(2, 'type', 'Title'), pstep(3, 'click', 'Save'), pstep(4, 'view', 'the saved item')]));
  const done = await h.until(id, h.stateIs('ready', 'failed', 'clarifying'));
  assert.equal(done.state, 'ready', JSON.stringify(done.error));
  assert.equal(h.seen.length, 1, 'no take continues after an unperformed state-changing step');
  assert.deepEqual(h.draws.map((d) => d.blocked.step.id), ['p02', 'p03', 'p04']);
  assert.equal(h.draws[0].drawnBefore, undefined);
  assert.deepEqual(h.draws[1].drawnBefore.map((x) => x.step.id), ['p02']);
  assert.deepEqual(h.draws[2].drawnBefore.map((x) => x.step.id), ['p02', 'p03']);
  assert.match(h.draws[1].blocked.known, /NOT performed in Academy/);
  assert.match(h.draws[2].blocked.reason, /comes after step 2 .*changes data/);
  assertReferences(h, h.draws);
  const msgs = done.events.map((e) => e.message);
  for (const [i, n] of [[1, 2], [2, 3], [3, 4]]) {
    assert.ok(msgs.includes(`Drawing screen ${i} of 3 from the app's code…`), msgs.join('\n'));
    assert.ok(msgs.includes(`Screen ${n} could not be reached in Academy — drawing it from the app's code (${i} of 3).`));
  }
  assert.ok(msgs.includes('Step 2 changes data and was not performed in Academy, so steps 3 and 4 after it will be drawn too, not captured as if it had happened.'));
  assert.deepEqual(done.progress.steps.map((s) => s.status), ['done', 'drawn', 'drawn', 'drawn']);
  const steps = specOf(h, done).scenes.filter((s) => s.type === 'step');
  assert.deepEqual(steps.map((s) => s.source), ['capture', 'drawn', 'drawn', 'drawn']);
  assert.deepEqual(steps.map((s) => s.narration), ['Line for step 1.', 'Line for step 2.', 'Line for step 3.', 'Line for step 4.']);
  assert.ok(steps.filter((s) => s.source === 'drawn').every((s) => s.drawn.label === 'Drawn, not captured'));
});

test('mixed: a view step drawn, real capture resumes, then a state-changing step is unreachable and the rest is drawn', async (t) => {
  const takes = [
    { captures: [{ action: 'navigate', planStepId: 'p01' }], blockedAt: 'p01' },
    { captures: [{ action: 'navigate' }, { action: 'click', planStepId: 'p03', target: { name: 'Filters' } }], blockedAt: 'p03', reason: 'the Send button stayed disabled' },
  ];
  const h = await contHarness(t, takes);
  const id = await runPlan(h, multiPlan([pstep(2, 'click', 'Details'), pstep(3, 'click', 'Filters'), pstep(4, 'click', 'Send'), pstep(5, 'view', 'the sent campaign')]));
  const done = await h.until(id, h.stateIs('ready', 'failed', 'clarifying'));
  assert.equal(done.state, 'ready', JSON.stringify(done.error));
  assert.equal(h.seen.length, 2);
  assert.deepEqual(h.draws.map((d) => d.blocked.step.id), ['p02', 'p04', 'p05']);
  assert.match(h.draws[1].blocked.reason, /Send button stayed disabled/);
  assertReferences(h, h.draws);
  assert.deepEqual(done.progress.steps.map((s) => s.status), ['done', 'drawn', 'done', 'drawn', 'drawn']);
  assert.ok(done.result.notices.includes('Captured in Academy: steps 1 and 3. Drawn, not captured: steps 2, 4 and 5.'), JSON.stringify(done.result.notices));
  const steps = specOf(h, done).scenes.filter((s) => s.type === 'step');
  assert.deepEqual(steps.map((s) => s.source), ['capture', 'drawn', 'capture', 'capture', 'drawn', 'drawn']);
  for (let n = 1; n <= 5; n++) assert.equal(steps.filter((s) => s.narration === `Line for step ${n}.`).length, 1, `step ${n} keeps its line`);
});

test('more than 6 screens to draw: nothing is drawn, the chat asks; "draw them anyway" lifts the limit for that chat and resumes the kept run', async (t) => {
  const takes = [{ captures: [{ action: 'navigate', planStepId: 'p01' }], blockedAt: 'p01' }];
  const h = await contHarness(t, takes);
  const rest = [pstep(2, 'type', 'Title'), ...[3, 4, 5, 6, 7, 8].map((n) => pstep(n, 'click', `Option ${n}`))];
  const id = await runPlan(h, multiPlan(rest));
  const asked = await h.until(id, h.stateIs('ready', 'failed', 'clarifying'));
  assert.equal(asked.state, 'clarifying', JSON.stringify(asked.error));
  assert.equal(h.draws.length, 0, 'nothing is drawn (or spent) before the person answers');
  assert.equal(h.py.requests.length, 0);
  assert.equal(h.slots.taken, 0, 'the recording browser was given back while waiting');
  const last = asked.messages.at(-1);
  assert.equal(last.kind, 'draw_limit');
  assert.equal(last.text, "7 more screens can't be reached in Academy. Drawing them would make most of this video drawn — add detail, change the plan, or ask me to draw them anyway.");
  assert.ok(h.chat.store.get(id).drawPending.run);
  // The explicit go-ahead: the same approved run continues (no new plan, no new capture of what was captured).
  const asksBefore = h.asks.length;
  const go = await h.call('POST', '/motion/chat', { id, message: 'Please draw them anyway.', revision: asked.revision, requestId: rid() });
  assert.equal(go.status, 202, JSON.stringify(go.body));
  assert.equal(go.body.state, 'drawing');
  const done = await h.until(id, h.stateIs('ready', 'failed', 'clarifying'));
  assert.equal(done.state, 'ready', JSON.stringify(done.error));
  assert.equal(h.asks.length, asksBefore, 'no new plan was asked for');
  assert.equal(h.seen.length, 1, 'nothing was captured again');
  assert.equal(h.draws.length, 7);
  assert.equal(h.chat.store.get(id).drawLimitLifted, true);
  assert.equal(h.chat.store.get(id).drawPending, null);
  const steps = specOf(h, done).scenes.filter((s) => s.type === 'step');
  assert.equal(steps.filter((s) => s.source === 'drawn').length, 7);
  for (let n = 1; n <= 8; n++) assert.equal(steps.filter((s) => s.narration === `Line for step ${n}.`).length, 1);
  // The lift is this chat's only: another chat asks again at 7.
  const h2 = await contHarness(t, [{ captures: [{ action: 'navigate', planStepId: 'p01' }], blockedAt: 'p01' }]);
  const id2 = await runPlan(h2, multiPlan(rest));
  assert.equal((await h2.until(id2, h2.stateIs('ready', 'failed', 'clarifying'))).state, 'clarifying');
});

test('limit: unreachable view steps stop the takes once a 7th drawing would be needed; any other answer plans again', async (t) => {
  const takes = [{ captures: [{ action: 'navigate', planStepId: 'p01' }], blockedAt: 'p01' }, ...[3, 4, 5, 6, 7, 8].map(() => ({ captures: [{ action: 'navigate' }], blockedAt: null }))];
  const h = await contHarness(t, takes);
  const id = await runPlan(h, multiPlan([2, 3, 4, 5, 6, 7, 8, 9].map((n) => pstep(n, 'click', `Tab ${n}`))));
  const asked = await h.until(id, h.stateIs('ready', 'failed', 'clarifying'));
  assert.equal(asked.state, 'clarifying', JSON.stringify(asked.error));
  assert.equal(h.seen.length, 7, 'bounded: each take starts one step later, and the 7th unreachable screen stops the capture');
  assert.deepEqual(h.seen.map((s) => s.opts.plan.steps[0].id), ['p01', 'p03', 'p04', 'p05', 'p06', 'p07', 'p08']);
  assert.equal(h.draws.length, 0);
  assert.equal(h.chat.store.get(id).drawPending.run.next, 8, 'step 9 is still to be tried');
  // New detail instead of "draw them anyway": a new plan, the kept run is dropped, the limit is not lifted.
  h.replies.push({ text: JSON.stringify({ kind: 'clarify', questions: ['Which tab should the video start on?'] }) });
  const more = await h.call('POST', '/motion/chat', { id, message: 'Use the Details tab instead.', revision: asked.revision, requestId: rid() });
  assert.equal(more.status, 202);
  assert.equal(more.body.state, 'thinking');
  const again = await h.until(id, h.stateIs('clarifying', 'failed'));
  assert.equal(again.plan, null);
  assert.equal(h.chat.store.get(id).drawPending, null);
  assert.equal(h.chat.store.get(id).drawLimitLifted, false);
});

test('"draw them anyway" with steps still untried: the capture resumes in Academy first, then every needed screen is drawn', async (t) => {
  const takes = [{ captures: [{ action: 'navigate', planStepId: 'p01' }], blockedAt: 'p01' }, ...[3, 4, 5, 6, 7, 8].map(() => ({ captures: [{ action: 'navigate' }], blockedAt: null })),
    { captures: [{ action: 'navigate' }, { action: 'click', planStepId: 'p09', target: { name: 'Tab 9' } }] }];
  const h = await contHarness(t, takes);
  const id = await runPlan(h, multiPlan([2, 3, 4, 5, 6, 7, 8, 9].map((n) => pstep(n, 'click', `Tab ${n}`))));
  const asked = await h.until(id, h.stateIs('ready', 'failed', 'clarifying'));
  assert.equal(asked.state, 'clarifying');
  const go = await h.call('POST', '/motion/chat', { id, message: 'OK, draw them anyway', revision: asked.revision, requestId: rid() });
  assert.equal(go.body.state, 'capturing');
  const done = await h.until(id, h.stateIs('ready', 'failed', 'clarifying'));
  assert.equal(done.state, 'ready', JSON.stringify(done.error));
  assert.equal(h.seen.length, 8);
  assert.equal(h.seen[7].opts.continueRecording, h.seen[1].opts.continueRecording, 'the same recording throughout');
  assert.deepEqual(h.seen[7].opts.plan.steps.map((s) => s.id), ['p09']);
  assert.equal(h.draws.length, 7);
  assertReferences(h, h.draws);
  const steps = specOf(h, done).scenes.filter((s) => s.type === 'step');
  for (let n = 1; n <= 9; n++) assert.equal(steps.filter((s) => s.narration === `Line for step ${n}.`).length, 1, `step ${n}`);
});

test('more than 15 screens even after "draw them anyway": refused with a plain sentence, nothing drawn or built', async (t) => {
  const h = await contHarness(t, [{ captures: [{ action: 'navigate', planStepId: 'p01' }], blockedAt: 'p01' }]);
  const id = await runPlan(h, multiPlan([pstep(2, 'type', 'Title'), ...Array.from({ length: 15 }, (_, i) => pstep(i + 3, 'click', `Option ${i + 3}`))]));
  const asked = await h.until(id, h.stateIs('ready', 'failed', 'clarifying'));
  assert.equal(asked.state, 'clarifying');
  await h.call('POST', '/motion/chat', { id, message: 'draw them anyway', revision: asked.revision, requestId: rid() });
  const done = await h.until(id, h.stateIs('ready', 'failed'));
  assert.equal(done.state, 'failed');
  assert.equal(done.error.code, 'draw_limit');
  assert.match(done.error.message, /16 screens could not be reached in Academy, more than Studio draws for one video \(15\)/);
  assert.equal(h.draws.length, 0);
  assert.equal(h.py.requests.length, 0);
});

test('cancel while the screens are drawn: the drawing stops and nothing is kept (no draft)', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const h = await contHarness(t, [{ captures: [{ action: 'navigate', planStepId: 'p01' }], blockedAt: 'p01' }], {
    deps: { draw: async (input) => { if (input.blocked.step.id === 'p03') await Promise.race([gate, new Promise((r) => input.signal.addEventListener('abort', r, { once: true }))]); if (input.signal.aborted) throw Object.assign(new Error('No screen was drawn: it was cancelled.'), { code: 'cancelled' }); return fakeDraw([])(input); } },
  });
  const id = await runPlan(h, multiPlan([pstep(2, 'type', 'Title'), pstep(3, 'click', 'Save')]));
  const mid = await h.until(id, (g) => g.state === 'drawing' && g.progress.phase === "Drawing screen 2 of 2 from the app's code…");
  assert.equal(mid.progress.steps.find((s) => s.id === 'p02').status, 'drawn');
  assert.equal(mid.progress.steps.find((s) => s.id === 'p03').status, 'drawing');
  const c = await h.call('POST', `/motion/chat/${id}/cancel`, { revision: mid.revision, requestId: rid() });
  assert.equal(c.body.state, 'cancelling');
  const done = await h.until(id, h.stateIs('cancelled', 'failed', 'ready'));
  release();
  assert.equal(done.state, 'cancelled');
  assert.equal(done.projectId, null);
  assert.equal(h.py.requests.length, 0, 'nothing was built');
  assert.ok(!fs.existsSync(path.join(h.root, 'out', '_motion', '_drafts')) || !fs.readdirSync(path.join(h.root, 'out', '_motion', '_drafts')).some((n) => /^d[0-9a-f]{12}$/.test(n)));
});

test('the capture of one video has a wall-clock budget across its takes', async (t) => {
  let ms = 0, release;
  const gate = new Promise((r) => { release = r; });
  const takes = [{ captures: [{ action: 'navigate', planStepId: 'p01' }], blockedAt: 'p01', gate }, { captures: [] }];
  const h = await contHarness(t, takes, { deps: { clock: () => ms } });
  const id = await runPlan(h, multiPlan([pstep(2, 'click', 'Details'), pstep(3, 'click', 'Open preview')]));
  await h.until(id, () => h.seen.length >= 1);
  ms = 61 * 60 * 1000;
  release();
  const done = await h.until(id, h.stateIs('ready', 'failed', 'clarifying'));
  assert.equal(done.state, 'failed');
  assert.equal(done.error.code, 'capture_budget');
  assert.equal(h.seen.length, 1, 'no further take started');
  assert.equal(h.draws.length, 0);
});

// ---------- live activity: what Claude did, kept on the chat (tools/motion-chat-activity.mjs) ----------
const PROGRESS = [
  { kind: 'turn', text: '' }, { kind: 'thinking', text: 'Find the People page first.' }, { kind: 'note', text: 'Let me look at the marketing list.' },
  { kind: 'tool', tool: 'search_code', count: 'search', text: 'Searching the code for “Assign risk”' },
  { kind: 'turn', text: '' }, { kind: 'tool', tool: 'read_file', count: 'file', text: 'Reading apps/hadrius-app/src/pages/coreloop/marketing/Item.tsx' },
  { kind: 'error', text: 'read_file failed: not found' },
];

test('activity: the plan call\'s live activity is kept on the chat (purpose-tagged, counted) without moving its revision', async (t) => {
  const h = await harness(t);
  h.replies.push({ text: planReply(), progress: PROGRESS });
  const a = await h.call('POST', '/motion/chat', { message: 'Show how to assign a risk score.', requestId: rid() });
  const g = await h.until(a.body.id, h.stateIs('awaiting_approval', 'failed'));
  assert.equal(g.state, 'awaiting_approval');
  assert.equal(typeof h.asks[0].opts.onProgress, 'function');
  assert.deepEqual(g.activity.items.map((i) => [i.kind, i.text, i.purpose]), [
    ['thinking', 'Find the People page first.', 'plan'], ['note', 'Let me look at the marketing list.', 'plan'],
    ['tool', 'Searching the code for “Assign risk”', 'plan'], ['tool', 'Reading apps/hadrius-app/src/pages/coreloop/marketing/Item.tsx', 'plan'],
    ['error', 'read_file failed: not found', 'plan']]);
  assert.deepEqual(g.activity.counts, { files: 1, searches: 1, turns: 2 });
  assert.ok(g.activity.items.every((i) => typeof i.at === 'string'));
  // The same run without activity ends on the same revision: the activity writes are quiet.
  const h2 = await harness(t);
  h2.replies.push({ text: planReply() });
  const b = await h2.call('POST', '/motion/chat', { message: 'Show how to assign a risk score.', requestId: rid() });
  const g2 = await h2.until(b.body.id, h2.stateIs('awaiting_approval', 'failed'));
  assert.equal(g.revision, g2.revision);
  assert.equal(g2.activity, null);
  // A new turn (the person changes the plan) is a new operation: the old activity is not shown as its own.
  h.replies.push({ text: planReply(), gate: new Promise(() => {}) });
  const c = await h.call('POST', '/motion/chat', { id: g.id, revision: g.revision, message: 'Start as an admin.', requestId: rid() });
  assert.equal(c.status, 202);
  const busy = (await h.call('GET', `/motion/chat/${g.id}`)).body;
  assert.equal(busy.state, 'thinking');
  assert.equal(busy.activity, null);
});

test('activity: a failed plan keeps what Claude did; repair turns are tagged with their own purpose', async (t) => {
  const h = await harness(t);
  h.replies.push({ progress: PROGRESS.slice(0, 4), error: new Error('claude CLI timed out after 600s (killed with SIGKILL)') });
  const a = await h.call('POST', '/motion/chat', { message: 'Show how to assign a risk score.', requestId: rid() });
  const g = await h.until(a.body.id, h.stateIs('failed'));
  assert.equal(g.activity.items.length, 3);
  assert.deepEqual(g.activity.counts, { files: 0, searches: 1, turns: 1 });
  // the record on disk has it too (a restart still shows it)
  const disk = JSON.parse(fs.readFileSync(path.join(h.root, 'out', '_motion', '_chats', g.id, 'chat.json'), 'utf8'));
  assert.equal(disk.activity.items.length, 3);
  // an unreadable answer gets the format turn: its items say plan-format
  const h2 = await harness(t);
  h2.replies.push({ text: 'not json', progress: [PROGRESS[2]] }, { text: planReply(), progress: [{ kind: 'note', text: 'Reformatting.' }] });
  const b = await h2.call('POST', '/motion/chat', { message: 'Show how to assign a risk score.', requestId: rid() });
  const g2 = await h2.until(b.body.id, h2.stateIs('awaiting_approval', 'failed'));
  assert.deepEqual(g2.activity.items.map((i) => i.purpose), ['plan', 'plan-format']);
});

test('activity: slide chat entries and drawn screens keep their own activity', async (t) => {
  const { h, id, v } = await slideSetup(t);
  h.replies.push({ text: JSON.stringify({ kind: 'patch', patch: { zoom: 2 } }), progress: [{ kind: 'tool', tool: 'Read', count: 'file', text: 'Reading slide.png' }, { kind: 'note', text: 'The button is top right.' }] });
  const r = await ask1(h, id, v, 'Zoom in on the Assign risk button.');
  const g = await h.until(r.body.chatId, h.stateIs('applied', 'refused', 'failed'));
  assert.equal(g.state, 'applied');
  assert.deepEqual(g.activity.items.map((i) => [i.kind, i.purpose]), [['tool', 'slide'], ['note', 'slide']]);
  assert.deepEqual(g.activity.counts, { files: 1, searches: 0, turns: 0 });
  // drawing: the drawn-screen runner gets onProgress, its items (tagged by drawScreen) land on the create chat
  const draws = [];
  const base = fakeDraw(draws);
  const h2 = await harness(t, { deps: { draw: async (input) => { input.onProgress({ kind: 'tool', count: 'search', text: 'Searching the code for “Assign risk dialog”', purpose: 'draw' }); input.onProgress({ kind: 'note', text: 'Drawing the dialog.', purpose: 'draw-repair' }); return base(input); } } });
  h2.rec.mode = 'blocked';
  const done = await approveAndWait(h2);
  assert.equal(done.state, 'ready', JSON.stringify(done.error));
  assert.deepEqual(done.activity.items.map((i) => [i.text, i.purpose]), [['Searching the code for “Assign risk dialog”', 'draw'], ['Drawing the dialog.', 'draw-repair']]);
});

// ---------------------------------------------------------------- the 34-video re-shoot defects
test('a clarifying question over 300 characters is shortened and asked, never a failed chat', async (t) => {
  const h = await harness(t);
  const long = 'The current code no longer matches the saved lesson. Clicking "New group" opens a "Create new group" sheet with Name, Category, Description and a people picker, and nothing else. ' + 'There is no Group name field and no Onboarding checklist step any more, so the old steps cannot be followed. '.repeat(2) + 'Should the video show the new sheet instead?';
  assert.ok(long.length > 300);
  h.replies.push({ text: JSON.stringify({ kind: 'clarify', questions: [long, 'Admin or employee?'] }) });
  const a = await h.call('POST', '/motion/chat', { message: 'Re-shoot Creating Groups and Custom Permissions.', requestId: rid() });
  const g = await h.until(a.body.id, h.stateIs('clarifying', 'failed'));
  assert.equal(g.state, 'clarifying', JSON.stringify(g.error));
  const [q1, q2] = g.messages.at(-1).questions;
  assert.ok(q1.length <= 300 && q1.startsWith('The current code no longer matches the saved lesson.'), q1);
  assert.equal(q2, 'Admin or employee?');
});

test('steps the person listed that the plan leaves out are named on the plan and in the chat, never dropped silently', async (t) => {
  const h = await harness(t);
  h.replies.push({ text: planReply() });
  const message = ['Steps (narration exactly as given):', '1. navigate /marketing. "Start on the marketing list."', '2. click "Assign risk". "Click Assign risk to score the item."',
    '3. view the "Risk score" field. "The score goes here, from one to five."', '4. click "Save score". "Saving records the score on the item."'].join('\n');
  const a = await h.call('POST', '/motion/chat', { message, requestId: rid() });
  const g = await h.until(a.body.id, h.stateIs('awaiting_approval', 'failed'));
  assert.equal(g.state, 'awaiting_approval', JSON.stringify(g.error));
  assert.deepEqual(g.droppedSteps.map((d) => d.n), [3, 4]);
  assert.match(g.messages.at(-1).text, /Your message listed 4 steps, and this plan leaves out 2 of them: 3 \(view the "Risk score" field.*\); 4 \(click "Save score".*\)\. Reply to ask Claude to add them back, or approve the plan without them\./);
  assert.match(h.asks[0].prompt, /keep every listed step as its own plan step/);
  // A plan that covers every listed step says nothing extra.
  const h2 = await harness(t);
  h2.replies.push({ text: planReply() });
  const b = await h2.call('POST', '/motion/chat', { message: message.split('\n').slice(0, 3).join('\n'), requestId: rid() });
  const g2 = await h2.until(b.body.id, h2.stateIs('awaiting_approval', 'failed'));
  assert.equal(g2.droppedSteps, null);
  assert.doesNotMatch(g2.messages.at(-1).text, /leaves out/);
});

test('a switch step the recorder found already in the asked state gets its own slide and line; the build is not unmapped', async (t) => {
  const h = await harness(t);
  h.rec.mode = 'already';
  const done = await toReady(h);
  assert.equal(done.state, 'ready');
  const script = JSON.parse(fs.readFileSync(path.join(h.root, 'out', '_motion', '_drafts', done.projectId, 'script.json'), 'utf8'));
  const slide = script.steps.find((st) => st.planStepId === 'p02');
  assert.equal(slide.alreadySet, true);
  assert.equal(slide.narration, 'Click Assign risk to score the item.');
});

test('a tenant-fence stop names the request, the other company and the page in the chat', async (t) => {
  const h = await harness(t);
  h.rec.mode = 'tenant';
  const done = await approveAndWait(h);
  assert.equal(done.state, 'failed');
  assert.match(done.error.message, /the recording tried to leave the Hadrius Academy company, so it was stopped \(a GET request to \/x named company 7 instead of 1150\)\. Nothing was built\./);
});
