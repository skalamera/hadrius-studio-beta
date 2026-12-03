// M5 chat policy: strict model evidence, relative Academy routes, grounded plans, settings, narration mapping,
// one-slide visual patches and the blocked-screen rule. Pure functions only: no model, browser or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  MOTION_MODEL, ACADEMY, DRAW_UNAVAILABLE, modelEvidence, checkMessage, appRoute, validatePlan, validateQuestions, validateSettings, attachNarration,
  visualPatch, applyOneSlide, applyAllSlides, ALL_SLIDE_FIELDS, zoomMode, slideAnswer, captureFallback, HOLD_KINDS, PATCH_FIELDS, planVersionOf, approvalVersionOf, holdSentence,
  PolicyError, stepRepairProblem, stepsSentence, rejectedPlanOf, REJECTED_PLAN_MAX,
} from '../tools/motion-chat-policy.mjs';

export const VOICE = 'el:vTckqxNLVCsRq5sZsOrw';
export function goodPlan() {
  return {
    title: 'Assign a risk score', module: 'Marketing', start_route: '/marketing',
    start_route_evidence: { verified: true, file: 'apps/hadrius-app/pages/marketing/index.tsx', startLine: 1, endLine: 3, quote: 'export { default } from "src/pages/coreloop/marketing"' },
    summary: 'Assign a risk score to a marketing item.', prerequisites: ['An admin user'],
    steps: [
      { id: 'p01', instruction: 'Open the marketing list.', label: '', action: 'navigate', route: '/marketing', narration: 'Start on the marketing list.', caption: 'Marketing list',
        evidence: { verified: true, file: 'apps/hadrius-app/src/pages/coreloop/marketing/List.tsx', startLine: 10, endLine: 12, quote: '<PageTitle>Marketing</PageTitle>' } },
      { id: 'p02', instruction: 'Click Assign risk.', label: 'Assign risk', action: 'click', route: '', narration: 'Click Assign risk to score the item.', caption: '',
        evidence: { verified: true, file: 'apps/hadrius-app/src/pages/coreloop/marketing/Item.tsx', startLine: 40, endLine: 41, quote: '<Button>Assign risk</Button>' } },
    ],
    completion: 'A toast says Risk score saved.',
  };
}
const spec = () => ({ version: 2, name: 'Demo', voice: VOICE, language: 'en', scenes: [
  { id: 'title', type: 'title', title: 'Demo', dur: 3 },
  { id: 's01', type: 'step', dur: 5, image: 'owned.png', audio: 'owned.mp3', audioDur: 3, audioText: 'Keep me', narration: 'Keep me', caption: 'Cap', source: 'capture', stepId: 'step_a.png', overlays: [], target: { x: 10, y: 10, width: 50, height: 20 } },
  { id: 's02', type: 'step', dur: 5, image: 'other.png', narration: 'Other', source: 'capture', stepId: 'step_b.png', overlays: [] },
] });
const FRAME = { width: 1920, height: 1080 };
const top = (x) => { const { scenes, ...rest } = x; return rest; };

test('strict model: only claude-opus-5-5 is accepted as evidence; any other answer is refused', () => {
  assert.equal(MOTION_MODEL, 'claude-opus-5-5');
  assert.equal(modelEvidence('plan', { model: 'claude-opus-5-5', turns: 4 }, 't').ok, true);
  for (const model of ['gpt-6.1-sol', 'gemini-4-hydrogen-medium', 'claude-sonnet-5', 'claude-opus-5-4', 'opus', null, undefined]) {
    const ev = modelEvidence('plan', { model }, 't');
    assert.equal(ev.ok, false, String(model));
    assert.equal(ev.requested, 'claude-opus-5-5');
    assert.equal(ev.effort, 'high');
  }
  assert.equal(modelEvidence('plan', null, 't').ok, false);
});

test('Academy is fixed: company 1150 on app.hadrius.com', () => {
  assert.deepEqual({ ...ACADEMY }, { companyId: '1150', stagingBase: 'https://app.hadrius.com' });
  assert.throws(() => { ACADEMY.companyId = '1'; });
});

test('model-proposed routes are relative app paths only', () => {
  assert.equal(appRoute('/marketing'), '/marketing');
  assert.equal(appRoute('/marketing/items?tab=risk'), '/marketing/items?tab=risk');
  for (const r of ['https://evil.example/x', '//evil.example/x', 'javascript:alert(1)', 'marketing', '/a/../b', '/a/%2e%2e/b', '/x?company_id=1', '/x?companyId=2', '/x?tenant=3',
    '/x\\y', '/x y', '/x#frag', '', null, 42, `/${'a'.repeat(400)}`, '/\u0000']) {
    assert.equal(appRoute(r), null, String(r));
  }
  assert.equal(appRoute('', { allowEmpty: true }), '');
});

test('a grounded plan is accepted and normalized; turns of 1 means the source was never read', () => {
  const p = validatePlan(goodPlan(), { turns: 7 });
  assert.equal(p.grounding.verified, true);
  assert.deepEqual(p.steps.map((s) => s.id), ['p01', 'p02']);
  assert.throws(() => validatePlan(goodPlan(), { turns: 1 }), /without reading the source/);
});

test('plans with unresolved routes, fake quotes, bad ids, markup or unverified steps never reach approval', () => {
  const bad = [
    (p) => { p.start_route = 'https://app.hadrius.com/marketing?company_id=1'; },
    (p) => { p.start_route_evidence.file = 'apps/hadrius-app/src/x.tsx'; },
    (p) => { p.start_route_evidence = undefined; },
    (p) => { p.steps[1].route = '//other.host/x'; },
    (p) => { p.steps[1].evidence.quote = '<Button>Cancel</Button>'; },
    (p) => { p.steps[1].evidence.verified = false; },
    (p) => { p.steps[1].evidence.file = '../secrets.env'; },
    (p) => { p.steps[1].evidence.file = 'apps/hadrius-app/../../etc/passwd'; },
    (p) => { p.steps[1].evidence.startLine = 0; },
    (p) => { p.steps[1].id = 'p01'; },
    (p) => { p.steps[1].id = 'step2'; },
    (p) => { p.steps[1].action = 'delete-everything'; },
    (p) => { p.steps[1].narration = '<script>alert(1)</script>'; },
    (p) => { p.steps = []; },
    (p) => { p.steps.forEach((s) => { s.narration = ''; }); },
    (p) => { p.title = ''; },
  ];
  for (const [i, f] of bad.entries()) { const p = goodPlan(); f(p); assert.throws(() => validatePlan(p, { turns: 5 }), undefined, `case ${i}`); }
});

test('over-long display text is shortened, not a reason to discard the plan; spoken narration and captions stay strict', () => {
  const long = 'An admin role with access to People Oversight is required. ' + 'The firm must already have at least one office and one supervisor configured in settings so the new member can be assigned. '.repeat(4);
  const p = goodPlan();
  p.prerequisites = [long, 'A demo company.'];
  p.summary = 'Adds a member. ' + 'word '.repeat(200);
  p.steps[0].instruction = 'Open People Oversight and look around the directory page for the add button ' + 'carefully '.repeat(60);
  const v = validatePlan(p, { turns: 5 });
  assert.match(v.prerequisites[0], /^An admin role with access to People Oversight is required\..*\.$/);   // cut at a sentence end
  assert.ok(v.prerequisites[0].length <= 300 && v.prerequisites[1] === 'A demo company.');
  assert.ok(v.summary.length <= 600 && v.summary.endsWith('…') && !/\s…$/.test(v.summary));
  assert.ok(v.steps[0].instruction.length <= 400 && v.steps[0].instruction.endsWith('…'));
  for (const f of [(q) => { q.steps[0].narration = 'x '.repeat(400); }, (q) => { q.steps[0].caption = 'y '.repeat(150); }]) {
    const q = goodPlan(); f(q); assert.throws(() => validatePlan(q, { turns: 5 }), /too long/);
  }
  const q = goodPlan(); q.prerequisites = ['<b>admin</b> role', 'a <Modal/> or </Button> 1 < 2']; q.steps[0].narration = 'Click <Button>Save</Button>.';
  assert.throws(() => validatePlan(q, { turns: 5 }), /markup/, 'spoken narration with markup stays a failure');
  q.steps[0].narration = 'Click Save.';
  assert.deepEqual(validatePlan(q, { turns: 5 }).prerequisites, ['admin role', 'a Modal or 1 < 2']);
});

test('clarifying questions: one to three', () => {
  assert.deepEqual(validateQuestions(['Which role?']), ['Which role?']);
  assert.throws(() => validateQuestions([]));
  assert.throws(() => validateQuestions(['a', 'b', 'c', 'd']));
});

test('messages are bounded and never carry credentials', () => {
  assert.equal(checkMessage('  Show how to assign a risk score.  '), 'Show how to assign a risk score.');
  for (const m of ['', '   ', 'x'.repeat(4001), 'my password: hunter2hunter2', 'api_key=abcdefgh1234', 'use sk-abcdefghijklmnopqrstuvwxyz', null]) assert.throws(() => checkMessage(m), undefined, String(m).slice(0, 20));
});

test('settings card: picked ElevenLabs voice only, Spanish is video only, module from the list', () => {
  const opts = { voices: [{ value: VOICE }], pickModule: (m) => (m === 'Marketing' ? 'Marketing' : null) };
  assert.deepEqual(validateSettings({ language: 'en', voice: VOICE, output: 'video+article', module: 'Marketing' }, opts), { language: 'en', voice: VOICE, output: 'video+article', module: 'Marketing' });
  assert.throws(() => validateSettings({ language: 'es', voice: VOICE, output: 'video+article', module: '' }, opts), /Spanish videos are video only/);
  assert.throws(() => validateSettings({ language: 'en', voice: 'el:AAAAAAAAAAAAAAAAAAAA', output: 'video', module: '' }, opts), /ElevenLabs/);
  assert.throws(() => validateSettings({ language: 'en', voice: 'Samantha', output: 'video', module: '' }, opts), /ElevenLabs/);
  assert.throws(() => validateSettings({ language: 'en', voice: VOICE, output: 'video', module: 'Nope' }, opts), /module/);
  assert.throws(() => validateSettings({ language: 'en', voice: VOICE, output: 'video', module: '', fx: true }, opts), /fields Studio does not use/);
});

test('fingerprints change with the plan and with the settings', () => {
  const a = planVersionOf(goodPlan(), [{ actual: MOTION_MODEL }]);
  const p = goodPlan(); p.steps[0].narration = 'Different.';
  assert.notEqual(a, planVersionOf(p, [{ actual: MOTION_MODEL }]));
  const s = { language: 'en', voice: VOICE, output: 'video', module: '' };
  assert.notEqual(approvalVersionOf(a, s), approvalVersionOf(a, { ...s, output: 'video+article' }));
});

test('approved narration goes to the step the recorder tied to its plan step, never by position', () => {
  const plan = validatePlan(goodPlan(), { turns: 3 });
  const script = { recording: { id: 'r' }, steps: [
    { index: 0, action: 'navigate', capture: true, media: { pre: 'step_a.png' }, planStepId: 'p01', narration: 'model text' },
    { index: 1, action: 'click', capture: true, media: { pre: 'step_x.png' } },
    { index: 2, action: 'click', capture: true, media: { pre: 'step_b.png' }, planStepId: 'p02' },
  ] };
  const out = attachNarration(script, plan);
  assert.deepEqual(out.steps.map((s) => s.narration), ['Start on the marketing list.', '', 'Click Assign risk to score the item.']);
  assert.equal(out.steps[0].caption, 'Marketing list');
  assert.equal(out.steps[2].caption, 'Click Assign risk to score the item.');
  delete script.steps[2].planStepId;
  assert.throws(() => attachNarration(script, plan), /no narration was attached by guesswork/);
});

test('a "view" step speaks on the next action\'s slide (that slide shows its screen); trailing views go on the last slide; actions are never guessed', () => {
  const ev = (q) => ({ verified: true, file: 'apps/hadrius-app/src/x.tsx', startLine: 1, endLine: 2, quote: q });
  const plan = { title: 'T', steps: [
    { id: 'p01', action: 'view', narration: 'You start in the directory.', caption: 'Directory', evidence: ev('x') },
    { id: 'p02', action: 'click', narration: 'Click Add.', caption: 'Add', evidence: ev('Add') },
    { id: 'p03', action: 'view', narration: 'The form opens on Manual.', caption: '', evidence: ev('x') },
    { id: 'p04', action: 'type', narration: 'Type the name.', caption: 'Name', evidence: ev('x') },
    { id: 'p05', action: 'view', narration: 'A toast confirms it.', caption: '', evidence: ev('x') },
  ] };
  const script = { steps: [
    { index: 0, action: 'navigate', capture: true, media: { pre: 'a.png' } },
    { index: 1, action: 'click', capture: true, media: { pre: 'b.png' }, planStepId: 'p02' },
    { index: 2, action: 'type', capture: true, media: { pre: 'c.png' }, planStepId: 'p04' },
  ] };
  const out = attachNarration(script, plan);
  assert.deepEqual(out.steps.map((s) => s.narration), ['', 'You start in the directory. Click Add.', 'The form opens on Manual. Type the name. A toast confirms it.']);
  assert.deepEqual(out.steps.map((s) => s.caption), ['', 'Add', 'Name']);
  assert.deepEqual(out.steps[2].planLines, ['p03', 'p04', 'p05']);
  // the opening view tied to the first slide by the recorder speaks there
  script.steps[0].planStepId = 'p01';
  assert.equal(attachNarration(script, plan).steps[0].narration, 'You start in the directory.');
  // an action step with no slide still stops the build
  delete script.steps[2].planStepId;
  assert.throws(() => attachNarration(script, plan), /p04/);
});

test('one-slide patch preserves every other scene and every protected field', () => {
  const before = spec(), after = applyOneSlide(before, 's01', { zoom: 2, captionTop: true }, FRAME);
  assert.deepEqual(after.scenes[0], before.scenes[0]);
  assert.deepEqual(after.scenes[2], before.scenes[2]);
  for (const k of ['image', 'audio', 'narration', 'caption', 'audioText', 'stepId', 'source']) assert.deepEqual(after.scenes[1][k], before.scenes[1][k]);
  assert.equal(after.scenes[1].zoom, 2);
  assert.equal(after.scenes[1].captionTop, true);
  assert.equal(after.voice, before.voice);
  assert.deepEqual(before, spec(), 'the input is not mutated');
});

test('narration, caption, voice, files, order and other slides can never ride along with a legal patch', () => {
  for (const key of ['image', 'audio', 'voice', 'narration', 'caption', 'typed', 'id', 'source', 'drawn', 'scenes', 'title', 'overlays', 'order', 'stepId']) {
    assert.throws(() => applyOneSlide(spec(), 's01', { zoom: 2, [key]: 'tamper' }, FRAME), /not something the slide chat can change/, key);
  }
  assert.throws(() => applyOneSlide(spec(), 'title', { zoom: 2 }, FRAME), /no longer in this video/);
  assert.throws(() => applyOneSlide(spec(), 's99', { zoom: 2 }, FRAME), /no longer in this video/);
  assert.deepEqual([...PATCH_FIELDS].sort(), ['captionTop', 'dur', 'target', 'transition', 'voiceDelay', 'zoom']);
});

test('patch values are bounded; the highlight stays inside the screenshot', () => {
  const ok = applyOneSlide(spec(), 's01', { target: { x: 100, y: 100, width: 200, height: 50 }, dur: 7, transition: 'soft', voiceDelay: 0.5 }, FRAME);
  assert.deepEqual(ok.scenes[1].target, { x: 100, y: 100, width: 200, height: 50 });
  assert.equal(applyOneSlide(spec(), 's01', { target: null }, FRAME).scenes[1].target, null);
  for (const p of [{ zoom: 4 }, { zoom: 0.5 }, { dur: 0 }, { dur: Infinity }, { transition: 'wipe' }, { voiceDelay: 11 }, { captionTop: 'yes' },
    { target: { x: 1900, y: 0, width: 100, height: 20 } }, { target: { x: -1, y: 0, width: 10, height: 10 } }, { target: { x: 0, y: 0, width: 2, height: 2 } },
    { target: { x: 0, y: 0, width: 10, height: 10, extra: 1 } }, {}, null, []]) {
    assert.throws(() => applyOneSlide(spec(), 's01', p, FRAME), undefined, JSON.stringify(p));
  }
  assert.throws(() => visualPatch(spec().scenes[1], { zoom: 2 }, null), /could not be measured/);
  assert.throws(() => applyOneSlide(spec(), 's01', { zoom: null }, FRAME), /already uses Auto zoom.*ask for no zoom/);
  assert.throws(() => applyOneSlide(spec(), 's01', { dur: 5 }, FRAME), /already has/);
  // Edges are inside; one pixel over is refused, never clamped.
  assert.deepEqual(applyOneSlide(spec(), 's01', { target: { x: 1916, y: 1076, width: 4, height: 4 } }, FRAME).scenes[1].target, { x: 1916, y: 1076, width: 4, height: 4 });
  for (const t of [{ x: 1917, y: 0, width: 4, height: 4 }, { x: 0, y: 1077, width: 4, height: 4 }, { x: 0, y: 0, width: 1921, height: 4 }, { x: 0, y: 0, width: 4, height: 3 }, { x: '1', y: 0, width: 4, height: 4 }]) {
    assert.throws(() => applyOneSlide(spec(), 's01', { target: t }, FRAME), /outside the screenshot|that highlight/, JSON.stringify(t));
  }
});

test('zoom semantics match the player: null/absent = Auto, 1 = whole page (no zoom), above 1 = fixed', () => {
  assert.equal(zoomMode({}), 'auto');
  assert.equal(zoomMode({ zoom: null }), 'auto');
  assert.equal(zoomMode({ zoom: 1 }), 'none');
  assert.equal(zoomMode({ zoom: 1.5 }), 'fixed');
  // "remove zoom" on an Auto slide is zoom 1, which is a real change; zoom null back to Auto removes the field.
  const none = applyOneSlide(spec(), 's01', { zoom: 1 }, FRAME);
  assert.equal(none.scenes[1].zoom, 1);
  assert.equal(zoomMode(none.scenes[1]), 'none');
  const back = applyOneSlide(none, 's01', { zoom: null }, FRAME);
  assert.equal('zoom' in back.scenes[1] && back.scenes[1].zoom != null, false);
  // The player reads exactly this: s.zoom ?? auto, and a falsy zoom without a box is the wide view.
  const player = fs.readFileSync(new URL('../renderer/motion/player.html', import.meta.url), 'utf8');
  assert.match(player, /const z = s\.zoom \?\? Math\.min\(CAM\.maxZoom/);
  const reviewUi = fs.readFileSync(new URL('../extension/review.js', import.meta.url), 'utf8');
  assert.match(reviewUi, /s\.zoom == null \? 'auto' : s\.zoom === 1 \? 'whole' : 'custom'/);
});

test('scope all: zoom, caption position, transition and voice delay on every step slide, as one spec; never target or dur', () => {
  assert.deepEqual([...ALL_SLIDE_FIELDS], ['zoom', 'captionTop', 'transition', 'voiceDelay']);
  const before = spec();
  const r = applyAllSlides(before, { zoom: 1 });
  assert.deepEqual(r.slides, ['s01', 's02']);
  assert.deepEqual(r.changed, ['zoom']);
  assert.deepEqual(r.spec.scenes.filter((s) => s.type === 'step').map((s) => s.zoom), [1, 1]);
  assert.deepEqual(r.spec.scenes[0], before.scenes[0], 'the title card is untouched');
  for (const [i, s] of r.spec.scenes.entries()) {
    const { zoom, ...rest } = s, { zoom: _z, ...was } = before.scenes[i];
    assert.deepEqual(rest, was, `${s.id}: nothing but zoom changed`);
  }
  assert.deepEqual(top(r.spec), top(before));
  assert.deepEqual(before, spec(), 'the input is not mutated');
  // Only slides that differ are listed.
  const mixed = spec(); mixed.scenes[1].zoom = 1;
  assert.deepEqual(applyAllSlides(mixed, { zoom: 1 }).slides, ['s02']);
  const several = applyAllSlides(spec(), { captionTop: true, transition: 'soft', voiceDelay: 0.5 });
  assert.deepEqual(several.changed, ['captionTop', 'transition', 'voiceDelay']);
  assert.deepEqual(several.spec.scenes.slice(1).map((s) => [s.captionTop, s.transition, s.voiceDelay]), [[true, 'soft', 0.5], [true, 'soft', 0.5]]);
  // Nothing to do: refused with the Auto sentence.
  assert.throws(() => applyAllSlides(spec(), { zoom: null }), /were not changed: they already use Auto zoom/);
  // Forbidden fields, alone or riding along.
  for (const p of [{ target: null }, { dur: 4 }, { zoom: 1, target: { x: 0, y: 0, width: 10, height: 10 } }, { zoom: 1, dur: 3 }]) {
    assert.throws(() => applyAllSlides(spec(), p), /set one slide at a time/, JSON.stringify(p));
  }
  for (const key of ['narration', 'caption', 'voice', 'image', 'audio', 'order', 'id', 'overlays']) {
    assert.throws(() => applyAllSlides(spec(), { zoom: 1, [key]: 'tamper' }), /not something the slide chat can change on every slide/, key);
  }
  for (const p of [{ zoom: 4 }, { transition: 'wipe' }, { voiceDelay: -1 }, { captionTop: 'yes' }, {}, null, []]) assert.throws(() => applyAllSlides(spec(), p), undefined, JSON.stringify(p));
});

test('slide answers: patch, recapture/redraw or a plain refusal; anything else is not understood', () => {
  assert.equal(slideAnswer({ kind: 'patch', patch: { zoom: 2 } }).kind, 'patch');
  assert.equal(slideAnswer({ kind: 'patch', patch: { zoom: 2 } }).scope, 'slide');
  assert.equal(slideAnswer({ kind: 'patch', scope: 'slide', patch: { zoom: 2 } }).scope, 'slide');
  assert.equal(slideAnswer({ kind: 'patch', scope: 'all', patch: { zoom: 1 } }).scope, 'all');
  for (const scope of ['every', 'ALL', 2, ['all']]) assert.throws(() => slideAnswer({ kind: 'patch', scope, patch: { zoom: 1 } }), /which slides/, String(scope));
  assert.equal(slideAnswer({ kind: 'redraw', reason: 'x' }).kind, 'redraw');
  assert.equal(slideAnswer({ kind: 'refuse', message: '<b>No</b> way' }).message, 'No way');
  assert.throws(() => slideAnswer({ kind: 'html', html: '<div/>' }));
});

test('system holds never qualify as a blocked-screen fallback', () => {
  for (const kind of HOLD_KINDS) assert.throws(() => captureFallback({ kind, attempted: true, planStepId: 'p01', reason: 'hold', evidence: [{}] }), /must be blocked first/);
  const ok = { kind: 'blocked_screen', attempted: true, planStepId: 'p02', reason: 'the dialog never opened', evidence: [{ file: 'f' }], safetyHold: false };
  assert.equal(captureFallback(ok), ok);
  for (const tweak of [{ safetyHold: true }, { attempted: false }, { planStepId: null }, { evidence: [] }, { reason: '' }]) assert.throws(() => captureFallback({ ...ok, ...tweak }));
  assert.match(DRAW_UNAVAILABLE, /^This screen could not be captured, and drawing it is not available yet\. Nothing was built\.$/);
});

test('hold sentences are plain and never leak links, home paths or tokens', () => {
  assert.match(holdSentence('Nothing was planned', new Error('Not logged in · Please run /login')), /claude auth login/);
  assert.match(holdSentence('Nothing was built', new Error('tenant fence: the browser requested company 7 (GET /x) while recording in company 1150; the run was stopped')), /Hadrius Academy company/);
  const s = holdSentence('Nothing was done', new Error('failed at https://x.example/a?token=1 in /Users/someone/secret/file abcdefghijklmnopqrstuvwxyz0123456789ABCD'));
  assert.doesNotMatch(s, /https?:|\/Users\/|abcdefghijklmnopqrstuvwxyz0123456789ABCD/);
});

test('ungrounded steps: every one is reported (id, instruction, why) with a sentence naming them; the route is scoped apart', () => {
  const p = goodPlan();
  p.steps[0].evidence = { ...p.steps[0].evidence, verified: false };
  p.steps[1].evidence = { ...p.steps[1].evidence, quote: 'nothing' };
  let err;
  try { validatePlan(p, { turns: 5 }); } catch (e) { err = e; }
  assert.ok(err instanceof PolicyError);
  assert.deepEqual([err.code, err.scope], ['ungrounded', 'steps']);
  assert.deepEqual(err.steps.map((s) => [s.n, s.id, s.instruction]), [[1, 'p01', 'Open the marketing list.'], [2, 'p02', 'Click Assign risk.']]);
  assert.equal(err.steps[0].problem, 'Claude could not confirm this step in the code');
  assert.match(err.steps[1].problem, /label "Assign risk" is not in its quoted source/);
  assert.equal(err.message, "steps 1 ('Open the marketing list.': Claude could not confirm this step in the code) and 2 ('Click Assign risk.': its label \"Assign risk\" is not in its quoted source) could not be confirmed in the app's code");
  // a shape problem anywhere still wins (shape repair first); never reading the source is not a step problem
  const q = goodPlan(); q.steps[0].evidence.verified = false; q.steps[1].action = 'dance';
  assert.throws(() => validatePlan(q, { turns: 5 }), (e) => e.code === 'invalid_plan');
  const r = goodPlan(); r.steps[0].evidence.verified = false;
  assert.throws(() => validatePlan(r, { turns: 1 }), (e) => e.code === 'ungrounded' && !e.scope && /without reading/.test(e.message));
  const route = goodPlan(); route.start_route_evidence.file = 'apps/hadrius-app/src/nav.ts';
  assert.throws(() => validatePlan(route, { turns: 5 }), (e) => e.scope === 'route');
  // one step: its reason; markup-free, shortened instruction; more than three are counted
  assert.equal(stepsSentence([{ n: 5, instruction: 'Click "Send campaign"', problem: 'its evidence was not verified in the source' }]), "step 5 ('Click \"Send campaign\"') could not be confirmed in the app's code (its evidence was not verified in the source)");
  assert.match(stepsSentence([1, 2, 3, 4, 5].map((n) => ({ n, instruction: `Step ${n}`, problem: 'x' }))), /^steps 1 \('Step 1': x\), 2 \('Step 2': x\), 3 \('Step 3': x\) and 2 more could not/);
  assert.ok(stepsSentence([{ n: 1, instruction: 'a '.repeat(200), problem: 'x' }]).length < 200);
});

test('step repair proof: only the named steps may change (or go); everything else stays identical', () => {
  const base = goodPlan(); base.steps.push({ ...structuredClone(base.steps[1]), id: 'p03', instruction: 'Click Save.', label: 'Save', evidence: { ...base.steps[1].evidence, quote: '<Button>Save</Button>', verified: false } });
  const ok = (f) => { const p = structuredClone(base); f(p); return stepRepairProblem(base, p, ['p03']); };
  assert.equal(ok((p) => { p.steps[2].evidence.verified = true; }), null);
  assert.equal(ok((p) => { p.steps.pop(); }), null, 'the named step may be removed');
  assert.equal(ok((p) => { Object.assign(p.steps[2], { instruction: 'Click Done.', label: 'Done', action: 'click', narration: 'Done.', caption: 'Done' }); }), null);
  assert.equal(ok((p) => { p.title = 'x'; }), 'its title changed');
  assert.equal(ok((p) => { p.summary = 'x'; }), 'its summary changed');
  assert.equal(ok((p) => { p.start_route = '/other'; }), 'its start_route changed');
  assert.equal(ok((p) => { p.start_route_evidence.startLine = 9; }), 'its start_route_evidence changed');
  assert.equal(ok((p) => { p.steps[0].caption = 'x'; }), 'step p01 changed');
  assert.equal(ok((p) => { p.steps.splice(1, 1); }), 'step p02 was removed or moved');
  assert.equal(ok((p) => { p.steps.push({ ...p.steps[2], id: 'p04' }); }), 'it added or renumbered a step');
  assert.equal(ok((p) => { p.steps[2].id = 'p04'; }), 'it added or renumbered a step');
  assert.equal(ok((p) => { p.steps[2].route = '/x'; }), "step p03's route changed");
  assert.equal(ok((p) => { p.steps.reverse(); }) !== null, true);
  assert.equal(ok((p) => { p.steps[2].extra = 1; }), "step p03's extra changed");
  // key order alone is not a change
  assert.equal(ok((p) => { p.steps[0] = Object.fromEntries(Object.entries(p.steps[0]).reverse()); }), null);
});

test('rejected plan: sanitized, only id/instruction/label/action/evidence per step, capped at 64 KB', () => {
  const p = goodPlan(); p.steps[1].evidence.verified = false; p.steps[1].secret = 'nope'; p.steps[1].instruction = 'Click\u0000 it';
  let err; try { validatePlan(p, { turns: 5 }); } catch (e) { err = e; }
  const r = rejectedPlanOf(p, err, 't');
  assert.deepEqual([r.at, r.code, r.ungrounded.map((u) => u.id)], ['t', 'ungrounded', ['p02']]);
  assert.deepEqual(Object.keys(r.steps[1]).sort(), ['action', 'evidence', 'id', 'instruction', 'label']);
  assert.equal(r.steps[1].instruction, 'Click it');
  assert.equal(r.steps[1].evidence.verified, false);
  const big = goodPlan(); big.steps = Array.from({ length: 40 }, (_, i) => ({ id: `p${String(i + 1).padStart(2, '0')}`, instruction: 'i'.repeat(5000), label: 'l'.repeat(5000), action: 'click', evidence: { verified: false, file: 'f'.repeat(5000), startLine: 1, endLine: 2, quote: 'q'.repeat(5000) } }));
  const capped = rejectedPlanOf(big, new PolicyError('ungrounded', 'm'.repeat(10000)), 't');
  assert.ok(Buffer.byteLength(JSON.stringify(capped)) <= REJECTED_PLAN_MAX);
  assert.equal(capped.truncated, true);
  assert.ok(capped.steps.length >= 1);
  assert.deepEqual(rejectedPlanOf(null, null, 't').steps, []);
});

// ---------- continuing past an unreachable screen (owner decision 2026-12-02) ----------
import { changesState, isDrawAnyway, DRAW_LIMIT, DRAW_LIMIT_LIFTED, drawLimitMessage, drawingPhase, drawingEvent } from '../tools/motion-chat-policy.mjs';
import { resumeRoute, realSteps, blockedStepOf } from '../tools/motion-chat.mjs';

test('changesState: data entry and committing clicks change state; view/navigate/hover and plain opening clicks do not; plan metadata wins', () => {
  for (const s of [{ action: 'type', label: 'Title' }, { action: 'select', label: 'Owner' }, { action: 'check', label: 'Agree' }, { action: 'upload', label: 'File' },
    { action: 'click', label: 'Send campaign' }, { action: 'click', label: '', instruction: 'Click Save to keep the changes.' }, { action: 'click', label: 'Delete' },
    { action: 'click', label: 'Create test' }, { action: 'other', instruction: 'Submit the form.' }]) assert.equal(changesState(s), true, JSON.stringify(s));
  for (const s of [{ action: 'view', label: 'Save' }, { action: 'navigate', label: 'Send' }, { action: 'hover', label: 'Delete' }, { action: 'click', label: 'Details', instruction: 'Open the Details tab.' },
    { action: 'click', label: 'Filters' }, null, undefined]) assert.equal(changesState(s), false, JSON.stringify(s));
  assert.equal(changesState({ action: 'click', label: 'Send', changesState: false }), false);
  assert.equal(changesState({ action: 'view', changesState: true }), true);
});

test('the limit: 6 drawn screens, 15 after an explicit "draw them anyway"; the ask and progress sentences', () => {
  assert.equal(DRAW_LIMIT, 6);
  assert.equal(DRAW_LIMIT_LIFTED, 15);
  assert.equal(drawLimitMessage(8), "8 more screens can't be reached in Academy. Drawing them would make most of this video drawn — add detail, change the plan, or ask me to draw them anyway.");
  for (const yes of ['draw them anyway', 'Please draw them anyway.', 'OK, draw it anyway', 'Draw anyways', 'go ahead and draw all of them anyway']) assert.equal(isDrawAnyway(yes), true, yes);
  for (const no of ['draw them', 'anyway, use the Details tab', 'do not draw. Anyway, add detail', 'redraw', '']) assert.equal(isDrawAnyway(no), false, no);
  assert.equal(drawingPhase(3, 4), "Drawing screen 3 of 4 from the app's code…");
  assert.equal(drawingEvent(5, 3, 4), "Screen 5 could not be reached in Academy — drawing it from the app's code (3 of 4).");
});

test('resumeRoute: the step\'s own route, else the last route reached (tenant removed), else an earlier step\'s, else the start route; never off-app', () => {
  const p = { start_route: '/marketing', steps: [{ id: 'p01', route: '/marketing' }, { id: 'p02', route: '/marketing/items' }, { id: 'p03', route: '' }, { id: 'p04', route: '/marketing/review' }] };
  assert.equal(resumeRoute(p, 3, '/x?company_id=1150'), '/marketing/review');
  assert.equal(resumeRoute(p, 2, '/marketing/items/12?tab=a&company_id=1150'), '/marketing/items/12?tab=a');
  assert.equal(resumeRoute(p, 2, 'https://evil.example/x'), '/marketing/items');
  assert.equal(resumeRoute(p, 2, '//evil.example/x'), '/marketing/items');
  assert.equal(resumeRoute(p, 2, ''), '/marketing/items');
  assert.equal(resumeRoute({ start_route: '/s', steps: [{ id: 'p01', route: '' }, { id: 'p02', route: '' }] }, 1, null), '/s');
});

test('realSteps keeps only real captures with a slide of their own; blockedStepOf names the first uncaptured step of what a take was asked', () => {
  const st = [{ capture: true, media: { pre: 'step_a.png' } }, { capture: false, media: { pre: 'step_b.png' } }, { drawn: true, capture: false }, { capture: true, media: { pre: '../x.png' } }, { capture: true }, null];
  assert.deepEqual(realSteps(st).map((s) => s.media.pre), ['step_a.png']);
  const remaining = { steps: [{ id: 'p03' }, { id: 'p04' }, { id: 'p05' }] };
  assert.equal(blockedStepOf(remaining, { planStepId: null, partial: { steps: [] } }).id, 'p03');
  assert.equal(blockedStepOf(remaining, { planStepId: 'p03', partial: { steps: [{ planStepId: 'p03', media: { pre: 'a.png' } }] } }).id, 'p04');
  assert.equal(blockedStepOf(remaining, { planStepId: 'p01', partial: { steps: [] } }), null);
});
