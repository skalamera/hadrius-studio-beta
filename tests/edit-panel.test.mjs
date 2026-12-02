// M4 Edit tab (extension/edit.js, with the M3 review it mounts) in a real Chromium on the real side panel, against a
// synthetic bridge. No bridge, no network: every http://127.0.0.1:8787 request is answered by the test, everything else
// is aborted. The full run against the real in-process M4 services over copied real videos is the M4 probe.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PANEL = `file://${path.join(ROOT, 'extension/sidepanel.html')}`;
const A = 'el:AAAAAAAAAAAAAAAAAAAA', B = 'el:BBBBBBBBBBBBBBBBBBBB';
const LOCK = 'The script says Josh narrates this video, but the audio on this Mac is in Elena\'s voice. Until the whole video is voiced again in one voice, what is said cannot be changed line by line. Captions, timing and highlights can.';

const project = (id, voice = A) => ({ ok: true, id, revision: 0, version: '0000000000000001', video: { kind: 'motion', title: id },
  spec: { version: 2, name: id, language: 'en', captions: 'narration', voice, scenes: [
    { id: 'title', type: 'title', title: id.replace(/-/g, ' '), dur: 3.4 },
    { id: 's01', type: 'step', narration: 'One.', caption: 'A', audioText: 'One.', audio: 'take-one', audioDur: 1, dur: 4, target: null, overlays: [] },
    { id: 's02', type: 'step', narration: 'Two.', caption: 'B', audioText: 'Two.', audio: 'take-two', audioDur: 1, dur: 4, target: null, overlays: [] }] },
  costs: { version: 1, provider: 'elevenlabs', characters: 0, entries: [] }, history: { canUndo: false, count: 0 },
  review: { busy: null, error: null, pending: [], uncertain: [], drawn: [] }, render: null, job: { status: 'idle' }, save: null });

function fakeBridge({ enabled = true } = {}) {
  const s = { enabled, requests: [], projects: { Saved: project('Saved'), Locked: project('Locked', B) }, locks: { Locked: LOCK }, job: {}, quoteN: 0, failVoiceAll: null };
  const bump = (p) => { p.revision++; p.version = String(p.revision + 1).padStart(16, '0'); };
  const quote = () => `q${++s.quoteN}`;
  const priced = (id) => {
    const p = s.projects[id], lock = s.locks[id] || null;
    const cost = (v) => (v === p.spec.voice && !lock ? 0 : v === A && lock ? 0 : 2140);
    return { ok: true, enabled: true, id, revision: p.revision, version: p.version, current: { voice: p.spec.voice, label: p.spec.voice === A ? 'Elena' : 'Josh' }, lock: lock ? 'other_voice' : null,
      detected: lock ? A : null, sentence: lock || '', suggested: p.spec.voice, lines: 2, creditsLeft: 50000, problem: null, spent: 0, uncertain: [], blocked: null,
      voices: [{ value: A, label: 'Elena' }, { value: B, label: 'Josh' }].map((v) => ({ ...v, characters: cost(v.value), kept: 0, cached: 0, quote: quote() })),
      job: s.job[id] || { status: 'idle' } };
  };
  s.answer = async (req) => {
    const url = new URL(req.url()), body = req.postData() ? JSON.parse(req.postData()) : undefined, m = req.method();
    s.requests.push({ method: m, path: url.pathname + url.search, body });
    const parts = url.pathname.split('/').slice(2).map(decodeURIComponent);
    if (url.pathname === '/motion') return { status: 200, body: { ok: true, enabled: s.enabled } };
    if (parts[0] === 'open') {
      if (!s.enabled) return { status: 200, body: { ok: true, enabled: false } };
      const name = m === 'POST' ? body.name : url.searchParams.get('name');
      if (!name) return { status: 200, body: { ok: true, enabled: true, projects: Object.keys(s.projects), items: Object.keys(s.projects).map((id) => ({ id, title: id, module: 'Demo', reviewable: true, specVersion: 2 })), job: { status: 'idle' } } };
      if (name === 'Clips') return m === 'POST' ? { status: 409, body: { ok: false, outcome: 'cannot', error: '1 slide of this video is a video clip, which Motion cannot animate yet. It was not opened.' } }
        : { status: 200, body: { ok: true, enabled: true, name, outcome: 'cannot', sentence: '1 slide of this video is a video clip, which Motion cannot animate yet. It was not opened.' } };
      if (name === 'Classic') {
        if (m === 'GET') return { status: 200, body: { ok: true, enabled: true, name, outcome: 'convert', reason: 'convert', sentence: 'This video was made with the classic engine. It is converted from the render on this Mac, which costs nothing and leaves the published video as it is.' } };
        s.projects.Classic = project('Classic');
        return { status: 200, body: { ok: true, outcome: 'converted', id: 'Classic', base: null, version: s.projects.Classic.version, revision: 0, notices: [], sentence: 'This classic video is now a Motion project on this Mac. The published video has not changed.' } };
      }
      if (!s.projects[name]) return { status: 404, body: { ok: false, outcome: 'missing', error: 'There is no saved video with that name.' } };
      return m === 'GET' ? { status: 200, body: { ok: true, enabled: true, name, outcome: 'ready', id: name, base: null, sentence: 'The Motion project of this video is on this Mac.' } }
        : { status: 200, body: { ok: true, outcome: 'opened', id: name, base: null, sentence: 'The Motion project of this video is on this Mac.' } };
    }
    const [id, action, arg] = parts, p = s.projects[id];
    if (url.pathname.endsWith('/preview')) return { status: 200, type: 'text/html', body: '<!doctype html><title>Silent preview fixture</title>' };
    if (action === 'video.mp4') return { status: 404, body: { ok: false, error: 'not found' } };
    if (!p) return { status: 404, body: { ok: false, error: 'not found' } };
    if (action === 'revoice-all') {
      if (m === 'GET') {
        const j = s.job[id];
        if (j?.status === 'voicing' && ++j.polls >= 2) { j.done = 2; j.status = 'done'; p.spec.voice = j.voice; delete s.locks[id]; bump(p); }
        return { status: 200, body: priced(id) };
      }
      if (s.failVoiceAll) { const f = s.failVoiceAll; s.failVoiceAll = null; return { status: 409, body: { ok: false, conflict: true, error: f } }; }
      s.job[id] = { status: 'voicing', voice: body.voice, done: 0, total: 2, polls: 0 };
      return { status: 200, body: { ok: true, started: true, operationId: 'op', job: s.job[id] } };
    }
    if (m === 'GET' && !action) return { status: 200, body: p };
    if (action === 'voice') return s.locks[id] ? { status: 409, body: { ok: false, code: 'voice_locked', lock: 'other_voice', error: `This line was not voiced. ${s.locks[id]}` } } : { status: 409, body: { ok: false, error: 'unexpected voice' } };
    if (action === 'spec') {
      if (body.revision !== p.revision) return { status: 409, body: { ok: false, code: 'conflict', error: 'This video was not changed: it was edited somewhere else. Reload it before continuing.' } };
      const keep = new Map(p.spec.scenes.map((x) => [x.id, x]));
      p.spec.scenes = body.spec.scenes.map((x) => ({ ...keep.get(x.id), narration: x.narration, caption: x.caption }));
      p.review.pending = p.spec.scenes.filter((x) => x.type === 'step' && x.narration !== x.audioText).map((x) => x.id);
      p.render = p.render && { ...p.render, stale: true };
      bump(p);
      return { status: 200, body: p };
    }
    if (action === 'save') {
      bump(p);
      p.render = { specVersion: p.version, stale: false }; p.save = { operationId: body.operationId, status: 'done', id, published: false };
      return { status: 202, body: { ok: true, id, operationId: body.operationId, save: { operationId: body.operationId, status: 'rendering' } } };
    }
    return { status: 409, body: { ok: false, error: `unexpected ${m} ${url.pathname}` } };
  };
  return s;
}

async function panel(t, bridge = fakeBridge(), { width = 360 } = {}) {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const ctx = await browser.newContext({ viewport: { width, height: 1000 } });
  const errors = [];
  await ctx.route('**/*', async (route) => {
    const req = route.request(), u = req.url();
    if (u.startsWith('file:') || u.startsWith('data:') || u === 'about:blank') return route.continue();
    if (!u.startsWith('http://127.0.0.1:8787/')) return route.abort();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,DELETE' } });
    if (!new URL(u).pathname.startsWith('/motion')) return route.fulfill({ status: 503, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/json', body: '{"ok":false,"error":"offline"}' });
    const a = await bridge.answer(req);
    return route.fulfill({ status: a.status, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: a.type || 'application/json', body: a.type ? a.body : JSON.stringify(a.body) });
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.addInitScript(() => {
    const l = { addListener() {}, removeListener() {} }, store = {};
    const area = { get: (k, cb) => { cb?.({}); return Promise.resolve({}); }, set: (o, cb) => { Object.assign(store, o); cb?.(); return Promise.resolve(); }, remove: (k, cb) => { cb?.(); return Promise.resolve(); } };
    window.chrome = { runtime: { sendMessage: (m, cb) => { const r = m.type === 'PANEL_GET_STATE' ? { recording: false, steps: [], script: {} } : { ok: true }; cb?.(r); return Promise.resolve(r); }, onMessage: l, lastError: null, getURL: (p) => p, id: 't' },
      storage: { local: area, session: area, onChanged: l }, tabs: { query: async () => [], create: async () => ({}), update: async () => ({}), onUpdated: l } };
  });
  await page.goto(PANEL);
  return { page, errors, bridge, muts: () => bridge.requests.filter((r) => r.method !== 'GET') };
}
const until = (page, fn, arg) => page.waitForFunction(fn, arg, { timeout: 15000 });
const PYLON = { modules: { 'ZZ Test': { articles: [{ title: 'Classic video', linkedScript: 'Classic', url: 'https://example.invalid/1', isPublished: true }, { title: 'No script', url: 'https://example.invalid/2', isPublished: false }] } } };
const recorded = (page) => page.evaluate((p) => { pylon = p; document.querySelector('#pylonSearch').value = 'o'; renderPylonArticles(); return [...document.querySelectorAll('.pylon-article-item')].map((i) => !!i.querySelector('.pylon-edit-btn')); }, PYLON);
async function openSaved(page, name) {
  await page.click('#editTab');
  await until(page, (n) => document.querySelector(`#edItems .ed-item[data-name="${n}"]`), name);
  await page.click(`#edItems .ed-item[data-name="${name}"]`);
  await until(page, () => /Slide 1 of 2/.test(document.querySelector('#edReview [data-rv=position]')?.textContent || ''));
  await until(page, () => !document.querySelector('#edQuiet').hidden || !document.querySelector('#edLock').hidden);
}

test('flag off: no Edit tab, no Edit buttons on the Recorded tab, only GET /motion/open asked', async (t) => {
  const { page, errors, bridge } = await panel(t, fakeBridge({ enabled: false }));
  await page.waitForTimeout(800);
  assert.equal(await page.locator('#editTab').isHidden(), true);
  assert.equal(await page.locator('#editView').isHidden(), true);
  assert.equal(await page.evaluate(() => document.body.classList.contains('studio-edit-enabled') || window.studioEdit.enabled), false);
  assert.deepEqual(await recorded(page), [false, false]);
  assert.deepEqual([...new Set(bridge.requests.map((r) => r.path).filter((p) => p.startsWith('/motion/')))], ['/motion/open']);
  assert.deepEqual(errors, []);
});

test('list, cannot, convert: one sentence and one button each; a converted video opens in the saved review', async (t) => {
  const { page, errors, muts } = await panel(t);
  await until(page, () => !document.querySelector('#editTab').hidden);
  await page.click('#editTab');
  await until(page, () => document.querySelectorAll('#edItems .ed-item').length === 2);
  await page.fill('#edSearch', 'Clips');
  await page.click('#edItems .ed-byname');
  await until(page, () => /video clip/.test(document.querySelector('#edGateText').textContent));
  assert.equal(await page.locator('#edGateGo').textContent(), "Can't open this video");
  assert.equal(await page.locator('#edGateGo').isDisabled(), true);
  await page.click('#edGateBack');
  await page.fill('#edSearch', 'Classic');
  await page.click('#edItems .ed-byname');
  await until(page, () => /classic engine/.test(document.querySelector('#edGateText').textContent));
  assert.equal(await page.locator('#edGateGo').textContent(), 'Make it a Motion project');
  assert.equal(muts().length, 0, 'looking posts nothing');
  await page.click('#edGateGo');
  await until(page, () => /Slide 1 of 2/.test(document.querySelector('#edReview [data-rv=position]')?.textContent || ''));
  assert.deepEqual(muts().map((r) => [r.path, r.body.name]), [['/motion/open', 'Classic']]);
  assert.match(await page.locator('#edNote').textContent(), /now a Motion project on this Mac\. The published video has not changed\./);
  assert.equal(await page.evaluate(() => window.studioEdit.review.mode), 'saved');
  assert.equal(await page.locator('#edReview .rv-foot').isHidden(), true);
  assert.deepEqual(errors, []);
});

test('Use another voice: prices per voice, the exact confirmation, a refusal with new prices, progress, then the review reloads', async (t) => {
  const { page, bridge, muts, errors } = await panel(t);
  await until(page, () => !document.querySelector('#editTab').hidden);
  await openSaved(page, 'Saved');
  assert.equal(await page.locator('#edLock').isHidden(), true);
  assert.equal(await page.locator('#edVoiceInfo').textContent(), 'Narrated by Elena.');
  await page.click('#edVoiceBtn');
  await until(page, () => document.querySelectorAll('#edVoiceList .ed-voice').length === 2);
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('#edVoiceList .ed-voice')].map((l) => l.innerText.replace(/\s+/g, ' ').trim())), ['Elena (now) no characters', 'Josh 2,140 characters']);
  await page.click(`#edVoiceList input[value="${B}"]`);
  assert.equal(await page.locator('#edVoiceGo').textContent(), 'Voice it again (2,140 characters)');
  assert.match(await page.locator('#edVoiceCost').textContent(), /ElevenLabs has 50,000 characters left/);
  bridge.failVoiceAll = 'The voice quote changed or expired. Voicing this video again in Josh\'s voice uses 2140 ElevenLabs characters. Review it and confirm again. Nothing was voiced.';
  const gets = () => bridge.requests.filter((r) => r.method === 'GET' && r.path === '/motion/Saved/revoice-all').length;
  const before = gets();
  await page.click('#edVoiceGo');
  await until(page, () => !document.querySelector('#edVoiceError').hidden);
  assert.match(await page.locator('#edVoiceError').textContent(), /quote changed or expired.*Nothing was voiced\. The prices above are the new ones\./);
  assert.ok(gets() > before, 'new prices were asked for');
  const first = muts().filter((r) => r.path.endsWith('/revoice-all'))[0].body;
  await page.click('#edVoiceGo');
  await until(page, () => document.querySelector('#edVoice').hidden);
  const second = muts().filter((r) => r.path.endsWith('/revoice-all'))[1].body;
  assert.deepEqual(Object.keys(second).sort(), ['confirmCharacters', 'quote', 'revision', 'version', 'voice']);
  assert.deepEqual([second.voice, second.confirmCharacters, second.revision, second.version], [B, 2140, 0, '0000000000000001']);
  assert.notEqual(second.quote, first.quote, 'a retry carries the new quote');
  await until(page, () => window.studioEdit.review.state.spec.voice === 'el:BBBBBBBBBBBBBBBBBBBB' && document.querySelector('#edVoiceInfo').textContent === 'Narrated by Josh.');
  assert.match(await page.locator('#edNote').textContent(), /Every line is now in Josh's voice/);
  assert.deepEqual(errors, []);
});

test('a locked video: the notice, disabled narration with the sentence; voice_locked from the bridge is shown and never retried', async (t) => {
  const { page, bridge, muts, errors } = await panel(t);
  await until(page, () => !document.querySelector('#editTab').hidden);
  await openSaved(page, 'Locked');
  assert.equal(await page.locator('#edLockText').textContent(), LOCK);
  assert.equal(await page.locator('#edQuiet').isHidden(), true);
  assert.equal(await page.locator('#edReview [data-rv=narration]').isDisabled(), true);
  assert.equal(await page.locator('#edReview [data-rv=voiceNote]').textContent(), LOCK);
  assert.equal(await page.locator('#edReview [data-rv=caption]').isDisabled(), false);
  await page.evaluate(() => window.studioEdit.review.lock(null));        // the lock not known yet: the bridge refuses
  await page.fill('#edReview [data-rv=narration]', 'One, edited.');
  await page.click('#edReview [data-rv=position]');
  await until(page, () => /This line was not voiced\./.test(document.querySelector('#edReview [data-rv=notice]').textContent));
  assert.match(await page.locator('#edReview [data-rv=voiceNote]').textContent(), /^This line was not voiced\. The script says Josh.*Put back the words it had to keep its audio\.$/);
  await page.focus('#edReview [data-rv=narration]'); await page.click('#edReview [data-rv=position]');
  await page.evaluate(() => window.studioEdit.review.flush().catch(() => {}));
  await page.waitForTimeout(500);
  assert.equal(muts().filter((r) => /\/voice\/s01$/.test(r.path)).length, 1, 'never asked again');
  assert.equal(bridge.requests.filter((r) => /\/voice\//.test(r.path)).length, 1);
  assert.deepEqual(errors, []);
});

test('Render this version uses the review\'s Save and then shows the video; Recorded Edit opens the video', async (t) => {
  const { page, muts, errors } = await panel(t);
  await until(page, () => !document.querySelector('#editTab').hidden);
  await openSaved(page, 'Saved');
  assert.equal(await page.locator('#edChip').textContent(), 'Not rendered yet');
  assert.equal(await page.locator('#editView button', { hasText: /publish/i }).count(), 0);
  await page.click('#edRender');
  await until(page, () => !document.querySelector('#edVideo').hidden);
  assert.deepEqual(muts().filter((r) => r.path.endsWith('/save')).map((r) => r.path), ['/motion/Saved/save']);
  assert.match(await page.locator('#edVideo').getAttribute('src'), /^http:\/\/127\.0\.0\.1:8787\/motion\/Saved\/video\.mp4\?v=0000000000000002$/);
  assert.equal(await page.locator('#edChip').textContent(), 'Rendered');
  assert.equal(await page.locator('#edRender').isDisabled(), true);
  await page.click('.tab[data-view="recorded"]');
  assert.deepEqual(await recorded(page), [true, false]);
  await page.click('.pylon-edit-btn');
  await until(page, () => /classic engine/.test(document.querySelector('#edGateText').textContent));
  assert.equal(await page.locator('#editView').isVisible(), true);
  assert.deepEqual(errors, []);
});

test('layout at 360 and 480 px: nav on one row, nothing overflows', async (t) => {
  for (const width of [360, 480]) {
    const { page } = await panel(t, fakeBridge(), { width });
    await until(page, () => !document.querySelector('#editTab').hidden);
    await openSaved(page, 'Locked');
    const m = await page.evaluate(() => { const tabs = [...document.querySelectorAll('nav .tab:not([hidden])')]; return { rows: new Set(tabs.map((x) => Math.round(x.getBoundingClientRect().top))).size, over: [document.documentElement.scrollWidth - document.documentElement.clientWidth, ...[...document.querySelectorAll('#editView > section:not([hidden])')].map((e) => e.scrollWidth - e.clientWidth)] }; });
    assert.equal(m.rows, 1, `${width}`);
    assert.ok(m.over.every((x) => x <= 0), `${width}: ${m.over}`);
  }
});
