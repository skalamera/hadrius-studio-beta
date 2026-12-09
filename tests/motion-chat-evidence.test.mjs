// Record with Claude: evidence kinds (literal / computed / data), long quotes and honest problem sentences.
// Regression fixtures come from the real failed chat out/_motion/_chats/c36e74a622873 (rejectedPlan, trimmed into
// tests/fixtures). Pure functions only: no model, browser, file reads of the app source or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  validatePlan, PolicyError, QUOTE_MAX, QUOTE_KEPT, quoteExcerpt, assembleLabel, labelTemplates, recorderStep, stepRepairProblem, rejectedPlanOf,
} from '../tools/motion-chat-policy.mjs';
import { planPrompt, stepRepairPrompt, EVIDENCE_KINDS_TEXT } from '../tools/motion-chat-prompts.mjs';

const FIXTURE = JSON.parse(fs.readFileSync(new URL('./fixtures/motion-chat-c36e74a622873-rejected.json', import.meta.url), 'utf8'));
const BUILDER = 'apps/hadrius-app/src/components/forms/audience/component_audience_builder.tsx';
const DEFINE = 'apps/hadrius-app/src/features/certifications/config_builder/steps/component_step_define.tsx';

// The stored plan as a plan Claude would send (rejectedPlanOf keeps no narration/route; add them back).
function storedPlan() {
  return {
    title: FIXTURE.title, module: 'Certifications', start_route: FIXTURE.start_route, start_route_evidence: structuredClone(FIXTURE.start_route_evidence),
    summary: 'Create and launch an attestation campaign.', prerequisites: ['An admin user'],
    steps: FIXTURE.steps.map((s) => ({ ...structuredClone(s), route: '', narration: `Narration for ${s.id}.`, caption: '' })),
    completion: 'A toast says Campaign created.',
  };
}
const stepOf = (p, id) => p.steps.find((s) => s.id === id);
// What Claude now sends for steps 4 and 6 (the kinds the new prompt asks for); step 2 is unchanged.
function fixedPlan() {
  const p = storedPlan();
  const s4 = stepOf(p, 'p04');
  s4.evidence = { ...s4.evidence, verified: true, kind: 'data', dataNote: 'an attestation template of the company, ideally a code of ethics attestation' };
  const s6 = stepOf(p, 'p06');
  s6.evidence = { ...s6.evidence, verified: true, kind: 'computed',
    parts: [{ file: BUILDER, startLine: 748, endLine: 752, quote: 'const sideCards = (picker: PickerProps): CriterionCard[] => [\n    {\n      criterion: "audience",\n      section: "groups",\n      label: "Groups",' }] };
  return p;
}
const problems = (fn) => { try { fn(); } catch (e) { if (e instanceof PolicyError) return e; throw e; } return null; };

test('the real failure (c36e74a622873): exactly steps 2, 4 and 6 failed, for the three reasons the fixture shows', () => {
  assert.deepEqual(FIXTURE.ungrounded.map((u) => u.id), ['p02', 'p04', 'p06']);
  assert.equal(stepOf(storedPlan(), 'p02').evidence.verified, true);                    // a correct quote, too long for the old 500 rule
  assert.equal(stepOf(storedPlan(), 'p04').evidence.verified, false);                   // tenant data: never in the code
  assert.match(stepOf(storedPlan(), 'p06').evidence.quote, /`Add \$\{card\.label\.toLowerCase\(\)\}`/);   // computed label
  // Today the stored plan still fails, but only for 4 and 6, with sentences that say what Claude could not confirm.
  const e = problems(() => validatePlan(storedPlan(), { turns: 30 }));
  assert.deepEqual(e.steps.map((s) => s.id), ['p04', 'p06']);
  assert.equal(e.steps[0].problem, 'Claude could not confirm this step in the code');
  assert.equal(e.steps[1].problem, 'Claude could not confirm "Add groups" in the code');
  assert.match(e.message, /^steps 4 \('Choose the demo company's .*': Claude could not confirm this step in the code\) and 6 \('.*': Claude could not confirm "Add groups" in the code\) could not be confirmed/);
});

test('with the new kinds, the real plan passes: step 2 as stored (long quote), step 4 data (live check), step 6 computed', () => {
  const plan = validatePlan(fixedPlan(), { turns: 30 });
  assert.equal(plan.steps.length, 15);
  assert.equal(plan.grounding.verified, true);
  const s2 = stepOf(plan, 'p02'), s4 = stepOf(plan, 'p04'), s6 = stepOf(plan, 'p06');
  assert.equal(s2.evidence.quote, FIXTURE.steps[1].evidence.quote.trim());               // 500 characters: kept whole
  assert.equal(s2.liveCheck, undefined);
  assert.deepEqual([s4.evidence.kind, s4.liveCheck, s4.label], ['data', true, '']);
  assert.match(s4.evidence.dataNote, /code of ethics/);
  assert.deepEqual([s6.evidence.kind, s6.evidence.parts.length, s6.liveCheck], ['computed', 1, undefined]);
  assert.match(s6.evidence.parts[0].quote, /label: "Groups"/);
  // every other step is untouched literal evidence
  for (const s of plan.steps.filter((x) => !['p04', 'p06'].includes(x.id))) assert.equal(s.evidence.kind, undefined, s.id);
});

test('a long quote (over 500, up to 4000 characters) is accepted and kept as an excerpt around the label', () => {
  // the original step 2 quote: lines 215-226 of the real file, before rejectedPlanOf cut it to 500 characters
  const full = `          <Typography variant="h4" as="span">
            Campaign name
          </Typography>
          <Typography variant="small" as="span" tone="muted">
            This will be visible to you in the dashboard for tracking progress.
          </Typography>
        </div>
        <div className="flex flex-1 flex-col gap-2">
          <Tooltip content={isChecklistManagedNewHire ? managedTooltip : ""} className="flex w-full flex-col">
            <InputField
              {...register("displayName", !isEdit ? { required: "Round name is required" } : undefined)}
              placeholder="e.g., Q4 2025 Annual Certification"
              error={errors.displayName?.message}
              disabled={isChecklistManagedNewHire}
            />
          </Tooltip>
        </div>
      </div>`;
  assert.ok(full.length > 500 && full.length < QUOTE_MAX);
  const p = fixedPlan(); stepOf(p, 'p02').evidence.quote = full;
  const s2 = stepOf(validatePlan(p, { turns: 30 }), 'p02');
  assert.ok(s2.evidence.quote.length <= QUOTE_KEPT);
  assert.match(s2.evidence.quote, /Campaign name/);
  assert.equal(s2.evidence.quoteTrimmed, true);
  // the typed value is sample input: never looked for in the code (it is in no quote here)
  assert.match(s2.instruction, /Q1 Code of Ethics Attestation/);
  assert.doesNotMatch(full, /Q1 Code of Ethics/);
  // the placeholder works as the label too
  const q = fixedPlan(); Object.assign(stepOf(q, 'p02'), { label: 'e.g., Q4 2025 Annual Certification' }); stepOf(q, 'p02').evidence.quote = full;
  assert.match(stepOf(validatePlan(q, { turns: 30 }), 'p02').evidence.quote, /placeholder="e\.g\., Q4 2025 Annual Certification"/);
  // beyond the hard limit: the honest sentence
  const r = fixedPlan(); stepOf(r, 'p02').evidence.quote = `Campaign name\n${'x'.repeat(QUOTE_MAX)}`;
  const e = problems(() => validatePlan(r, { turns: 30 }));
  assert.match(e.steps[0].problem, /^its evidence: its quote is too long \(\d+ characters; at most 4000\)$/);
  // excerpt helper: a needle on one very long line is centred; no needle -> the head
  const line = `${'a'.repeat(2000)} Campaign name ${'b'.repeat(2000)}`;
  assert.match(quoteExcerpt(line, ['Campaign name']), /Campaign name/);
  assert.ok(quoteExcerpt(line, ['Campaign name']).length <= QUOTE_KEPT);
  assert.equal(quoteExcerpt('x'.repeat(900), ['nope']).length, QUOTE_KEPT);
});

test('negative: an invented literal label is still rejected', () => {
  const p = fixedPlan(); stepOf(p, 'p05').label = 'Next: Pick recipients';
  const e = problems(() => validatePlan(p, { turns: 30 }));
  assert.deepEqual(e.steps.map((s) => [s.id, s.problem]), [['p05', 'its label "Next: Pick recipients" is not in its quoted source']]);
  // a runtime-built label given as literal gets a hint to use "computed"
  const q = fixedPlan(); stepOf(q, 'p06').evidence = { ...stepOf(q, 'p06').evidence, kind: 'literal' };
  assert.match(problems(() => validatePlan(q, { turns: 30 })).steps[0].problem, /is not in its quoted source \(it looks built at runtime: that needs evidence kind "computed"/);
});

test('negative: a computed label whose parts do not assemble it is rejected', () => {
  const cases = {
    'another verb': [(s) => { s.label = 'Remove groups'; }, /its label "Remove groups" cannot be built from the template in its quote/],
    'a value no part shows': [(s) => { s.label = 'Add people'; }, /its parts do not show where "people" in the label comes from/],
    'parts missing': [(s) => { delete s.evidence.parts; }, /does not quote 1 to 3 parts/],
    'too many parts': [(s) => { s.evidence.parts = [1, 2, 3, 4].map(() => s.evidence.parts[0]); }, /does not quote 1 to 3 parts/],
    'a part outside the app': [(s) => { s.evidence.parts[0].file = 'apps/other/x.ts'; }, /its part 1 cites a file outside the Hadrius app and design-system source/],
    'a part with no quote': [(s) => { s.evidence.parts[0].quote = ' '; }, /its part 1 has no quote from the source/],
    'no template in the quote': [(s) => { s.evidence.quote = '<AddMoreButton picker={picker} />'; }, /its quote does not show how the label is built/],
    'not verified': [(s) => { s.evidence.verified = false; s.evidence.reason = 'the text is computed'; }, /^Claude could not confirm "Add groups" in the code \(the text is computed\)$/],
  };
  for (const [what, [mutate, re]] of Object.entries(cases)) {
    const p = fixedPlan(); mutate(stepOf(p, 'p06'));
    const e = problems(() => validatePlan(p, { turns: 30 }));
    assert.ok(e, what);
    assert.deepEqual(e.steps.map((s) => s.id), ['p06'], what);
    assert.match(e.steps[0].problem, re, what);
  }
});

test('computed templates: template literals, JSX text, concatenation and ternary literals; any case', () => {
  assert.deepEqual(assembleLabel('label={`Add ${card.label.toLowerCase()}`}', 'ADD GROUPS', ['label: "Groups",']).values, ['GROUPS']);
  assert.equal(assembleLabel('<Button>Invite {count} people</Button>', 'Invite 3 people', ['const count = 3;']).ok, true);
  assert.equal(assembleLabel('const title = "Edit " + entity.name;', 'Edit policy', ['name: "Policy"']).ok, true);
  assert.equal(assembleLabel('title={`${isNew ? "Create" : "Edit"} campaign`}', 'Edit campaign', ['unrelated']).ok, true);
  assert.equal(assembleLabel('title={`${isNew ? "Create" : "Edit"} campaign`}', 'Delete campaign', ['unrelated']).ok, false);
  assert.deepEqual(labelTemplates('<Button>Save</Button>'), []);
});

test('negative: a data choice without a quote that renders the choices from data is rejected', () => {
  const cases = {
    'no .map/options': [(s) => { s.evidence.quote = 'placeholder="Select one or more templates..."'; }, /its quote does not show the choices rendered from data/],
    'static options': [(s) => { s.evidence.quote = 'options={[{ value: "a", label: "Annual" }]}'; }, /its quote does not show the choices rendered from data/],
    'no dataNote': [(s) => { delete s.evidence.dataNote; }, /has no dataNote saying which record to pick/],
    'not verified': [(s) => { s.evidence.verified = false; }, /^Claude could not confirm this step in the code$/],
    'a navigation': [(s) => { s.action = 'navigate'; }, /a navigation step cannot be a data choice/],
    'unknown kind': [(s) => { s.evidence.kind = 'guess'; }, /its evidence kind "guess" is not literal, computed, data or server/],
  };
  for (const [what, [mutate, re]] of Object.entries(cases)) {
    const p = fixedPlan(); mutate(stepOf(p, 'p04'));
    const e = problems(() => validatePlan(p, { turns: 30 }));
    assert.ok(e, what);
    assert.deepEqual(e.steps.map((s) => s.id), ['p04'], what);
    assert.match(e.steps[0].problem, re, what);
  }
  // options passed from a variable counts as data
  const ok = fixedPlan(); stepOf(ok, 'p04').evidence.quote = '<MultiSelect options={templateOptions} />';
  assert.equal(stepOf(validatePlan(ok, { turns: 30 }), 'p04').liveCheck, true);
});

test('negative: missing evidence pieces get their own honest sentence', () => {
  const cases = {
    'no evidence': [(s) => { delete s.evidence; }, /^it has no source evidence$/],
    'no quote': [(s) => { s.evidence.quote = ''; }, /^its evidence has no quote from the source$/],
    'no file': [(s) => { s.evidence.file = ''; }, /^its evidence names no source file$/],
    'outside the app': [(s) => { s.evidence.file = 'packages/print-templates/Letter.tsx'; }, /^its evidence cites a file outside the Hadrius app and design-system source \(packages\/print-templates\/Letter\.tsx\)$/],
    'bad lines': [(s) => { s.evidence.startLine = 9; s.evidence.endLine = 3; }, /^its evidence cites invalid line numbers \(9 to 3\)$/],
    'too many lines': [(s) => { s.evidence.startLine = 1; s.evidence.endLine = 900; }, /^its evidence cites more than 400 lines$/],
  };
  for (const [what, [mutate, re]] of Object.entries(cases)) {
    const p = fixedPlan(); mutate(stepOf(p, 'p05'));
    const e = problems(() => validatePlan(p, { turns: 30 }));
    assert.match(e.steps[0].problem, re, what);
    assert.match(e.message, /^step 5 \('Click "Next: Campaign audience" at the top right of the page header\.'\) could not be confirmed in the app's code \(/, what);
  }
});

test('the recorder gets a data choice as a described record to confirm live; other steps exactly as before', () => {
  const plan = validatePlan(fixedPlan(), { turns: 30 });
  const plain = recorderStep(stepOf(plan, 'p05'));
  assert.deepEqual(plain, { id: 'p05', instruction: stepOf(plan, 'p05').instruction, label: 'Next: Campaign audience', action: 'click', route: '' });
  const live = recorderStep(stepOf(plan, 'p04'));
  assert.equal(live.liveCheck, true);
  assert.equal(live.label, '');
  assert.match(live.instruction, /Live check: .*code of ethics attestation\. If no such record exists here, reply "fail" and say which record is missing/);
  const described = { ...stepOf(plan, 'p04'), label: 'Code of Ethics template' };
  assert.equal(recorderStep(described).label, '');
  assert.match(recorderStep(described).instruction, /It may read like "Code of Ethics template"\./);
});

test('step repair may change a step\'s evidence kind; the rejected plan keeps kind, parts and dataNote', () => {
  const was = storedPlan(), now = fixedPlan();
  for (const s of now.steps) { const o = stepOf(was, s.id); s.narration = o.narration; s.caption = o.caption; s.route = o.route; }
  assert.equal(stepRepairProblem(was, now, ['p04', 'p06']), null);
  assert.match(stepRepairProblem(was, now, ['p04']), /step p06 changed/);
  const r = rejectedPlanOf(fixedPlan(), new PolicyError('ungrounded', 'x'), 't');
  assert.equal(r.steps[3].evidence.kind, 'data');
  assert.match(r.steps[3].evidence.dataNote, /code of ethics/);
  assert.match(r.steps[5].evidence.parts[0].quote, /Groups/);
});

test('prompts explain the kinds with short examples and let step repair change the kind', () => {
  const p = planPrompt([{ role: 'user', text: 'How to send an attestation campaign' }]);
  assert.ok(p.includes(EVIDENCE_KINDS_TEXT));
  for (const re of [/"computed"/, /"parts"/, /"data"/, /"dataNote"/, /label=\{`Add \$\{card\.label\.toLowerCase\(\)\}`\}/, /label: \\"Groups\\"/, /availableTemplates\.map/, /Q1 Code of Ethics Attestation/, /Prefer "verified": true with the right kind/, /each quote 4000/]) assert.match(p, re);
  assert.doesNotMatch(p, /quote 500/);
  const r = stepRepairPrompt(storedPlan(), [{ n: 6, id: 'p06', instruction: 'x', label: 'Add groups', problem: 'Claude could not confirm "Add groups" in the code' }]);
  assert.match(r, /You may change the step's kind/);
  assert.ok(r.includes(EVIDENCE_KINDS_TEXT));
});
