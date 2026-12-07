// The recorder's Studio v2 chat options are opt-in: absent, every call and prompt is exactly what it was.
// The browser loop cannot run in a test, so the call sites are pinned by source; the helpers are tested directly.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { scopedModelOptions, classifyStop, renderPlan, continuedRecordingDir } from '../tools/ai-record.mjs';
import os from 'node:os';
import path from 'node:path';

const src = fs.readFileSync(new URL('../tools/ai-record.mjs', import.meta.url), 'utf8');

test('scopedModelOptions: without options the call keeps its own object; with them only model, effort, strict and an observer change', () => {
  const own = (m) => { own.seen = m; };
  const defaults = { maxTurns: 2, timeout: 60000, noTools: true, model: 'claude-sonnet-5', signal: 'S', onMeta: own };
  assert.equal(scopedModelOptions(defaults, null), defaults);
  assert.equal(scopedModelOptions(defaults), defaults);
  const seen = [];
  const out = scopedModelOptions(defaults, { strict: true, model: 'claude-opus-5-5', effort: 'high', onMeta: (m) => seen.push(m), allowedTools: 'Bash', maxTurns: 99, noTools: false, timeout: 1 });
  assert.deepEqual({ ...out, onMeta: null }, { maxTurns: 2, timeout: 60000, noTools: true, model: 'claude-opus-5-5', effort: 'high', strict: true, signal: 'S', onMeta: null });
  out.onMeta({ model: 'claude-opus-5-5' });
  assert.deepEqual(own.seen, { model: 'claude-opus-5-5' });
  assert.deepEqual(seen, [{ model: 'claude-opus-5-5' }]);
  assert.equal(defaults.model, 'claude-sonnet-5', 'the defaults are not mutated');
});

test('every model call reachable from a take goes through scopedModelOptions with the take\'s options', () => {
  const calls = src.match(/await runClaude\([^;]+;/g) || [];
  assert.equal(calls.length, 4, 'planner, single-step decision, consult and the per-turn decision');
  for (const c of calls) assert.match(c, /scopedModelOptions\(\{/, c.slice(0, 80));
  for (const site of ['planFromCodebase(item, { signal, modelOptions })', 'previous: guidance, modelOptions })', 'consultCodebase(item, guidance, q, { signal, modelOptions })',
    'DECISION_SYSTEM_PROMPT, model: decisionModel(), signal }, modelOptions))']) assert.ok(src.includes(site), site);
  assert.match(src, /modelOptions = null, onCapture = null, onBlocked = null, lockPlan = false, continueRecording = null \} = \{\}\) \{/);
  assert.match(src, /plan\?\.reshoot \|\| lockPlan\) break;/, 'an approved plan is never re-planned behind the approval');
});

test('the tenant fence, company switcher and sign-in guards are untouched by the new options', () => {
  for (const guard of ['await installTenantFence(ctx, companyId, (message) => {', 'const listOpen = companySwitcherReason(snap.elements, null, companyId, \'press\', key);',
    "if (!(await isSignedIn(page, stagingBase))) {", 'const throwIfCancelled = () => { if (tenantBreach) throw new Error(tenantBreach);']) assert.ok(src.includes(guard), guard);
  // onBlocked is told before the throw and after throwIfCancelled, so a tenant breach or cancel never reaches it.
  const i = src.indexOf('if (!finished && onBlocked) {'), j = src.lastIndexOf('throwIfCancelled();', i), k = src.indexOf('if (!finished) throw new Error(failReason');
  assert.ok(j > 0 && j < i && i < k);
  // The blocked report carries copies of the captured steps (with their recording id) for the drawn fallback.
  const report = src.slice(i, k);
  assert.match(report, /partial: \{ recordingId, startUrl, steps: structuredClone\(steps\.filter\(\(s\) => s\.media\?\.pre\)\) \}/);
  assert.match(report, /safetyHold: classifyStop\(reason\) !== 'blocked_screen'/);
});

test('a slide observer is told only after its PNG is written, and cannot break the take', () => {
  const cap = src.slice(src.indexOf('const captureSlide = async'), src.indexOf('let settledFrame = null;'));
  assert.ok(cap.indexOf('fs.writeFileSync(path.join(recordingDir, filename)') < cap.indexOf('onCapture({'));
  assert.match(cap, /catch \(e\) \{\n\s+captureFails \+= 1;\n\s+onLog\(`  \(slide capture warning: \$\{e\.message\}\)`\);\n\s+return;/);   // counted: a run of failures stops the take
  assert.match(cap, /try \{ onCapture\(/);
});

test('classifyStop: holds are typed, never blocked screens', () => {
  assert.equal(classifyStop('this workflow needs credentials for a third-party service; record it by hand with test credentials'), 'third_party_auth');
  assert.equal(classifyStop('the Hadrius session expired during the rehearsal; sign in and run it again'), 'login_required');
  assert.equal(classifyStop('model error: claude CLI timed out'), 'model_error');
  assert.equal(classifyStop('the Assign risk dialog never opened'), 'blocked_screen');
});

test('renderPlan shows plan-step ids only for a plan that asks for them', () => {
  const plan = { summary: 'S', steps: [{ id: 'p01', instruction: 'Open it', label: 'Open', route: '/x' }] };
  assert.equal(renderPlan(plan), 'S\n1. Open it — "Open" → /x');
  assert.equal(renderPlan({ ...plan, planStepIds: true }), 'S\n1. [p01] Open it — "Open" → /x');
});

test('continueRecording: a resumed take writes into an existing, real recording folder only; without it nothing changes', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-record-cont-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = '0f3c2a1b-1234-4abc-8def-0123456789ab';
  fs.mkdirSync(path.join(root, 'out', '_recordings', id), { recursive: true });
  assert.equal(continuedRecordingDir(id, root), path.join(root, 'out', '_recordings', id));
  assert.throws(() => continuedRecordingDir('../x', root), /no valid id/);
  assert.throws(() => continuedRecordingDir('not-a-uuid', root), /no valid id/);
  assert.throws(() => continuedRecordingDir('1f3c2a1b-1234-4abc-8def-0123456789ab', root), /does not exist/);
  const linked = '2f3c2a1b-1234-4abc-8def-0123456789ab';
  fs.symlinkSync(path.join(root, 'out', '_recordings', id), path.join(root, 'out', '_recordings', linked));
  assert.throws(() => continuedRecordingDir(linked, root), /not a folder/);
  // Checked before any browser is opened; absent, a take still makes its own fresh recording exactly as before.
  const start = src.indexOf('export async function runAiRecord(');
  const head = src.slice(start, src.indexOf('chromium.launchPersistentContext', start));
  assert.match(head, /const continuedDir = continueRecording == null \? null : continuedRecordingDir\(continueRecording\);/);
  assert.ok(src.includes("const recordingId = continuedDir ? continueRecording : crypto.randomUUID();"));
  assert.ok(src.includes("const recordingDir = continuedDir || path.join(REPO_ROOT, 'out', '_recordings', recordingId);"));
  assert.ok(src.includes("if (!steps.some((s) => s.action !== 'navigate') && !continuedDir) throw new Error('the model finished without performing any recordable action');"));
});
