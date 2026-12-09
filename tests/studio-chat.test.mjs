// Studio page Claude chat (studio-chat.js, KBS_STUDIO_V2=1) in a real Chromium with the REAL unpacked extension loaded and
// a synthetic bridge: every http://127.0.0.1:8787 request is answered here (the M5 chat routes are a small scripted state
// machine the test drives step by step), anything else is aborted or goes to a 503 catch-all proxy. No Claude, no
// ElevenLabs, no network, no live bridge. Screenshots go to ~/.hermes/cache/scratch/chat-*.png.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(ROOT, 'extension');
const SHOTS = path.join(os.homedir(), '.hermes/cache/scratch');
const A = 'el:AAAAAAAAAAAAAAAAAAAA', B = 'el:BBBBBBBBBBBBBBBBBBBB';
const DRAFT = 'd0123456789ab';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAJCAIAAAC0SDtlAAAAEklEQVR4nGNgGAWjYBSMAggAAAQQAAGFP6pVAAAAAElFTkSuQmCC', 'base64');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OLD = 'Record with Claude needs the bridge updated. Restart it to use the chat.';
const INTERRUPTED = 'Studio stopped before this video was ready. Nothing was published. Review the plan before trying again.';
const EVIL = '<img src=x onerror="window.__xss=1">';

const project = (id) => ({ ok: true, id, revision: 0, version: '0000000000000001', video: { kind: 'draft', title: 'Demo', steps: 3 },
  spec: { version: 2, name: 'Demo', language: 'en', captions: 'narration', voice: A, scenes: [
    { id: 'title', type: 'title', title: 'Demo', kicker: 'Marketing', dur: 3.4 },
    ...['One.', 'Two.', 'Three.'].map((t, i) => ({ id: `s0${i + 1}`, type: 'step', image: `img${i + 1}`, narration: t, caption: t, audioText: t, audio: `take-${i}`, audioDur: 1, dur: 4, target: null, zoom: null, overlays: [] }))] },
  costs: { version: 1, provider: 'elevenlabs', characters: 12, entries: [] }, history: { canUndo: false, count: 0 },
  review: { busy: null, error: null, pending: [], uncertain: [], drawn: [] }, render: null, job: { status: 'idle' }, save: null });

const PLAN = {
  title: 'Add a team member', module: 'Marketing', start_route: '/people', start_route_evidence: { verified: true, file: 'src/routes.tsx', startLine: 40, endLine: 41, quote: "path: '/people'" },
  summary: `An admin adds a new team member from People. ${EVIL}`, prerequisites: ['Signed in to Hadrius Academy as an admin'],
  steps: [
    { id: 'p01', instruction: 'Open People', label: 'People', action: 'click', route: '/people', narration: 'Start on the People page.', caption: 'Open People', evidence: { verified: true, file: 'src/pages/People.tsx', startLine: 12, endLine: 30, quote: '<Button>Add member</Button>' } },
    { id: 'p02', instruction: 'Click Add member', label: 'Add member', action: 'click', route: '/people', narration: 'Click Add member to open the form.', caption: 'Add member', evidence: { verified: true, file: 'src/pages/People.tsx', startLine: 31, endLine: 44, quote: 'onClick={openAdd}' } },
    { id: 'p03', instruction: 'Fill in the name and save', label: 'Save', action: 'type', route: '/people/new', narration: 'Type the name, then save.', caption: 'Save the member', evidence: { verified: true, file: 'src/pages/AddMember.tsx', startLine: 5, endLine: 22, quote: 'handleSave' } },
  ],
  completion: 'The new member appears in the list.', grounding: { source: 'codebase' },
};

function fakeBridge() {
  const s = { enabled: true, old: false, requests: [], chats: {}, n: 0, project: project(DRAFT) };
  const iso = () => new Date().toISOString();
  const bump = (p) => { p.revision++; p.version = String(p.revision + 1).padStart(16, '0'); p.history = { canUndo: true, count: p.history.count + 1 }; };
  const ev = (c, kind, message, extra = {}) => { c.events.push({ seq: ++c.seq, at: iso(), kind, stepId: null, message, status: null, ...extra }); c.updatedAt = iso(); };
  const view = (c, after) => ({ ok: true, id: c.id, kind: c.kind, revision: c.revision, state: c.state, messages: c.messages, plan: c.plan, planVersion: c.planVersion, droppedSteps: c.droppedSteps || null, settings: c.settings || null,
    approval: c.approval || null, progress: c.progress, events: after === null ? c.events.slice(-100) : c.events.filter((e) => e.seq > after), eventsTruncated: false, lastSeq: c.seq,
    projectId: c.projectId || null, sceneId: c.sceneId || null, projectRevision: c.projectRevision ?? null, projectVersion: c.projectVersion ?? null, result: c.result || null, error: c.error || null,
    modelEvidence: [], cancelRequested: !!c.cancelRequested, model: { name: 'claude-opus-5-5', effort: 'high' }, createdAt: c.createdAt, updatedAt: c.updatedAt, activity: c.activity || null,
    ...(c.video ? { video: structuredClone(c.video) } : {}) });
  const newChat = (kind, text) => { const id = `c${String(++s.n).padStart(12, '0')}`; const c = { id, kind, revision: 1, state: 'thinking', messages: [{ role: 'user', text, at: iso() }], plan: null, planVersion: null, progress: { phase: 'Reading the request', steps: [] }, events: [], seq: 0, createdAt: iso(), updatedAt: iso() }; s.chats[id] = c; s.last = c; return c; };
  // the scripted transitions the test drives
  s.toClarifying = (c = s.last) => { c.state = 'clarifying'; const qs = ['Which role should the video start as: admin or employee?']; c.messages.push({ role: 'assistant', kind: 'questions', text: qs.join('\n'), questions: qs, at: iso() }); ev(c, 'phase', 'Waiting for your answer'); };
  s.toPlan = (c = s.last) => { c.state = 'awaiting_approval'; c.plan = structuredClone(PLAN); c.planVersion = `pv${c.revision}abcdef`; c.messages.push({ role: 'assistant', kind: 'plan', text: 'Here is the plan. Check the steps and narration, choose the settings, then approve it to start the capture in Hadrius Academy.', at: iso() }); c.progress = { phase: 'Waiting for your approval', steps: PLAN.steps.map((x) => ({ id: x.id, instruction: x.instruction, status: 'pending' })) }; ev(c, 'phase', 'Waiting for your approval'); };
  s.capture = (stepId, c = s.last) => { c.progress.steps = c.progress.steps.map((x) => (x.id === stepId ? { ...x, status: 'captured' } : x)); ev(c, 'capture', `Captured a screen for ${stepId}.`, { stepId, status: 'captured' }); };
  s.toBuilding = (c = s.last) => { c.state = 'building'; c.progress.steps = c.progress.steps.map((x) => ({ ...x, status: 'done' })); c.progress.phase = 'Building the video'; c.progress.build = { phase: 'Voicing narration', lines: { done: 1, total: 3 }, characters: 120, creditsLeft: 5000, spent: 40 }; ev(c, 'build', 'Voicing narration'); };
  s.toReady = (c = s.last) => { c.state = 'ready'; c.projectId = DRAFT; c.result = { projectId: DRAFT, spent: 120, notices: [] }; c.progress.build = { ...c.progress.build, lines: { done: 3, total: 3 }, spent: 120 }; ev(c, 'state', 'The video is ready to review.', { status: 'ready' }); };
  s.fail = (state, message, c = s.last) => { c.state = state; c.error = { code: state, message }; ev(c, 'state', message, { status: state }); };
  s.finishSlide = (outcome, c = s.last) => {
    if (outcome === 'undoable') {
      // like the real bridge: the change's before-values are recorded on the entry (result.undo)
      const p = s.project, sc = p.spec.scenes.find((x) => x.id === c.sceneId), zoom = (s.zoomStep = (s.zoomStep || 1) + 0.5);
      const fields = { zoom: { ...(sc.zoom == null ? {} : { before: sc.zoom }), after: zoom }, target: { ...(sc.target == null ? {} : { before: sc.target }), after: { x: 10, y: 10, width: 40, height: 20 } } };
      if (sc.zoom === null) fields.zoom.before = null;
      if (sc.target === null) fields.target.before = null;
      sc.target = { x: 10, y: 10, width: 40, height: 20 }; sc.zoom = zoom; bump(p);
      c.state = 'applied'; c.result = { projectRevision: p.revision, projectVersion: p.version, sceneId: c.sceneId, kind: 'patch', scope: 'slide', undoAvailable: true, changed: ['target', 'zoom'], slides: [c.sceneId], warnings: [],
        undo: { revision: p.revision, projectId: DRAFT, slides: [{ sceneId: c.sceneId, fields }] } };
      ev(c, 'state', 'The slide was changed.', { status: 'applied' });
      return;
    }
    if (outcome === 'applied') {
      const p = s.project, sc = p.spec.scenes.find((x) => x.id === c.sceneId);
      sc.target = { x: 10, y: 10, width: 40, height: 20 }; sc.zoom = 1.6; bump(p);
      c.state = 'applied'; c.result = { projectRevision: p.revision, projectVersion: p.version, sceneId: c.sceneId, kind: 'patch', undoAvailable: true, changed: ['target', 'zoom'], warnings: [] };
      ev(c, 'state', 'The slide was changed.', { status: 'applied' });
    } else if (outcome === 'applied-all') {
      // scope "all": the bridge changed the zoom on every step slide in one transaction
      const p = s.project, ids = p.spec.scenes.filter((x) => x.type === 'step').map((x) => x.id);
      for (const x of p.spec.scenes) if (x.type === 'step') x.zoom = 1;
      bump(p);
      c.state = 'applied'; c.result = { projectRevision: p.revision, projectVersion: p.version, sceneId: c.sceneId, kind: 'patch', scope: 'all', undoAvailable: true, changed: ['zoom'], slides: ids, warnings: [] };
      ev(c, 'state', `Changed on ${ids.length} slides.`, { status: 'applied' });
    } else { c.state = 'refused'; c.error = { code: 'refuse', message: 'This slide was not changed: Claude could not find that button on this screenshot.' }; ev(c, 'state', c.error.message, { status: 'refused' }); }
  };
  s.seed = (over) => { const c = newChat(over.kind || 'create', over.text || 'Seeded request'); delete over.text; Object.assign(c, over); return c; };
  s.answer = (method, url, body) => {
    s.requests.push({ method, path: url.pathname + url.search, body, at: Date.now() });
    const p0 = url.pathname;
    if (p0 === '/voices') return { body: { ok: true, voices: [{ value: A, label: 'Elena', available: true }, { value: B, label: 'Josh', available: true }, { value: 'say:Samantha', label: 'Samantha (Mac)', available: true }, { value: 'el:CCCCCCCCCCCCCCCCCCCC', label: 'Not on this Mac', available: false }], default: B, elevenLabsCredits: { remaining: 5000 } } };
    if (p0 === '/resolve-module') return { body: { ok: true, module: body?.script?.module || null, modules: ['Marketing', 'Testing Program'] } };
    if (p0 === '/version') return { body: { ok: true, version: '0.1.0+7.abcdef0' } };
    if (p0 === '/pylon/articles') return { body: { ok: true, modules: {} } };
    if (!p0.startsWith('/motion')) return { status: 503, body: { ok: false, error: 'offline' } };
    if (p0 === '/motion') return { body: { ok: true, enabled: s.enabled, items: [], job: s.savedAs && (s.savePolls || 0) <= 3 ? { name: 'Demo', status: 'rendering', phase: 'Rendering', frames: { done: 120 * (s.savePolls || 1), total: 480 } } : { status: 'idle' } } };
    if (!s.enabled) return { body: { ok: true, enabled: false } };
    const parts = p0.split('/').slice(2);
    if (parts[0] === 'chat' || (parts[1] === 'slides' && parts[3] === 'chat')) {
      if (s.old) return { status: 404, body: { ok: false, error: 'No rendered video with that name on this Mac.' } };
      if (parts[0] === 'chat' && parts.length === 1 && method === 'GET') {
        const kind = url.searchParams.get('kind'), pid = url.searchParams.get('projectId');
        const clip = (t) => { const x = String(t || '').replace(/\s+/g, ' ').trim(); return x.length <= 80 ? x : `${x.slice(0, 79).replace(/\s+\S*$/, '')}…`; };
        const rows = Object.values(s.chats).filter((c) => !c.hidden && (!kind || c.kind === kind) && (!pid || c.projectId === pid)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        return { body: { ok: true, enabled: true, more: false, chats: rows.slice(0, 50).map((c) => ({ id: c.id, kind: c.kind, title: clip(c.plan?.title) || clip(c.messages.find((m) => m.role === 'user')?.text) || 'Untitled conversation',
          state: c.state, revision: c.revision, updatedAt: c.updatedAt, createdAt: c.createdAt, projectId: c.projectId || null, sceneId: c.sceneId || null, messages: c.messages.length,
          ...(c.video ? { video: { ...structuredClone(c.video), publishedCurrent: null, pylonIsDraft: null } } : {}),
          ...(c.kind === 'slide' ? { request: c.messages[0].text, error: c.error?.message || null, changed: c.result?.changed || [], slides: c.result?.slides || [], scope: c.result?.scope || null, notices: c.result?.warnings || [], undo: c.result?.undo || null, undone: c.result?.undone || null } : {}) })) } };
      }
      if (parts[0] === 'chat' && parts.length === 2 && method === 'DELETE') {
        const c = s.chats[parts[1]];
        if (!c) return { status: 404, body: { ok: false, code: 'not_found', error: 'There is no conversation with that id on this Mac.' } };
        if (!['ready', 'cancelled', 'failed', 'interrupted', 'applied', 'refused'].includes(c.state)) return { status: 409, body: { ok: false, code: 'busy', error: 'Nothing was removed: this conversation is still working or waiting for you.' } };
        if (c.revision !== body.revision) return { status: 409, body: { ok: false, code: 'stale', error: 'Nothing was removed: this conversation changed. Reload the list first.' } };
        c.hidden = true; c.revision++;
        return { body: { ok: true, id: c.id, revision: c.revision, state: c.state, hidden: true } };
      }
      if (parts[0] === 'chat' && parts.length === 1) {
        if (body.id) {
          const c = s.chats[body.id];
          if (!['clarifying', 'awaiting_approval', 'failed', 'interrupted'].includes(c.state)) return { status: 409, body: { ok: false, code: 'busy', error: 'Nothing was sent: this conversation is still working.' } };
          if (c.revision !== body.revision) return { status: 409, body: { ok: false, code: 'stale', error: 'Nothing was sent: this conversation changed. Reload it and send your message again.' } };
          c.messages.push({ role: 'user', text: body.message, at: iso() }); c.revision++; c.state = 'thinking'; c.plan = null; c.planVersion = null; c.error = null; c.progress = { phase: 'Reading your answer', steps: [] }; ev(c, 'phase', 'Reading your answer');
          return { status: 202, body: { ok: true, id: c.id, revision: c.revision, state: 'thinking' } };
        }
        const c = newChat('create', body.message);
        return { status: 202, body: { ok: true, id: c.id, revision: 1, state: 'thinking' } };
      }
      if (parts[0] === 'chat' && parts.length === 2) {
        const c = s.chats[parts[1]];
        if (!c) return { status: 404, body: { ok: false, code: 'not_found', error: 'There is no conversation with that id on this Mac.' } };
        return { body: view(c, url.searchParams.has('after') ? Number(url.searchParams.get('after')) : null) };
      }
      if (parts[0] === 'chat' && parts[2] === 'approve') {
        const c = s.chats[parts[1]];
        if (c.state !== 'awaiting_approval') return { status: 409, body: { ok: false, code: 'not_awaiting', error: 'Nothing was approved: there is no plan waiting for approval.' } };
        if (c.revision !== body.revision || c.planVersion !== body.planVersion) return { status: 409, body: { ok: false, code: 'stale', error: 'Nothing was approved: the plan changed. Review the plan again before approving it.' } };
        c.revision++; c.state = 'capturing'; c.settings = body.settings; c.approval = { planVersion: c.planVersion, approvalVersion: 'av1', at: iso() };
        c.messages.push({ role: 'user', kind: 'approval', text: 'Approved the plan and settings.', at: iso() }); c.progress.phase = 'Capturing in Hadrius Academy'; ev(c, 'phase', 'Approved. Starting the capture in Hadrius Academy.');
        return { status: 202, body: { ok: true, id: c.id, revision: c.revision, state: 'capturing', approvalVersion: 'av1', projectId: null } };
      }
      if (parts[0] === 'chat' && parts[2] === 'cancel') {
        const c = s.chats[parts[1]];
        c.revision++; c.cancelRequested = true; c.state = 'cancelling'; ev(c, 'state', 'Stopping…', { status: 'cancelling' });
        return { body: { ok: true, id: c.id, revision: c.revision, state: 'cancelling', projectId: null } };
      }
      // POST /motion/:id/slides/:sceneId/chat/:chatId/undo (the inline Undo of one change)
      if (parts[1] === 'slides' && parts[3] === 'chat' && parts[5] === 'undo') {
        const c = s.chats[parts[4]], p = s.project;
        s.undos = (s.undos || 0) + 1;
        if (!c?.result?.undo) return { status: 409, body: { ok: false, code: 'no_record', error: 'Nothing was undone.' } };
        if (c.result.undone) return { status: 409, body: { ok: false, code: 'already_undone', error: 'Nothing was undone: this change was already undone.' } };
        if (body.projectRevision !== p.revision || body.projectVersion !== p.version) return { status: 409, body: { ok: false, code: 'conflict', error: 'Nothing was undone: this video changed. Reload it and try again.' } };
        const done = () => {
          for (const sl of c.result.undo.slides) { const sc = p.spec.scenes.find((x) => x.id === sl.sceneId); for (const [k, f] of Object.entries(sl.fields)) { if ('before' in f) sc[k] = f.before; else delete sc[k]; } }
          bump(p);
          c.result.undone = { projectRevision: p.revision, projectVersion: p.version };
          return { body: { ok: true, chatId: c.id, undone: true, projectRevision: p.revision, projectVersion: p.version } };
        };
        return s.undoGate ? s.undoGate.then(done) : done();
      }
      // POST /motion/:id/slides/:sceneId/chat
      const p = s.project;
      if (body.projectRevision !== p.revision || body.projectVersion !== p.version) return { status: 409, body: { ok: false, code: 'conflict', error: 'Nothing was sent: this video changed. Reload it before asking about a slide.' } };
      const c = newChat('slide', body.message);
      Object.assign(c, { projectId: parts[0], sceneId: parts[2], projectRevision: p.revision, projectVersion: p.version, progress: { phase: 'Asking Claude about this slide', steps: [] } });
      return { status: 202, body: { ok: true, chatId: c.id, revision: 1, state: 'thinking', projectId: parts[0], sceneId: parts[2], projectRevision: p.revision, projectVersion: p.version } };
    }
    if (p0 === '/motion/open' && method === 'GET' && !url.searchParams.get('name')) return { body: { ok: true, enabled: true, items: [] } };
    if (p0 === '/motion/open' && s.savedAs) return { body: method === 'GET' ? { ok: true, outcome: 'ready', name: s.savedAs } : { ok: true, outcome: 'opened', id: s.savedAs, sentence: 'The Motion project of this video is on this Mac.' } };
    if (s.savedAs && parts[0] === s.savedAs && parts[1] === 'revoice-all') return { body: { ok: true, voice: A, locked: null, voices: [] } };
    const [id, action] = parts;
    if (action === 'preview') return { type: 'text/html', body: '<!doctype html><title>Silent preview fixture</title>' };
    if (action === 'img') return { type: 'image/png', raw: PNG };
    // Save on this Mac: the draft is renamed to its title; the draft id then redirects to the saved name.
    if (id === DRAFT && s.savedAs && method === 'GET' && !action) {
      // the first polls while saving show the render running (frames from GET /motion), then the redirect
      if ((s.savePolls = (s.savePolls || 0) + 1) <= 3) return { body: { ...s.project, save: { operationId: 'op-save', status: 'running', phase: 'Rendering' } } };
      return { body: { ok: true, redirect: s.savedAs } };
    }
    if (id === DRAFT && action === 'save') { s.savedAs = 'Demo'; return { body: { ok: true, operationId: body.operationId || 'op-save', save: { operationId: body.operationId || 'op-save', status: 'running' } } }; }
    if (s.savedAs && id === s.savedAs && method === 'GET' && !action) return { body: { ...s.project, id: s.savedAs, video: { ...s.project.video, kind: 'saved' } } };
    if (id !== DRAFT) return { status: 404, body: { ok: false, error: 'not found' } };
    const p = s.project;
    if (method === 'GET' && !action) return { body: p };
    if (action === 'spec') {
      if (body.revision !== p.revision) return { status: 409, body: { ok: false, code: 'conflict', error: 'This video was not changed: it was edited somewhere else.' } };
      const keep = new Map(p.spec.scenes.map((x) => [x.id, x]));
      p.spec.scenes = body.spec.scenes.map((x) => ({ ...keep.get(x.id), ...x }));
      bump(p);
      return { body: p };
    }
    return { status: 409, body: { ok: false, error: `unexpected ${method} ${p0}` } };
  };
  return s;
}

async function launch(t, bridge) {
  const escaped = [];
  const proxy = http.createServer((req, res) => { escaped.push(`${req.method} ${req.url}`); res.writeHead(503, { 'Access-Control-Allow-Origin': '*' }); res.end('{"ok":false}'); });
  proxy.on('connect', (req, sock) => { sock.on('error', () => {}); sock.end('HTTP/1.1 403 Forbidden\r\n\r\n'); });
  proxy.on('connection', (sock) => sock.on('error', () => {}));
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'studio-chat-test-'));
  const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: true, viewport: { width: 1440, height: 900 },
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, `--proxy-server=http://127.0.0.1:${proxy.address().port}`, '--proxy-bypass-list=<-loopback>', '--disable-background-networking', '--disable-component-update'] });
  t.after(async () => { await ctx.close(); proxy.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const errors = [];
  await ctx.route('**/*', async (route) => {
    const req = route.request(), u = req.url();
    if (/^(chrome-extension|data|blob):|^about:blank/.test(u)) return route.continue();
    if (!u.startsWith('http://127.0.0.1:8787/')) return route.abort();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,DELETE' } });
    const a = await bridge.answer(req.method(), new URL(u), req.postData() ? JSON.parse(req.postData()) : undefined);
    return route.fulfill({ status: a.status || 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: a.type || 'application/json', body: a.raw || (a.type ? a.body : JSON.stringify(a.body)) });
  });
  ctx.on('page', (p) => { p.on('pageerror', (e) => errors.push(e.message)); p.on('dialog', (d) => d.accept()); });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const id = sw.url().split('/')[2];
  const page = async (file, width = 1440, height = 900) => { const p = await ctx.newPage(); p.on('pageerror', (e) => errors.push(e.message)); await p.setViewportSize({ width, height }); await p.goto(`chrome-extension://${id}/${file}`); return p; };
  return { ctx, sw, id, page, errors, escaped, muts: () => bridge.requests.filter((r) => r.method !== 'GET') };
}
const until = (page, fn, arg, timeout = 15000) => page.waitForFunction(fn, arg, { timeout });
const text = (page, sel) => page.evaluate((s) => document.querySelector(s)?.innerText || '', sel);
async function shots(page, name) {
  for (const [w, h] of [[1440, 900], [1280, 800]]) {
    await page.setViewportSize({ width: w, height: h }); await sleep(350);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert.ok(over <= 0, `${name} ${w}: horizontal overflow ${over}`);
    await page.screenshot({ path: path.join(SHOTS, `chat-${name}-${w}.png`) });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}
const chatGets = (bridge) => bridge.requests.filter((r) => r.method === 'GET' && r.path.startsWith('/motion/chat/'));

test('Record with Claude: describe -> clarify (choices) -> plan + settings -> approve -> capture (reload resumes) -> build -> ready opens the Editor', async (t) => {
  const bridge = fakeBridge(), env = await launch(t, bridge);
  const studio = await env.page('studio.html#create');
  await until(studio, () => !document.querySelector('#svCreate').hidden && window.studioChat);
  assert.equal(await studio.locator('#ccHero').isVisible(), true);
  assert.equal(await studio.locator('#svIdle').isVisible(), true);
  await shots(studio, 'create-empty');
  // describe
  await studio.click('.cc-chip >> nth=0');
  assert.equal(await studio.locator('#ccText').inputValue(), 'How an admin adds a team member');
  await studio.press('#ccText', 'Enter');
  await until(studio, () => document.querySelector('#ccLog .cc-thinking'));
  assert.deepEqual(env.muts().map((m) => [m.path, Object.keys(m.body).sort().join()]), [['/motion/chat', 'message,requestId']]);
  assert.match(env.muts()[0].body.requestId, /^[0-9a-f-]{36}$/);
  assert.equal(await studio.locator('#ccSend').isDisabled(), true);
  await sleep(2200);
  assert.match(await text(studio, '#ccLog .cc-thinking'), /Claude is thinking · 0:0[1-9]/);
  assert.deepEqual(await studio.evaluate(() => { const i = document.querySelector('#ccLog .cc-thinking img.cc-claude-mark'); return [i?.getAttribute('src'), i?.complete && i.naturalWidth > 0, i?.offsetWidth]; }), ['icons/status/claude-connected.svg', true, 18]);
  await studio.locator('#ccLog .cc-thinking').screenshot({ path: path.join(process.env.HOME, '.hermes/cache/scratch/chat-thinking-mark.png') }).catch(() => {});
  assert.equal(await env.sw.evaluate(async () => (await chrome.storage.local.get('studioChat')).studioChat.id), bridge.last.id);
  // clarifying: the question with its choices
  bridge.toClarifying();
  await until(studio, () => document.querySelectorAll('#ccLog .cc-choice').length === 2);
  assert.deepEqual(await studio.$$eval('#ccLog .cc-choice', (b) => b.map((x) => x.textContent)), ['admin', 'employee']);
  assert.equal(await studio.locator('#ccLog .cc-thinking').count(), 0);
  await shots(studio, 'clarifying');
  // polite polling: a pause between GETs while thinking, none while waiting for the answer
  const gets = chatGets(bridge).map((r) => r.at);
  const gaps = gets.slice(1).map((x, i) => x - gets[i]).filter((g) => g > 50);
  assert.ok(gaps.length && Math.min(...gaps) >= 900, `poll gaps ${gaps}`);
  const idleBefore = chatGets(bridge).length; await sleep(2500);
  assert.equal(chatGets(bridge).length, idleBefore, 'no polling while Claude waits for the answer');
  assert.ok(chatGets(bridge).some((r) => /\?after=\d+$/.test(r.path)), 'events read with ?after=seq');
  await studio.click('#ccLog .cc-choice:text("admin")');
  await until(studio, () => document.querySelector('#ccLog .cc-thinking'));
  const cont = env.muts().at(-1);
  assert.deepEqual([cont.path, cont.body.id, cont.body.revision, cont.body.message], ['/motion/chat', bridge.last.id, 1, 'Which role should the video start as: admin or employee? admin']);
  // the plan and the settings
  bridge.toPlan();
  await until(studio, () => !document.querySelector('#ccPlan').hidden && document.querySelector('#ccVoice')?.options.length === 2);
  assert.equal(await studio.locator('#svIdle').isVisible(), false);
  const plan = await studio.evaluate(() => ({ title: document.querySelector('.cc-plan .cc-title').textContent, steps: [...document.querySelectorAll('.cc-plan .cc-step')].map((li) => li.querySelector('.cc-instr').textContent),
    narr: document.querySelector('.cc-plan .cc-step .cc-line').textContent, src: document.querySelector('.cc-plan .cc-src summary').title, summary: document.querySelector('.cc-summary').textContent, imgs: document.querySelectorAll('.cc-plan img').length,
    voices: [...document.querySelector('#ccVoice').options].map((o) => o.value), voice: document.querySelector('#ccVoice').value, module: document.querySelector('#ccModule').value, modules: [...document.querySelector('#ccModule').options].map((o) => o.value) }));
  assert.deepEqual(plan, { title: 'Add a team member', steps: ['Open People', 'Click Add member', 'Fill in the name and save'], narr: 'NarrationStart on the People page.', src: 'src/pages/People.tsx:12-30',
    summary: PLAN.summary, imgs: 0, voices: [A, B], voice: B, module: 'Marketing', modules: ['Marketing', 'Testing Program'] });
  assert.equal(await studio.evaluate(() => window.__xss), undefined);
  await studio.click('.cc-plan .cc-src summary >> nth=0');
  assert.match(await text(studio, '.cc-plan .cc-src[open]'), /People\.tsx:12-30[\s\S]*Add member/);
  await shots(studio, 'plan');
  // Spanish is video only (the New video card's rule); back to English, Josh -> Elena
  await studio.selectOption('#ccLanguage', 'es');
  assert.deepEqual(await studio.evaluate(() => [document.querySelector('#ccOutput').disabled, document.querySelector('#ccOutput').value]), [true, 'video']);
  await studio.selectOption('#ccLanguage', 'en');
  await studio.selectOption('#ccVoice', A);
  await studio.selectOption('#ccOutput', 'video+article');
  await studio.click('#ccChange');
  assert.equal(await studio.evaluate(() => document.activeElement.id), 'ccText');
  await studio.click('#ccApprove');
  await until(studio, () => document.querySelector('#ccCancel'));
  const ap = env.muts().at(-1);
  assert.equal(ap.path, `/motion/chat/${bridge.last.id}/approve`);
  assert.deepEqual({ ...ap.body, requestId: 'x' }, { revision: 2, planVersion: 'pv2abcdef', settings: { language: 'en', voice: A, output: 'video+article', module: 'Marketing' }, requestId: 'x' });
  // capture progress
  bridge.capture('p01');
  await until(studio, () => document.querySelector('.cc-progress [data-step=p01] .cc-status')?.textContent === 'Captured');
  assert.deepEqual(await studio.$$eval('.cc-progress .cc-status', (x) => x.map((s) => s.textContent)), ['Captured', 'Waiting', 'Waiting']);
  await shots(studio, 'capturing');
  // reload mid-capture: the chat comes back from storage and polling resumes
  await studio.reload();
  await until(studio, () => document.querySelectorAll('.cc-progress .cc-status').length === 3);
  bridge.capture('p02');
  await until(studio, () => document.querySelector('.cc-progress [data-step=p02] .cc-status')?.textContent === 'Captured');
  assert.match(await text(studio, '#ccLog'), /How an admin adds a team member[\s\S]*Approved the plan and settings/);
  // build
  bridge.toBuilding();
  await until(studio, () => /voiced 1 of 3 lines/.test(document.querySelector('.cc-build')?.textContent || ''));
  assert.match(await text(studio, '.cc-build'), /120 ElevenLabs characters[\s\S]*5,000 characters left[\s\S]*40 characters have been charged/);
  // ready -> the Editor opens on the draft
  bridge.toReady();
  await until(studio, () => !document.querySelector('#svEditor').hidden && window.studioCurrentReview()?.id === 'd0123456789ab' && document.querySelectorAll('#svStrip .rv-thumb').length === 3);
  assert.match(studio.url(), /#editor=d0123456789ab$/);
  const after = chatGets(bridge).length; await sleep(2500);
  assert.equal(chatGets(bridge).length, after, 'polling stops on a terminal state');
  // a reload does not open it again by itself, but the chat shows it is ready
  await studio.evaluate(() => history.replaceState(null, '', '#create'));
  await studio.reload();
  await until(studio, () => document.querySelector('#ccLog .cc-ok'));
  assert.equal(await studio.evaluate(() => document.querySelector('#svEditor').hidden), true);
  assert.equal(await studio.locator('#ccNew').isVisible(), true);
  assert.ok(env.escaped.filter((x) => x.includes('127.0.0.1:8787')).length === 0);
  assert.deepEqual(env.errors, []);
});

test('cancel, interrupted and failed: the sentence and a way to continue', async (t) => {
  const bridge = fakeBridge(), env = await launch(t, bridge);
  const studio = await env.page('studio.html#create');
  await until(studio, () => window.studioChat && !document.querySelector('#svCreate').hidden);
  await studio.fill('#ccText', 'Show how to send an attestation');
  await studio.click('#ccSend');
  await until(studio, () => document.querySelector('#ccLog .cc-thinking'));
  bridge.toPlan();
  await until(studio, () => document.querySelector('#ccApprove') && !document.querySelector('#ccApprove').disabled);
  await studio.click('#ccApprove');
  await until(studio, () => document.querySelector('#ccCancel'));
  await studio.click('#ccCancel');
  await until(studio, () => document.querySelector('#ccCancel')?.textContent === 'Stopping…' && document.querySelector('#ccCancel').disabled);
  const c1 = bridge.last;
  assert.deepEqual(Object.keys(env.muts().at(-1).body).sort(), ['requestId', 'revision']);
  bridge.fail('cancelled', 'Nothing was built: the capture was cancelled. Anything already done in Hadrius Academy stays there; nothing was published.');
  await until(studio, () => /capture was cancelled/.test(document.querySelector('#ccLog').textContent) && !document.querySelector('#ccSend').disabled);
  assert.equal(await studio.locator('#ccCancel').count(), 0);
  // after a cancel, a message starts a new conversation
  await studio.fill('#ccText', 'Try again, as an employee');
  await studio.click('#ccSend');
  await until(studio, () => document.querySelector('#ccLog .cc-thinking'));
  assert.equal(env.muts().at(-1).body.id, undefined);
  assert.notEqual(bridge.last.id, c1.id);
  // interrupted: the sentence, then continuing the same conversation
  bridge.fail('interrupted', INTERRUPTED);
  await until(studio, (s) => document.querySelector('#ccLog .cc-err')?.textContent.includes(s), INTERRUPTED);
  await shots(studio, 'interrupted');
  await studio.fill('#ccText', 'Please try again');
  await studio.click('#ccSend');
  await until(studio, () => document.querySelector('#ccLog .cc-thinking'));
  assert.deepEqual([env.muts().at(-1).body.id, env.muts().at(-1).body.revision], [bridge.last.id, 1]);
  bridge.fail('failed', 'Nothing was planned: the Hadrius source code (the codebase MCP) could not be reached, so a plan would not be grounded. Try again when it is back.');
  await until(studio, () => /codebase MCP/.test(document.querySelector('#ccLog .cc-err')?.textContent || ''));
  assert.match(await text(studio, '#ccLog .cc-err'), /Send a message to continue/);
  // New conversation forgets it
  await studio.click('#ccNew');
  assert.equal(await studio.locator('#ccHero').isVisible(), true);
  assert.equal(await env.sw.evaluate(async () => (await chrome.storage.local.get('studioChat')).studioChat), undefined);
  assert.deepEqual(env.errors, []);
});

test('an unconfirmed plan step: the error box names the step and its instruction as text, never markup', async (t) => {
  const bridge = fakeBridge(), env = await launch(t, bridge);
  const studio = await env.page('studio.html#create');
  await until(studio, () => window.studioChat && !document.querySelector('#svCreate').hidden);
  await studio.fill('#ccText', 'How to send an attestation campaign');
  await studio.click('#ccSend');
  await until(studio, () => document.querySelector('#ccLog .cc-thinking'));
  const instruction = `Click "Send campaign" ${EVIL}`;
  const c = bridge.last;
  c.state = 'failed';
  c.error = { code: 'ungrounded', message: `Nothing was planned: step 5 ('${instruction}') could not be confirmed in the app's code (its evidence was not verified in the source), even after Claude was asked to check it in the code again. Add detail about that step and send it again.`,
    steps: [{ n: 5, id: 'p05', instruction, problem: 'its evidence was not verified in the source' }] };
  c.updatedAt = new Date().toISOString(); c.events.push({ seq: ++c.seq, at: c.updatedAt, kind: 'state', stepId: null, message: c.error.message, status: 'failed' });
  await until(studio, () => document.querySelector('#ccLog .cc-err .cc-unproven li'));
  const box = await studio.evaluate(() => ({ items: [...document.querySelectorAll('#ccLog .cc-err .cc-unproven li')].map((li) => li.textContent), instr: document.querySelector('#ccLog .cc-err .cc-unproven-instr').textContent,
    imgs: document.querySelectorAll('#ccLog img:not(.cc-claude-mark)').length, msg: document.querySelector('#ccLog .cc-err p').textContent }));
  assert.deepEqual(box.items, [`Step 5: ${instruction}`]);
  assert.equal(box.instr, instruction);
  assert.equal(box.imgs, 0, 'the instruction is text, not markup');
  assert.match(box.msg, /^Nothing was planned: step 5 \('Click "Send campaign"/);
  assert.equal(await studio.evaluate(() => window.__xss), undefined);
  assert.match(await text(studio, '#ccLog .cc-err'), /Send a message to continue/);
  assert.equal(await studio.locator('#ccSend').isDisabled(), false);
  await shots(studio, 'unconfirmed-step');
  assert.deepEqual(env.errors, []);
});

test('steps the person listed that the plan leaves out are shown on the plan card as text, never markup', async (t) => {
  const bridge = fakeBridge(), env = await launch(t, bridge);
  const studio = await env.page('studio.html#create');
  await until(studio, () => window.studioChat && !document.querySelector('#svCreate').hidden);
  await studio.fill('#ccText', '1. click "Integrations".\n2. view "API key".\n3. view "Save and verify".');
  await studio.click('#ccSend');
  await until(studio, () => document.querySelector('#ccLog .cc-thinking'));
  const c = bridge.last;
  bridge.toPlan(c);
  c.droppedSteps = [{ n: 2, text: `view "API key". ${EVIL}` }, { n: 3, text: 'view "Save and verify".' }];
  c.updatedAt = new Date().toISOString();
  await until(studio, () => document.querySelector('.cc-plan .cc-dropped li'));
  const box = await studio.evaluate(() => ({ head: document.querySelector('.cc-plan .cc-dropped strong').textContent, items: [...document.querySelectorAll('.cc-plan .cc-dropped li')].map((li) => li.textContent),
    imgs: document.querySelectorAll('.cc-plan img').length, role: document.querySelector('.cc-plan .cc-dropped').getAttribute('role') }));
  assert.equal(box.head, '2 steps you listed are not in this plan');
  assert.deepEqual(box.items, [`2. view "API key". ${EVIL}`, '3. view "Save and verify".']);
  assert.equal(box.imgs, 0, 'the listed text is text, not markup');
  assert.equal(box.role, 'note');
  assert.equal(await studio.evaluate(() => window.__xss), undefined);
  await shots(studio, 'dropped-steps');
  assert.deepEqual(env.errors, []);
});

test('older bridge without the chat routes: a plain sentence, nothing breaks', async (t) => {
  const bridge = fakeBridge(); bridge.old = true;
  const env = await launch(t, bridge);
  const studio = await env.page('studio.html#create');
  await until(studio, () => window.studioChat && !document.querySelector('#svCreate').hidden);
  await studio.fill('#ccText', 'Add a team member');
  await studio.click('#ccSend');
  await until(studio, () => !document.querySelector('#ccNote').hidden);
  assert.equal(await studio.locator('#ccNote').textContent(), OLD);
  assert.equal(await studio.locator('#ccText').inputValue(), 'Add a team member', 'the message is kept');
  assert.equal(await studio.locator('#ccSend').isDisabled(), false);
  // the Editor's slide chat says the same kind of sentence
  await studio.goto(studio.url().replace(/#.*$/, `#editor=${DRAFT}`));
  await until(studio, () => window.studioCurrentReview()?.state && document.querySelectorAll('#svStrip .rv-thumb').length === 3 && !document.querySelector('[data-rv=describeText]').disabled);
  await studio.fill('[data-rv=describeText]', 'Zoom in on the button');
  await studio.press('[data-rv=describeText]', 'Enter');
  await until(studio, () => /needs the bridge updated/.test(document.querySelector('#scLog').textContent));
  assert.match(await text(studio, '#scLog .cc-err, #scLog .cc-warn'), /^Asking Claude about a slide needs the bridge updated\. Restart it to use the chat\.$/);
  assert.deepEqual(env.errors, []);
});

test('Editor slide chat: flush first, applied reloads and keeps the slide, refused shows the sentence, history survives a reload', async (t) => {
  const bridge = fakeBridge(), env = await launch(t, bridge);
  const studio = await env.page(`studio.html#editor=${DRAFT}`);
  await until(studio, () => window.studioCurrentReview()?.state && document.querySelectorAll('#svStrip .rv-thumb').length === 3 && !document.querySelector('[data-rv=describeText]').disabled);
  assert.equal(await studio.locator('#scLog .cc-empty').textContent(), 'No changes asked for this video yet.');
  await studio.click('#svStrip .rv-thumb:nth-child(2)');
  await until(studio, () => document.querySelector('[data-rv=describeText]').placeholder === 'Describe a change to slide 2');
  assert.equal(await studio.getAttribute('#scText', 'placeholder'), 'Change slide 2: highlight, zoom, timing, caption position, transition or voice delay');
  // a pending caption edit is saved before Claude is asked, and the request carries the saved version
  await studio.fill('.rv-s-right [data-rv=caption]', 'Two, edited.');
  await studio.fill('[data-rv=describeText]', 'Highlight the Add member button and zoom in');
  await studio.press('[data-rv=describeText]', 'Enter');
  await until(studio, () => /^Claude is thinking/.test(document.querySelector('#scLog .cc-thinking')?.textContent || ''));
  const m = env.muts();
  assert.deepEqual(m.map((x) => x.path), [`/motion/${DRAFT}/spec`, `/motion/${DRAFT}/slides/s02/chat`]);
  assert.deepEqual({ ...m[1].body, requestId: 'x' }, { projectRevision: 1, projectVersion: '0000000000000002', message: 'Highlight the Add member button and zoom in', requestId: 'x' });
  assert.equal(await studio.locator('[data-rv=describeText]').inputValue(), '');
  assert.deepEqual(await studio.evaluate(() => [document.querySelector('[data-rv=describeText]').disabled, document.querySelector('#scSend').disabled, document.querySelector('#scText').disabled]), [true, true, true]);
  assert.match(await studio.getAttribute('[data-rv=describeText]', 'placeholder'), /working on slide 2/);
  // select another slide while Claude works: the request stays on slide 2
  await studio.click('#svStrip .rv-thumb:nth-child(3)');
  const loads = () => bridge.requests.filter((r) => r.method === 'GET' && r.path === `/motion/${DRAFT}`).length;
  const before = loads();
  await studio.click('#svStrip .rv-thumb:nth-child(2)');
  bridge.finishSlide('applied');
  await until(studio, () => /Changed: highlight, zoom/.test(document.querySelector('#scLog').textContent));
  assert.ok(loads() > before, 'the review reloaded');
  await until(studio, () => window.studioCurrentReview().state.version === '0000000000000003');
  assert.deepEqual(await studio.evaluate(() => [window.studioCurrentReview().selected, document.querySelector('#svStrip .rv-thumb.on').dataset.scene, document.querySelector('[data-rv=describeText]').disabled, document.querySelector('[data-rv=undo]').disabled]), ['s02', 's02', false, false]);
  assert.equal(await studio.locator('.rv-s-right [data-rv=zoomMode]').inputValue(), 'custom');
  // refused, from the left column's composer
  await studio.click('#svStrip .rv-thumb:nth-child(3)');
  await studio.fill('#scText', 'Click the Save button for me');
  await studio.press('#scText', 'Enter');
  await until(studio, () => /^Claude is thinking/.test(document.querySelector('#scLog .cc-thinking')?.textContent || ''));
  assert.equal(env.muts().at(-1).path, `/motion/${DRAFT}/slides/s03/chat`);
  bridge.finishSlide('refused');
  await until(studio, () => /could not find that button/.test(document.querySelector('#scLog').textContent));
  assert.equal(await studio.evaluate(() => window.studioCurrentReview().selected), 's03');
  assert.equal(await studio.locator('#scSend').isDisabled(), false);
  await shots(studio, 'editor-history');
  // history per project survives a page reload
  await studio.reload();
  await until(studio, () => window.studioCurrentReview()?.state && document.querySelectorAll('#scLog .cc-msg').length === 4);
  const hist = await studio.$$eval('#scLog .cc-msg', (x) => x.map((m) => m.textContent));
  assert.match(hist[0], /^Slide 2Highlight the Add member button and zoom in$/);
  assert.match(hist[1], /^Changed: highlight, zoom/);
  assert.match(hist[2], /^Slide 3Click the Save button for me$/);
  assert.match(hist[3], /^This slide was not changed: Claude could not find that button/);
  assert.deepEqual(env.errors, []);
});

test('Editor slide chat: an all-slides change says how many slides changed, and keeps saying it after a reload', async (t) => {
  const bridge = fakeBridge(), env = await launch(t, bridge);
  const studio = await env.page(`studio.html#editor=${DRAFT}`);
  await until(studio, () => window.studioCurrentReview()?.state && document.querySelectorAll('#svStrip .rv-thumb').length === 3 && !document.querySelector('[data-rv=describeText]').disabled);
  const steps = await studio.evaluate(() => window.studioCurrentReview().state.spec.scenes.filter((s) => s.type === 'step').length);
  await studio.click('#svStrip .rv-thumb:nth-child(2)');
  await studio.fill('#scText', 'Remove all zooming on all slides');
  await studio.press('#scText', 'Enter');
  await until(studio, () => /^Claude is thinking/.test(document.querySelector('#scLog .cc-thinking')?.textContent || ''));
  bridge.finishSlide('applied-all');
  const want = `Changed on ${steps} slide${steps > 1 ? 's' : ''}: zoom`;
  await until(studio, (w) => document.querySelector('#scLog .cc-ok p')?.textContent === w, want);
  assert.equal(await studio.locator('#scLog .cc-ok p').first().textContent(), want);
  await until(studio, () => window.studioCurrentReview().state.spec.scenes.filter((s) => s.type === 'step').every((s) => s.zoom === 1));
  assert.equal(await studio.locator('.rv-s-right [data-rv=zoomMode]').inputValue(), 'whole');
  await studio.reload();
  await until(studio, () => window.studioCurrentReview()?.state && document.querySelectorAll('#scLog .cc-msg').length === 2);
  assert.equal(await studio.locator('#scLog .cc-ok p').first().textContent(), want);
  assert.deepEqual(env.errors, []);
});

test('chat columns: collapse to a rail and back (remembered), drag the edge to resize (remembered, clamped), double-click resets', async (t) => {
  const bridge = fakeBridge(), env = await launch(t, bridge);
  let studio = await env.page('studio.html#create');
  await until(studio, () => !document.querySelector('#svCreate').hidden && document.querySelector('#svCreate .cc-collapse'));
  const col = (p, sel) => p.evaluate((s) => Math.round(document.querySelector(s).getBoundingClientRect().width), sel);
  const w0 = await col(studio, '#svCreate .sv-chat');
  assert.ok(w0 >= 300, `create chat ${w0}`);
  // drag the right edge 200 px wider
  const h = await studio.locator('#svCreate .cc-resize').boundingBox();
  await studio.mouse.move(h.x + h.width / 2, h.y + 200); await studio.mouse.down();
  await studio.mouse.move(h.x + h.width / 2 + 100, h.y + 200, { steps: 4 }); await studio.mouse.move(h.x + h.width / 2 + 200, h.y + 200, { steps: 4 });
  await studio.mouse.up();
  const w1 = await col(studio, '#svCreate .sv-chat');
  assert.ok(Math.abs(w1 - (w0 + 200)) <= 3, `${w0} -> ${w1}`);
  // clamped: never narrower than 240 px, never wider than 55% of the view
  await studio.focus('#svCreate .cc-resize');
  for (let i = 0; i < 40; i++) await studio.keyboard.press('Shift+ArrowLeft');
  assert.equal(await col(studio, '#svCreate .sv-chat'), 240);
  for (let i = 0; i < 60; i++) await studio.keyboard.press('Shift+ArrowRight');
  const vw = await studio.evaluate(() => document.querySelector('#svCreate').getBoundingClientRect().width);
  assert.ok(Math.abs(await col(studio, '#svCreate .sv-chat') - Math.round(vw * 0.55)) <= 1);
  await studio.keyboard.press('Shift+ArrowLeft');
  const w2 = await col(studio, '#svCreate .sv-chat');
  // collapse: a 48 px rail with the Claude mark; the composer is hidden
  await studio.click('#svCreate .cc-collapse');
  assert.equal(await col(studio, '#svCreate .sv-chat'), 48);
  assert.deepEqual(await studio.evaluate(() => [!!document.querySelector('#svCreate .cc-rail:not([hidden]) .cc-rail-mark'), document.querySelector('#ccText').checkVisibility(), document.activeElement?.className]), [true, false, 'cc-rail-open']);
  await studio.screenshot({ path: path.join(SHOTS, 'chat-collapsed-1440.png') });
  // reload: still collapsed; expanding restores the dragged width and focuses the composer
  await studio.reload();
  await until(studio, () => !document.querySelector('#svCreate').hidden && document.querySelector('#svCreate .cc-rail:not([hidden])'));
  assert.equal(await col(studio, '#svCreate .sv-chat'), 48);
  await studio.click('#svCreate .cc-rail-open');
  assert.equal(await col(studio, '#svCreate .sv-chat'), w2);
  assert.equal(await studio.evaluate(() => document.activeElement?.id), 'ccText');
  await studio.screenshot({ path: path.join(SHOTS, 'chat-resized-1440.png') });
  // double-click resets to the default width
  await studio.dblclick('#svCreate .cc-resize');
  assert.equal(await col(studio, '#svCreate .sv-chat'), w0);
  // Editor: its own collapse and width, independent of Create
  await studio.goto(`chrome-extension://${env.id}/studio.html#editor=${DRAFT}`);
  await until(studio, () => window.studioCurrentReview()?.state && document.querySelectorAll('#svStrip .rv-thumb').length === 3);
  const e0 = await col(studio, '#svEditor .sv-chat-slot');
  const eh = await studio.locator('#svEditor .cc-resize').boundingBox();
  await studio.mouse.move(eh.x + 4, eh.y + 200); await studio.mouse.down(); await studio.mouse.move(eh.x + 104, eh.y + 200, { steps: 5 }); await studio.mouse.up();
  assert.ok(Math.abs(await col(studio, '#svEditor .sv-chat-slot') - (e0 + 100)) <= 3);
  await studio.click('#svEditor .cc-collapse');
  assert.equal(await col(studio, '#svEditor .sv-chat-slot'), 48);
  const stage = await studio.evaluate(() => Math.round(document.querySelector('.sv-center').getBoundingClientRect().width));
  assert.ok(stage > 700, `center ${stage}`);
  assert.equal(await studio.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  await studio.screenshot({ path: path.join(SHOTS, 'chat-editor-collapsed-1440.png') });
  await studio.click('#svEditor .cc-rail-open');
  assert.ok(Math.abs(await col(studio, '#svEditor .sv-chat-slot') - (e0 + 100)) <= 3);
  assert.deepEqual(env.muts(), []);
  assert.deepEqual(env.errors, []);
});

test('flag off: the Studio page shows only its notice and no chat route is called', async (t) => {
  const bridge = fakeBridge(); bridge.enabled = false;
  const env = await launch(t, bridge);
  const studio = await env.page('studio.html#create');
  await until(studio, () => !document.querySelector('#svOff').hidden);
  await sleep(1500);
  assert.equal(await studio.evaluate(() => document.querySelector('#svCreate').hidden && document.querySelector('#svEditor').hidden), true);
  assert.equal(bridge.requests.filter((r) => r.path.includes('/chat')).length, 0);
  assert.deepEqual(env.muts(), []);
  assert.deepEqual(env.errors, []);
});

// ---------------------------------------------------------------- past chats and persisted history
const ago = (min) => new Date(Date.now() - min * 60e3).toISOString();
const HIST = (name) => path.join(SHOTS, `chathist-${name}.png`);
const GONE = 'That video is no longer on this Mac under this name. If it was saved, open it from the Library under its new name; if it was dismissed, it is gone. Nothing was changed.';
const LONG = 'Show how a compliance officer reviews every pending marketing item in the queue, assigns a risk score, and sends it back with comments';
function seedPast(bridge) {
  const at = (m) => ({ createdAt: ago(m + 5), updatedAt: ago(m) });
  const ready = bridge.seed({ text: 'How an admin adds a team member', state: 'ready', plan: structuredClone(PLAN), planVersion: 'pv1', projectId: DRAFT, result: { projectId: DRAFT, spent: 120, notices: [] },
    progress: { phase: 'Done', steps: PLAN.steps.map((x) => ({ id: x.id, instruction: x.instruction, status: 'done' })), build: { phase: 'Done', lines: { done: 3, total: 3 }, spent: 120 } }, ...at(130) });
  ready.messages.push({ role: 'assistant', kind: 'plan', text: 'Here is the plan.', at: ago(140) }, { role: 'user', kind: 'approval', text: 'Approved the plan and settings.', at: ago(139) });
  const evilPlan = { ...structuredClone(PLAN), title: `${EVIL} Export the audit log` };
  const waiting = bridge.seed({ text: 'Show how to export the audit log as CSV', state: 'awaiting_approval', plan: evilPlan, planVersion: 'pv7abcdef', revision: 3,
    progress: { phase: 'Waiting for your approval', steps: PLAN.steps.map((x) => ({ id: x.id, instruction: x.instruction, status: 'pending' })) }, ...at(60 * 26) });
  waiting.messages.push({ role: 'assistant', kind: 'questions', text: 'Which role: admin or employee?', questions: ['Which role: admin or employee?'], at: ago(60 * 27) },
    { role: 'user', text: 'admin', at: ago(60 * 26 + 30) }, { role: 'assistant', kind: 'plan', text: 'Here is the plan. Check the steps and narration, choose the settings, then approve it to start the capture in Hadrius Academy.', at: ago(60 * 26) });
  const failed = bridge.seed({ text: LONG, state: 'failed', error: { code: 'source_unavailable', message: 'Nothing was planned: the Hadrius source code (the codebase MCP) could not be reached, so a plan would not be grounded. Try again when it is back.' }, ...at(60 * 24 * 3) });
  const gone = bridge.seed({ text: 'How to send an attestation campaign', state: 'ready', plan: { ...structuredClone(PLAN), title: 'Send an attestation campaign' }, projectId: 'd00000000dead', result: { projectId: 'd00000000dead', notices: [] }, ...at(60 * 24 * 9) });
  const slide = bridge.seed({ kind: 'slide', text: 'Zoom in on Save', state: 'applied', projectId: DRAFT, sceneId: 's02', ...at(10) });
  return { ready, waiting, failed, gone, slide };
}

test('Past chats: list (newest first, chips, escaped titles), open an old conversation with its history and plan, reload restores it, Open video, Remove, New conversation keeps it', async (t) => {
  const bridge = fakeBridge(), seeded = seedPast(bridge), env = await launch(t, bridge);
  const studio = await env.page('studio.html#create');
  await until(studio, () => window.studioChat && !document.querySelector('#svCreate').hidden && document.querySelector('#ccPast'));
  assert.equal(await studio.locator('#ccHero').isVisible(), true);
  assert.equal(await studio.locator('#ccPast').isVisible(), true, 'the button is in the header even with no conversation');
  await studio.click('#ccPast');
  await until(studio, () => document.querySelectorAll('#ccHistList .cc-hist-item').length === 4);
  assert.ok(bridge.requests.some((r) => r.method === 'GET' && r.path === '/motion/chat?kind=create'));
  const rows = await studio.$$eval('#ccHistList .cc-hist-item', (li) => li.map((x) => ({ id: x.dataset.id, name: x.querySelector('.cc-hist-name').textContent, chip: x.querySelector('.cc-state-chip').textContent,
    time: x.querySelector('.cc-hist-time').textContent, acts: [...x.querySelectorAll('.cc-hist-acts button')].map((b) => b.textContent) })));
  assert.deepEqual(rows.map((r) => r.id), [seeded.ready.id, seeded.waiting.id, seeded.failed.id, seeded.gone.id], 'newest first; the slide chat is not listed');
  assert.deepEqual(rows.map((r) => r.chip), ['Ready', 'Waiting for you', 'Failed', 'Ready']);
  assert.deepEqual(rows.map((r) => r.time.replace(/^[A-Z][a-z]{2} \d+$/, 'DATE')), ['2 h ago', 'yesterday', '3 days ago', 'DATE']);
  assert.equal(rows[1].name, `${EVIL} Export the audit log`, 'the title is text');
  assert.ok(rows[2].name.length <= 80 && rows[2].name.endsWith('…'), rows[2].name);
  assert.deepEqual(rows[0].acts, ['Open video', 'Remove from list']);
  assert.deepEqual(rows[1].acts, [], 'a conversation waiting for you cannot be removed');
  assert.equal(await studio.evaluate(() => document.querySelectorAll('#ccHistory img').length), 0);
  assert.equal(await studio.evaluate(() => window.__xss), undefined);
  await shots(studio, 'past-list');
  await studio.screenshot({ path: HIST('list') });
  // open the one waiting for approval: its whole history, the plan and the settings
  const getsBefore = chatGets(bridge).length;
  await studio.click(`#ccHistList [data-id=${seeded.waiting.id}] .cc-hist-open`);
  await until(studio, () => document.querySelector('#ccHistory').hidden && !document.querySelector('#ccPlan').hidden && document.querySelector('#ccVoice')?.options.length === 2);
  const log = await studio.$$eval('#ccLog .cc-msg', (m) => m.map((x) => x.textContent));
  assert.equal(log.length, 4);
  assert.match(log[0], /^Show how to export the audit log as CSV$/);
  assert.match(log[1], /Which role: admin or employee\?/);
  assert.equal(log[2], 'admin');
  assert.match(log[3], /Here is the plan/);
  assert.equal(await studio.locator('.cc-plan .cc-title').textContent(), `${EVIL} Export the audit log`);
  assert.equal(await studio.evaluate(() => document.querySelectorAll('#ccPlan img, #ccLog img').length), 0);
  assert.equal(await studio.evaluate(() => window.__xss), undefined);
  assert.equal(await studio.locator('#ccSend').isDisabled(), false, 'a plan waiting for approval accepts a message');
  assert.equal(await env.sw.evaluate(async () => (await chrome.storage.local.get('studioChat')).studioChat.id), seeded.waiting.id);
  await sleep(2200);
  assert.equal(chatGets(bridge).length, getsBefore + 1, 'one full read, no polling while waiting for approval');
  await shots(studio, 'past-opened');
  await studio.screenshot({ path: HIST('opened') });
  // a reload restores it from the bridge (full history, not just the id)
  await studio.reload();
  await until(studio, () => document.querySelectorAll('#ccLog .cc-msg').length === 4 && !document.querySelector('#ccPlan').hidden && document.querySelector('.cc-plan .cc-title'));
  assert.ok(bridge.requests.filter((r) => r.path === `/motion/chat/${seeded.waiting.id}`).length >= 2, 'read again in full after the reload');
  assert.equal(await studio.locator('.cc-plan .cc-title').textContent(), `${EVIL} Export the audit log`);
  // the list marks the open one; the failed one opens with its sentence and can be continued
  await studio.click('#ccPast');
  await until(studio, () => document.querySelector('#ccHistList .cc-hist-item.current .cc-hist-now')?.textContent === 'Open now');
  assert.equal(await studio.$eval('#ccHistList .cc-hist-item.current', (x) => x.dataset.id), seeded.waiting.id);
  // a ready conversation whose draft is gone: a plain sentence, the Editor is not opened
  await studio.click(`#ccHistList [data-id=${seeded.gone.id}] .cc-hist-video`);
  await until(studio, () => !document.querySelector('#ccHistNote').hidden);
  assert.equal(await studio.locator('#ccHistNote').textContent(), GONE);
  assert.equal(await studio.evaluate(() => document.querySelector('#svEditor').hidden), true);
  await studio.screenshot({ path: HIST('gone') });
  // Remove from list: DELETE with revision + requestId; the journal stays on the bridge
  await studio.click(`#ccHistList [data-id=${seeded.gone.id}] .cc-hist-remove`);
  await until(studio, (id) => !document.querySelector(`#ccHistList [data-id=${id}]`) && document.querySelectorAll('#ccHistList .cc-hist-item').length === 3, seeded.gone.id);
  const del = env.muts().at(-1);
  assert.deepEqual([del.method, del.path, Object.keys(del.body).sort(), del.body.revision], ['DELETE', `/motion/chat/${seeded.gone.id}`, ['requestId', 'revision'], 1]);
  assert.ok(bridge.chats[seeded.gone.id], 'the conversation itself is kept');
  // a ready one: opening it does not jump to the Editor; its Open video does
  await studio.click(`#ccHistList [data-id=${seeded.ready.id}] .cc-hist-open`);
  await until(studio, () => document.querySelector('#ccLog .cc-ok') && document.querySelector('#ccHistory').hidden);
  await sleep(800);
  assert.equal(await studio.evaluate(() => document.querySelector('#svEditor').hidden), true, 'not reopened by itself');
  assert.match(await text(studio, '#ccLog'), /How an admin adds a team member[\s\S]*Approved the plan and settings[\s\S]*ready to review/);
  assert.equal(await studio.locator('.cc-progress .cc-title').textContent(), 'Add a team member');
  assert.equal(await studio.locator('#ccNew').isVisible(), true);
  // New conversation: the old one stays in Past chats
  await studio.click('#ccNew');
  assert.equal(await studio.locator('#ccHero').isVisible(), true);
  await studio.click('#ccPast');
  await until(studio, (id) => document.querySelector(`#ccHistList [data-id=${id}]`) && !document.querySelector('#ccHistList .cc-hist-item.current'), seeded.ready.id);
  await studio.click(`#ccHistList [data-id=${seeded.ready.id}] .cc-hist-video`);
  await until(studio, () => !document.querySelector('#svEditor').hidden && window.studioCurrentReview()?.id === 'd0123456789ab');
  // back on Create: a new conversation goes to the top as Planning, and continuing the failed one is allowed
  await studio.evaluate(() => { location.hash = '#create'; });
  await until(studio, () => !document.querySelector('#svCreate').hidden);
  await studio.fill('#ccText', 'How to approve a trade pre-clearance');
  await studio.click('#ccSend');
  await until(studio, () => document.querySelector('#ccLog .cc-thinking'));
  const fresh = bridge.last;
  await studio.click('#ccPast');
  await until(studio, (id) => document.querySelector('#ccHistList .cc-hist-item')?.dataset.id === id, fresh.id);
  assert.equal(await studio.$eval('#ccHistList .cc-hist-item .cc-state-chip', (x) => x.textContent), 'Planning');
  bridge.fail('failed', 'Nothing was planned: try again.', fresh);
  await studio.click(`#ccHistList [data-id=${seeded.failed.id}] .cc-hist-open`);
  await until(studio, () => /codebase MCP/.test(document.querySelector('#ccLog .cc-err')?.textContent || ''));
  await studio.fill('#ccText', 'Try again please');
  await studio.click('#ccSend');
  await until(studio, () => document.querySelector('#ccLog .cc-thinking'));
  assert.deepEqual([env.muts().at(-1).body.id, env.muts().at(-1).body.revision], [seeded.failed.id, 1]);
  assert.ok(env.escaped.filter((x) => x.includes('127.0.0.1:8787')).length === 0);
  assert.deepEqual(env.errors, []);
});

test('Editor slide chat history: moves with a draft saved under a new name, and is read from the bridge when this browser has none', async (t) => {
  const bridge = fakeBridge(), env = await launch(t, bridge);
  const studio = await env.page(`studio.html#editor=${DRAFT}`);
  await until(studio, () => window.studioCurrentReview()?.state && document.querySelectorAll('#svStrip .rv-thumb').length === 3 && !document.querySelector('[data-rv=describeText]').disabled);
  await studio.click('#svStrip .rv-thumb:nth-child(2)');
  await studio.fill('#scText', `Zoom in ${EVIL}`);
  await studio.press('#scText', 'Enter');
  await until(studio, () => document.querySelector('#scLog .cc-thinking'));
  bridge.finishSlide('applied');
  await until(studio, () => /Changed: highlight, zoom/.test(document.querySelector('#scLog').textContent));
  assert.equal(await studio.evaluate(() => window.__xss), undefined);
  assert.deepEqual(await env.sw.evaluate(async () => Object.keys((await chrome.storage.local.get('studioSlideChats')).studioSlideChats)), [DRAFT]);
  // Save on this Mac renames the draft to "Demo": the render progress shows (bar + frames), then the saved video opens in
  // the Editor like one opened from the Library (Render/Publish…, no second "Save on this Mac").
  await studio.evaluate(() => { window.__saveCard = []; new MutationObserver(() => { const c = document.querySelector('#edDraftSave'); if (c && !c.hidden) window.__saveCard.push(document.querySelector('#edDraftPhase').textContent); }).observe(document.body, { subtree: true, attributes: true, childList: true, characterData: true }); });
  await studio.evaluate(() => { window.studioCurrentReview().save(); });
  await until(studio, () => window.studioCurrentReview()?.id === 'Demo' && document.querySelector('#edOpen').dataset.mode === 'edit');
  assert.ok((await studio.evaluate(() => window.__saveCard)).some((x) => /Rendering · \d+ of 480 frames/.test(x)), 'the save showed the render progress');
  assert.equal(await studio.locator('#edDraftSave').isVisible(), false);
  assert.equal(await studio.locator('#edPublish').isVisible(), true);
  assert.equal(await studio.locator('[data-rv=save]:visible').count(), 0, 'no second Save on this Mac');
  await until(studio, () => document.querySelectorAll('#scLog .cc-msg').length === 2);
  for (let i = 0; i < 20; i++) { const keys = await env.sw.evaluate(async () => Object.keys((await chrome.storage.local.get('studioSlideChats')).studioSlideChats || {})); if (keys.join() === 'Demo') break; await sleep(250); }
  const store = await env.sw.evaluate(async () => (await chrome.storage.local.get('studioSlideChats')).studioSlideChats);
  assert.deepEqual(Object.keys(store), ['Demo'], 'the history moved to the saved name');
  assert.equal(store.Demo.length, 1);
  assert.deepEqual([store.Demo[0].projectId, store.Demo[0].text, store.Demo[0].state], ['Demo', `Zoom in ${EVIL}`, 'applied']);
  assert.match(await text(studio, '#scLog'), /Slide 2Zoom in <img[\s\S]*Changed: highlight, zoom/);
  // A fresh browser profile with nothing stored: the draft's slide chats come from the bridge.
  const bridge2 = fakeBridge();
  bridge2.seed({ kind: 'slide', text: 'Move the caption to the top', state: 'applied', projectId: DRAFT, sceneId: 's03', result: { changed: ['captionTop'], warnings: [] }, createdAt: ago(30), updatedAt: ago(29) });
  bridge2.seed({ kind: 'slide', text: 'Click Save for me', state: 'refused', projectId: DRAFT, sceneId: 's01', error: { message: 'This slide was not changed: Claude could not find that button on this screenshot.' }, createdAt: ago(20), updatedAt: ago(19) });
  bridge2.seed({ kind: 'slide', text: 'Other video', state: 'applied', projectId: 'Other', sceneId: 's01', createdAt: ago(10), updatedAt: ago(9) });
  const env2 = await launch(t, bridge2);
  const s2 = await env2.page(`studio.html#editor=${DRAFT}`);
  await until(s2, () => window.studioCurrentReview()?.state && document.querySelectorAll('#scLog .cc-msg').length === 4);
  assert.ok(bridge2.requests.some((r) => r.path === `/motion/chat?kind=slide&projectId=${DRAFT}`));
  const hist = await s2.$$eval('#scLog .cc-msg', (x) => x.map((m) => m.textContent));
  assert.match(hist[0], /^Slide 3Move the caption to the top$/);
  assert.match(hist[1], /^Changed: caption position/);
  assert.match(hist[2], /^Slide 1Click Save for me$/);
  assert.match(hist[3], /^This slide was not changed: Claude could not find that button/);
  assert.deepEqual(env.errors, []);
  assert.deepEqual(env2.errors, []);
});

test('Past chats on an older bridge without the list route: a plain sentence', async (t) => {
  const bridge = fakeBridge(); bridge.old = true;
  const env = await launch(t, bridge);
  const studio = await env.page('studio.html#create');
  await until(studio, () => window.studioChat && document.querySelector('#ccPast'));
  await studio.click('#ccPast');
  await until(studio, () => document.querySelector('#ccHistList .cc-hist-err'));
  assert.equal(await text(studio, '#ccHistList .cc-hist-err'), 'Past chats need the bridge updated. Restart it to see them.');
  await studio.keyboard.press('Escape');
  assert.deepEqual(env.errors, []);
});

test('Record with Claude: unreachable screens show "Drawing screen i of n" while drawn, keep polling, and each step says Captured, Drawing… or Drawn, not captured', async (t) => {
  const bridge = fakeBridge(), env = await launch(t, bridge);
  const studio = await env.page('studio.html#create');
  await until(studio, () => window.studioChat && !document.querySelector('#svCreate').hidden);
  await studio.fill('#ccText', 'Show how to add an employee');
  await studio.click('#ccSend');
  await until(studio, () => document.querySelector('#ccLog .cc-thinking'));
  bridge.toPlan();
  await until(studio, () => document.querySelector('#ccApprove') && !document.querySelector('#ccApprove').disabled);
  await studio.click('#ccApprove');
  await until(studio, () => document.querySelector('#ccCancel'));
  const c = bridge.last, ids = c.progress.steps.map((x) => x.id);
  bridge.capture(ids[0]);
  const msg = "Drawing screen 1 of 2 from the app's code…";
  c.state = 'drawing'; c.progress.phase = msg;
  c.progress.steps = c.progress.steps.map((x, i) => (i === 1 ? { ...x, status: 'drawing' } : i > 1 ? { ...x, status: 'blocked' } : x));
  c.events.push({ seq: ++c.seq, at: new Date().toISOString(), kind: 'drawing', stepId: ids[1], message: "Screen 2 could not be reached in Academy — drawing it from the app's code (1 of 2).", status: 'drawing' });
  await until(studio, (m) => document.querySelector('.cc-phase')?.textContent.includes(m), msg);
  assert.match(await text(studio, '.cc-actions'), /Cancel stops the drawing\. Nothing is built or published, and the screens drawn so far are not kept\./);
  await until(studio, () => /Claude is drawing them from the app's code, one at a time/.test(document.querySelector('#ccLog').textContent));
  assert.equal(await text(studio, '.cc-status-drawing'), 'Drawing…');
  // drawn; polling is still going (drawing is an active state); no approved step is ever "Not recorded"
  c.progress.steps = c.progress.steps.map((x, i) => (i >= 1 ? { ...x, status: 'drawn' } : x));
  bridge.toBuilding(); c.progress.steps = c.progress.steps.map((x, i) => (i >= 1 ? { ...x, status: 'drawn' } : { ...x, status: 'done' }));
  await until(studio, () => document.querySelector('.cc-status-drawn'));
  assert.equal(await text(studio, '.cc-status-drawn'), 'Drawn, not captured');
  assert.equal(await studio.evaluate(() => document.querySelectorAll('.cc-status-not_recorded').length), 0);
  await shots(studio, 'drawing');
  assert.deepEqual(env.errors, []);
});

test('Record with Claude: more screens than Studio draws by itself -> the plain question and a "Draw them anyway" button that answers in that chat', async (t) => {
  const bridge = fakeBridge(), env = await launch(t, bridge);
  const studio = await env.page('studio.html#create');
  await until(studio, () => window.studioChat && !document.querySelector('#svCreate').hidden);
  await studio.fill('#ccText', 'Show how to add an employee');
  await studio.click('#ccSend');
  await until(studio, () => document.querySelector('#ccLog .cc-thinking'));
  bridge.toPlan();
  await until(studio, () => document.querySelector('#ccApprove') && !document.querySelector('#ccApprove').disabled);
  await studio.click('#ccApprove');
  await until(studio, () => document.querySelector('#ccCancel'));
  const c = bridge.last;
  const ask = "7 more screens can't be reached in Academy. Drawing them would make most of this video drawn — add detail, change the plan, or ask me to draw them anyway.";
  c.state = 'clarifying'; c.revision++;
  c.messages.push({ role: 'assistant', kind: 'draw_limit', text: ask, screens: 7, at: new Date().toISOString() });
  c.events.push({ seq: ++c.seq, at: new Date().toISOString(), kind: 'state', message: ask, status: 'clarifying' });
  await until(studio, () => document.querySelector('.cc-draw-anyway'));
  assert.ok((await text(studio, '#ccLog')).includes(ask));
  assert.match(await text(studio, '#ccLog'), /Nothing has been drawn yet\./);
  assert.equal(await studio.evaluate(() => document.querySelector('#ccText').disabled), false, 'the person can also add detail instead');
  const rev = c.revision;
  await studio.click('.cc-draw-anyway');
  await until(studio, () => !document.querySelector('.cc-draw-anyway'));
  const sent = bridge.requests.filter((r) => r.method === 'POST' && r.path === '/motion/chat').at(-1);
  assert.equal(sent.body.id, c.id);
  assert.equal(sent.body.message, 'Draw them anyway.');
  assert.equal(sent.body.revision, rev);
  await shots(studio, 'draw-limit');
  assert.deepEqual(env.errors, []);
});

// ---------- what Claude is doing: live status, counters, Show details, and "What Claude did" afterwards ----------
const ACT = (n0 = 0) => {
  const at = () => new Date().toISOString();
  const items = [
    { at: at(), kind: 'thinking', text: 'The person wants the add-member flow; the People page is the place to start.', purpose: 'plan' },
    { at: at(), kind: 'tool', text: 'Searching the code for “Add member”', purpose: 'plan' },
    { at: at(), kind: 'note', text: 'Found the People page. Reading the form next.', purpose: 'plan' },
    { at: at(), kind: 'tool', text: 'Reading apps/hadrius-app/src/features/people/component_step_define.tsx', purpose: 'plan' },
    { at: at(), kind: 'error', text: 'read_file failed: File not found: AddMember.tsx', purpose: 'plan' },
    { at: at(), kind: 'tool', text: 'Reading apps/hadrius-app/src/pages/people/AddMemberForm.tsx', purpose: 'plan' },
  ];
  return items.slice(0, n0 || items.length);
};
const actOf = (items, more = {}) => ({ items, counts: { files: items.filter((i) => /^Reading/.test(i.text)).length, searches: items.filter((i) => /^Searching/.test(i.text)).length, turns: 3, ...more }, startedAt: items[0]?.at, updatedAt: items.at(-1)?.at });

test('Record with Claude activity: shows what Claude is doing live, with Show details, and What Claude did on the finished message (light and dark)', async (t) => {
  const bridge = fakeBridge(), env = await launch(t, bridge);
  const studio = await env.page('studio.html#create');
  await until(studio, () => !document.querySelector('#svCreate').hidden && window.studioChat);
  await studio.evaluate(() => window.studioTheme.set('light'));
  await studio.fill('#ccText', 'How an admin adds a team member');
  await studio.press('#ccText', 'Enter');
  await until(studio, () => document.querySelector('#ccLog .cc-thinking'));
  // nothing reported yet: only the thinking line
  assert.equal(await studio.locator('#ccLog .cc-act').isVisible(), false);
  bridge.last.activity = actOf(ACT(4));
  await until(studio, () => document.querySelector('#ccLog .cc-act-now')?.textContent === 'Reading component_step_define.tsx');
  assert.match(await text(studio, '#ccLog .cc-thinking'), /^Claude is thinking · \d+:\d\d/);
  assert.equal(await studio.textContent('#ccLog .cc-act-count'), '1 file · 1 search');
  assert.equal(await studio.textContent('#ccLog .cc-act-toggle'), 'Show details');
  assert.equal(await studio.getAttribute('#ccLog .cc-act-toggle', 'aria-expanded'), 'false');
  assert.equal(await studio.locator('#ccLog .cc-act-list').isVisible(), false);
  await studio.click('#ccLog .cc-act-toggle');
  assert.equal(await studio.textContent('#ccLog .cc-act-toggle'), 'Hide details');
  assert.equal(await studio.getAttribute('#ccLog .cc-act-toggle', 'aria-expanded'), 'true');
  assert.deepEqual(await studio.$$eval('#ccLog .cc-act-item', (x) => x.map((li) => [li.className.replace('cc-act-item cc-act-', ''), li.querySelector('.cc-act-ic').dataset.icon, li.querySelector('.cc-act-text').textContent])), [
    ['thinking', 'thinking', 'The person wants the add-member flow; the People page is the place to start.'],
    ['tool', 'search', 'Searching the code for “Add member”'], ['note', 'note', 'Found the People page. Reading the form next.'],
    ['tool', 'file', 'Reading apps/hadrius-app/src/features/people/component_step_define.tsx']]);
  assert.equal(await studio.textContent('#ccLog .cc-act-thinking .cc-act-tag'), 'Thinking');
  // new items arrive: the status follows, the open list grows and stays scrolled to the newest
  const many = [...ACT(), ...Array.from({ length: 30 }, (_, i) => ({ at: new Date().toISOString(), kind: 'tool', text: `Searching the code for “form field ${i}”`, purpose: 'plan' }))];
  bridge.last.activity = actOf(many);
  await until(studio, () => document.querySelectorAll('#ccLog .cc-act-item').length === 36);
  assert.equal(await studio.textContent('#ccLog .cc-act-now'), 'Searching the code for “form field 29”');
  assert.equal(await studio.textContent('#ccLog .cc-act-count'), '2 files · 31 searches');
  assert.ok(await studio.evaluate(() => { const l = document.querySelector('#ccLog .cc-act-list'); return l.scrollHeight > l.clientHeight && l.scrollHeight - l.scrollTop - l.clientHeight < 4; }), 'auto-scrolled to the newest');
  assert.equal(await studio.textContent('#ccLog .cc-act-error .cc-act-text'), 'read_file failed: File not found: AddMember.tsx');
  // scrolled up: new items do not pull the list down
  await studio.evaluate(() => { const l = document.querySelector('#ccLog .cc-act-list'); l.scrollTop = 0; l.dispatchEvent(new Event('scroll')); });
  bridge.last.activity = actOf([...many, { at: new Date().toISOString(), kind: 'note', text: 'Enough context. Writing the plan.', purpose: 'plan' }]);
  await until(studio, () => document.querySelectorAll('#ccLog .cc-act-item').length === 37);
  assert.equal(await studio.evaluate(() => document.querySelector('#ccLog .cc-act-list').scrollTop), 0);
  assert.equal(await studio.evaluate(() => sessionStorage.getItem(`studioChatAct:c:${window.studioChat.state.id}:live`)), '1');
  bridge.last.activity = actOf([...ACT(), { at: new Date().toISOString(), kind: 'note', text: 'Enough context. Writing the plan.', purpose: 'plan' }]);
  await until(studio, () => document.querySelectorAll('#ccLog .cc-act-item').length === 7);
  await studio.evaluate(() => { const l = document.querySelector('#ccLog .cc-act-list'); l.scrollTop = l.scrollHeight; l.dispatchEvent(new Event('scroll')); });
  await sleep(300);
  await studio.screenshot({ path: path.join(SHOTS, 'claude-activity-live-light-1440.png') });
  await studio.evaluate(() => window.studioTheme.set('dark'));
  await sleep(300);
  // dark: the activity is readable (not the light colours)
  const dark = await studio.evaluate(() => { const l = document.querySelector('#ccLog .cc-act-list'), n = document.querySelector('#ccLog .cc-act-note .cc-act-text'); return [getComputedStyle(l).backgroundColor, getComputedStyle(n).color, document.documentElement.dataset.theme]; });
  assert.equal(dark[2], 'dark');
  const lum = (c) => { const [r, g, b] = c.match(/\d+(\.\d+)?/g).map(Number); return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255; };
  assert.ok(lum(dark[0]) < 0.3 && lum(dark[1]) > 0.6, JSON.stringify(dark));
  await studio.screenshot({ path: path.join(SHOTS, 'claude-activity-live-dark-1440.png') });
  // failed: the message keeps a collapsed "What Claude did (N steps)"
  await studio.evaluate(() => window.studioTheme.set('light'));
  bridge.fail('failed', 'Nothing was planned: claude CLI timed out after 600s (killed with SIGKILL).');
  await until(studio, () => document.querySelector('#ccLog .cc-err .cc-act-done'));
  assert.equal(await studio.locator('#ccLog .cc-act-live').count(), 0);
  assert.equal(await studio.textContent('#ccLog .cc-err .cc-act-toggle'), 'What Claude did (7 steps)');
  assert.equal(await studio.locator('#ccLog .cc-err .cc-act-list').isVisible(), false, 'collapsed by default');
  assert.equal(await studio.textContent('#ccLog .cc-err .cc-act-count'), '2 files · 1 search');
  await studio.click('#ccLog .cc-err .cc-act-toggle');
  assert.equal(await studio.locator('#ccLog .cc-err .cc-act-item').count(), 7);
  assert.equal(await studio.textContent('#ccLog .cc-err .cc-act-toggle'), 'Hide what Claude did (7 steps)');
  await sleep(200);
  await studio.screenshot({ path: path.join(SHOTS, 'claude-activity-failed-light-1440.png') });
  await studio.evaluate(() => window.studioTheme.set('dark'));
  await sleep(300);
  await studio.screenshot({ path: path.join(SHOTS, 'claude-activity-failed-dark-1440.png') });
  // the toggle is remembered for this chat in the page session (a reload re-renders it open)
  await studio.reload();
  await until(studio, () => document.querySelector('#ccLog .cc-err .cc-act-done'));
  assert.equal(await studio.locator('#ccLog .cc-err .cc-act-list').isVisible(), true);
  // nothing Claude wrote is markup
  bridge.last.activity = actOf([{ at: new Date().toISOString(), kind: 'note', text: EVIL, purpose: 'plan' }]);
  await studio.reload();
  await until(studio, () => document.querySelector('#ccLog .cc-err .cc-act-text'));
  assert.equal(await studio.textContent('#ccLog .cc-err .cc-act-text'), EVIL);
  assert.equal(await studio.evaluate(() => window.__xss), undefined);
  assert.deepEqual(env.errors, []);
});

test('Editor slide chat shows Claude\'s activity live and What Claude did after it answers; a reload reads the list from the bridge', async (t) => {
  const bridge = fakeBridge(), env = await launch(t, bridge);
  const studio = await env.page(`studio.html#editor=${DRAFT}`);
  await studio.evaluate(() => window.studioTheme.set('light'));
  await until(studio, () => window.studioCurrentReview()?.state && document.querySelectorAll('#svStrip .rv-thumb').length === 3 && !document.querySelector('[data-rv=describeText]').disabled);
  await studio.click('#svStrip .rv-thumb:nth-child(2)');
  await studio.fill('#scText', 'Highlight the Add member button');
  await studio.press('#scText', 'Enter');
  await until(studio, () => /^Claude is thinking/.test(document.querySelector('#scLog .cc-thinking')?.textContent || ''));
  const at = () => new Date().toISOString();
  bridge.last.activity = actOf([{ at: at(), kind: 'tool', text: 'Reading slide.png', purpose: 'slide' }, { at: at(), kind: 'note', text: 'The Add member button is at the top right of the list.', purpose: 'slide' }]);
  await until(studio, () => document.querySelector('#scLog .cc-act-now')?.textContent === 'The Add member button is at the top right of the list.');
  assert.match(await studio.evaluate(() => document.querySelector('#scLog .cc-thinking').textContent), /^Claude is thinking · \d+:\d\d$/);
  assert.equal(await studio.textContent('#scLog .cc-act-count'), '1 file');
  await studio.click('#scLog .cc-act-toggle');
  assert.equal(await studio.locator('#scLog .cc-act-item').count(), 2);
  await sleep(200);
  await studio.screenshot({ path: path.join(SHOTS, 'claude-activity-slide-live-light-1440.png') });
  bridge.finishSlide('applied');
  await until(studio, () => document.querySelector('#scLog .cc-ok .cc-act-done'));
  assert.equal(await studio.textContent('#scLog .cc-ok .cc-act-toggle'), 'What Claude did (2 steps)');
  assert.equal(await studio.locator('#scLog .cc-ok .cc-act-list').isVisible(), false);
  // after a reload only the step count is kept in this browser; opening it reads the list from the bridge
  await studio.reload();
  await until(studio, () => document.querySelector('#scLog .cc-ok .cc-act-done'));
  assert.equal(await studio.textContent('#scLog .cc-ok .cc-act-toggle'), 'What Claude did (2 steps)');
  const stored = await env.sw.evaluate(async () => JSON.stringify((await chrome.storage.local.get('studioSlideChats')).studioSlideChats));
  assert.ok(!/Add member button is at the top right/.test(stored) && /"actN":2/.test(stored), stored.slice(0, 400));
  await studio.click('#scLog .cc-ok .cc-act-toggle');
  await until(studio, () => document.querySelectorAll('#scLog .cc-ok .cc-act-item').length === 2);
  await studio.evaluate(() => window.studioTheme.set('dark'));
  await sleep(300);
  await studio.screenshot({ path: path.join(SHOTS, 'claude-activity-slide-done-dark-1440.png') });
  assert.deepEqual(env.errors, []);
});

test('Editor slide chat: an inline Undo on each change reverts that change only (Undoing… -> Undone), disabled with the reason when it cannot (light and dark)', async (t) => {
  const bridge = fakeBridge(), env = await launch(t, bridge);
  const studio = await env.page(`studio.html#editor=${DRAFT}`);
  await studio.evaluate(() => window.studioTheme.set('light'));
  await until(studio, () => window.studioCurrentReview()?.state && document.querySelectorAll('#svStrip .rv-thumb').length === 3 && !document.querySelector('[data-rv=describeText]').disabled);
  const ask = async (n, message) => {
    await studio.click(`#svStrip .rv-thumb:nth-child(${n})`);
    await studio.fill('#scText', message);
    await studio.press('#scText', 'Enter');
    await until(studio, () => /^Claude is thinking/.test(document.querySelector('#scLog .cc-thinking')?.textContent || ''));
    bridge.finishSlide('undoable');
    await until(studio, (k) => document.querySelectorAll('#scLog .cc-ok').length === k && !document.querySelector('#scLog .cc-thinking'), await studio.locator('#scLog .cc-ok').count() + 1);
  };
  await ask(2, 'Zoom in on Add member');
  // The button is inline in the green box, right of "Changed: …"; the top-bar hint is not repeated.
  const box = studio.locator('#scLog .cc-ok').first();
  assert.equal(await box.locator('.cc-ok-head > p').textContent(), 'Changed: highlight, zoom');
  assert.equal(await box.locator('button.cc-undo').textContent(), 'Undo');
  assert.equal(await box.locator('button.cc-undo').isDisabled(), false);
  assert.doesNotMatch(await box.textContent(), /Undo in the top bar steps back/);
  const g = await box.locator('.cc-ok-head > p').boundingBox(), b = await box.locator('button.cc-undo').boundingBox(), bx = await box.boundingBox();
  assert.ok(b.x > g.x + 40 && Math.abs(bx.x + bx.width - (b.x + b.width)) < 20, `right-aligned: ${JSON.stringify([g, b, bx])}`);
  await sleep(200);
  await studio.locator('#scLog').screenshot({ path: path.join(SHOTS, 'slide-undo-light-ready.png') });
  // Click: "Undoing…" while the bridge works, then "Undone"; the review reloads and shows the slide as it was.
  let open; bridge.undoGate = new Promise((r) => { open = r; });
  const loads = () => bridge.requests.filter((r) => r.method === 'GET' && r.path === `/motion/${DRAFT}`).length, before = loads();
  const st0 = await studio.evaluate(() => ({ revision: window.studioCurrentReview().state.revision, version: window.studioCurrentReview().state.version }));
  await box.locator('button.cc-undo').click();
  await until(studio, () => document.querySelector('#scLog .cc-ok .cc-undo')?.textContent === 'Undoing…');
  assert.equal(await box.locator('button.cc-undo').isDisabled(), true);
  const req = env.muts().at(-1);
  assert.match(req.path, new RegExp(`^/motion/${DRAFT}/slides/s02/chat/c\\d{12}/undo$`));
  assert.deepEqual({ ...req.body, requestId: 'x' }, { projectRevision: st0.revision, projectVersion: st0.version, requestId: 'x' });
  assert.match(req.body.requestId, /^[0-9a-f-]{36}$/);
  bridge.undoGate = null; open();
  await until(studio, () => document.querySelector('#scLog .cc-ok .cc-undone')?.textContent === 'Undone');
  assert.equal(await box.locator('button.cc-undo').count(), 0);
  assert.ok(await box.evaluate((x) => x.classList.contains('cc-ok-undone')));
  await until(studio, (n) => window.studioCurrentReview().state.revision === n, st0.revision + 1);
  assert.ok(loads() > before, 'the review reloaded (preview + settings)');
  assert.equal(await studio.evaluate(() => window.studioCurrentReview().state.spec.scenes.find((s) => s.id === 's02').zoom), null);
  assert.equal(await studio.evaluate(() => window.studioCurrentReview().selected), 's02');
  assert.equal(await studio.locator('[data-rv=undo]').isDisabled(), false, 'the top-bar Undo still works');
  // Two changes to slide 3's zoom: the older one is disabled with the reason, the newer one can be undone.
  await ask(3, 'Zoom in a bit');
  await ask(3, 'Zoom in more');
  const boxes = studio.locator('#scLog .cc-ok');
  assert.equal(await boxes.count(), 3);
  const older = boxes.nth(1).locator('button.cc-undo'), newer = boxes.nth(2).locator('button.cc-undo');
  await until(studio, () => document.querySelectorAll('#scLog .cc-ok')[1].querySelector('.cc-undo')?.disabled === true);
  assert.equal(await older.getAttribute('title'), "Slide 3's zoom was changed again after this, so this change can't be undone on its own. Use Undo in the top bar.");
  assert.match(await older.getAttribute('aria-label'), /not available/);
  assert.equal(await newer.isDisabled(), false);
  const undosBefore = bridge.undos;
  await older.click({ force: true });
  await sleep(300);
  assert.equal(bridge.undos, undosBefore, 'a disabled Undo sends nothing');
  await sleep(200);
  await studio.locator('#scLog').screenshot({ path: path.join(SHOTS, 'slide-undo-light-states.png') });
  await studio.screenshot({ path: path.join(SHOTS, 'slide-undo-light-1440.png') });
  await studio.evaluate(() => window.studioTheme.set('dark'));
  await sleep(300);
  await studio.locator('#scLog').screenshot({ path: path.join(SHOTS, 'slide-undo-dark-states.png') });
  await studio.screenshot({ path: path.join(SHOTS, 'slide-undo-dark-1440.png') });
  // A reload keeps it: Undone stays undone, the older one stays disabled.
  await studio.reload();
  await until(studio, () => window.studioCurrentReview()?.state && document.querySelectorAll('#scLog .cc-ok').length === 3 && document.querySelectorAll('#scLog .cc-ok .cc-undo').length === 2);
  assert.equal(await studio.locator('#scLog .cc-ok').first().locator('.cc-undone').textContent(), 'Undone');
  assert.deepEqual(await studio.$$eval('#scLog .cc-ok .cc-undo', (x) => x.map((b) => b.disabled)), [true, false]);
  assert.deepEqual(env.errors, []);
});

// What became of the video (tools/motion-chat-video.mjs `video`): the finished message, the progress card and the Past
// chats badge say what the video is NOW, read again when the chat is opened, when Create is shown and on focus.
const PUBLISHED = { state: 'published', draftId: DRAFT, name: 'How-to-send-an-attestation-campaign', title: 'How to send an attestation campaign', savedAt: '2026-12-03T05:26:56.850Z',
  publishedAt: '2026-12-03T05:28:24.261Z', publishedBy: 'stephenskalamera', links: { drive: 'https://drive.google.com/file/d/16ocVYnukTii3wJ3cAxZ0-_7L4LKWGolr/view?usp=drivesdk',
    pylon: 'https://app.usepylon.com/kb/01dbe3ef/articles/b204d704' }, publishedCurrent: false, pylonIsDraft: false };
test('Record with Claude: a ready chat shows its video\'s current state (draft / saved as / published with links / deleted), Past chats badges, re-read on focus (light and dark)', async (t) => {
  const bridge = fakeBridge();
  const at = (m) => ({ createdAt: ago(m + 5), updatedAt: ago(m) });
  const ready = (title, extra) => bridge.seed({ text: title, state: 'ready', plan: { ...structuredClone(PLAN), title }, planVersion: 'pv1', projectId: DRAFT, result: { projectId: DRAFT, spent: 1516, notices: [] },
    progress: { phase: 'Done', steps: PLAN.steps.map((x) => ({ id: x.id, instruction: x.instruction, status: 'done' })), build: { phase: 'Done', lines: { done: 3, total: 3 }, spent: 1516 } }, ...extra });
  const gone = ready('An old request', { projectId: 'd00000000dead', result: { projectId: 'd00000000dead', notices: [] }, video: { state: 'missing', draftId: 'd00000000dead', name: null, title: 'An old request' }, ...at(300) });
  const draft = ready('Export the audit log', { video: { state: 'draft', draftId: DRAFT, name: null, title: 'Demo' }, ...at(200) });
  const saved = ready('Add a team member', { video: { state: 'saved', draftId: DRAFT, name: 'Demo', title: 'Demo', savedAt: ago(100) }, ...at(100) });
  const pub = ready('How to send an attestation campaign', { video: structuredClone(PUBLISHED), ...at(50) });
  const env = await launch(t, bridge);
  const studio = await env.page('studio.html#create');
  await until(studio, () => window.studioChat && window.studioEdit?.enabled && !document.querySelector('#svCreate').hidden && document.querySelector('#ccPast'));
  const vshot = async (name) => { await sleep(300); await studio.screenshot({ path: path.join(SHOTS, `chat-video-state-${name}.png`) }); };
  const theme = async (m) => { await studio.evaluate((x) => window.studioTheme.set(x), m); await sleep(200); };
  // Past chats: the badge says Published / Saved / Draft / Deleted; a deleted one has no Open video
  await studio.click('#ccPast');
  await until(studio, () => document.querySelectorAll('#ccHistList .cc-hist-item').length === 4);
  const rows = await studio.$$eval('#ccHistList .cc-hist-item', (li) => li.map((x) => ({ id: x.dataset.id, chip: x.querySelector('.cc-state-chip').textContent, video: x.querySelector('.cc-video-chip')?.dataset.video,
    acts: [...x.querySelectorAll('.cc-hist-acts button')].map((b) => b.textContent) })));
  assert.deepEqual(rows.map((r) => r.id), [pub.id, saved.id, draft.id, gone.id]);
  assert.deepEqual(rows.map((r) => r.chip), ['Published', 'Saved', 'Draft', 'Deleted']);
  assert.deepEqual(rows.map((r) => r.video), ['published', 'saved', 'draft', 'missing']);
  assert.deepEqual(rows.map((r) => r.acts), [['Open video', 'Remove from list'], ['Open video', 'Remove from list'], ['Open video', 'Remove from list'], ['Remove from list']]);
  assert.equal(await studio.$eval(`#ccHistList [data-id=${saved.id}] .cc-video-chip`, (x) => x.title), 'Saved as “Demo”');
  await vshot('list-light-1440');
  await theme('dark'); await vshot('list-dark-1440'); await theme('light');
  // a draft: "Draft ready — not saved yet · Open draft"; Open draft opens the draft in the Editor
  await studio.click(`#ccHistList [data-id=${draft.id}] .cc-hist-open`);
  await until(studio, () => document.querySelector('#ccLog .cc-video') && document.querySelector('#ccHistory').hidden);
  assert.equal(await text(studio, '#ccLog .cc-video-line'), 'Draft ready — not saved yet · Open draft');
  assert.equal(await text(studio, '.cc-progress .cc-kicker'), 'DRAFT READY');
  assert.equal(await studio.locator('.cc-progress .cc-video-primary').textContent(), 'Open draft');
  assert.doesNotMatch(await text(studio, '#ccLog'), /ready to review in the Editor/, 'the old draft-only sentence is replaced');
  await vshot('draft-light-1440');
  await studio.click('#ccLog .cc-video-open');
  await until(studio, (d) => !document.querySelector('#svEditor').hidden && window.studioCurrentReview()?.id === d, DRAFT);
  await studio.evaluate(() => { location.hash = '#create'; });
  await until(studio, () => !document.querySelector('#svCreate').hidden);
  // saved: "Saved as “Demo” · Open in Editor" opens it through studioEdit.open (the Library's path)
  bridge.savedAs = 'Demo'; bridge.savePolls = 99;
  await studio.click('#ccPast');
  await until(studio, () => document.querySelectorAll('#ccHistList .cc-hist-item').length === 4);
  await studio.click(`#ccHistList [data-id=${saved.id}] .cc-hist-open`);
  await until(studio, () => /^Saved as/.test(document.querySelector('#ccLog .cc-video-line')?.innerText || ''));
  assert.equal(await text(studio, '#ccLog .cc-video-line'), 'Saved as “Demo” · Open in Editor');
  assert.match(await text(studio, '#ccLog .cc-video'), /Not published yet\./);
  assert.equal(await text(studio, '.cc-progress .cc-kicker'), 'SAVED');
  await vshot('saved-light-1440');
  await studio.evaluate(() => { const o = window.studioEdit.open; window.__opened = []; window.studioEdit.open = (...a) => { window.__opened.push(a); return o(...a); }; });
  await studio.click('#ccLog .cc-video-open');
  await until(studio, () => !document.querySelector('#svEditor').hidden && window.studioCurrentReview()?.id === 'Demo' && document.querySelector('#edOpen').dataset.mode === 'edit');
  assert.deepEqual(await studio.evaluate(() => window.__opened), [['Demo', 'Demo']]);
  await studio.evaluate(() => { location.hash = '#create'; });
  await until(studio, () => !document.querySelector('#svCreate').hidden);
  // published: when and by whom, Open in Editor · Drive · Pylon, the Pylon-draft and edited-since hints
  await studio.click('#ccPast');
  await until(studio, () => document.querySelectorAll('#ccHistList .cc-hist-item').length === 4);
  await studio.click(`#ccHistList [data-id=${pub.id}] .cc-hist-open`);
  await until(studio, () => /^Published/.test(document.querySelector('#ccLog .cc-video-line')?.innerText || ''));
  assert.match(await text(studio, '#ccLog .cc-video-line'), /^Published Dec [23], \d{1,2}:28 [AP]M by stephenskalamera · Open in Editor · Drive · Pylon$/);
  assert.deepEqual(await studio.$$eval('#ccLog .cc-video a', (a) => a.map((x) => [x.textContent, x.href, x.target, x.rel])), [
    ['Drive', PUBLISHED.links.drive, '_blank', 'noopener noreferrer'], ['Pylon', PUBLISHED.links.pylon, '_blank', 'noopener noreferrer']]);
  assert.deepEqual(await studio.$$eval('#ccLog .cc-video .cc-hint', (x) => x.map((h) => h.textContent)), ['“How to send an attestation campaign”', 'Edited since publishing: the published video is the earlier version.']);
  assert.equal(await text(studio, '.cc-progress .cc-kicker'), 'PUBLISHED');
  assert.equal(await studio.locator('.cc-progress .cc-video-primary').textContent(), 'Open in Editor');
  assert.ok(await studio.evaluate(() => document.querySelector('#ccLog .cc-msg.cc-published') !== null));
  await vshot('published-light-1440');
  await theme('dark');
  const lum = (c) => { const [r, g, b] = c.match(/\d+(\.\d+)?/g).map(Number); return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255; };
  const dark = await studio.evaluate(() => { const m = document.querySelector('#ccLog .cc-published'), a = m.querySelector('.cc-video-link'); return [getComputedStyle(m).backgroundColor, getComputedStyle(m).color, getComputedStyle(a).color]; });
  assert.ok(lum(dark[0]) < 0.3 && lum(dark[1]) > 0.6 && lum(dark[2]) > 0.5, JSON.stringify(dark));
  await vshot('published-dark-1440');
  await theme('light');
  // Open in Editor on a published video goes through studioEdit.open with its saved name
  await studio.evaluate(() => { window.__opened = []; window.studioEdit.open = (...a) => { window.__opened.push(a); }; });
  await studio.click('#ccLog .cc-video-open');
  assert.deepEqual(await studio.evaluate(() => window.__opened), [['How-to-send-an-attestation-campaign', 'How to send an attestation campaign']]);
  // no polling while idle; focus reads it again (the Pylon article was published and the video re-published meanwhile)
  const reads = () => bridge.requests.filter((r) => r.method === 'GET' && r.path.startsWith(`/motion/chat/${pub.id}`)).length;
  const n0 = reads();
  await sleep(2600);
  assert.equal(reads(), n0, 'no polling while the chat is finished');
  Object.assign(bridge.chats[pub.id].video, { publishedCurrent: true, pylonIsDraft: false });
  await studio.evaluate(() => window.dispatchEvent(new Event('focus')));
  await until(studio, () => document.querySelectorAll('#ccLog .cc-video .cc-hint').length === 1);
  assert.equal(reads(), n0 + 1, 'one read on focus');
  await studio.evaluate(() => window.dispatchEvent(new Event('focus')));
  await sleep(300);
  assert.equal(reads(), n0 + 1, 'focus reads are spaced out');
  // the draft was deleted: a plain line, nothing to open
  await studio.click('#ccPast');
  await until(studio, () => document.querySelectorAll('#ccHistList .cc-hist-item').length === 4);
  await studio.click(`#ccHistList [data-id=${gone.id}] .cc-hist-open`);
  await until(studio, () => /deleted/.test(document.querySelector('#ccLog .cc-video-line')?.innerText || ''));
  assert.equal(await text(studio, '#ccLog .cc-video-line'), 'The draft was deleted');
  assert.equal(await studio.locator('#ccLog .cc-video-open').count(), 0);
  assert.equal(await studio.locator('.cc-progress .cc-video-primary').count(), 0);
  assert.equal(await text(studio, '.cc-progress .cc-kicker'), 'DELETED');
  await vshot('deleted-light-1440');
  await theme('dark'); await vshot('deleted-dark-1440'); await theme('light');
  assert.deepEqual(env.muts().map((m) => m.path), ['/motion/open'], 'only the Editor\'s own open (studioEdit.open of the saved video); reading states changes nothing');
  assert.deepEqual(env.errors, []);
});
