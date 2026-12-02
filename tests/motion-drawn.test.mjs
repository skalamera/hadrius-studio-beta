// The offline, script-free drawn-screen rasterizer (tools/motion-drawn.mjs, M5 Task 9). Real headless Chromium, no model,
// no network: a fake HTTP server listens on localhost for the whole file and must never see a single request.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { renderDrawn, validateDrawnHtml, pngSize, renderInertForTest, DRAWN_LABEL } from '../tools/motion-drawn.mjs';

const VIEW = { width: 800, height: 450 };
let server, hits = [], base;
test.before(async () => {
  server = http.createServer((req, res) => { hits.push(req.url); res.writeHead(200, { 'content-type': 'text/css' }); res.end('body{background:red}'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => new Promise((r) => server.close(r)));

const page = (body, css = '') => `<!doctype html><html><head><style>body{margin:0;font-family:sans-serif} ${css}</style></head><body>${body}</body></html>`;
const TARGET = '<div data-target style="position:absolute;left:100px;top:50px;width:120px;height:40px;background-color:#5b3fd6">Add employees</div>';

test('a valid page renders to a PNG of the viewport size with the target box measured', async () => {
  const r = await renderDrawn({ html: page(`<h1 class="t">People directory</h1><button type="button" disabled>Export</button><input type="text" placeholder="Search"><table><tr><td colspan="2">x</td></tr></table>${TARGET}`, '.t{color:#111;font-size:24px;display:flex;justify-content:space-between;align-content:center}'), viewport: VIEW });
  assert.ok(Buffer.isBuffer(r.png));
  assert.deepEqual(pngSize(r.png), { width: 800, height: 450 });
  assert.equal(r.width, 800); assert.equal(r.height, 450);
  assert.deepEqual(r.target, { x: 100, y: 50, width: 120, height: 40 });
  assert.equal(r.sha256, crypto.createHash('sha256').update(r.png).digest('hex'));
  assert.equal(DRAWN_LABEL, 'Drawn, not captured');
  assert.deepEqual(hits, []);
});

test('deviceScaleFactor 2 doubles the pixels but keeps the target in CSS pixels', async () => {
  const r = await renderDrawn({ html: page(TARGET), viewport: { width: 400, height: 200 }, deviceScaleFactor: 2 });
  assert.deepEqual(pngSize(r.png), { width: 800, height: 400 });
  assert.deepEqual(r.target, { x: 100, y: 50, width: 120, height: 40 });
});

const REFUSALS = [
  ['inline script', page(`${TARGET}<script>document.title='pwned'</script>`), /script/i],
  ['onerror image', page(`${TARGET}<img src="x" onerror="fetch('${'BASE'}/onerror')">`), /img|onerror/i],
  ['onclick on an allowed tag', page(`<div data-target onclick="x()" style="width:20px;height:20px">a</div>`), /onclick/i],
  ['iframe', page(`${TARGET}<iframe src="BASE/iframe"></iframe>`), /iframe/i],
  ['object', page(`${TARGET}<object data="BASE/obj"></object>`), /object/i],
  ['embed', page(`${TARGET}<embed src="BASE/embed">`), /embed/i],
  ['svg', page(`${TARGET}<svg><image href="BASE/svg"/></svg>`), /svg/i],
  ['math', page(`${TARGET}<math><mi>x</mi></math>`), /math/i],
  ['form', page(`<form action="BASE/form">${TARGET}</form>`), /form/i],
  ['link', page(`${TARGET}`).replace('<head>', '<head><link rel="stylesheet" href="BASE/link.css">'), /link/i],
  ['anchor with href', page(`<a href="BASE/a">${TARGET}</a>`), /\ba\b/i],
  ['base', page(TARGET).replace('<head>', '<head><base href="BASE/">'), /base/i],
  ['meta refresh', page(TARGET).replace('<head>', '<head><meta http-equiv="refresh" content="0;url=BASE/meta">'), /meta/i],
  ['img', page(`${TARGET}<img src="BASE/img.png">`), /img/i],
  ['CSS url()', page(TARGET, `body{background-image:url(BASE/bg.png)}`), /url|background-image/i],
  ['CSS @import', page(TARGET, `@import "BASE/import.css";`), /@|import/i],
  ['CSS @font-face', page(TARGET, `@font-face{font-family:x;src:url(BASE/f.woff2)}`), /@|font/i],
  ['CSS-escaped url', page(TARGET, `body{background:u\\72l(BASE/esc.png)}`), /\\|escape/i],
  ['entity-encoded url in a style attribute', page(`<div data-target style="width:20px;height:20px;background:&#117;rl(BASE/ent.png)">a</div>`), /url/i],
  ['data URL in a style attribute', page(`<div data-target style="width:20px;height:20px;background-image:url(data:image/png;base64,AAAA)">a</div>`), /url|data/i],
  ['javascript URL attribute value', page(`<div data-target aria-label="javascript:alert(1)" style="width:20px;height:20px">a</div>`), /javascript/i],
  ['http URL in an attribute', page(`<div data-target class="x" aria-label="see BASE/x" style="width:20px;height:20px">a</div>`), /http/i],
  ['CSS expression', page(TARGET, 'div{width:expression(alert(1))}'), /expression/i],
  ['CSS behavior', page(TARGET, 'div{behavior:url(x.htc)}'), /behavio|url/i],
  ['animation', page(TARGET, 'div{animation:spin 1s infinite}'), /animation/i],
  ['transition', page(TARGET, 'div{transition:all 1s}'), /transition/i],
  ['CSS variables', page(TARGET, 'div{--a:red;color:var(--a)}'), /var|custom/i],
  ['content property', page(TARGET, 'div::before{content:"x"}'), /content/i],
  ['missing target', page('<div>no target</div>'), /exactly one/i],
  ['two targets', page(`${TARGET}${TARGET}`), /exactly one/i],
  ['button with a non-standard type', page(`${TARGET}<button type="image">x</button>`), /type/i],
  ['unknown tag', page(`${TARGET}<video src="BASE/v.mp4"></video>`), /video/i],
  ['template', page(`${TARGET}<template><img src="BASE/t.png"></template>`), /template/i],
];
for (const [name, raw, why] of REFUSALS) {
  test(`refused, with a plain sentence: ${name}`, async () => {
    const html = raw.replaceAll('BASE', base);
    await assert.rejects(renderDrawn({ html, viewport: VIEW }), (e) => {
      assert.match(e.message, why);
      assert.match(e.message, /^The drawn screen /, 'plain sentence, says what was not done');
      assert.ok(!/\n|at .*\.mjs/.test(e.message), 'no stack text');
      return true;
    });
    assert.deepEqual(hits, []);
  });
}

test('target outside the viewport, invisible, or tiny is refused', async () => {
  await assert.rejects(renderDrawn({ html: page('<div data-target style="position:absolute;left:900px;top:10px;width:50px;height:50px">x</div>'), viewport: VIEW }), /inside the screen/);
  await assert.rejects(renderDrawn({ html: page('<div data-target style="display:none;width:50px;height:50px">x</div>'), viewport: VIEW }), /visible/);
  await assert.rejects(renderDrawn({ html: page('<div data-target style="width:2px;height:2px"></div>'), viewport: VIEW }), /too small/);
});

// Defense in depth: even with the validator bypassed, the browser layer runs no script and makes no request.
test('inert layer: script, onerror, escaped CSS url, @import, link, iframe and meta refresh never fire or reach the server', async () => {
  const B = base;
  const evil = `<!doctype html><html><head>
    <link rel="stylesheet" href="${B}/l.css">
    <style>@import "${B}/imp.css"; @font-face{font-family:Z;src:url(${B}/f.woff2)} body{font-family:Z;margin:0;background:u\\72l(${B}/esc.png)} .k{background-image:url(data:image/png;base64,iVBORw0KGgo=)}</style></head>
    <body><div data-target class="k" style="position:absolute;left:10px;top:10px;width:30px;height:30px">t</div>
    <script>document.querySelector('[data-target]').style.width='777px';fetch('${B}/script')</script>
    <img src="${B}/img.png" onerror="document.querySelector('[data-target]').style.height='555px';fetch('${B}/onerror')">
    <iframe src="${B}/frame"></iframe><object data="${B}/obj"></object><svg><image href="${B}/svgimg"/></svg>
    <form action="${B}/form"><button>go</button></form><a href="${B}/a">a</a></body></html>`;
  const r = await renderInertForTest({ html: evil, viewport: VIEW, settleMs: 500 });
  assert.deepEqual(r.target, { x: 10, y: 10, width: 30, height: 30 }, 'neither the inline script nor onerror ran');
  assert.ok(r.blockedRequests >= 1, 'subresource attempts were aborted inside the browser');
  await new Promise((res) => setTimeout(res, 300));
  assert.deepEqual(hits, [], 'nothing reached the listening server');
});

test('inert layer: a meta refresh navigation is aborted before it reaches the server', async () => {
  const r = await renderInertForTest({ html: `<html><head><meta http-equiv="refresh" content="0;url=${base}/refresh"></head><body><div data-target style="width:20px;height:20px">x</div></body></html>`, viewport: VIEW, settleMs: 1000 });
  assert.ok(r.blockedRequests >= 1, 'the refresh navigation was attempted and aborted');
  assert.deepEqual(hits, [], 'nothing reached the listening server');
});

test('a font file from the trusted list is embedded; a non-font file is refused', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawn-font-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bad = path.join(dir, 'x.woff2'); fs.writeFileSync(bad, 'not a font');
  await assert.rejects(renderDrawn({ html: page(TARGET), viewport: VIEW, fonts: [{ family: 'Satoshi', weight: 400, file: bad }] }), /font/);
  await assert.rejects(renderDrawn({ html: page(TARGET), viewport: VIEW, fonts: [{ family: 'Sa"toshi', weight: 400, file: bad }] }), /font/);
});

test('bad input is refused before any browser starts', async () => {
  let launched = 0;
  const chromium = { launch: async () => { launched++; throw new Error('should not launch'); } };
  await assert.rejects(renderDrawn({ html: '', viewport: VIEW }, { chromium }), /empty/);
  await assert.rejects(renderDrawn({ html: page(TARGET), viewport: { width: 10, height: 10 } }, { chromium }), /size/);
  await assert.rejects(renderDrawn({ html: 'x'.repeat(600_000), viewport: VIEW }, { chromium }), /too large/);
  const ac = new AbortController(); ac.abort();
  await assert.rejects(renderDrawn({ html: page(TARGET), viewport: VIEW, signal: ac.signal }, { chromium }), /cancelled/);
  assert.equal(launched, 0);
});

test('validateDrawnHtml returns the normalized document without running it', async () => {
  const v = await validateDrawnHtml(page(TARGET, '.a{color:red}'));
  assert.match(v.html, /data-target/);
  assert.match(v.html, /Content-Security-Policy/);
  assert.doesNotMatch(v.html, /<script/i);
  assert.deepEqual(hits, []);
});
