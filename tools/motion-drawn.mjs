// Drawn screens, offline (M5 Task 9; main plan §9.2/§9.6). When a product screen could not be captured, Claude may draw it
// as plain HTML/CSS; this module turns that HTML into a still PNG plus the box of its one [data-target] element, and
// nothing else. A drawn slide is labelled "Drawn, not captured" and never gates Save or Publish (owner decision, §10.1
// item 9): this module has no acceptance step.
//
// Two independent layers, either of which alone keeps the HTML inert:
//  1. Validation (validateDrawnHtml): the HTML is parsed by the browser's own parser in a DOMParser document (inert: no
//     scripts, no loads) and checked against an allowlist of tags and attributes. Every stylesheet and style attribute
//     is checked as raw text (no backslash escapes, no at-rules, no url()/var()/expression/animation/transition) AND as
//     the browser parsed it (CSSOM: style rules only, allowlisted longhand properties, no resource-bearing values).
//     Anything else refuses with one plain sentence. A normalized document is rebuilt from what passed, with a strict
//     Content-Security-Policy and trusted @font-face rules first in <head>.
//  2. Rendering: a fresh, non-persistent headless Chromium context with JavaScript disabled, offline, service workers
//     blocked, no downloads, every request aborted by route('**/*'); the document is set in memory (setContent, no file
//     or URL navigation). Any request attempt, popup or websocket refuses the render rather than pretending it was
//     faithful. The measurement and screenshot are Playwright driver calls, not page scripts.
// Fonts: only font files the server names (fonts: [{family, weight, file}]) are embedded as data: fonts by trusted code;
// the model's HTML cannot load fonts. Without them the page falls back to local system fonts.
// Icons: the HTML may only NAME an icon, <span data-icon="users"></span> (span only, plain name, empty). After the whole
// document passed validation, trusted code builds each <svg> with DOM calls from the server's vetted icon set
// (tools/motion-drawn-icons.mjs); the model never writes SVG, and an unknown name refuses listing the closest names.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { iconSet, closeIconNames, ICON_ATTRS, ICON_TAGS, ICON_NAME, SVG_ATTRS } from './motion-drawn-icons.mjs';

export const DRAWN_LABEL = 'Drawn, not captured';
export const MAX_DRAWN_HTML = 512 * 1024;
const MAX_FONT_BYTES = 2 * 1024 * 1024;
const RENDER_TIMEOUT_MS = 45000;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const TAGS = ['html', 'head', 'body', 'title', 'style', 'div', 'span', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'button', 'table', 'thead',
  'tbody', 'tfoot', 'tr', 'th', 'td', 'colgroup', 'col', 'caption', 'ul', 'ol', 'li', 'strong', 'em', 'b', 'i', 'small', 'label', 'section',
  'header', 'footer', 'nav', 'main', 'aside', 'hr', 'br', 'input', 'textarea', 'select', 'option'];
const GLOBAL_ATTRS = ['class', 'id', 'style', 'data-target', 'aria-label', 'aria-hidden', 'role', 'title', 'lang', 'dir', 'hidden'];
const TAG_ATTRS = {
  input: ['type', 'placeholder', 'value', 'checked', 'disabled', 'readonly'], textarea: ['placeholder', 'disabled', 'readonly', 'rows'],
  select: ['disabled'], option: ['selected', 'disabled', 'value'], button: ['disabled', 'type'], td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan'],
  col: ['span'], colgroup: ['span'], ol: ['start'],
};
const INPUT_TYPES = ['text', 'email', 'search', 'checkbox', 'radio', 'number', 'tel'];
// Longhand CSS properties a drawn screen may set (the browser expands shorthands into these).
const PROPERTY_RE = new RegExp('^(?:' + [
  'display', 'position', 'top', 'right', 'bottom', 'left', 'inset.*', 'z-index', 'float', 'clear', 'flex.*', 'order', 'grid.*', 'gap', 'row-gap',
  'column-gap', 'align-.*', 'justify-.*', 'place-.*', 'width', 'height', '(?:min|max)-(?:width|height)', 'aspect-ratio', 'margin.*', 'padding.*',
  'box-sizing', 'overflow.*', 'font-(?:family|size|weight|style|stretch|kerning|optical-sizing|size-adjust)', 'font-variant.*',
  'font-feature-settings', 'font-synthesis.*', 'line-height', 'letter-spacing', 'word-spacing', 'text-align.*', 'text-transform',
  'text-decoration.*', 'text-underline-offset', 'text-indent', 'text-overflow', 'text-wrap.*', 'text-rendering', '-webkit-font-smoothing',
  'white-space.*', 'word-break', 'overflow-wrap', 'hyphens', 'vertical-align', 'color', 'background-color', 'background-image',
  'background-(?:position.*|size|repeat|clip|origin|attachment|blend-mode)', 'border.*', 'outline.*', 'box-shadow', 'opacity', 'visibility',
  'table-layout', 'border-collapse', 'border-spacing', 'caption-side', 'empty-cells', 'list-style-type', 'list-style-position',
  'list-style-image', 'transform', 'transform-origin', 'object-fit', 'object-position', 'user-select', 'pointer-events', 'cursor', 'resize',
  'accent-color', 'appearance', '-webkit-appearance', '-webkit-line-clamp', '-webkit-box-orient', 'isolation', 'mix-blend-mode', 'direction',
  'unicode-bidi', 'tab-size', 'contain',
].join('|') + ')$');
// Values that could fetch, run, or reference something outside the page (checked on the browser's parsed form).
const BAD_VALUE_RE = /url\(|image-set|image\(|element\(|cross-fade|expression|attr\(|var\(|env\(|paint\(|src\(/i;
const SCHEME_RE = /\b(?:https?|ftp|file|data|javascript|vbscript|blob|wss?):/i;
const CSP = (fonts) => `default-src 'none'; script-src 'none'; connect-src 'none'; img-src 'none'; media-src 'none'; frame-src 'none'; object-src 'none'; font-src ${fonts ? 'data:' : "'none'"}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`;

// Trusted default size for icon placeholders (the drawn CSS may resize or recolor them: width, height, color).
const ICON_CSS = 'span[data-icon]{display:inline-block;width:16px;height:16px;flex:none;vertical-align:middle;line-height:0}span[data-icon]>svg{display:block;width:100%;height:100%}';
const iconsOf = (icons) => (icons === undefined ? iconSet() : icons);

const refuse = (why) => { const e = new Error(`The drawn screen was not rendered: ${why}`); e.code = 'drawn_refused'; return e; };

/** One plain reason the raw CSS text (a <style> body or a style attribute, after HTML decoding) is not allowed, or null. */
export function cssTextProblem(text) {
  const t = String(text);
  if (t.includes('\\')) return 'its CSS contains a backslash (CSS escapes are not allowed).';
  if (t.includes('<')) return 'its CSS contains a "<" character.';
  if (t.includes('@')) return 'its CSS uses an at-rule such as @import, @font-face or @media (none are allowed).';
  if (/url\s*\(/i.test(t)) return 'its CSS uses url(), and drawn screens cannot load anything.';
  if (/expression\s*\(/i.test(t)) return 'its CSS uses expression(), which is not allowed.';
  if (/behaviou?r\s*:|binding\s*:/i.test(t)) return 'its CSS uses behavior or binding, which is not allowed.';
  if (/animation/i.test(t)) return 'its CSS uses animation, and a drawn screen must be a still image.';
  if (/transition/i.test(t)) return 'its CSS uses transition, and a drawn screen must be a still image.';
  if (/var\s*\(|(?:^|[;{\s])--[\w-]*\s*:/.test(t)) return 'its CSS uses custom properties or var(), which are not allowed.';
  if (/\b(?:attr|env|image-set|image|element|cross-fade|paint)\s*\(/i.test(t)) return 'its CSS uses a function that can reference outside content.';
  if (SCHEME_RE.test(t)) return 'its CSS contains a URL scheme such as http: or data:.';
  if (/(?:^|[;{\s])content\s*:/i.test(t)) return 'its CSS sets content, which is not allowed.';
  return null;
}

/** Width/height of a PNG from its IHDR, or throws. */
export function pngSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47 || buf.toString('latin1', 12, 16) !== 'IHDR') throw new Error('not a PNG');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** Satoshi (the Hadrius app's --font-sans) from a folder of satoshi-<weight>.woff2 files, if one is configured:
 *  KBS_DRAWN_FONT_DIR, else assets/fonts/ in this repo. Empty when absent (system fonts are used). */
export function defaultDrawnFonts(dir = process.env.KBS_DRAWN_FONT_DIR || path.join(REPO_ROOT, 'assets', 'fonts')) {
  return [400, 500, 700].map((weight) => ({ family: 'Satoshi', weight, file: path.join(dir, `satoshi-${weight}.woff2`) }))
    .filter((f) => { try { return fs.statSync(f.file).isFile(); } catch { return false; } });
}

function fontFaces(fonts) {
  if (!Array.isArray(fonts) || !fonts.length) return '';
  return fonts.map((f) => {
    if (!f || typeof f.family !== 'string' || !/^[A-Za-z0-9 ]{1,40}$/.test(f.family)) throw refuse('a font family name is not a plain name.');
    const weight = Number(f.weight ?? 400);
    if (!Number.isInteger(weight) || weight < 100 || weight > 900) throw refuse('a font weight is not between 100 and 900.');
    if (typeof f.file !== 'string' || !path.isAbsolute(f.file)) throw refuse('a font file path is not absolute.');
    let bytes;
    try { const st = fs.statSync(f.file); if (!st.isFile() || st.size > MAX_FONT_BYTES) throw new Error(); bytes = fs.readFileSync(f.file); } catch { throw refuse(`the font file ${path.basename(f.file)} could not be read.`); }
    const magic = bytes.toString('latin1', 0, 4);
    const fmt = magic === 'wOF2' ? ['woff2', 'font/woff2'] : magic === 'wOFF' ? ['woff', 'font/woff'] : magic === 'OTTO' || bytes.readUInt32BE(0) === 0x00010000 ? ['opentype', 'font/otf'] : null;
    if (!fmt) throw refuse(`the font file ${path.basename(f.file)} is not a font.`);
    return `@font-face{font-family:"${f.family}";src:url(data:${fmt[1]};base64,${bytes.toString('base64')}) format("${fmt[0]}");font-weight:${weight};font-style:normal;font-display:block}`;
  }).join('\n');
}

function checkInput({ html, viewport, deviceScaleFactor = 1, signal }) {
  if (signal?.aborted) throw refuse('it was cancelled.');
  if (typeof html !== 'string' || !html.trim()) throw refuse('the HTML is empty.');
  if (Buffer.byteLength(html) > MAX_DRAWN_HTML) throw refuse(`the HTML is too large (over ${MAX_DRAWN_HTML / 1024} KB).`);
  const { width, height } = viewport || {};
  if (![width, height].every((n) => Number.isInteger(n) && n >= 200 && n <= 4000)) throw refuse('the screen size is not between 200 and 4000 pixels.');
  if (!(deviceScaleFactor >= 1 && deviceScaleFactor <= 3)) throw refuse('the pixel density is not between 1 and 3.');
}

// Runs in the validation page via the Playwright driver (the page itself has JavaScript disabled). Pure function of
// its argument; returns {problem} or {head, body, styles}.
function inspectInPage({ html, tags, globalAttrs, tagAttrs, inputTypes, propertySource, badValueSource, schemeSource, iconNodes = {}, aliases = {}, svgAttrs = {}, iconTags = [], iconAttrSources = {}, iconNameSource }) {
  const PROP = new RegExp(propertySource), BAD = new RegExp(badValueSource, 'i'), SCHEME = new RegExp(schemeSource, 'i'), ICON = new RegExp(iconNameSource);
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const allowedTags = new Set(tags);
  const declProblem = (decl, where) => {
    for (let i = 0; i < decl.length; i++) {
      const prop = decl[i];
      if (!PROP.test(prop)) return `${where} sets the CSS property ${prop}, which is not allowed.`;
      const value = decl.getPropertyValue(prop);
      if (BAD.test(value) || SCHEME.test(value)) return `${where} gives ${prop} a value that can reference outside content.`;
    }
    return null;
  };
  const styles = [];
  for (const el of doc.querySelectorAll('*')) {
    const tag = el.localName;
    if (el.namespaceURI !== 'http://www.w3.org/1999/xhtml' || !allowedTags.has(tag)) return { problem: `it uses the <${tag}> tag, which is not allowed.` };
    for (const a of el.attributes) {
      const name = a.name.toLowerCase();
      if (/^on/.test(name)) return { problem: `it uses the ${name} event attribute, which is not allowed.` };
      if (name === 'data-icon') {
        if (tag !== 'span') return { problem: `it puts data-icon on <${tag}>; icons are only <span data-icon="name"></span>.` };
        if (!ICON.test(a.value) || a.value.length > 60) return { problem: 'a data-icon value is not a plain icon name (lowercase words joined by hyphens).' };
        if (el.childNodes.length) return { problem: `the icon placeholder <span data-icon="${a.value}"> is not empty; leave it empty (the server draws the icon).` };
        continue;
      }
      if (!globalAttrs.includes(name) && !(tagAttrs[tag] || []).includes(name)) return { problem: `it uses the ${name} attribute on <${tag}>, which is not allowed.` };
      if (SCHEME.test(a.value)) return { problem: `the ${name} attribute contains a URL scheme such as javascript:, http: or data:.` };
      if (name !== 'style' && /url\s*\(/i.test(a.value)) return { problem: `the ${name} attribute contains url().` };
      if (tag === 'input' && name === 'type' && !inputTypes.includes(a.value.toLowerCase())) return { problem: `it uses an input of type ${a.value}, which is not allowed.` };
      if (tag === 'button' && name === 'type' && !['button', 'submit', 'reset'].includes(a.value.toLowerCase())) return { problem: `it uses a button of type ${a.value}, which is not allowed.` };
      if (tag === 'style') return { problem: 'a <style> element has attributes, which is not allowed.' };
    }
    if (el.hasAttribute('style')) {
      const raw = el.getAttribute('style');
      styles.push({ kind: 'attr', raw });
      const p = declProblem(el.style, `a style attribute on <${tag}>`);
      if (p) return { problem: p, raw };
    }
    if (tag === 'style') {
      const raw = el.textContent;
      styles.push({ kind: 'sheet', raw });
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(raw);
      for (const rule of sheet.cssRules) {
        if (rule.constructor.name !== 'CSSStyleRule' || rule.cssRules?.length) return { problem: 'its stylesheet has a rule other than a plain style rule.', raw };
        const p = declProblem(rule.style, `the rule for ${rule.selectorText}`);
        if (p) return { problem: p, raw };
      }
    }
  }
  const targets = doc.querySelectorAll('[data-target]');
  if (targets.length !== 1) return { problem: `it must mark exactly one element with data-target (found ${targets.length}).`, styles };
  // Icons (trusted data, never the model's markup): every <span data-icon="name"> was checked above (span only, plain
  // name, empty); unknown names refuse; known ones get an <svg> built here with DOM calls from the vetted geometry.
  const placeholders = [...doc.querySelectorAll('span[data-icon]')];
  const unknown = [...new Set(placeholders.map((el) => el.getAttribute('data-icon')).filter((n) => !iconNodes[aliases[n] || n]))];
  if (unknown.length) return { problem: 'unknown_icons', unknownIcons: unknown, styles };
  const SVG = 'http://www.w3.org/2000/svg';
  const ATTR = Object.fromEntries(Object.entries(iconAttrSources).map(([k, s]) => [k, new RegExp(s)]));
  for (const el of placeholders) {
    const name = aliases[el.getAttribute('data-icon')] || el.getAttribute('data-icon');
    const svg = doc.createElementNS(SVG, 'svg');
    for (const [k, v] of Object.entries(svgAttrs)) svg.setAttribute(k, v);
    for (const [tag, attrs] of iconNodes[name]) {
      if (!iconTags.includes(tag)) return { problem: 'the icon set is damaged.', styles };
      const part = doc.createElementNS(SVG, tag);
      for (const [k, v] of Object.entries(attrs)) {
        if (!ATTR[k] || typeof v !== 'string' || !ATTR[k].test(v)) return { problem: 'the icon set is damaged.', styles };
        part.setAttribute(k, v);
      }
      svg.appendChild(part);
    }
    el.setAttribute('data-icon', name);
    el.appendChild(svg);
  }
  const sheets = [...doc.querySelectorAll('style')].map((s) => { const t = s.textContent; s.remove(); return t; });
  return { styles, sheets, title: doc.title, body: doc.body ? doc.body.outerHTML : '<body></body>', icons: placeholders.length };
}

async function launch(chromium) {
  return chromium.launch({ headless: true, args: ['--disable-background-networking', '--disable-component-update', '--disable-domain-reliability', '--disable-sync', '--no-first-run', '--metrics-recording-only'] });
}

async function inertContext(browser, viewport, deviceScaleFactor) {
  const ctx = await browser.newContext({ javaScriptEnabled: false, offline: true, serviceWorkers: 'block', acceptDownloads: false, viewport, deviceScaleFactor, bypassCSP: false, colorScheme: 'light', locale: 'en-US', timezoneId: 'America/New_York' });
  const counts = { blocked: 0, requests: 0, popups: 0, sockets: 0 };
  await ctx.route('**/*', (route) => { counts.blocked++; return route.abort('blockedbyclient').catch(() => {}); });
  ctx.on('request', (r) => { if (!r.url().startsWith('data:')) counts.requests++; });
  return { ctx, counts };
}

async function validateWith(browser, html, fonts, icons) {
  const { ctx } = await inertContext(browser, { width: 800, height: 600 }, 1);
  try {
    const page = await ctx.newPage();
    const r = await page.evaluate(inspectInPage, {
      html, tags: TAGS, globalAttrs: GLOBAL_ATTRS, tagAttrs: TAG_ATTRS, inputTypes: INPUT_TYPES,
      propertySource: PROPERTY_RE.source, badValueSource: BAD_VALUE_RE.source, schemeSource: SCHEME_RE.source,
      iconNodes: icons ? icons.subset(icons.names) : {}, aliases: icons ? icons.aliases : {}, svgAttrs: SVG_ATTRS, iconTags: ICON_TAGS,
      iconAttrSources: Object.fromEntries(Object.entries(ICON_ATTRS).map(([k, re]) => [k, re.source])), iconNameSource: ICON_NAME.source,
    });
    // Raw-text checks run on everything first so an escape trick gets its own plain reason.
    for (const s of [...(r.styles || []), ...(r.raw != null ? [{ raw: r.raw }] : [])]) { const p = cssTextProblem(s.raw); if (p) throw refuse(p); }
    if (r.problem === 'unknown_icons') {
      const list = r.unknownIcons.slice(0, 8).map((n) => `"${n}" (closest: ${icons ? closeIconNames(n, icons).join(', ') : 'none'})`).join('; ');
      throw Object.assign(refuse(`it names icons that are not in the app's icon set: ${list}. Use only names from the icon list.`), { unknownIcons: r.unknownIcons.slice(0, 8) });
    }
    if (r.problem) throw refuse(r.problem);
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
    const faces = fontFaces(fonts);
    const normalized = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP(!!faces)}">`
      + (r.title ? `<title>${esc(r.title)}</title>` : '')
      + (faces ? `<style>${faces}</style>` : '')
      + (r.icons ? `<style>${ICON_CSS}</style>` : '')
      + r.sheets.map((s) => `<style>${s}</style>`).join('')
      + `</head>${r.body}</html>`;
    return { html: normalized, icons: r.icons || 0 };
  } finally { await ctx.close().catch(() => {}); }
}

async function rasterize(browser, html, viewport, deviceScaleFactor, settleMs = 0) {
  const { ctx, counts } = await inertContext(browser, viewport, deviceScaleFactor);
  try {
    const page = await ctx.newPage();
    ctx.on('page', () => { counts.popups++; });   // after our own page: any further page is a popup
    page.on('websocket', () => { counts.sockets++; });
    await page.setContent(html, { waitUntil: 'load', timeout: 20000 });
    await page.evaluate(() => document.fonts.ready.then(() => true)).catch(() => {});
    if (settleMs) await page.waitForTimeout(settleMs);
    const loc = page.locator('[data-target]');
    const n = await loc.count();
    let box = null, visible = false;
    if (n === 1) { visible = await loc.isVisible(); box = visible ? await loc.boundingBox() : null; }
    const png = await page.screenshot({ type: 'png', fullPage: false, animations: 'disabled', caret: 'hide', scale: 'device' });
    return { png, n, visible, box, counts };
  } finally { await ctx.close().catch(() => {}); }
}

async function withBrowser(chromium, signal, fn) {
  if (!chromium) ({ chromium } = await import('playwright'));
  const browser = await launch(chromium);
  const onAbort = () => { browser.close().catch(() => {}); };
  signal?.addEventListener?.('abort', onAbort, { once: true });
  let timer;
  try {
    return await Promise.race([
      fn(browser),
      new Promise((_, rej) => { timer = setTimeout(() => rej(refuse('rendering took too long.')), RENDER_TIMEOUT_MS); }),
    ]);
  } catch (e) {
    if (signal?.aborted) throw refuse('it was cancelled.');
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
    await browser.close().catch(() => {});
  }
}

/** Validate untrusted drawn HTML and return the normalized document that would be rendered (nothing is rendered). */
export async function validateDrawnHtml(html, { fonts = [], icons } = {}, deps = {}) {
  checkInput({ html, viewport: { width: 800, height: 600 } });
  return withBrowser(deps.chromium, null, (browser) => validateWith(browser, html, fonts, iconsOf(icons)));
}

/**
 * renderDrawn({html, viewport:{width,height}, deviceScaleFactor=1, fonts=[], icons, signal}, {chromium}) ->
 *   {png, sha256, width, height, target:{x,y,width,height}, html (normalized), sourceHtml (the validated input), icons, label}
 * icons: the server icon set (default: assets/drawn-icons, tools/motion-drawn-icons.mjs); null = no icons allowed.
 * width/height are the PNG's pixel size (viewport x deviceScaleFactor); target is in CSS pixels of the viewport.
 */
export async function renderDrawn({ html, viewport, deviceScaleFactor = 1, fonts = [], icons, signal } = {}, deps = {}) {
  checkInput({ html, viewport, deviceScaleFactor, signal });
  const set = iconsOf(icons);
  return withBrowser(deps.chromium, signal, async (browser) => {
    const v = await validateWith(browser, html, fonts, set);
    if (signal?.aborted) throw refuse('it was cancelled.');
    const r = await rasterize(browser, v.html, viewport, deviceScaleFactor);
    const { blocked, requests, popups, sockets } = r.counts;
    if (blocked || requests || popups || sockets) throw refuse('it tried to load something from the network, so the image was not used.');
    if (r.n !== 1) throw refuse(`it must mark exactly one element with data-target (found ${r.n}).`);
    if (!r.visible || !r.box) throw refuse('the data-target element is not visible.');
    const target = { x: Math.round(r.box.x), y: Math.round(r.box.y), width: Math.round(r.box.width), height: Math.round(r.box.height) };
    if (target.width < 4 || target.height < 4) throw refuse('the data-target element is too small (under 4 by 4 pixels).');
    if (r.box.x < -0.5 || r.box.y < -0.5 || r.box.x + r.box.width > viewport.width + 0.5 || r.box.y + r.box.height > viewport.height + 0.5) throw refuse('the data-target element is not entirely inside the screen.');
    const size = pngSize(r.png);
    const want = { width: Math.round(viewport.width * deviceScaleFactor), height: Math.round(viewport.height * deviceScaleFactor) };
    if (size.width !== want.width || size.height !== want.height) throw refuse(`the image came out ${size.width}x${size.height} instead of ${want.width}x${want.height}.`);
    return { png: r.png, sha256: crypto.createHash('sha256').update(r.png).digest('hex'), ...size, target, html: v.html, sourceHtml: html, icons: v.icons, label: DRAWN_LABEL };
  });
}

/** Tests only: the browser layer alone (validation skipped), to prove it is inert by itself. Never used by product code. */
export async function renderInertForTest({ html, viewport, deviceScaleFactor = 1, settleMs = 0 }, deps = {}) {
  return withBrowser(deps.chromium, null, async (browser) => {
    const r = await rasterize(browser, html, viewport, deviceScaleFactor, settleMs);
    return { target: r.box && { x: Math.round(r.box.x), y: Math.round(r.box.y), width: Math.round(r.box.width), height: Math.round(r.box.height) }, blockedRequests: r.counts.blocked + r.counts.requests, popups: r.counts.popups };
  });
}
