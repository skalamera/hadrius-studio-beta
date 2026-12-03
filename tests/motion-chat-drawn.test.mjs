// Drawing one blocked screen (tools/motion-chat-drawn.mjs): fake strict Claude, the real offline rasterizer. No model,
// network or MCP call; reference screenshots are temporary PNGs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { drawScreen, drawRunnerOptions, withReferenceCopies, sourceReferences, DRAW_MCP_TOOLS, DrawError } from '../tools/motion-chat-drawn.mjs';
import { renderDrawn } from '../tools/motion-drawn.mjs';
import { drawnPrompt } from '../tools/motion-chat-prompts.mjs';

const VIEW = { width: 800, height: 450 };
const OPUS = { model: 'claude-opus-5-5', turns: 30, costUsd: 1.25 };
async function refPng(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawn-ref-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const r = await renderDrawn({ html: '<div data-target style="width:50px;height:20px">x</div>', viewport: VIEW, icons: null });
  const file = path.join(dir, 'step_aaaaaaaaaaaa.png');
  fs.writeFileSync(file, r.png);
  return file;
}
const BLOCKED = { route: '/people-oversight/people-directory', module: 'People oversight', screen: 'People directory list', target: 'the "Add employees" button', known: 'Tenant: Hadrius Academy (1150).', reason: 'the list never finished loading', step: { id: 'p02' } };
const GOOD = '<!doctype html><html><head><style>body{margin:0;font-family:Satoshi,sans-serif}.b{width:140px;height:36px;color:#fff;background-color:#5b3fd6}</style></head><body><span data-icon="users"></span><table><tr><td>Sample Employee 1</td><td>sample1@example.com</td></tr></table><button class="b" data-target>Add employees</button></body></html>';
const fakeAsk = (answers, seen) => async (prompt, opts) => {
  seen.push({ prompt, opts, copies: opts.draw.allowedTools.split(',').filter((x) => x.startsWith('Read(')).map((r) => r.slice(6, -1)) });
  // The copies exist (read-only) while Claude runs.
  for (const f of seen.at(-1).copies) assert.ok(fs.existsSync(f));
  const a = answers.shift();
  if (a.error) throw a.error;
  opts.onMeta?.(a.meta || OPUS);
  return a.text;
};

test('the prompt carries the owner rules: generic sample rows, icons by name, company_features 1150 only, references, viewport', () => {
  const p = drawnPrompt({ blocked: BLOCKED, source: { repo: 'hadrius_frontend' }, references: [{ file: '/tmp/x/ref-1.png', shows: 'the Add employees form' }], viewport: VIEW, icons: 'users search x' });
  assert.match(p, /GENERIC SAMPLE ROWS/);
  assert.match(p, /"Sample Employee 1"/);
  assert.match(p, /sample1@example\.com/);
  assert.match(p, /Never real people, customers, firms or emails/);
  assert.match(p, /never gray skeleton bars/);
  assert.match(p, /<span data-icon="NAME"><\/span>/);
  assert.match(p, /ICON_NAMES: users search x/);
  assert.match(p, /never write SVG/);
  assert.match(p, /company_features with company "1150"/);
  assert.match(p, /Never look up any other company/);
  assert.match(p, /REFERENCE_SCREENSHOT_FILES:\n- \/tmp\/x\/ref-1\.png : the Add employees form/);
  assert.match(p, /exactly 800x450 CSS pixels/);
  assert.match(p, /Never show the result of an action that did not happen/);
  assert.match(p, /Drawn, not captured/);
  assert.doesNotMatch(p, /accept(ed)? (its|the) image|must accept/i, 'no acceptance step');
});

test('runner options: the codebase MCP + company_features + Read of exactly the copies, dontAsk, ToolSearch kept (no --tools narrowing)', () => {
  const o = drawRunnerOptions(['/private/tmp/d/ref-1.png', '/private/tmp/d/ref-2.png'], '/private/tmp/d');
  const allowed = o.allowedTools.split(',');
  assert.ok(allowed.includes('mcp__hadrius-codebase__company_features'));
  assert.ok(allowed.includes('mcp__hadrius-codebase__read_file'));
  assert.deepEqual(allowed.filter((a) => a.startsWith('Read(')), ['Read(//private/tmp/d/ref-1.png)', 'Read(//private/tmp/d/ref-2.png)']);
  assert.equal(allowed.some((a) => /db_select_query|Bash|Write|Edit|pylon/i.test(a)), false);
  assert.equal(o.permissionMode, 'dontAsk');
  assert.equal(o.builtinTools, undefined, 'built-ins are not narrowed, so ToolSearch (which reaches MCP tools) stays');
  assert.equal(o.noSessionPersistence, true);
  assert.equal(o.cwd, '/private/tmp/d');
  assert.deepEqual(DRAW_MCP_TOOLS.filter((t) => !t.startsWith('mcp__hadrius-codebase__')), []);
  assert.throws(() => drawRunnerOptions(['/elsewhere/ref-1.png'], '/private/tmp/d'), /own folder/);
});

test('drawScreen: one call, private read-only copies, a rendered PNG with the target, structured references, evidence', async (t) => {
  const ref = await refPng(t);
  const seen = [];
  const r = await drawScreen({ blocked: BLOCKED, neighbors: [{ file: ref, captureId: 'aaaaaaaaaaaa', shows: 'the form' }], viewport: VIEW },
    { ask: fakeAsk([{ text: JSON.stringify({ kind: 'drawn', html: GOOD, references: [{ file: 'apps/hadrius-app/src/features/x.tsx', startLine: 3, endLine: 5, quote: 'Add employees' }, { file: '/etc/passwd', startLine: 1, endLine: 1 }, { file: 'apps/../x', startLine: 1, endLine: 1 }], features: ['brokerage', 'bad key!'] }) }], seen), fonts: [] });
  assert.equal(seen.length, 1);
  assert.notEqual(seen[0].copies[0], ref, 'Claude reads a private copy, not the recording');
  assert.equal(fs.existsSync(seen[0].copies[0]), false, 'the private copy is removed afterwards');
  assert.ok(seen[0].prompt.includes(seen[0].copies[0]));
  assert.equal(seen[0].opts.purpose, 'draw');
  assert.equal(r.viewport.width, 800);
  assert.ok(r.target.width >= 100);
  assert.equal(r.label, 'Drawn, not captured');
  assert.equal(r.reason, 'The capture could not reach this screen: the list never finished loading');
  assert.equal(r.html, GOOD, 'the validated HTML as Claude wrote it (icons are drawn only in the rendered document)');
  assert.deepEqual(r.references.map((x) => x.kind), ['source', 'capture']);
  assert.equal(r.references[0].file, 'apps/hadrius-app/src/features/x.tsx');
  assert.equal(r.references[1].sha256, crypto.createHash('sha256').update(fs.readFileSync(ref)).digest('hex'));
  assert.deepEqual(r.features, ['brokerage']);
  assert.deepEqual(r.evidence.map((e) => [e.purpose, e.actual, e.ok, e.costUsd]), [['draw', 'claude-opus-5-5', true, 1.25]]);
});

test('an unknown icon gets ONE repair turn with the closest real names; a second refusal stops', async (t) => {
  const ref = await refPng(t);
  const bad = GOOD.replace('data-icon="users"', 'data-icon="user-group-add"');
  const seen = [];
  const r = await drawScreen({ blocked: BLOCKED, neighbors: [{ file: ref }], viewport: VIEW },
    { ask: fakeAsk([{ text: JSON.stringify({ kind: 'drawn', html: bad, references: [] }) }, { text: JSON.stringify({ kind: 'drawn', html: GOOD, references: [] }) }], seen), fonts: [] });
  assert.equal(seen.length, 2);
  assert.match(seen[1].prompt, /The server refused your previous answer: .*"user-group-add" \(closest: /);
  assert.match(seen[1].prompt, /This is a REDRAW/, 'the repair sees its own previous HTML');
  assert.deepEqual(r.evidence.map((e) => e.purpose), ['draw', 'draw-repair']);
  const seen2 = [];
  await assert.rejects(drawScreen({ blocked: BLOCKED, neighbors: [{ file: ref }], viewport: VIEW },
    { ask: fakeAsk([{ text: JSON.stringify({ kind: 'drawn', html: bad }) }, { text: JSON.stringify({ kind: 'drawn', html: bad.replace('<button', '<script>x()</script><button') }) }], seen2), fonts: [] }),
  (e) => e instanceof DrawError && e.code === 'render_refused' && e.evidence.length === 2);
  assert.equal(seen2.length, 2, 'never a third call');
});

test('refusals: no reference, another model, a refusal, a non-drawing answer', async (t) => {
  const ref = await refPng(t);
  await assert.rejects(drawScreen({ blocked: BLOCKED, neighbors: [], viewport: VIEW }, { ask: async () => { throw new Error('must not be asked'); } }), (e) => e.code === 'no_reference');
  await assert.rejects(drawScreen({ blocked: { ...BLOCKED, reason: '' }, neighbors: [{ file: ref }], viewport: VIEW }, { ask: async () => '' }), (e) => e.code === 'not_drawable');
  await assert.rejects(drawScreen({ blocked: BLOCKED, neighbors: [{ file: ref }], viewport: VIEW }, { ask: fakeAsk([{ text: JSON.stringify({ kind: 'drawn', html: GOOD }), meta: { model: 'gpt-6.1-sol', turns: 3 } }], []), fonts: [] }),
    (e) => e.code === 'model_refused' && /did not come from claude-opus-5-5/.test(e.message) && e.evidence[0].actual === 'gpt-6.1-sol');
  await assert.rejects(drawScreen({ blocked: BLOCKED, neighbors: [{ file: ref }], viewport: VIEW }, { ask: fakeAsk([{ text: JSON.stringify({ kind: 'refuse', message: 'The <b>list</b> could not be verified.' }) }], []), fonts: [] }),
    (e) => e.code === 'refused' && e.message === 'No screen was drawn: The list could not be verified.');
  await assert.rejects(drawScreen({ blocked: BLOCKED, neighbors: [{ file: ref }], viewport: VIEW }, { ask: fakeAsk([{ text: 'I drew it!' }], []), fonts: [] }), (e) => e.code === 'invalid_reply');
});

test('reference copies refuse non-PNGs and links; sourceReferences keeps only frontend files with plain lines', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawn-refs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const txt = path.join(dir, 'a.png'); fs.writeFileSync(txt, 'not a png');
  await assert.rejects(withReferenceCopies([txt], async () => 1), /not a PNG/);
  const ref = await refPng(t), link = path.join(dir, 'l.png'); fs.symlinkSync(ref, link);
  await assert.rejects(withReferenceCopies([link], async () => 1), /not a file/);
  assert.deepEqual(sourceReferences([{ file: 'packages/ui/src/a.tsx', startLine: 2, endLine: 1 }, { file: 'src/a.tsx', startLine: 1, endLine: 1 }, null]), []);
});

test('earlier drawings of the same video go to the prompt as context (last two, size-capped), never as references', async (t) => {
  const ref = await refPng(t);
  const seen = [];
  const before = [{ step: { id: 'p02', instruction: 'Type a title.' }, html: '<p>one</p>' }, { step: { id: 'p03', instruction: 'Click Save.' }, html: '<p>two</p>' }, { step: { id: 'p04', instruction: 'x' }, html: 'x'.repeat(20000) }];
  await drawScreen({ blocked: BLOCKED, neighbors: [{ file: ref, captureId: 'aaaaaaaaaaaa', shows: 'the form' }], viewport: VIEW, drawnBefore: before },
    { ask: fakeAsk([{ text: JSON.stringify({ kind: 'drawn', html: GOOD, references: [] }) }], seen), fonts: [] });
  const p = seen[0].prompt;
  assert.match(p, /DATA\.drawnBefore holds screens drawn EARLIER in this same video/);
  assert.match(p, /take the app's look from the reference screenshots and the source/);
  const data = JSON.parse(p.slice(p.indexOf('DATA\n') + 5, p.lastIndexOf('\nEND_DATA')));
  assert.deepEqual(data.drawnBefore.map((d) => d.step.id), ['p03', 'p04']);
  assert.equal(data.drawnBefore[1].html.length, 12000);
  assert.equal(seen[0].copies.length, 1, 'only the real capture is a readable reference');
  // Without earlier drawings the prompt is as before.
  const plain = drawnPrompt({ blocked: BLOCKED, source: null, references: [], viewport: VIEW, icons: 'x' });
  assert.doesNotMatch(plain, /drawnBefore/);
});

test('drawScreen: onProgress reaches the runner, each item tagged with the turn\'s purpose; without it the runner gets none', async (t) => {
  const ref = await refPng(t);
  const seen = [], items = [];
  const ask = async (prompt, opts) => { seen.push(opts); opts.onProgress?.({ kind: 'tool', text: 'Reading ref-1.png' }); opts.onMeta?.(OPUS); return JSON.stringify({ kind: 'drawn', html: GOOD, references: [] }); };
  await drawScreen({ blocked: BLOCKED, neighbors: [{ file: ref }], viewport: VIEW, onProgress: (i) => items.push(i) }, { ask, fonts: [] });
  assert.deepEqual(items, [{ kind: 'tool', text: 'Reading ref-1.png', purpose: 'draw' }]);
  seen.length = 0;
  await drawScreen({ blocked: BLOCKED, neighbors: [{ file: ref }], viewport: VIEW }, { ask, fonts: [] });
  assert.equal('onProgress' in seen[0], false);
});
