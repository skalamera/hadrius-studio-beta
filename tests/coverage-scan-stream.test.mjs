// Live activity for strict Claude calls (tools/coverage-scan.mjs runClaude strict + onProgress): the CLI runs as
// --output-format stream-json --verbose and its NDJSON lines become progress items, while the answer and onMeta stay
// exactly what json mode gives for the same envelope. Every `claude` here is a stand-in Node script on PATH that plays a
// recorded stream: nothing reaches Anthropic.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runClaude, toolActivity, streamActivity } from '../tools/coverage-scan.mjs';

const KEYS = ['PATH', 'KBS_CHAT_MODEL', 'KBS_CHAT_EFFORT', 'KBS_DECISION_EFFORT', 'KBS_AI_PROVIDER', 'KBS_AI_FALLBACK_PROVIDER', 'KBS_CODEX_CLI', 'KBS_AGY_CLI',
  'FAKE_MODE', 'FAKE_ARGS', 'FAKE_PID', 'FAKE_ENVELOPE'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ENVELOPE = {
  type: 'result', subtype: 'success', is_error: false, duration_ms: 4200, num_turns: 4, session_id: 's-1',
  result: 'Here is the plan.\n{"kind":"plan","plan":{"title":"Add a member"}}', total_cost_usd: 1.25,
  usage: { input_tokens: 1200, output_tokens: 910 },
  // the auxiliary small model sorts first; the answer was written by the model with the most output tokens
  modelUsage: { 'claude-haiku-4-5': { outputTokens: 10 }, 'claude-opus-5-5': { outputTokens: 900 } },
};
// A recorded stream-json run (shape of claude 2.1.x with --verbose): init, then assistant messages (one message id may
// arrive as several events, one per content block), tool results, and the result envelope last.
const STREAM = [
  { type: 'system', subtype: 'init', session_id: 's-1', model: 'claude-opus-5-5', tools: ['Read', 'ToolSearch', 'mcp__hadrius-codebase__search_code'] },
  { type: 'assistant', message: { id: 'msg_1', role: 'assistant', content: [{ type: 'thinking', thinking: 'The person wants the add-member flow. I should find the People page first.', signature: 'sig' }] } },
  { type: 'assistant', message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: 'Let me find where members are added.' }] } },
  { type: 'assistant', message: { id: 'msg_1', role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'ToolSearch', input: { query: 'select:mcp__hadrius-codebase__search_code' } }] } },
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }] } },
  { type: 'assistant', message: { id: 'msg_2', role: 'assistant', content: [{ type: 'tool_use', id: 'tu_2', name: 'mcp__hadrius-codebase__search_code', input: { query: 'Add member' } }] } },
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_2', content: [{ type: 'text', text: 'People.tsx:12' }] }] } },
  { type: 'assistant', message: { id: 'msg_3', role: 'assistant', content: [{ type: 'tool_use', id: 'tu_3', name: 'mcp__hadrius-codebase__read_file', input: { path: 'apps/hadrius-app/src/features/people/component_step_define.tsx', repo: 'hadrius' } }] } },
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_3', is_error: true, content: 'File not found: /Users/someone/secret/dir/component_step_define.tsx' }] } },
  { type: 'assistant', message: { id: 'msg_4', role: 'assistant', content: [{ type: 'tool_use', id: 'tu_4', name: 'Read', input: { file_path: '/private/var/folders/xy/slide-ref/ref-1.png' } }, { type: 'tool_use', id: 'tu_5', name: 'mcp__hadrius-codebase__company_features', input: { company_id: 1150, token: 'never-shown' } }] } },
  { type: 'assistant', message: { id: 'msg_5', role: 'assistant', content: [{ type: 'text', text: 'Found it. Writing the plan now.' }] } },
];

function fakeClaude(t) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-claude-stream-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const script = `#!${process.execPath}
const fs = require('fs'); const { spawn } = require('child_process');
const args = process.argv.slice(2);
if (process.env.FAKE_ARGS) fs.writeFileSync(process.env.FAKE_ARGS, JSON.stringify(args));
const mode = process.env.FAKE_MODE || 'ok';
const env = JSON.parse(process.env.FAKE_ENVELOPE || '{}');
const stream = args[args.indexOf('--output-format') + 1] === 'stream-json';
const lines = ${JSON.stringify(STREAM)};
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
(async () => {
  if (mode === 'sleep' || mode === 'grandchild') {
    if (mode === 'grandchild') { const g = spawn('sleep', ['30'], { stdio: 'ignore' }); fs.writeFileSync(process.env.FAKE_PID, String(g.pid)); }
    if (stream) out(lines[3]);
    setInterval(() => {}, 1000); return;
  }
  if (mode === 'plain') { process.stdout.write('not json at all\\n'); return; }
  if (mode === 'exit2') { process.stderr.write('boom: something broke'); process.exit(2); }
  if (stream) { for (const l of lines) { out(l); await new Promise((r) => setTimeout(r, 15)); } await new Promise((r) => setTimeout(r, 250)); out(env); }
  else process.stdout.write(JSON.stringify(env));
  if (env.is_error) process.exit(1);
})();
`;
  fs.writeFileSync(path.join(bin, 'claude'), script, { mode: 0o755 });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.FAKE_ARGS = path.join(bin, 'args.json');
  process.env.FAKE_PID = path.join(bin, 'pid');
  return { args: () => JSON.parse(fs.readFileSync(process.env.FAKE_ARGS, 'utf8')), pid: () => Number(fs.readFileSync(process.env.FAKE_PID, 'utf8')) };
}
function sandbox(t, envelope = ENVELOPE) {
  const keep = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  t.after(() => { for (const k of KEYS) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } });
  for (const k of KEYS.slice(1)) delete process.env[k];
  process.env.FAKE_ENVELOPE = JSON.stringify(envelope);
  return fakeClaude(t);
}
// json mode vs stream mode for the same envelope: { value | error, meta }
async function both(opts = {}) {
  const run = async (stream) => {
    const meta = [], items = [];
    try {
      const value = await runClaude('hi', { strict: true, noTools: true, timeout: 20000, onMeta: (m) => meta.push(m), ...(stream ? { onProgress: (i) => items.push(i) } : {}), ...opts });
      return { value, meta, items };
    } catch (e) { return { error: e.message, notConnected: !!e.claudeNotConnected, meta, items }; }
  };
  return { json: await run(false), stream: await run(true) };
}
const strip = ({ items, ...rest }) => rest;

test('stream mode: the answer and onMeta equal json mode for the same envelope (strict model check unchanged)', async (t) => {
  sandbox(t);
  const { json, stream } = await both();
  assert.equal(json.value, ENVELOPE.result);
  assert.deepEqual(json.meta, [{ model: 'claude-opus-5-5', turns: 4, costUsd: 1.25 }]);
  assert.deepEqual(strip(stream), strip(json));
  assert.ok(stream.items.length > 5);
  assert.equal(json.items.length, 0);
});

test('stream mode maps tools, notes, thinking and tool errors, with repo-relative paths only and no tool secrets', async (t) => {
  sandbox(t);
  const { stream } = await both();
  const shown = stream.items.filter((i) => i.kind !== 'turn').map((i) => [i.kind, i.text, i.count ?? null]);
  assert.deepEqual(shown, [
    ['thinking', 'The person wants the add-member flow. I should find the People page first.', null],
    ['note', 'Let me find where members are added.', null],
    ['tool', 'Looking up tools for “select:mcp__hadrius-codebase__search_code”', null],
    ['tool', 'Searching the code for “Add member”', 'search'],
    ['tool', 'Reading apps/hadrius-app/src/features/people/component_step_define.tsx', 'file'],
    ['error', 'read_file failed: File not found: component_step_define.tsx', null],
    ['tool', 'Reading ref-1.png', 'file'],
    ['tool', 'Checking the company features', null],
    ['note', 'Found it. Writing the plan now.', null],
  ]);
  assert.equal(stream.items.filter((i) => i.kind === 'turn').length, 5, 'one turn per assistant message id');
  const all = JSON.stringify(stream.items);
  for (const secret of ['/Users/', '/private/', 'never-shown', '1150']) assert.ok(!all.includes(secret), secret);
});

test('progress arrives live, before the CLI finishes', async (t) => {
  sandbox(t);
  const firstAt = [];
  const started = Date.now();
  await runClaude('hi', { strict: true, noTools: true, timeout: 20000, onProgress: () => firstAt.push(Date.now()) });
  const end = Date.now();
  assert.ok(firstAt.length && end - firstAt[0] >= 200, `first item ${firstAt[0] - started}ms, end ${end - started}ms`);
});

test('is_error, a non-success subtype and a sign-in error reject identically in both modes', async (t) => {
  for (const env of [
    { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'model not available', num_turns: 1 },
    { type: 'result', subtype: 'error_max_turns', is_error: false, num_turns: 40, modelUsage: { 'claude-opus-5-5': { outputTokens: 5 } } },
    { type: 'result', subtype: 'success', is_error: true, result: 'OAuth session expired. Please run /login' },
  ]) {
    await t.test(env.subtype + (env.result ? ` ${env.result}` : ''), async (tt) => {
      sandbox(tt, env);
      const { json, stream } = await both();
      assert.ok(json.error, 'json mode rejects');
      assert.deepEqual(strip(stream), strip(json));
    });
  }
});

test('a CLI failure without an envelope and plain text output behave the same in both modes', async (t) => {
  sandbox(t);
  process.env.FAKE_MODE = 'exit2';
  let r = await both();
  assert.match(r.json.error, /claude CLI exited with code 2: boom: something broke/);
  assert.deepEqual(strip(r.stream), strip(r.json));
  process.env.FAKE_MODE = 'plain';
  r = await both();
  assert.equal(r.json.value, 'not json at all');
  assert.deepEqual(strip(r.stream), strip(r.json));
});

test('timeout: the same "timed out" error as json mode, and the CLI is killed', async (t) => {
  sandbox(t);
  process.env.FAKE_MODE = 'sleep';
  const t0 = Date.now();
  const r = await both({ timeout: 400 });
  assert.match(r.json.error, /^claude CLI timed out after 0s \(killed with SIGKILL\)/);
  assert.equal(r.stream.error, r.json.error);
  assert.ok(Date.now() - t0 < 8000);
});

test('cancel: AbortSignal rejects "cancelled" and kills the whole process group', async (t) => {
  const fake = sandbox(t);
  process.env.FAKE_MODE = 'grandchild';
  const ctl = new AbortController();
  const items = [];
  const p = runClaude('hi', { strict: true, noTools: true, timeout: 20000, signal: ctl.signal, onProgress: (i) => { items.push(i); if (i.kind === 'tool') ctl.abort(); } });
  await assert.rejects(p, /^Error: cancelled$/);
  assert.equal(items.find((i) => i.kind === 'tool').text, 'Looking up tools for “select:mcp__hadrius-codebase__search_code”');
  const pid = fake.pid();
  let alive = true;
  for (let i = 0; i < 40 && alive; i++) { try { process.kill(pid, 0); await sleep(50); } catch { alive = false; } }
  assert.equal(alive, false, 'the grandchild in the process group was killed');
  // json mode cancels the same way
  const ctl2 = new AbortController();
  const p2 = runClaude('hi', { strict: true, noTools: true, timeout: 20000, signal: ctl2.signal });
  setTimeout(() => ctl2.abort(), 300);
  await assert.rejects(p2, /^Error: cancelled$/);
});

test('arguments: stream mode only swaps json for stream-json and adds --verbose; non-strict callers are unchanged', async (t) => {
  const fake = sandbox(t);
  await runClaude('hi', { strict: true, noTools: true, timeout: 20000 });
  const json = fake.args();
  await runClaude('hi', { strict: true, noTools: true, timeout: 20000, onProgress: () => {} });
  const streamed = fake.args();
  const expect = [...json]; expect.splice(json.indexOf('json'), 1, 'stream-json', '--verbose');
  assert.deepEqual(streamed, expect);
  assert.ok(!streamed.includes('--include-partial-messages'));
  // non-strict (the classic recorder/scan path): byte-for-byte the same args with or without onProgress, never streamed
  process.env.KBS_AI_PROVIDER = 'claude';
  const seen = [];
  await runClaude('hi', { noTools: true, timeout: 20000, model: 'claude-x' });
  const plain = fake.args();
  const out = await runClaude('hi', { noTools: true, timeout: 20000, model: 'claude-x', onProgress: (i) => seen.push(i) });
  assert.deepEqual(fake.args(), plain);
  assert.equal(plain[plain.indexOf('--output-format') + 1], 'json');
  assert.ok(!plain.includes('--verbose'));
  assert.equal(out, ENVELOPE.result);
  assert.equal(seen.length, 0);
});

test('toolActivity / streamActivity units', () => {
  assert.deepEqual(toolActivity('mcp__hadrius-codebase__list_directory', { path: 'apps/hadrius-app/src' }), { tool: 'list_directory', count: 'search', text: 'Listing apps/hadrius-app/src' });
  assert.equal(toolActivity('mcp__x__read_file', { path: '/etc/passwd' }).text, 'Reading passwd');
  assert.equal(toolActivity('Bash', { command: 'cat ~/.env' }).text, 'Using Bash');
  const items = [], state = { seen: new Set(), tools: new Map() };
  streamActivity({ type: 'assistant', message: { id: 'm', content: [{ type: 'text', text: 'x'.repeat(1000) }, { type: 'thinking', thinking: 'y'.repeat(1000) }, { type: 'redacted_thinking', data: 'z' }] } }, state, (i) => items.push(i));
  assert.deepEqual(items.map((i) => [i.kind, i.text.length]), [['turn', 0], ['note', 400], ['thinking', 600]]);
  streamActivity(null, state, () => assert.fail());
  streamActivity({ type: 'system', subtype: 'init' }, state, () => assert.fail());
});
