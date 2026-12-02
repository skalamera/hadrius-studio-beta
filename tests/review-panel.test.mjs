// M3 slide review component (extension/review.js) in a real Chromium, against synthetic bridge answers.
// No bridge, no network: every http://127.0.0.1:8787 request is answered by the test; the preview is a silent fixture.
// The full side-panel run against the real review service lives in the M3 verification probe (see the M3 report).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ID = 'd0123456789ab';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const base = () => ({ ok: true, id: ID, revision: 0, version: '0000000000000001', video: { kind: 'draft', title: 'Demo' },
  spec: { version: 2, name: 'Demo', language: 'en', captions: 'narration', voice: 'el:abcdefghijklmnopqrst', scenes: [
    { id: 'title', type: 'title', title: 'Demo', kicker: 'Branches', dur: 3.4 },
    { id: 's01', type: 'step', narration: 'One.', caption: 'A', audioText: 'One.', audio: 'take-one', audioDur: 1, dur: 4, target: null, overlays: [] },
    { id: 's02', type: 'step', narration: 'Two.', caption: 'B', audioText: 'Two.', audio: 'take-two', audioDur: 1, dur: 4, target: null, overlays: [] }] },
  costs: { version: 1, provider: 'elevenlabs', characters: 8, entries: [] }, history: { canUndo: false, count: 0 },
  review: { busy: null, error: null, pending: [], uncertain: [], drawn: [] }, render: null, job: { status: 'idle' }, save: null });

// A tiny stand-in for the review service: applies allowed edits, counts requests, can hold or fail answers.
function fakeBridge() {
  const s = { state: base(), requests: [], hold: null, failNext: null };
  const bump = () => { s.state.revision++; s.state.version = String(s.state.revision + 1).padStart(16, '0'); };
  s.answer = async (req) => {
    const body = req.postData() ? JSON.parse(req.postData()) : undefined, url = new URL(req.url());
    s.requests.push({ method: req.method(), path: url.pathname, body });
    if (url.pathname.endsWith('/preview')) return { status: 200, type: 'text/html', body: '<!doctype html><title>Silent preview fixture</title>' };
    if (s.hold) { const h = s.hold; s.hold = null; await h; }
    if (s.failNext) { const f = s.failNext; s.failNext = null; if (f === 'network') return 'abort'; return { status: f.status, body: { ok: false, ...f } }; }
    if (req.method() === 'GET') return { status: 200, body: s.state };
    if (body.revision !== s.state.revision || body.version !== s.state.version) return { status: 409, body: { ok: false, code: 'conflict', conflict: true, error: 'This video was not changed: it was edited somewhere else. Reload it before continuing.' } };
    if (url.pathname.endsWith('/spec')) {
      const keep = new Map(s.state.spec.scenes.map((x) => [x.id, x]));
      s.state.spec.scenes = body.spec.scenes.map((x) => {
        const was = keep.get(x.id), out = { ...was };
        for (const k of ['narration', 'caption', 'dur', 'title', 'kicker', 'zoom', 'target']) if (k in x) { if (x[k] == null && k !== 'target') delete out[k]; else out[k] = x[k]; }
        return out;
      });
      s.state.spec.name = s.state.spec.scenes[0].title.replace(/[^\w.-]+/g, '-');
      s.state.review.pending = s.state.spec.scenes.filter((x) => x.type === 'step' && (x.narration || '').trim() !== (x.audioText || '').trim()).map((x) => x.id);
      bump(); s.state.history = { canUndo: true, count: s.state.history.count + 1 };
      return { status: 200, body: { ...s.state, changed: true } };
    }
    const voice = url.pathname.match(/\/voice\/(s\d+)$/);
    if (voice) {
      const sc = s.state.spec.scenes.find((x) => x.id === voice[1]);
      sc.audioText = sc.narration.trim(); sc.audio = `take-${sc.audioText}`;
      s.state.costs.characters += sc.audioText.length; s.state.review.pending = s.state.review.pending.filter((x) => x !== sc.id);
      bump();
      return { status: 200, body: { ...s.state, voiced: true, characters: sc.audioText.length, cached: false } };
    }
    if (req.method() === 'DELETE') return { status: 200, body: { ok: true, dismissed: true, id: ID } };
    return { status: 409, body: { ok: false, code: 'unexpected', error: 'Unexpected request in this test.' } };
  };
  return s;
}

async function panel(t, bridge = fakeBridge(), { width = 360 } = {}) {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height: 900 } }), errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.route('**/*', async (route) => {
    const req = route.request();
    if (!req.url().startsWith('http://127.0.0.1:8787/')) return route.abort();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,DELETE' } });
    const a = await bridge.answer(req);
    if (a === 'abort') return route.abort('connectionreset');
    return route.fulfill({ status: a.status, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: a.type || 'application/json', body: a.type ? a.body : JSON.stringify(a.body) });
  });
  await page.setContent('<!doctype html><meta charset="utf-8"><main id="root"></main><main id="other"></main><button id="elsewhere">x</button>');
  await page.addScriptTag({ content: "var BRIDGE='http://127.0.0.1:8787';window.chrome={storage:{local:{get:async()=>({}),set:async()=>{},remove:async()=>{}}}};" });
  await page.addStyleTag({ path: path.join(ROOT, 'extension/review.css') });
  await page.addScriptTag({ path: path.join(ROOT, 'extension/review.js') });
  await page.evaluate(async (id) => { window.h = await window.StudioReview.mount(document.querySelector('#root'), { id, mode: 'draft', onDismiss: (x) => { window.dismissed = x; } }); }, ID);
  return { page, errors, bridge, muts: () => bridge.requests.filter((r) => r.method !== 'GET') };
}
const settle = (page) => page.waitForFunction(() => document.querySelector('[data-rv=state]').textContent === 'All changes saved.', null, { timeout: 5000 });

test('mount carousel selects by stable id and never mutates on Previous/Next', async (t) => {
  const { page, errors, muts } = await panel(t);
  assert.equal(await page.locator('[data-rv=position]').textContent(), 'Slide 1 of 2');
  assert.equal(await page.locator('[data-rv=prev]').isDisabled(), true);
  await page.locator('[data-rv=next]').click();
  assert.equal(await page.locator('[data-rv=narration]').inputValue(), 'Two.');
  assert.equal(await page.locator('[data-rv=next]').isDisabled(), true);
  assert.equal(await page.locator('[data-rv=titleText]').inputValue(), 'Demo');
  assert.equal(muts().length, 0);
  await page.evaluate(() => window.h.dispose());
  assert.equal(await page.locator('#root').isHidden(), true);
  assert.deepEqual(errors, []);
});

test('mount twice on the same host leaves one review and no duplicate listeners; escaping keeps markup inert', async (t) => {
  const b = fakeBridge();
  b.state.spec.scenes[1].narration = '<img src=x onerror="window.pwned=1">';
  b.state.review.drawn = [{ sceneId: 's01', label: 'Drawn, not captured', reason: '<b onclick=alert(1)>why</b>' }];
  const { page, errors } = await panel(t, b);
  await page.evaluate(async (id) => { window.h = await window.StudioReview.mount(document.querySelector('#root'), { id, mode: 'draft' }); }, ID);
  assert.equal(await page.locator('.rv-review').count(), 1);
  assert.equal(await page.locator('[data-rv=narration]').inputValue(), '<img src=x onerror="window.pwned=1">');
  assert.equal(await page.locator('[data-rv=drawn]').textContent(), 'Drawn, not captured');
  assert.equal(await page.locator('[data-rv=drawnReason]').textContent(), '<b onclick=alert(1)>why</b>');
  assert.equal(await page.locator('#root img:not([data-rv])').count(), 0);
  assert.equal(await page.evaluate(() => window.pwned), undefined);
  assert.equal(await page.locator('[data-rv=save]').isDisabled(), false, 'a drawn slide never gates Save');
  assert.deepEqual(errors, []);
});

test('autosave queue: typing during an in-flight save is not lost and is sent next, from the acknowledged version', async (t) => {
  const { page, bridge, muts } = await panel(t);
  let release; bridge.hold = new Promise((r) => { release = r; });
  await page.fill('[data-rv=caption]', 'First');
  await page.waitForFunction(() => true);
  await new Promise((r) => setTimeout(r, 800));          // debounce fired; request A is held
  await page.fill('[data-rv=caption]', 'First and second');
  release();
  await new Promise((r) => setTimeout(r, 900));
  await settle(page);
  const specs = muts().filter((r) => r.path.endsWith('/spec'));
  assert.equal(specs.length, 2);
  assert.equal(specs[0].body.spec.scenes[1].caption, 'First');
  assert.equal(specs[1].body.spec.scenes[1].caption, 'First and second');
  assert.equal(specs[1].body.revision, specs[0].body.revision + 1, 'B starts from A\'s acknowledgement');
  assert.equal(await page.locator('[data-rv=caption]').inputValue(), 'First and second');
  assert.ok(specs.every((r) => UUID.test(r.body.operationId)) && specs[0].body.operationId !== specs[1].body.operationId);
});

test('blur: narration is saved before it is voiced, once; caption/title edits and unchanged blur never voice', async (t) => {
  const { page, muts } = await panel(t);
  await page.fill('[data-rv=caption]', 'Caption only');
  await page.click('#elsewhere');
  await page.fill('[data-rv=titleText]', 'New title');
  await page.click('#elsewhere');
  await page.focus('[data-rv=narration]'); await page.click('#elsewhere');
  await new Promise((r) => setTimeout(r, 900)); await settle(page);
  assert.equal(muts().filter((r) => r.path.includes('/voice/')).length, 0);
  await page.fill('[data-rv=narration]', 'One, again.');
  await page.click('#elsewhere');
  await page.waitForFunction(() => /Voiced again/.test(document.querySelector('[data-rv=voiceNote]').textContent));
  const order = muts().map((r) => r.path.split('/').slice(3).join('/'));
  assert.deepEqual(order.slice(-2), ['spec', 'voice/s01']);
  assert.equal(order.filter((p) => p.startsWith('voice')).length, 1);
  assert.equal(await page.locator('[data-rv=voiceNote]').textContent(), 'Voiced again: 11 ElevenLabs characters used.');
  assert.match(await page.locator('[data-rv=nameHint]').textContent(), /New-title/);
});

test('a refused edit voices nothing; a conflict stops the queue until Reload; a lost answer is retried with the same operation', async (t) => {
  const { page, bridge, muts } = await panel(t);
  bridge.failNext = { status: 400, code: 'invalid_edit', error: 'Nothing was saved: s01: narration must be text of at most 1200 characters.' };
  await page.fill('[data-rv=narration]', 'Too long, say.');
  await page.click('#elsewhere');
  await page.waitForFunction(() => /Nothing was saved/.test(document.querySelector('[data-rv=notice]').textContent));
  assert.equal(muts().filter((r) => r.path.includes('/voice/')).length, 0, 'a failed spec save starts no paid voice');
  assert.equal(await page.locator('[data-rv=narration]').inputValue(), 'One.', 'the refused text is not shown as saved');
  // lost answer -> Retry repeats the identical body
  bridge.failNext = 'network';
  await page.fill('[data-rv=caption]', 'Lost once');
  await page.waitForFunction(() => !document.querySelector('[data-rv=retry]').hidden, null, { timeout: 5000 });
  assert.equal(await page.locator('[data-rv=save]').isDisabled(), true, 'Save is off while a change is unconfirmed');
  await page.click('[data-rv=retry]');
  await settle(page);
  const lost = muts().filter((r) => r.path.endsWith('/spec')).slice(-2);
  assert.equal(lost[0].body.operationId, lost[1].body.operationId);
  assert.deepEqual(lost[0].body, lost[1].body);
  // conflict -> blocked, nothing sent automatically, Reload recovers
  bridge.state.revision += 5;
  const before = muts().length;
  await page.fill('[data-rv=caption]', 'Elsewhere changed');
  await page.waitForFunction(() => !document.querySelector('[data-rv=reloadBtn]').hidden, null, { timeout: 5000 });
  await page.fill('[data-rv=caption]', 'Still typing');
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(muts().length, before + 1, 'no automatic resend after a conflict');
  await page.click('[data-rv=reloadBtn]');
  await page.waitForFunction(() => document.querySelector('[data-rv=noticeBox]').hidden);
  assert.equal(await page.locator('[data-rv=save]').isDisabled(), false);
});

test('structural: remove the last slide is impossible; reorder keeps the title first; Dismiss sends the acknowledged version', async (t) => {
  const { page, bridge, muts } = await panel(t);
  await page.click('[data-rv=down]');
  await settle(page);
  assert.deepEqual(bridge.state.spec.scenes.map((s) => s.id), ['title', 's02', 's01']);
  assert.equal(await page.locator('[data-rv=down]').isDisabled(), true);
  await page.click('[data-rv=remove]');
  await settle(page);
  assert.deepEqual(bridge.state.spec.scenes.map((s) => s.id), ['title', 's02']);
  assert.equal(await page.locator('[data-rv=remove]').isDisabled(), true);
  assert.equal(await page.locator('[data-rv=up]').isDisabled(), true);
  await page.click('[data-rv=dismiss]');
  await page.waitForFunction(() => window.dismissed);
  const del = muts().filter((r) => r.method === 'DELETE');
  assert.equal(del.length, 1);
  assert.equal(del[0].body.revision, bridge.state.revision); assert.equal(del[0].body.version, bridge.state.version);
});

test('Save shows name_taken next to the title and starts nothing else', async (t) => {
  const { page, bridge, muts } = await panel(t);
  bridge.failNext = { status: 409, code: 'name_taken', error: 'Nothing was saved: a video named Demo already exists on this Mac. Nothing was overwritten.' };
  await page.click('[data-rv=save]');
  await page.waitForFunction(() => !document.querySelector('[data-rv=nameError]').hidden);
  assert.equal(await page.locator('[data-rv=nameError]').textContent(), 'Nothing was saved: a video named Demo already exists on this Mac. Nothing was overwritten.');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.rv), 'titleText');
  assert.equal(muts().filter((r) => r.path.endsWith('/save')).length, 1);
});

test('box geometry uses the actual image size and refuses boxes under 4 px', async (t) => {
  const { page } = await panel(t);
  const g = await page.evaluate(() => {
    const f = window.StudioReview.geometry.screenshotBox, rect = { left: 10, top: 20, width: 533, height: 300 }, nat = { width: 1600, height: 900 };
    return { fwd: f({ x: 10, y: 20 }, { x: 276.5, y: 170 }, rect, nat), rev: f({ x: 276.5, y: 170 }, { x: 10, y: 20 }, rect, nat),
      tiny: f({ x: 10, y: 20 }, { x: 10.9, y: 20.9 }, rect, nat), clamp: f({ x: -50, y: -50 }, { x: 2000, y: 2000 }, rect, nat) };
  });
  assert.deepEqual(g.fwd, { x: 0, y: 0, width: 800, height: 450 });
  assert.deepEqual(g.rev, g.fwd);
  assert.equal(g.tiny, null);
  assert.deepEqual(g.clamp, { x: 0, y: 0, width: 1600, height: 900 });
});

test('layout at 360 and 480 px has no horizontal overflow', async (t) => {
  for (const width of [360, 480]) {
    const { page } = await panel(t, fakeBridge(), { width });
    const over = await page.evaluate(() => [document.querySelector('.rv-review').scrollWidth - document.querySelector('.rv-review').clientWidth, document.documentElement.scrollWidth - document.documentElement.clientWidth]);
    assert.ok(over.every((x) => x <= 0), `${width}: ${over}`);
  }
});
