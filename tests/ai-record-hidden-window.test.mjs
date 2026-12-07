// A minimized recorder window renders no frames: every screenshot timed out while the take went on clicking, and a
// whole Record-with-Claude take wrote its Academy records with no slide saved (tools/ai-record.mjs screenshotVisible,
// unminimizeWindow, MAX_CAPTURE_FAILURES). Fakes for the window state; one real headless check. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { screenshotVisible, unminimizeWindow, MAX_CAPTURE_FAILURES, CAPTURE_FAILED_REASON } from '../tools/ai-record.mjs';

function fakePage({ state = 'minimized', cdp = true } = {}) {
  const w = { state, calls: [], shots: 0 };
  const session = {
    async send(method, params) {
      w.calls.push(method);
      if (method === 'Browser.getWindowForTarget') return { windowId: 7 };
      if (method === 'Browser.getWindowBounds') return { bounds: { windowState: w.state } };
      if (method === 'Browser.setWindowBounds') { w.state = params.bounds.windowState; return {}; }
      throw new Error(`unexpected ${method}`);
    },
    async detach() { w.calls.push('detach'); },
  };
  const page = {
    context: () => ({ newCDPSession: async () => { if (!cdp) throw new Error('no CDP'); return session; } }),
    waitForTimeout: async () => {},
    screenshot: async ({ timeout }) => { w.shots += 1; if (w.state === 'minimized') throw new Error(`page.screenshot: Timeout ${timeout}ms exceeded.`); return Buffer.from('png'); },
  };
  return { page, w };
}

test('a minimized recorder window is put back before the screenshot, so the slide is captured', async () => {
  const { page, w } = fakePage();
  const buf = await screenshotVisible(page, { timeout: 5000 });
  assert.equal(buf.toString(), 'png');
  assert.equal(w.state, 'normal'); assert.equal(w.shots, 1);
  assert.ok(w.calls.includes('Browser.setWindowBounds') && w.calls.includes('detach'));
});

test('a normal window is left alone; no CDP (headless / other browsers) just takes the screenshot; a real failure still throws', async () => {
  const n = fakePage({ state: 'normal' });
  assert.equal((await screenshotVisible(n.page)).toString(), 'png');
  assert.equal(n.w.calls.includes('Browser.setWindowBounds'), false);
  const none = fakePage({ state: 'normal', cdp: false });
  assert.equal(await unminimizeWindow(none.page), false);
  assert.equal((await screenshotVisible(none.page)).toString(), 'png');
  const stuck = fakePage({ state: 'minimized', cdp: false });       // cannot be put back: the error comes through
  await assert.rejects(screenshotVisible(stuck.page), /Timeout 5000ms exceeded/);
  assert.equal(stuck.w.shots, 1);
});

test('real headless Chromium: unminimizeWindow is a no-op and the screenshot works', async (t) => {
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 800, height: 450 } });
  await page.setContent('<h1>hello</h1>');
  assert.equal(await unminimizeWindow(page), false);
  const buf = await screenshotVisible(page);
  assert.equal(buf.subarray(1, 4).toString(), 'PNG');
});

test('the take stops after a run of failed slide captures instead of clicking on blind (source pin)', () => {
  const src = fs.readFileSync(new URL('../tools/ai-record.mjs', import.meta.url), 'utf8');
  assert.equal(MAX_CAPTURE_FAILURES, 2);
  assert.match(CAPTURE_FAILED_REASON, /recording window stopped showing the page/);
  assert.match(src, /try \{ return await screenshotVisible\(page, \{ timeout: 5000 \}\); \} finally \{ await showHud\(''\); \}/);
  assert.match(src, /captureFails = 0;\n\s+\} catch \(e\) \{\n\s+captureFails \+= 1;/);
  assert.match(src, /if \(captureFails >= MAX_CAPTURE_FAILURES\) \{[^\n]*failReason = CAPTURE_FAILED_REASON; break; \}\n\s+if \(!\(await isSignedIn\(page, stagingBase\)\)\)/);
});
