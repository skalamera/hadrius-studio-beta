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

// ---------- server-owned icons (owner decision 2026-12-02): the HTML names an icon, the server draws it ----------
import { iconSet, closeIconNames, checkIconNode, ICON_ATTRS, ICON_TAGS, ICON_FILE } from '../tools/motion-drawn-icons.mjs';
import { defaultDrawnFonts } from '../tools/motion-drawn.mjs';

test('the icon asset is the frontend lucide-react set: recorded package, version, ISC license, every icon plain geometry', () => {
  const doc = JSON.parse(fs.readFileSync(ICON_FILE, 'utf8'));
  assert.equal(doc.package.name, 'lucide-react');
  assert.match(doc.package.version, /^\d+\.\d+\.\d+$/);
  assert.equal(doc.package.license, 'ISC');
  assert.match(doc.package.licenseText, /ISC License/);
  assert.match(String(doc.source.commit), /^[0-9a-f]{40}$/);
  const set = iconSet();
  assert.equal(set.names.length, doc.count);
  assert.ok(set.names.length >= 150, 'a useful number of icons');
  for (const must of ['users', 'search', 'settings', 'chevron-down', 'chevron-right', 'x', 'plus', 'check', 'inbox', 'list-checks', 'layout-dashboard']) assert.ok(set.resolve(must), `${must} is in the set`);
  for (const n of set.names) for (const [tag, attrs] of set.node(n)) {
    assert.ok(ICON_TAGS.includes(tag));
    for (const [k, v] of Object.entries(attrs)) assert.ok(ICON_ATTRS[k]?.test(v), `${n} ${k}`);
  }
  assert.equal(set.resolve('alert-triangle'), 'triangle-alert', 'an alias the source uses resolves to the canonical icon');
});

test('checkIconNode refuses anything but plain geometry', () => {
  assert.throws(() => checkIconNode('x', [['image', { href: 'http://x' }]]), /plain geometry/);
  assert.throws(() => checkIconNode('x', [['path', { d: 'M0 0', onload: 'x()' }]]), /onload/);
  assert.throws(() => checkIconNode('x', [['path', { d: 'url(#a)' }]]), /plain geometry/);
  assert.throws(() => checkIconNode('x', [['path', { style: 'fill:red' }]]), /style/);
  assert.throws(() => checkIconNode('X Y', [['path', { d: 'M0 0' }]]), /plain name/);
});

test('closeIconNames suggests the nearest real names', () => {
  assert.ok(closeIconNames('user-group').some((n) => n.startsWith('user')));
  assert.ok(closeIconNames('gear').length > 0);
  assert.ok(closeIconNames('chevron-dwn').includes('chevron-down'));
});

const ICONS = (inner) => page(`${TARGET}<div class="nav">${inner}</div>`, '.nav span{width:20px;height:20px;color:#5b3fd6}');
test('a named icon becomes the vetted inline SVG, drawn after validation, sized by the HTML', async () => {
  const r = await renderDrawn({ html: ICONS('<span data-icon="users" aria-hidden="true"></span><span data-icon="alert-triangle" class="i"></span>'), viewport: VIEW });
  assert.equal(r.icons, 2);
  const svgs = [...r.html.matchAll(/<svg\b[^>]*>/g)].map((m) => m[0]);
  assert.equal(svgs.length, 2);
  for (const s of svgs) {
    const attrs = [...s.matchAll(/\s([\w:-]+)="/g)].map((m) => m[1]).sort();
    assert.deepEqual(attrs, ['aria-hidden', 'fill', 'focusable', 'height', 'stroke', 'stroke-linecap', 'stroke-linejoin', 'stroke-width', 'viewBox', 'width'].sort());
  }
  // Only allowlisted geometry inside the SVGs, and exactly the set's drawing for "users".
  const inner = [...r.html.matchAll(/<svg\b[^>]*>([\s\S]*?)<\/svg>/g)].map((m) => m[1]);
  for (const body of inner) for (const el of body.matchAll(/<(\w+)\b([^>]*)>/g)) {
    assert.ok(ICON_TAGS.includes(el[1]), el[1]);
    for (const a of el[2].matchAll(/([\w:-]+)="([^"]*)"/g)) assert.ok(ICON_ATTRS[a[1]]?.test(a[2]), a[1]);
  }
  assert.equal((inner[0].match(/<(path|circle)\b/g) || []).length, iconSet().node('users').length);
  assert.match(r.html, /data-icon="triangle-alert"/, 'the alias is stored as the canonical name');
  assert.equal(r.sourceHtml.includes('<svg'), false, 'the model HTML itself never has SVG');
  assert.deepEqual(hits, []);
});

test('an unknown icon name refuses, listing close real names (for the repair turn)', async () => {
  await assert.rejects(renderDrawn({ html: ICONS('<span data-icon="user-group-plus"></span>'), viewport: VIEW }), (e) => {
    assert.match(e.message, /not in the app's icon set: "user-group-plus" \(closest: [a-z0-9-]+(, [a-z0-9-]+)*\)/);
    assert.deepEqual(e.unknownIcons, ['user-group-plus']);
    return true;
  });
});

const ICON_ATTACKS = [
  ['data-icon on a div', '<div data-icon="users"></div>', /only <span data-icon/],
  ['quote/markup smuggled in the name', '<span data-icon="users&quot; onload=&quot;x()"></span>', /plain icon name/],
  ['URL in the name', '<span data-icon="https://evil/x.svg"></span>', /plain icon name/],
  ['uppercase / spaces', '<span data-icon="Users Icon"></span>', /plain icon name/],
  ['placeholder with content', '<span data-icon="users"><b>x</b></span>', /not empty/],
  ['placeholder with text', '<span data-icon="users">x</span>', /not empty/],
  ['SVG written by the model', '<span data-icon="users"></span><svg viewBox="0 0 24 24"><path d="M0 0"/></svg>', /svg/i],
  ['event handler on the placeholder', '<span data-icon="users" onclick="x()"></span>', /onclick/],
  ['url() in the placeholder style', `<span data-icon="users" style="background-image:url(${'BASE'}/i.png)"></span>`, /url/i],
];
for (const [name, inner, re] of ICON_ATTACKS) {
  test(`icon injection refused: ${name}`, async () => {
    await assert.rejects(renderDrawn({ html: ICONS(inner.replaceAll('BASE', base)), viewport: VIEW }), re);
    assert.deepEqual(hits, []);
  });
}

test('icons: null (no icon set) refuses any icon by name', async () => {
  await assert.rejects(renderDrawn({ html: ICONS('<span data-icon="users"></span>'), viewport: VIEW, icons: null }), /not in the app's icon set/);
});

test('Satoshi ships with Studio: defaultDrawnFonts finds the three woff2 weights in assets/fonts and they render', async () => {
  const fonts = defaultDrawnFonts();
  assert.deepEqual(fonts.map((f) => f.weight), [400, 500, 700]);
  for (const f of fonts) assert.equal(fs.readFileSync(f.file).toString('latin1', 0, 4), 'wOF2');
  const r = await renderDrawn({ html: page(`<p style="font-family:Satoshi">People directory</p>${TARGET}`), viewport: VIEW, fonts });
  assert.match(r.html, /@font-face\{font-family:"Satoshi"/);
  assert.match(fs.readFileSync(path.join(path.dirname(fonts[0].file), 'README.md'), 'utf8'), /fontshare\.com\/licenses\/itf-ffl/);
  assert.deepEqual(hits, []);
});
