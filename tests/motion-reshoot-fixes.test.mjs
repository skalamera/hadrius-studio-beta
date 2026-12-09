// The Studio defects found in the 34-video re-shoot run (pure functions; no model, browser, file reads of the app
// source or network): over-long clarify questions and notes, steps grounded in the shared design system or supplied by
// the server, rows of data lists, steps the person listed that a plan leaves out, the tenant-fence stop's detail, and
// takes that follow their lines with slides never shorter than their take.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { validatePlan, validateQuestions, recorderStep, rejectedPlanOf, droppedSteps, listedSteps, droppedSentence, holdSentence, tenantDetail, PolicyError, QUESTION_MAX } from '../tools/motion-chat-policy.mjs';
import { planPrompt, EVIDENCE_KINDS_TEXT } from '../tools/motion-chat-prompts.mjs';
import { applyTake, carryTakes, minDurFor, narrationEdits } from '../tools/motion-spec.mjs';

const DROPPED = JSON.parse(fs.readFileSync(new URL('./fixtures/motion-chat-dropped-steps.json', import.meta.url), 'utf8'));
const DIRECTORY = 'apps/hadrius-app/src/features/certifications/campaign/component_campaign_recipients.tsx';
function plan(steps) {
  return {
    title: 'Notify an employee', module: 'People oversight', start_route: '/people-oversight/certifications',
    start_route_evidence: { verified: true, file: 'apps/hadrius-app/pages/people-oversight/certifications/index.tsx', startLine: 1, endLine: 1, quote: 'export { default } from "src/features/certifications";' },
    summary: 'Send a reminder.', prerequisites: [], completion: 'A toast says Reminder sent.',
    steps: [{ id: 'p01', instruction: 'Open certifications.', label: '', action: 'navigate', route: '/people-oversight/certifications', narration: 'Start on certifications.', caption: '', evidence: { verified: true, file: DIRECTORY, startLine: 1, endLine: 1, quote: '<h1>Certifications</h1>' } }, ...steps],
  };
}
const refuse = (fn) => { try { fn(); } catch (e) { if (e instanceof PolicyError) return e; throw e; } return null; };

// ---- 1. length alone never fails a chat or a plan
test('a clarify question over 300 characters is shortened at a sentence or word boundary, never a failed chat', () => {
  const live = 'The current code no longer matches the saved lesson. Clicking "New group" opens a "Create new group" sheet with "Name", "Category", "Description" and a people picker, and nothing else: there is no "Group name" field, no "Onboarding checklist" and no "Permissions" step any more. Should the video show the new sheet, or should I stop here?';
  assert.ok(live.length > 300);
  const [q] = validateQuestions([live]);
  assert.ok(q.length <= QUESTION_MAX, String(q.length));
  assert.ok(live.startsWith(q.replace(/…$/, '')), 'only shortened, never reworded');
  assert.deepEqual(validateQuestions(['Admin or employee?']), ['Admin or employee?'], 'a short question is untouched');
  assert.deepEqual(validateQuestions(['Does the <Toast> or the <b>banner</b> confirm it?']), ['Does the Toast or the banner confirm it?'], 'markup is cleaned like other display text');
  assert.throws(() => validateQuestions([]), /one to three/);
});

test('a dataNote (or serverNote, or module) over 300 characters is shortened; the plan is kept', () => {
  const note = 'The first Overdue row in the campaign recipients table, which in Hadrius Academy is Bertram Gilfoyle (bertram.gilfoyle@antoninuscapital.com). ' + 'If he is not overdue, pick any other row whose status badge reads Overdue and whose email ends in @antoninuscapital.com, never a hadrius.com address. '.repeat(2);
  assert.ok(note.length > 300);
  const p = plan([{ id: 'p02', instruction: 'Open the overdue row.', label: '', action: 'click', route: '', narration: 'Open the overdue employee.', caption: '',
    evidence: { verified: true, kind: 'data', file: DIRECTORY, startLine: 40, endLine: 42, quote: 'rows={recipients}', dataNote: note } }]);
  p.module = 'People oversight ' + 'and certifications '.repeat(6);
  const v = validatePlan(p, { turns: 9 });
  const kept = v.steps[1].evidence.dataNote;
  assert.ok(kept.length <= 300 && note.startsWith(kept.replace(/…$/, '')), kept);
  assert.equal(v.steps[1].liveCheck, true);
  assert.ok(v.module.length <= 80);
});

// ---- 2. grounded in the shared design system, rows of data lists, labels the server supplies
test('a row checkbox from the shared design-system DataTable (packages/pantheon) is grounded; other packages still are not', () => {
  const tick = (file) => plan([{ id: 'p02', instruction: 'Tick the row checkbox for the first Overdue row.', label: 'Select row', action: 'check', route: '', narration: 'Select the overdue employee.', caption: '',
    evidence: { verified: true, kind: 'literal', file, startLine: 981, endLine: 983, quote: '<Checkbox\n  status={checked ? "active" : "inactive"}\n  ariaLabel={nonBlank(ariaLabel) ?? nonBlank(nativeAriaLabel) ?? "Select row"}' } }]);
  const v = validatePlan(tick('packages/pantheon/src/patterns/data-table.tsx'), { turns: 9 });
  assert.equal(v.steps[1].evidence.file, 'packages/pantheon/src/patterns/data-table.tsx');
  assert.equal(validatePlan(tick('packages/ui/src/data-table.tsx'), { turns: 9 }).steps[1].evidence.verified, true);
  for (const f of ['packages/print-templates/src/letter.tsx', 'node_modules/x/y.tsx', 'packages/pantheon/../../etc/passwd']) {
    const e = refuse(() => validatePlan(tick(f), { turns: 9 }));
    assert.ok(e, f); assert.match(e.steps[0].problem, /outside the Hadrius app and design-system source/, f);
  }
  // The start route still needs the app's own route file.
  const r = tick('packages/pantheon/src/patterns/data-table.tsx'); r.start_route_evidence.file = 'packages/pantheon/pages/x.tsx';
  assert.equal(refuse(() => validatePlan(r, { turns: 9 })).scope, 'route');
});

test('a click on a row of a data list (a column cell rendering row.original) is a data choice', () => {
  const quote = 'cell: ({ row }) => {\n    const { display_name: name, entity_type: entityType } = row.original;\n    return (\n      <div className="flex" title={name}>';
  const p = plan([{ id: 'p02', instruction: 'Click the row for the entity Hadrius Academy BD.', label: 'Entity row', action: 'click', route: '', narration: 'Open the entity.', caption: '',
    evidence: { verified: true, kind: 'data', file: 'apps/hadrius-app/src/features/testing_program/column_entity_name.tsx', startLine: 22, endLine: 31, quote, dataNote: 'The entity named "Hadrius Academy BD".' } }]);
  const v = validatePlan(p, { turns: 9 });
  assert.equal(v.steps[1].liveCheck, true);
  assert.match(recorderStep(v.steps[1]).instruction, /Live check: .*Hadrius Academy BD/);
  for (const q of ['const cell = <div>Name</div>', 'getValue']) {
    p.steps[1].evidence.quote = q;
    assert.match(refuse(() => validatePlan(p, { turns: 9 })).steps[0].problem, /does not show the choices rendered from data/, q);
  }
});

test('a label the server supplies (integration setup fields) is grounded as kind "server" and checked on the live page', () => {
  const step = { id: 'p02', instruction: 'Show the "API key" field under "Add the values to Hadrius". Do not type in it.', label: 'API key', action: 'click', route: '', narration: 'Then the key goes here.', caption: '',
    evidence: { verified: true, kind: 'server', file: 'apps/hadrius-app/src/features/account/settings/integrations/component_integration_detail.tsx', startLine: 231, endLine: 231,
      quote: '      <Typography variant="controlLabel">{fieldLabel(field.name)}</Typography>', serverNote: "the Claude integration's field list from the integrations API" } };
  const v = validatePlan(plan([step]), { turns: 9 });
  assert.deepEqual([v.steps[1].evidence.kind, v.steps[1].liveCheck, v.steps[1].evidence.serverNote], ['server', true, "the Claude integration's field list from the integrations API"]);
  const r = recorderStep(v.steps[1]);
  assert.deepEqual([r.label, r.expect, r.liveCheck], ['API key', 'API key', true]);
  assert.match(r.instruction, /Live check: the label "API key" is supplied by the server .*Act only on a control on this page that reads like "API key"; if there is none, reply "fail"/);
  assert.equal(rejectedPlanOf({ steps: [step] }, new PolicyError('ungrounded', 'x'), 'now').steps[0].evidence.serverNote, step.evidence.serverNote);
  // Still refused: no rendered value, no label, no note, a navigation, or Claude not confirming it.
  const cases = {
    'a literal quote': [(s) => { s.evidence.quote = '<Typography>API key</Typography>'; }, /does not show the label rendered from a runtime value/],
    'no label': [(s) => { s.label = ''; }, /has no label for the recorder to find/],
    'no note': [(s) => { delete s.evidence.serverNote; }, /has no serverNote/],
    'a navigation': [(s) => { s.action = 'navigate'; s.route = '/settings'; }, /a navigation step cannot be a server-supplied label/],
    'not verified': [(s) => { s.evidence.verified = false; }, /Claude could not confirm "API key" in the code/],
  };
  for (const [what, [mutate, re]] of Object.entries(cases)) {
    const s = structuredClone(step); mutate(s);
    const e = refuse(() => validatePlan(plan([s]), { turns: 9 }));
    assert.ok(e, what); assert.match(e.steps[0].problem, re, what);
  }
  assert.match(EVIDENCE_KINDS_TEXT, /- "server": the label is supplied by the server/);
  assert.match(EVIDENCE_KINDS_TEXT, /packages\/pantheon or packages\/ui/);
});

// ---- 3. steps the person listed that the plan leaves out
test('the real Claude-integration plan left out the person\'s steps 7-9; the disclosures plan left out step 4: both are named', () => {
  const claude = droppedSteps([{ role: 'user', text: DROPPED.claude.message }], { steps: DROPPED.claude.steps });
  assert.deepEqual(claude.map((d) => d.n), [7, 8, 9]);
  assert.match(claude[0].text, /^view the "API key" field \(do not type\)/);
  const disclosures = droppedSteps([{ role: 'user', text: DROPPED.disclosures.message }], { steps: DROPPED.disclosures.steps });
  assert.deepEqual(disclosures.map((d) => d.n), [4]);
  const sentence = droppedSentence(claude, listedSteps([{ role: 'user', text: DROPPED.claude.message }]).length);
  assert.match(sentence, /^Your message listed 9 steps, and this plan leaves out 3 of them: 7 \(view the "API key" field/);
  // The full plan (all nine steps) leaves nothing out; no list, nothing to say.
  const full = { steps: [...DROPPED.claude.steps, { id: 'p07', label: 'API key', instruction: 'View the "API key" field.', narration: 'Then the key goes here, under Add the values to Hadrius.' },
    { id: 'p08', label: 'Capture activity feed', instruction: 'View "Capture activity feed".', narration: '' }, { id: 'p09', label: 'Save and verify', instruction: 'View "Save and verify".', narration: '' }] };
  assert.deepEqual(droppedSteps([{ role: 'user', text: DROPPED.claude.message }], full), []);
  assert.deepEqual(droppedSteps([{ role: 'user', text: 'Show how to connect Claude.' }], full), []);
  assert.equal(droppedSentence([], 9), '');
  // A later message with a new numbered list replaces the earlier one; bare "Next" helper clicks are not lesson steps.
  const msgs = [{ role: 'user', text: '1. click "A". 2. x' }, { role: 'user', text: '1. click "Integrations".\n2. click "Next". (no line)\n3. view "Save and verify".' }];
  assert.deepEqual(listedSteps(msgs).map((s) => s.n), [1, 2, 3]);
  assert.deepEqual(droppedSteps(msgs, { steps: [{ id: 'p01', label: 'Integrations', instruction: 'Click "Integrations".' }] }).map((d) => d.n), [3]);
  assert.match(planPrompt([{ role: 'user', text: 'x' }]), /keep every listed step as its own plan step, in their order/);
});

// ---- 7. the tenant stop says what triggered it
test('the tenant-fence stop names the request, the other company and the page', () => {
  const m = 'tenant fence: the browser requested company 462 (GET /api/company/462/communications/email/?employee=9) while recording in company 1150 on page /communications/email?employee=9; the run was stopped';
  assert.equal(tenantDetail(m), ' (a GET request to /api/company/462/communications/email/?employee=9 named company 462 instead of 1150, from the page /communications/email?employee=9)');
  assert.equal(holdSentence('Nothing was built: the capture did not finish', new Error(m)),
    'Nothing was built: the capture did not finish: the recording tried to leave the Hadrius Academy company, so it was stopped (a GET request to /api/company/462/communications/email/?employee=9 named company 462 instead of 1150, from the page /communications/email?employee=9). Nothing was built.');
  assert.match(holdSentence('x', new Error('tenant fence: the browser requested company 7 (POST /x) while recording in company 1150; the run was stopped')), /\(a POST request to \/x named company 7 instead of 1150\)\. Nothing was built\.$/);
  assert.equal(tenantDetail('the company switcher blocked'), '');
});

// ---- 5. takes follow their lines; a slide is never shorter than its take
test('carryTakes: a moved line takes its take; an emptied line drops it; a swap never shares one take', () => {
  const sc = (id, text, extra = {}) => ({ id, type: 'step', narration: text, audio: text ? `t/${id}.mp3` : null, audioText: text, audioDur: text ? 4.3 : 0, dur: text ? 6.2 : 1.9, ...extra });
  const prev = { scenes: [{ id: 'title', type: 'title' }, sc('s08', 'Submitting creates the record.'), sc('s09', '')] };
  const next = structuredClone(prev);
  next.scenes[2].narration = 'Submitting creates the record.'; next.scenes[1].narration = '';
  const r = carryTakes(prev, next);
  assert.deepEqual(r, { moved: [{ from: 's08', to: 's09' }], dropped: [] });
  assert.deepEqual([next.scenes[1].audio, next.scenes[1].dur], [null, 1.9]);
  assert.deepEqual([next.scenes[2].audio, next.scenes[2].audioText, next.scenes[2].audioDur, next.scenes[2].dur], ['t/s08.mp3', 'Submitting creates the record.', 4.3, 6.2]);
  assert.deepEqual(narrationEdits(next).revoice, [], 'nothing left to voice');
  // emptied only
  const n2 = structuredClone(prev); n2.scenes[1].narration = '';
  assert.deepEqual(carryTakes(prev, n2), { moved: [], dropped: ['s08'] });
  assert.equal(n2.scenes[1].audio, null);
  // swap: the first move happens, the second slide waits to be voiced (never two slides on one take)
  const p3 = { scenes: [sc('a', 'One.'), sc('b', 'Two.')] }, n3 = structuredClone(p3);
  n3.scenes[0].narration = 'Two.'; n3.scenes[1].narration = 'One.';
  carryTakes(p3, n3);
  assert.deepEqual([n3.scenes[0].audio, n3.scenes[1].audio], ['t/b.mp3', null]);
  // an unchanged spec changes nothing
  const same = structuredClone(prev);
  assert.deepEqual(carryTakes(prev, same), { moved: [], dropped: [] });
  assert.deepEqual(same, prev);
});

test('applyTake: a slide is never shorter than voice delay + take + 1.9 s (the live 1.9 s slide under a 4.3 s take)', () => {
  const s = { id: 's08', narration: 'Turning this on sends the invite.', audio: 'old.mp3', audioDur: 9.1, audioText: 'old', dur: 1.9 };
  applyTake(s, { audio: 'new.mp3', audioDur: 4.319 });
  assert.equal(s.dur, 6.219);
  assert.equal(minDurFor({ audio: 'x', audioDur: 2, voiceDelay: 0.5 }), 4.4);
  assert.equal(minDurFor({ audio: null, audioDur: 0 }), 1.9);
  const longer = applyTake({ narration: 'x', audio: 'a', audioDur: 2, dur: 10 }, { audio: 'b', audioDur: 3 });
  assert.equal(longer.dur, 11, 'a longer slide keeps its breathing room');
});
