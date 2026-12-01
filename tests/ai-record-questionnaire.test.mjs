// Questionnaire answer fields (disclosures, certifications) have no label of their own: the question is in the
// card header. The recorder names each field after its question and shows what it already holds, so the model
// can match answers to questions instead of guessing by order (it typed answers one question too late).
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { SNAPSHOT_FN } from '../tools/ai-record.mjs';

const card = (n, q, field) => `<div data-question-card=""><div class="p-6"><div class="mb-2"><div><div class="flex items-baseline">
  <span>Q${n}.<span>*</span></span><div><p>${q}</p></div></div></div></div><div class="flex flex-col">${field}</div></div></div>`;
const radios = (n) => ['Yes', 'No'].map((v) => `<label><input type="radio" name="q${n}" value="${v}"> ${v}</label>`).join('');

test('answer fields are named after their question, and show what they hold', async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  const html = `<body><main>
    ${card(3, 'Please describe the nature of the activity.', '<textarea></textarea>')}
    ${card(4, 'What is the physical address and website of the business?', '<textarea>123 Market Street</textarea>')}
    ${card(6, 'Approximately how many hours per month do you spend on this activity?', '<input type="text">')}
    ${card(8, 'Is this activity for compensation?', radios(8))}
    ${card(9, 'Do you hold any ownership in the business?', radios(9))}
    <input type="text" placeholder="Search">
  </main></body>`;
  await page.setContent(html);
  const snap = await page.evaluate(SNAPSHOT_FN);
  const byName = (re) => snap.elements.filter((e) => re.test(e.name));

  const q3 = byName(/^Answer to Q3\. Please describe the nature of the activity/);
  assert.equal(q3.length, 1, 'the Q3 textarea is named after Q3');
  assert.equal(q3[0].value, '', 'an empty answer box reports an empty value');
  const q4 = byName(/^Answer to Q4\. What is the physical address/);
  assert.equal(q4.length, 1);
  assert.equal(q4[0].value, '123 Market Street', 'a filled answer box reports what it holds');
  assert.equal(byName(/^Answer to Q6\. Approximately how many hours/).length, 1, 'a short input is named too');

  const yes8 = byName(/^Yes \(answers Q8\. Is this activity for compensation\?\)/);
  const no9 = byName(/^No \(answers Q9\. Do you hold any ownership/);
  assert.equal(yes8.length, 1, 'a Yes radio says which question it answers');
  assert.equal(no9.length, 1, 'so Q8 Yes and Q9 No are distinguishable');
  assert.equal(yes8[0].value, undefined, 'radios carry no text value');

  const search = byName(/^Search$/);
  assert.equal(search.length, 1, 'fields outside a question card keep their own name');
  assert.equal(search[0].value, '');
});
