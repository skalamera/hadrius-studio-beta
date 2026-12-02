// The player's two overlays on a step slide, in a real Chromium: the highlight (target) and the typed text (the TYPE
// chip on typedTarget, else on the highlight for specs made before typedTarget existed). No network, no render.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { playerHtml } from '../tools/motion-page.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Screenshot pixels (1600 x 900, fitted 1.2x into the 1920 x 1080 stage).
const FIELD = { x: 100, y: 500, width: 600, height: 40 }, TOGGLE = { x: 100, y: 600, width: 250, height: 40 };
const K = 1.2, world = (b) => ({ x: b.x * K, y: b.y * K, w: b.width * K, h: b.height * K });

// Where the chip is at time t, in stage (world) pixels, or null when hidden.
async function chipAt(page, t) {
  return page.evaluate((t) => {
    window.motion.seek(t);
    const c = document.getElementById('chip');
    if (c.style.visibility !== 'visible' || Number(c.style.opacity) < 0.5) return null;
    return { left: parseFloat(c.style.left), top: parseFloat(c.style.top), text: c.querySelector('span').textContent };
  }, t);
}

test('the TYPE chip follows the typing box, not the highlight; no typed text = no chip; old specs keep the chip on the highlight', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
  const png = await page.evaluate(() => { const c = document.createElement('canvas'); c.width = 1600; c.height = 900; const g = c.getContext('2d'); g.fillStyle = '#f4f5f7'; g.fillRect(0, 0, 1600, 900); return c.toDataURL('image/png'); });
  const step = (id, over) => ({ id, type: 'step', image: png, dur: 4, caption: id, ...over });
  const spec = { version: 2, width: 1920, height: 1080, fps: 30, captions: 'caption', scenes: [
    { id: 'title', type: 'title', title: 'Typing', kicker: 'Test', dur: 3 },
    step('s01', { action: 'type', target: FIELD, typed: 'alex.rivera@example.com' }),                       // as built before typedTarget
    step('s02', { action: 'type', target: TOGGLE, typedTarget: FIELD, typed: 'alex.rivera@example.com' }),  // copied, highlight moved
    step('s03', { action: 'type', target: TOGGLE }),                                                        // typing removed
    step('s04', { action: 'click', target: null, typedTarget: FIELD, typed: 'Rivera' }),                    // typing only, no highlight
    step('s05', { action: 'click', target: TOGGLE }),                                                       // a plain highlight
  ] };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-typing-')), file = path.join(dir, 'player.html');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(file, playerHtml(fs.readFileSync(path.join(ROOT, 'renderer/motion/player.html'), 'utf8'), spec, pathToFileURL(path.join(ROOT, 'assets')).href));
  await page.goto(`${pathToFileURL(file).href}?render`);
  await page.evaluate(() => window.motion.ready);
  const tl = await page.evaluate(() => window.motion.timeline.scenes);
  const mid = (id) => { const s = tl.find((x) => x.id === id); return s.start + (s.out - s.start) * 0.75; };
  const near = (chip, box) => { const w = world(box); return chip && chip.left <= w.x && chip.left > w.x - 30 && Math.abs(chip.top - w.y) < 40; };

  const c1 = await chipAt(page, mid('s01'));
  assert.ok(near(c1, FIELD), `old spec: the chip sits on its highlight ${JSON.stringify(c1)}`);
  assert.equal(c1.text, 'alex.rivera@example.com');
  const c2 = await chipAt(page, mid('s02'));
  assert.ok(near(c2, FIELD), `the chip stays on the field when the highlight moved ${JSON.stringify(c2)}`);
  assert.ok(!near(c2, TOGGLE));
  assert.equal(await chipAt(page, mid('s03')), null, 'no typed text: no chip above the highlight');
  const c4 = await chipAt(page, mid('s04'));
  assert.ok(near(c4, FIELD), `typing without a highlight still shows ${JSON.stringify(c4)}`);
  assert.equal(c4.text, 'Rivera');
  assert.equal(await page.evaluate(() => document.getElementById('hl').style.visibility), 'hidden', 'and no highlight is drawn for it');
  assert.equal(await chipAt(page, mid('s05')), null, 'a plain highlight has no chip');
});
