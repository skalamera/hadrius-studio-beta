// The recorder's guards for the 34-video re-shoot defects: a switch/checkbox/option step already in the asked state
// (captured, not clicked), a label the server supplies (checked on the live page), and print windows / popups that used
// to hang a take for more than 7 minutes. Pure functions plus a local headless browser; no Hadrius, model or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { alreadySetReason, expectedLabelReason, installPrintGuard, PRINT_GUARD_FN, printGuardNote, withDeadline, buildTurnPrompt } from '../tools/ai-record.mjs';

const SRC = fs.readFileSync(new URL('../tools/ai-record.mjs', import.meta.url), 'utf8');
const sw = (state, name = 'Send email invite') => ({ id: 7, tag: 'button', role: 'switch', name, state });
const step = (instruction, action = 'click') => ({ id: 'p06', instruction, label: 'Send email invite', action });

test('already: a switch that already shows the asked state is left as it is (the live case: invite switch on by default)', () => {
  const live = step('Look at the "Send email invite" switch under the email field. Click it only if it is off, to turn it on. It is on by default, so if it is already on, leave it alone and do not click.');
  assert.equal(alreadySetReason(sw('true'), live), null);
  assert.equal(alreadySetReason(sw('checked'), step('Tick "Send email invite".', 'check')), null);
  assert.match(alreadySetReason(sw('false'), live), /is off, not the state step p06 asks for, so click it/);
  assert.equal(alreadySetReason(sw('false'), step('Turn off "Send email invite".')), null, 'off when the step asks for off');
  assert.match(alreadySetReason(sw('true'), step('Untick "Send email invite".', 'check')), /is on, not the state/);
  assert.match(alreadySetReason(sw(undefined), live), /cannot be read, so it has to be clicked/);
  assert.match(alreadySetReason({ id: 3, tag: 'button', role: 'button', name: 'Add employee' }, step('Click "Add employee".')), /is not a switch, checkbox, radio or dropdown/);
  assert.match(alreadySetReason(sw('true'), step('Type a name.', 'type')), /not a switch, checkbox or option step/);
  assert.match(alreadySetReason(null, live), /not on the page/);
  const combo = { id: 9, tag: 'button', role: 'combobox', name: 'Frequency Monthly' };
  assert.equal(alreadySetReason(combo, step('Choose "Monthly" in Frequency.', 'select'), 'Monthly'), null);
  assert.match(alreadySetReason(combo, step('Choose "Weekly" in Frequency.', 'select'), 'Weekly'), /does not show "Weekly" as chosen/);
  assert.match(alreadySetReason(combo, step('Choose "Monthly".', 'select')), /say which option is already chosen/);
});

test('already is offered only to Studio chat takes, with each switch\'s state; other prompts are unchanged', () => {
  const snap = { url: 'https://app.hadrius.com/people?company_id=1150', title: 'People', elements: [sw('true'), { id: 8, tag: 'button', role: 'button', name: 'Add employee' }], text: [] };
  const item = { title: 'Invite an employee', description: '' };
  const plain = buildTurnPrompt(item, snap, [], 10, null);
  assert.doesNotMatch(plain, /state=|"action":"already"/, 'the classic recorder prompt is untouched');
  const guidance = { exists: true, planStepIds: true, summary: 's', prerequisites: [], steps: [{ id: 'p06', instruction: 'Turn on Send email invite.', label: 'Send email invite', action: 'click' }] };
  const chat = buildTurnPrompt(item, snap, [], 10, guidance);
  assert.match(chat, /7: <button role=switch state=true> "Send email invite"/);
  assert.match(chat, /8: <button role=button> "Add employee"/, 'non-switch elements carry no state');
  assert.match(chat, /\{"action":"already","elementId":<id>,"planStep":"<plan step id>"/);
  assert.match(chat, /never skip the step silently/);
  // The turn loop captures a view slide tied to the plan step, and never clicks it.
  const block = SRC.slice(SRC.indexOf("if (decision.action === 'already' && planStepMode())"), SRC.indexOf('const el = Number.isInteger(elementId) ? snap.elements.find'));
  assert.match(block, /alreadySetReason\(elA, ps, decision\.text\)/);
  assert.match(block, /pushStep\(snap, \{ action: 'view', target: fpA, alreadySet: true/);
  assert.doesNotMatch(block, /\.click\(/);
});

test('a server-supplied label is acted on only when the live control reads like it', () => {
  const s = { id: 'p07', expect: 'API key' };
  assert.equal(expectedLabelReason({ name: 'API key', role: 'textbox' }, s), null);
  assert.equal(expectedLabelReason({ name: 'Api Key *', role: 'textbox' }, s), null, 'case, spaces and marks do not matter');
  assert.match(expectedLabelReason({ name: 'Secret', role: 'textbox' }, s), /^refused — step p07's label "API key" is supplied by the server.*"Secret" does not read like it/);
  assert.match(expectedLabelReason(null, s), /does not read like it/);
  assert.equal(expectedLabelReason({ name: 'Anything' }, { id: 'p02' }), null, 'steps without a server label are not checked');
  assert.match(SRC, /const exp = expectedLabelReason\(el, guidance\.steps\.find\(\(st\) => st\?\.id === approvedStep\)\);/);
});

test('print guard: print() in the page and in a window it opens only reports; the popup is closed; the page keeps answering', async (t) => {
  // On a stand-in window object: print is replaced, and a window opened through window.open gets a quiet print too.
  const calls = [], child = { print: () => calls.push('real child print') };
  const w = { print: () => calls.push('real print'), open: () => child, __kbPrintBlocked: () => calls.push('blocked') };
  const saved = globalThis.window; globalThis.window = w;
  try { PRINT_GUARD_FN(); w.print(); w.open('', '_blank').print(); PRINT_GUARD_FN(); w.open().print(); } finally { globalThis.window = saved; }
  assert.deepEqual(calls, ['blocked', 'blocked', 'blocked'], 'never the real print dialog; guarding twice wraps once');
  assert.match(printGuardNote({ kind: 'print' }), /print window was blocked/);
  assert.match(printGuardNote({ kind: 'popup', url: 'https://x.example/letter?token=1' }), /opened a new window \(x\.example\/letter\); it was closed/);
  assert.match(printGuardNote({ kind: 'popup', url: 'about:blank' }), /opened a new window; it was closed/);

  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html><title>letter</title>
      <button id="print" onclick="window.print(); document.title='after print'">Print</button>
      <button id="letter" onclick="const w = window.open('', '_blank'); w.document.write('<p>Follow-up letter</p>'); w.document.close(); w.print(); document.title='letter opened'">Download</button>`);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  let browser;
  try { browser = await chromium.launch({ headless: true }); }
  catch (e) { srv.close(); t.skip(`no browser to test with: ${String(e.message).split('\n')[0]}`); return; }
  try {
    const ctx = await browser.newContext();
    const events = [];
    const guard = await installPrintGuard(ctx, (e) => events.push(e.kind));
    const page = await ctx.newPage();
    guard.watchPopups(page, { closeAfterMs: 200 });
    await page.goto(`http://127.0.0.1:${srv.address().port}/`);
    await page.click('#print');
    assert.equal(await withDeadline(page.evaluate(() => document.title), 5000, 'stuck'), 'after print');
    await page.click('#letter');
    assert.equal(await withDeadline(page.evaluate(() => document.title), 5000, 'stuck'), 'letter opened');
    for (let i = 0; i < 50 && ctx.pages().length > 1; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(ctx.pages().length, 1, 'the popup was closed; the recording stays on its page');
    assert.deepEqual(events.sort(), ['popup', 'print', 'print']);
    await ctx.close();
  } finally { await browser.close(); srv.close(); }
});

test('a page that stops answering fails the step fast with a plain reason (deadline), never hangs', async () => {
  const t0 = Date.now();
  await assert.rejects(withDeadline(new Promise(() => {}), 50, 'the page stopped responding'), (e) => e.code === 'page_stuck' && /stopped responding/.test(e.message));
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(await withDeadline(Promise.resolve(5), 50, 'x'), 5);
  // Wired around the per-turn pause check, the sign-in check, the page snapshot and every action.
  assert.match(SRC, /const status = await withDeadline\(page\.evaluate\(\(\) => \(\{\n\s+paused:/);
  assert.match(SRC, /const looksLikeLogin = await withDeadline\(page\.evaluate/);
  assert.match(SRC, /return page\.evaluate\(SNAPSHOT_FN\);\n\s+\}\)\(\), PAGE_STUCK_MS, pageStuck\('after the last action'\)\);/);
  assert.match(SRC, /\}\)\(\), PAGE_STUCK_MS, pageStuck\(`after \$\{decision\.action\}/);
  assert.match(SRC, /if \(e\?\.code === 'page_stuck'\) \{ steps\.pop\(\); onLog\(`  ✗ \$\{e\.message\}`\); failReason = e\.message; break; \}/);
  assert.match(SRC, /const printGuard = await installPrintGuard\(ctx,/);
  assert.match(SRC, /printGuard\.watchPopups\(page\);/);
});
