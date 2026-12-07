// The recorder brings a step's target into view before the viewport screenshot (tools/ai-record.mjs BRING_INTO_VIEW_FN).
// In the app (a 100vh shell that scrolls inside its own container while the document can overflow a little),
// scrollIntoView also scrolled the DOCUMENT: the whole shell moved up and slides got a blank band at the bottom with the
// sidebar cut at the top. Real headless Chromium, synthetic pages, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { BRING_INTO_VIEW_FN } from '../tools/ai-record.mjs';

const SHELL = `<!doctype html><html><body style="margin:0">
  <div id="shell" style="height:100vh;display:flex">
    <nav style="width:200px;background:#eee">Sidebar top</nav>
    <main id="scroller" style="flex:1;overflow-y:auto">
      <div style="height:1400px"></div>
      <select data-kb-ai-id="t1" style="height:30px"><option>Monthly</option></select>
      <div style="height:120px"></div><!-- near the end of the form: the container cannot centre it by itself -->
    </main>
  </div>
  <div style="height:250px"></div><!-- something that makes the document overflow, as on the app's long forms -->
</body></html>`;
const LONG_DOC = `<!doctype html><html><body style="margin:0"><div style="height:2000px"></div><button data-kb-ai-id="t2">Save</button><div style="height:400px"></div></body></html>`;

test('a target inside the shell\'s own scroll container: the document is not left scrolled (no blank band), the target is in view', async (t) => {
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  await page.setContent(SHELL);
  // what the old code did: the document scrolls too
  const old = await page.evaluate(() => { const el = document.querySelector('[data-kb-ai-id="t1"]'); el.scrollIntoView({ behavior: 'instant', block: 'center' }); return document.scrollingElement.scrollTop; });
  assert.ok(old > 0, `the old scrollIntoView scrolled the document too (${old}px): that is the bug`);
  await page.evaluate(() => { document.scrollingElement.scrollTop = 0; document.querySelector('#scroller').scrollTop = 0; });
  const r = await page.evaluate(BRING_INTO_VIEW_FN, 't1');
  assert.equal(r.reset, true, JSON.stringify(r));
  const st = await page.evaluate(() => { const b = document.querySelector('[data-kb-ai-id="t1"]').getBoundingClientRect(); return { doc: document.scrollingElement.scrollTop, shellTop: document.querySelector('#shell').getBoundingClientRect().top, top: b.top, bottom: b.bottom }; });
  assert.deepEqual([st.doc, st.shellTop], [0, 0], 'the shell fills the screenshot');
  assert.ok(st.top >= 0 && st.bottom <= 900, JSON.stringify(st));
  // a document left scrolled by an earlier step is put back too, when the target is visible without it
  await page.evaluate(() => { document.scrollingElement.scrollTop = 200; });
  assert.equal((await page.evaluate(BRING_INTO_VIEW_FN, 't1')).reset, true);
  assert.equal(await page.evaluate(() => document.scrollingElement.scrollTop), 0);
});

const HIDDEN_WRAPPER = `<!doctype html><html><body style="margin:0">
  <div id="root" style="height:100vh;overflow:hidden">
    <div id="shell" style="height:100vh;display:flex">
      <nav style="width:200px;background:#eee">Sidebar top</nav>
      <main style="flex:1;overflow-y:auto"><div style="height:1400px"></div><select data-kb-ai-id="t3"><option>Monthly</option></select><div style="height:120px"></div></main>
    </div>
    <div style="height:250px"></div>
  </div>
</body></html>`;

test('a 100vh overflow:hidden wrapper that a script scrolled (the app\'s shell, e.g. after the spotlight\'s smooth scroll) is put back too', async (t) => {
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  await page.setContent(HIDDEN_WRAPPER);
  const old = await page.evaluate(() => { document.querySelector('[data-kb-ai-id="t3"]').scrollIntoView({ behavior: 'instant', block: 'center' }); return { root: document.querySelector('#root').scrollTop, doc: document.scrollingElement.scrollTop, shell: document.querySelector('#shell').getBoundingClientRect().top }; });
  assert.ok(old.root > 0 && old.doc === 0 && old.shell < 0, `scrollIntoView scrolls the overflow:hidden wrapper, not the document: ${JSON.stringify(old)}`);
  const r = await page.evaluate(BRING_INTO_VIEW_FN, 't3');
  assert.equal(r.reset, true, JSON.stringify(r));
  const st = await page.evaluate(() => { const b = document.querySelector('[data-kb-ai-id="t3"]').getBoundingClientRect(); return { root: document.querySelector('#root').scrollTop, shell: document.querySelector('#shell').getBoundingClientRect().top, top: b.top, bottom: b.bottom }; });
  assert.deepEqual([st.root, st.shell], [0, 0]); assert.ok(st.top >= 0 && st.bottom <= 900, JSON.stringify(st));
});

test('a page that really scrolls as a document keeps its scroll; a missing target changes nothing', async (t) => {
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  await page.setContent(LONG_DOC);
  const r = await page.evaluate(BRING_INTO_VIEW_FN, 't2');
  assert.equal(r.reset, false);
  const st = await page.evaluate(() => { const b = document.querySelector('[data-kb-ai-id="t2"]').getBoundingClientRect(); return { doc: document.scrollingElement.scrollTop, top: b.top, bottom: b.bottom }; });
  assert.ok(st.doc > 1000 && st.top >= 0 && st.bottom <= 900, JSON.stringify(st));
  assert.equal(await page.evaluate(BRING_INTO_VIEW_FN, 'nope'), null);
});

test('the recorder uses it before measuring each target (source pin)', () => {
  const src = fs.readFileSync(new URL('../tools/ai-record.mjs', import.meta.url), 'utf8');
  assert.match(src, /await page\.evaluate\(BRING_INTO_VIEW_FN, elementId\)\.catch\(\(\) => \{\}\);\n\s+await page\.waitForTimeout\(150\);\n\n\s+\/\/ Fingerprint BEFORE acting/);
});
