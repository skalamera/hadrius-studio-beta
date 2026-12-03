// DEV-ONLY fidelity spike for drawn screens (M5 Task 9 validation; owner decision 2026-12-02: validate on 2-3 real
// Academy screens side by side before relying on drawing). Not wired into the bridge, recorder, chat or build.
//
// For each chosen screen of a saved Motion project: Claude (claude-opus-5-5, high effort, Claude CLI only, no fallback)
// reads the real frontend source through the read-only hadrius-codebase MCP and ONE neighboring real capture of a
// DIFFERENT screen (never the target's own capture), and returns inert HTML per the drawnPrompt rules. The HTML is
// rasterized with tools/motion-drawn.mjs and composed next to the real capture of the target screen.
//
//   node tools/motion-drawn-spike.mjs --prepare               # write prompts only, no model call
//   node tools/motion-drawn-spike.mjs --draw A [--retry]      # one Claude call for screen A (retry adds feedback.txt)
//   node tools/motion-drawn-spike.mjs --compose               # rasterize every saved draw + side-by-sides + similarity
// Hard budget: at most 8 Claude calls in total, tracked in <out>/calls.json; the answer of any other model is refused.
import { execFile } from 'node:child_process';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeEnv, extractJson } from './coverage-scan.mjs';
import { renderDrawn, defaultDrawnFonts, pngSize, DRAWN_LABEL } from './motion-drawn.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL = 'claude-opus-5-5', EFFORT = 'high', MAX_CALLS = 8;
const OUT = process.env.DRAWN_SPIKE_OUT || path.join(os.homedir(), '.hermes', 'cache', 'scratch', 'drawn-spike');
const PROJECT = path.join(REPO_ROOT, 'out', '_motion', 'Add-a-new-employee-in-the-People-directory');
const FONT_DIR = process.env.KBS_DRAWN_FONT_DIR || path.join(os.homedir(), 'Documents', 'Projects', 'hadrius_frontend', 'packages', 'print-templates', 'public');
const MCP_TOOLS = ['search_code', 'read_file', 'file_tree', 'list_directory', 'list_repos', 'get_framework', 'get_policy', 'search_by_tag'].map((t) => `mcp__hadrius-codebase__${t}`);
const cap = (f) => path.join(PROJECT, 'assets', 'captures', f);

// Which slide is which comes from the project's script.json/spec.json (motionSceneId -> motionCapture).
const SCREENS = {
  A: {
    slide: 's01', capture: 'step_0dc0baed9a6e.png', reference: { slide: 's03', capture: 'step_d41a29285f02.png', what: 'the Add employees page (route /employees/new), a DIFFERENT screen of the same app, captured in the same session' },
    blocked: {
      route: '/people-oversight/people-directory', module: 'People oversight', screen: 'People directory (the list of the firm\'s employees), initial state right after navigation, no dialogs open',
      target: 'the "Add employees" button in the page header area (mark it data-target)',
      known: 'Tenant: Hadrius Academy demo company (company id 1150). Signed-in user: Stephen Skalamera (stephen@hadrius.com). The people listed in this tenant are not known to you.',
    },
  },
  B: {
    slide: 's08', capture: 'step_e831d7458710.png', reference: { slide: 's01', capture: 'step_0dc0baed9a6e.png', what: 'the People directory list (route /people-oversight/people-directory), a DIFFERENT screen of the same app, captured in the same session' },
    blocked: {
      route: '/employees/new', module: 'People oversight', screen: 'Add employees page, Manual tab, form partly filled in, just before clicking the primary "Add employee" button; page scrolled to the top',
      target: 'the primary "Add employee" submit button (mark it data-target)',
      known: 'Values the walkthrough already entered: First name "Alex", Last name "Rivera", email "alex.rivera@example.com" typed into Email addresses and then added with the plus button (so it is now shown as an added address and the email input is empty again). Send email invite left at its default. Middle name, invitation template and start date untouched. Tenant: Hadrius Academy (1150); signed-in user Stephen Skalamera (stephen@hadrius.com).',
    },
  },
  C: {
    slide: 's09', capture: 'step_ffa9fd969c74.png', reference: { slide: 's08', capture: 'step_e831d7458710.png', what: 'the Add employees form (route /employees/new) filled in just before saving, a DIFFERENT screen of the same app, captured in the same session' },
    blocked: {
      route: '/people-oversight/people-directory', module: 'People oversight', screen: 'People directory list immediately after "Add employee" succeeded on /employees/new and the app navigated back here, with the success toast showing',
      target: 'the success toast (mark the whole toast data-target)',
      known: 'The employee just added: Alex Rivera (alex.rivera@example.com). Tenant: Hadrius Academy demo company (1150). Signed-in user: Stephen Skalamera (stephen@hadrius.com). The other people listed in this tenant are not known to you.',
    },
  },
};

const ALLOWED_TAGS = 'html, head, body, title, style, div, span, p, h1-h6, button, table, thead, tbody, tfoot, tr, th, td, colgroup, col, caption, ul, ol, li, strong, em, b, i, small, label, section, header, footer, nav, main, aside, hr, br, input (type text/email/search/checkbox/radio/number/tel), textarea, select, option';

// The prompt the 2026-12-02 spike used, frozen here so its results stay reproducible. The PRODUCT prompt is
// tools/motion-chat-prompts.mjs drawnPrompt (generic sample rows, icons by name, company_features); use that one.
function spikeDrawnPrompt({ blocked, source, neighbors, previousHtml = null, viewport, feedback = null }) {
  return `Draw only the single blocked product screen described in DATA. It was not captured. Real captures always take priority. Read the actual frontend component and dependencies through the read-only MCP first; match the neighboring captures' layout, spacing, typography and visible wording. Do not invent app capabilities, customer data, successful writes or downstream state. If evidence is inadequate return {"kind":"refuse","message":"The blocked screen could not be verified."}.
Otherwise return JSON {"kind":"drawn","html":"","references":[{"file":"","startLine":1,"endLine":1,"quote":""}]}. HTML is inert HTML/CSS only at the supplied viewport, exactly one visible [data-target], no script, event handlers, links, forms, SVG, embeds, URLs, imports, fonts, animation or network. Do not embed base64 assets. Do not say captured or accepted. The server will rasterize it offline and the slide will be labelled "${DRAWN_LABEL}". Keep target and all content within the viewport.
How to work: use ONLY the hadrius-codebase MCP tools (repo "hadrius_frontend"; routing is two-layer: apps/hadrius-app/pages/** are thin route files, the real UI lives under apps/hadrius-app/src/**; the shared design system and app shell/sidebar are in packages/ui and apps/hadrius-app/src/components). Read the page component for the route, the layout/sidebar shell and any tab/table/toast components it uses, and their Tailwind classes, to get exact labels, structure and sizes. Then Read the neighbor capture file(s) listed in DATA with the Read tool (they are the only files you may read) to match the real rendered look: sidebar, header, colors, spacing, font sizes, borders, radii. Never Read anything else.
Technical limits the server enforces (anything else is refused): allowed tags: ${ALLOWED_TAGS}. Allowed attributes: class, id, style, data-target, aria-label, aria-hidden, role, title, lang, dir, hidden; plus type/placeholder/value/checked/disabled/readonly on inputs, colspan/rowspan on cells. CSS: plain style rules and style attributes only; no at-rules of any kind (@media, @import, @font-face, @keyframes), no backslashes, no url(), no var() or custom properties, no content property (so no ::before/::after text), no animation or transition, no attr()/env()/image-set(). Icons: there is no SVG or images, so draw small icons as simple CSS shapes or a plain Unicode glyph, or leave a neutral placeholder square; do not fake brand logos beyond the word mark text. Fonts: the server provides the app's font family "Satoshi" (weights 400, 500, 700) — use font-family: Satoshi, system-ui, sans-serif. Tailwind classes have no effect (there is no stylesheet but yours): write real CSS. Viewport is exactly ${viewport.width}x${viewport.height} CSS pixels at device scale 1; body margin 0; nothing may scroll; the page must look like a browser screenshot of the app at that size.${feedback ? `\nREVIEW_FEEDBACK on your previous draw (fix these; previousHtml in DATA is your earlier attempt):\n${feedback}` : ''}
Reply with the JSON only.
DATA\n${JSON.stringify({ blocked, source, neighbors, previousHtml, viewport })}\nEND_DATA`;
}

// The budget ledger is one file per call (calls/<n>.json), created with the exclusive "wx" flag so
// concurrent draws can never lose or double-claim a slot.
function ledgerCount() { try { return fs.readdirSync(path.join(OUT, 'calls')).filter((f) => f.endsWith('.json')).length; } catch { return 0; } }
function claimSlot(entry) {
  fs.mkdirSync(path.join(OUT, 'calls'), { recursive: true });
  for (let n = 1; n <= MAX_CALLS; n++) {
    const f = path.join(OUT, 'calls', `${n}.json`);
    try { fs.writeFileSync(f, JSON.stringify({ ...entry, n }, null, 2), { flag: 'wx' }); return f; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  throw new Error(`call budget spent (${MAX_CALLS}/${MAX_CALLS}); not calling Claude`);
}

function promptFor(id, { retry = false } = {}) {
  const s = SCREENS[id];
  const dir = path.join(OUT, id);
  const viewport = pngSize(fs.readFileSync(cap(s.capture)));
  const refCopy = path.join(dir, 'neighbor', 'reference.png');
  fs.mkdirSync(path.dirname(refCopy), { recursive: true });
  fs.rmSync(refCopy, { force: true });
  fs.copyFileSync(cap(s.reference.capture), refCopy);
  fs.chmodSync(refCopy, 0o444);
  const real = fs.realpathSync(refCopy);
  const previousHtml = retry ? fs.readFileSync(path.join(dir, 'draw-1.html'), 'utf8') : null;
  const feedback = retry ? fs.readFileSync(path.join(dir, 'feedback.txt'), 'utf8').trim() : null;
  const prompt = spikeDrawnPrompt({
    blocked: { ...s.blocked, attempted: true, reason: 'No capture of this screen is available to you for this draw. The owner has authorized drawing it from source to validate drawn-screen fidelity; evidence = the frontend source you read plus the neighbor capture. Read both before deciding.' },
    source: { repo: 'hadrius_frontend', via: 'hadrius-codebase MCP (read-only)', route: s.blocked.route },
    neighbors: [{ captureId: s.reference.capture, file: real, shows: s.reference.what, viewport }],
    previousHtml, viewport, feedback,
  });
  return { prompt, real, dir, viewport };
}

function runClaude(prompt, { refFile, cwd }) {
  // Mirrors the bridge's strict Motion runner with tools (tools/ai-bridge.mjs motionChatAsk/motionClaude -> coverage-scan
  // runClaude strict): Claude CLI only, --model claude-opus-5-5 --effort high, no --fallback-model, --allowedTools = the
  // read-only hadrius-codebase MCP tools; plus exactly one Read permission for the neighbor copy, dontAsk (anything not
  // pre-approved is denied), cwd = the folder holding only that copy, no saved session. (A first try that added
  // --tools Read --restricted got no tool use at all, one turn, and refused (calls/1-3.json): Claude Code reaches MCP tools
  // through ToolSearch, and --tools Read removed it. A product runner that narrows built-ins must keep ToolSearch.) stream-json --verbose
  // so the init event (tools and MCP servers actually available) is kept as evidence.
  const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--max-turns', '60', '--model', MODEL, '--effort', EFFORT,
    '--permission-mode', 'dontAsk', '--no-session-persistence',
    '--allowedTools', [...MCP_TOOLS, `Read(/${refFile})`].join(',')];
  return new Promise((resolve, reject) => {
    const child = execFile('claude', args, { maxBuffer: 256 * 1024 * 1024, timeout: 900000, killSignal: 'SIGKILL', env: claudeEnv(), cwd }, (err, stdout, stderr) => {
      const events = String(stdout || '').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      const parsed = events.findLast((e) => e.type === 'result');
      const init = events.find((e) => e.type === 'system' && e.subtype === 'init') || null;
      if (!parsed) return reject(new Error(`claude CLI failed: ${String(stderr || err?.message || 'no result').slice(0, 400)}`));
      const toolUses = events.filter((e) => e.type === 'assistant').flatMap((e) => (e.message?.content || []).filter((c) => c.type === 'tool_use').map((c) => ({ name: c.name, input: c.input })));
      resolve({ parsed, init: init && { tools: init.tools, mcp_servers: init.mcp_servers, model: init.model, permissionMode: init.permissionMode }, toolUses });
    });
    child.stdin?.end();
  });
}

function actualModel(modelUsage) {
  const entries = Object.entries(modelUsage || {});
  if (!entries.length) return null;
  return entries.reduce((b, e) => ((e[1]?.outputTokens || 0) > (b[1]?.outputTokens || 0) ? e : b))[0];
}

async function draw(id, retry) {
  const attempt = retry ? 2 : 1;
  const { prompt, real, dir } = promptFor(id, { retry });
  fs.writeFileSync(path.join(dir, `prompt-${attempt}.txt`), prompt);
  const entry = { screen: id, attempt, requested: MODEL, effort: EFFORT, startedAt: new Date().toISOString() };
  const slot = claimSlot(entry);   // counted before the call: a crashed call still spends budget
  const t0 = Date.now();
  const { parsed, init, toolUses } = await runClaude(prompt, { refFile: real, cwd: path.dirname(real) });
  entry.init = init; entry.toolUses = toolUses.map((t) => `${t.name} ${JSON.stringify(t.input).slice(0, 200)}`);
  entry.seconds = Math.round((Date.now() - t0) / 1000);
  entry.modelUsage = parsed.modelUsage || null;
  entry.actual = actualModel(parsed.modelUsage);
  entry.numTurns = parsed.num_turns ?? null; entry.costUsd = parsed.total_cost_usd ?? null; entry.isError = !!parsed.is_error; entry.subtype = parsed.subtype || null;
  entry.permissionDenials = parsed.permission_denials || [];
  fs.writeFileSync(slot, JSON.stringify({ ...JSON.parse(fs.readFileSync(slot, 'utf8')), ...entry }, null, 2));
  fs.writeFileSync(path.join(dir, `claude-${attempt}.json`), JSON.stringify(parsed, null, 2));
  if (entry.actual !== MODEL) throw new Error(`refused: the answer came from ${entry.actual || 'an unreported model'}, not ${MODEL}`);
  if (parsed.is_error) throw new Error(`claude error: ${String(parsed.result).slice(0, 300)}`);
  const reply = extractJson(parsed.result);
  fs.writeFileSync(path.join(dir, `reply-${attempt}.json`), JSON.stringify(reply, null, 2));
  if (reply.kind !== 'drawn' || typeof reply.html !== 'string') { console.log(`${id}#${attempt}: Claude did not draw:`, JSON.stringify(reply).slice(0, 400)); return; }
  fs.writeFileSync(path.join(dir, `draw-${attempt}.html`), reply.html);
  fs.writeFileSync(path.join(dir, `references-${attempt}.json`), JSON.stringify(reply.references || [], null, 2));
  console.log(`${id}#${attempt}: drew ${reply.html.length} chars, ${entry.numTurns} turns, model ${entry.actual}, $${entry.costUsd}`);
}

async function compose() {
  const { chromium } = await import('playwright');
  const fonts = defaultDrawnFonts(FONT_DIR);
  const summary = { fonts: fonts.map((f) => f.file), screens: {} };
  const browser = await chromium.launch();
  try {
    for (const id of Object.keys(SCREENS)) {
      const s = SCREENS[id], dir = path.join(OUT, id);
      if (!fs.existsSync(dir)) continue;
      for (const attempt of [1, 2]) {
        const htmlFile = path.join(dir, `draw-${attempt}.html`);
        if (!fs.existsSync(htmlFile)) continue;
        const realPng = fs.readFileSync(cap(s.capture));
        const viewport = pngSize(realPng);
        const key = `${id}#${attempt}`;
        let r;
        try { r = await renderDrawn({ html: fs.readFileSync(htmlFile, 'utf8'), viewport, fonts }); } catch (e) { summary.screens[key] = { error: e.message }; console.log(key, e.message); continue; }
        fs.writeFileSync(path.join(dir, `drawn-${attempt}.png`), r.png);
        fs.writeFileSync(path.join(dir, `drawn-${attempt}.normalized.html`), r.html);
        // Trusted composition page (our own two images, JS on): side by side + grayscale SSIM on a 400x225 downscale.
        const ctx = await browser.newContext({ viewport: { width: 2 * viewport.width + 60, height: viewport.height + 110 }, deviceScaleFactor: 1, offline: true });
        const page = await ctx.newPage();
        const a = `data:image/png;base64,${realPng.toString('base64')}`, b = `data:image/png;base64,${r.png.toString('base64')}`;
        await page.setContent(`<html><body style="margin:0;background:#2b2b33;font:600 30px -apple-system,Helvetica,sans-serif;color:#fff">
          <div style="display:flex;gap:20px;padding:20px">
            <div><div style="height:50px">Real capture (${s.slide})</div><img id="a" src="${a}" style="display:block;width:${viewport.width}px;height:${viewport.height}px"></div>
            <div><div style="height:50px">${DRAWN_LABEL} (${s.slide}, attempt ${attempt})</div><div style="position:relative"><img id="b" src="${b}" style="display:block;width:${viewport.width}px;height:${viewport.height}px"><div style="position:absolute;left:${r.target.x - 3}px;top:${r.target.y - 3}px;width:${r.target.width}px;height:${r.target.height}px;border:3px dashed #ff3b6b"></div></div></div>
          </div></body></html>`);
        await page.waitForFunction(() => [...document.images].every((i) => i.complete && i.naturalWidth));
        const sbs = path.join(OUT, `side-by-side-${id}-${s.slide}-attempt${attempt}.png`);
        await page.screenshot({ path: sbs });
        const ssim = await page.evaluate(() => {
          const W = 400, H = 225;
          const gray = (img) => { const c = document.createElement('canvas'); c.width = W; c.height = H; const g = c.getContext('2d'); g.drawImage(img, 0, 0, W, H); const d = g.getImageData(0, 0, W, H).data; const o = new Float64Array(W * H); for (let i = 0; i < W * H; i++) o[i] = 0.299 * d[4 * i] + 0.587 * d[4 * i + 1] + 0.114 * d[4 * i + 2]; return o; };
          const x = gray(document.getElementById('a')), y = gray(document.getElementById('b'));
          const C1 = (0.01 * 255) ** 2, C2 = (0.03 * 255) ** 2, B = 8; let sum = 0, n = 0, mad = 0;
          for (let by = 0; by + B <= H; by += B) for (let bx = 0; bx + B <= W; bx += B) {
            let mx = 0, my = 0; for (let j = 0; j < B; j++) for (let i = 0; i < B; i++) { const k = (by + j) * W + bx + i; mx += x[k]; my += y[k]; }
            mx /= B * B; my /= B * B; let vx = 0, vy = 0, cv = 0;
            for (let j = 0; j < B; j++) for (let i = 0; i < B; i++) { const k = (by + j) * W + bx + i; vx += (x[k] - mx) ** 2; vy += (y[k] - my) ** 2; cv += (x[k] - mx) * (y[k] - my); }
            vx /= B * B - 1; vy /= B * B - 1; cv /= B * B - 1;
            sum += ((2 * mx * my + C1) * (2 * cv + C2)) / ((mx * mx + my * my + C1) * (vx + vy + C2)); n++;
          }
          for (let i = 0; i < W * H; i++) mad += Math.abs(x[i] - y[i]);
          return { ssim: +(sum / n).toFixed(4), meanAbsDiff: +(mad / (W * H)).toFixed(2) };
        });
        await ctx.close();
        summary.screens[key] = { slide: s.slide, realCapture: s.capture, reference: s.reference.capture, drawnPng: path.join(dir, `drawn-${attempt}.png`), sha256: r.sha256, target: r.target, sideBySide: sbs, ...ssim };
        console.log(key, JSON.stringify(summary.screens[key]));
      }
    }
    // Baseline: SSIM between two genuinely different real screens, to read the numbers against.
    const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
    const page = await ctx.newPage();
    const im = (f) => `data:image/png;base64,${fs.readFileSync(cap(f)).toString('base64')}`;
    await page.setContent(`<img id="a" src="${im('step_0dc0baed9a6e.png')}"><img id="b" src="${im('step_e831d7458710.png')}">`);
    await page.waitForFunction(() => [...document.images].every((i) => i.complete && i.naturalWidth));
    summary.baselineDifferentScreens = await page.evaluate(() => {
      const W = 400, H = 225; const gray = (img) => { const c = document.createElement('canvas'); c.width = W; c.height = H; const g = c.getContext('2d'); g.drawImage(img, 0, 0, W, H); const d = g.getImageData(0, 0, W, H).data; const o = new Float64Array(W * H); for (let i = 0; i < W * H; i++) o[i] = 0.299 * d[4 * i] + 0.587 * d[4 * i + 1] + 0.114 * d[4 * i + 2]; return o; };
      const x = gray(document.getElementById('a')), y = gray(document.getElementById('b')); const C1 = (0.01 * 255) ** 2, C2 = (0.03 * 255) ** 2, B = 8; let sum = 0, n = 0;
      for (let by = 0; by + B <= H; by += B) for (let bx = 0; bx + B <= W; bx += B) { let mx = 0, my = 0; for (let j = 0; j < B; j++) for (let i = 0; i < B; i++) { const k = (by + j) * W + bx + i; mx += x[k]; my += y[k]; } mx /= B * B; my /= B * B; let vx = 0, vy = 0, cv = 0; for (let j = 0; j < B; j++) for (let i = 0; i < B; i++) { const k = (by + j) * W + bx + i; vx += (x[k] - mx) ** 2; vy += (y[k] - my) ** 2; cv += (x[k] - mx) * (y[k] - my); } vx /= B * B - 1; vy /= B * B - 1; cv /= B * B - 1; sum += ((2 * mx * my + C1) * (2 * cv + C2)) / ((mx * mx + my * my + C1) * (vx + vy + C2)); n++; }
      return { pair: 's01 directory vs s08 form', ssim: +(sum / n).toFixed(4) };
    });
    await ctx.close();
  } finally { await browser.close(); }
  fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log('baseline', JSON.stringify(summary.baselineDifferentScreens), 'fonts', summary.fonts.length);
}

const argv = process.argv.slice(2);
fs.mkdirSync(OUT, { recursive: true });
if (argv.includes('--prepare')) {
  for (const id of Object.keys(SCREENS)) { fs.mkdirSync(path.join(OUT, id), { recursive: true }); const { prompt } = promptFor(id); fs.writeFileSync(path.join(OUT, id, 'prompt-1.txt'), prompt); }
  console.log('prompts written to', OUT, 'calls so far', ledgerCount());
} else if (argv.includes('--draw')) {
  const id = argv[argv.indexOf('--draw') + 1];
  if (!SCREENS[id]) throw new Error('unknown screen');
  fs.mkdirSync(path.join(OUT, id), { recursive: true });
  await draw(id, argv.includes('--retry'));
} else if (argv.includes('--compose')) {
  await compose();
} else {
  console.log('usage: --prepare | --draw <A|B|C> [--retry] | --compose');
}

