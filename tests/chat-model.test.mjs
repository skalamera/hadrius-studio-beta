// Decision E: every Claude call in the new flow names its model and its effort (KBS_CHAT_MODEL, KBS_CHAT_EFFORT),
// pinned to claude-opus-5-5 at high effort, with no fallback to another provider (main plan 10.1 item 8).
// Every CLI here is a stand-in shell script on PATH: nothing reaches Anthropic, OpenAI or Google.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chatModel, chatEffort, runClaude } from '../tools/coverage-scan.mjs';

const KEYS = ['PATH', 'KBS_CHAT_MODEL', 'KBS_CHAT_EFFORT', 'KBS_DECISION_EFFORT', 'KBS_AI_PROVIDER', 'KBS_AI_FALLBACK_PROVIDER',
  'KBS_CODEX_CLI', 'KBS_AGY_CLI', 'FAKE_CLAUDE_FAIL'];
function sandbox(t) {
  const keep = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  t.after(() => { for (const k of KEYS) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } });
  for (const k of KEYS.slice(1)) delete process.env[k];
}

// claude answers with its own arguments (or fails when FAKE_CLAUDE_FAIL is set); codex and agy leave a marker.
function fakeClis(t) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-claude-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, 'claude'), [
    '#!/bin/sh',
    'if [ -n "$FAKE_CLAUDE_FAIL" ]; then printf \'{"subtype":"error_during_execution","is_error":true,"result":"model not available"}\'; exit 1; fi',
    'printf \'{"subtype":"success","result":"%s"}\' "$*"', ''].join('\n'), { mode: 0o755 });
  const codexMarker = path.join(bin, 'codex-was-called'), agyMarker = path.join(bin, 'agy-was-called');
  fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh\nprintf called > '${codexMarker}'\nprintf '{"type":"item.completed","item":{"type":"agent_message","text":"codex answer"}}\\n'\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'agy'), `#!/bin/sh\nprintf called > '${agyMarker}'\nprintf 'agy answer'\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.KBS_CODEX_CLI = path.join(bin, 'codex');
  process.env.KBS_AGY_CLI = path.join(bin, 'agy');
  return { codexMarker, agyMarker };
}

test('the chat model and effort default to claude-opus-5-5 at high effort and follow .env', (t) => {
  sandbox(t);
  assert.deepEqual([chatModel(), chatEffort()], ['claude-opus-5-5', 'high']);
  process.env.KBS_CHAT_MODEL = 'claude-other'; process.env.KBS_CHAT_EFFORT = 'max';
  assert.deepEqual([chatModel(), chatEffort()], ['claude-other', 'max']);
});

test('strict runClaude pins model and effort, ignores provider overrides and never uses --fallback-model', async (t) => {
  sandbox(t);
  const { codexMarker, agyMarker } = fakeClis(t);
  process.env.KBS_AI_PROVIDER = 'codex'; process.env.KBS_AI_FALLBACK_PROVIDER = 'codex'; process.env.KBS_DECISION_EFFORT = 'low';
  const meta = [];
  const out = await runClaude('hi', { strict: true, noTools: true, timeout: 20000, onMeta: (m) => meta.push(m) });
  assert.match(out, /--model claude-opus-5-5 --effort high/);   // defaults are chatModel()/chatEffort(), not KBS_DECISION_EFFORT
  assert.doesNotMatch(out, /fallback-model/);
  assert.equal(meta[0].model, 'claude-opus-5-5');
  assert.match(await runClaude('hi', { strict: true, model: 'claude-opus-5-5', effort: 'max', noTools: true, timeout: 20000 }), /--model claude-opus-5-5 --effort max/);
  process.env.KBS_AI_PROVIDER = 'agy';
  assert.match(await runClaude('hi', { strict: true, noTools: true, timeout: 20000 }), /--model claude-opus-5-5/);
  assert.equal(fs.existsSync(codexMarker) || fs.existsSync(agyMarker), false);
});

test('a strict call whose Claude model fails throws instead of falling back', async (t) => {
  sandbox(t);
  const { codexMarker, agyMarker } = fakeClis(t);
  process.env.KBS_AI_PROVIDER = 'claude'; process.env.KBS_AI_FALLBACK_PROVIDER = 'codex'; process.env.FAKE_CLAUDE_FAIL = '1';
  await assert.rejects(runClaude('hi', { strict: true, noTools: true, timeout: 20000 }), /model not available/);
  assert.equal(fs.existsSync(codexMarker) || fs.existsSync(agyMarker), false);
});

test('an invalid strict effort is refused before any CLI runs', async (t) => {
  sandbox(t);
  const { codexMarker } = fakeClis(t);
  await assert.rejects(runClaude('hi', { strict: true, effort: 'extreme', noTools: true, timeout: 20000 }), /invalid_claude_effort/);
  assert.equal(fs.existsSync(codexMarker), false);
});

test('classic callers keep KBS_DECISION_EFFORT, provider overrides and the Codex fallback exactly as before', async (t) => {
  sandbox(t);
  const { codexMarker } = fakeClis(t);
  process.env.KBS_DECISION_EFFORT = 'max';
  assert.match(await runClaude('hi', { model: 'opus', noTools: true, timeout: 20000 }), /--model opus --effort max/);
  delete process.env.KBS_DECISION_EFFORT;
  assert.doesNotMatch(await runClaude('hi', { model: 'opus', noTools: true, timeout: 20000 }), /--effort/);
  assert.equal(fs.existsSync(codexMarker), false);
  process.env.FAKE_CLAUDE_FAIL = '1';   // "model not available" is not an outage, so no cool-down leaks into other tests
  assert.equal(await runClaude('hi', { model: 'opus', noTools: true, timeout: 20000 }), 'codex answer');
  assert.equal(fs.existsSync(codexMarker), true);
  fs.rmSync(codexMarker);
  delete process.env.FAKE_CLAUDE_FAIL;
  process.env.KBS_AI_PROVIDER = 'codex';
  assert.equal(await runClaude('hi', { model: 'opus', noTools: true, timeout: 20000 }), 'codex answer');
});
