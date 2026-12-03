// M7 P3: drawn steps are skipped before any replay, reported at their original index, never vote; replay/structure
// preflight holds. Fake browser and synthetic run files only (no Playwright, no network, no provider).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureRun, isDrawnStep } from '../../tools/drift/capture.mjs';
import { compareRun } from '../../tools/drift/compare.mjs';
import { videoVerdict } from '../../tools/drift/classify.mjs';
import { preflightMotionReplay, motionCoverage, assertChangesAvoidDrawn } from '../../tools/drift/motion-detection.mjs';
import { MotionHold } from '../../tools/drift/motion-contracts.mjs';
import { makeMotionRepo } from './motion-fixture.mjs';

const APP = 'https://app.hadrius.com';
const holds = (fn, code) => assert.throws(fn, (e) => e instanceof MotionHold && e.code === code, code);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'motion-det-'));

function fakeChromium(pages) {
  const actions = [];
  const mkPage = () => {
    let url = 'about:blank';
    return {
      url: () => url, goto: async (u) => { actions.push(['goto', u]); url = u; }, waitForURL: async () => {}, waitForTimeout: async () => {}, waitForLoadState: async () => {},
      setViewportSize: async () => {}, on: () => {}, title: async () => 'T', isClosed: () => false,
      screenshot: async ({ path: p }) => { fs.writeFileSync(p, 'png'); actions.push(['shot', url]); },
      keyboard: { press: async (k) => actions.push(['press', k]) },
      evaluate: async (expr) => { const e = String(expr);
        if (e.includes('aria-busy')) return false;
        if (e.includes('hasPassword')) return { url, hasPassword: false, hasAppNav: true, academy: true, title: 'T' };
        if (e.includes('__driftCandidates')) { actions.push(['query', url]); return (pages[url]?.candidates ?? []).map((c, i) => ({ i, visible: true, cssMatch: false, href: null, bbox: { x: 1, y: 1, w: 10, h: 10 }, ...c })); }
        return []; },
      evaluateHandle: async (_fn, i) => { const c = (pages[url]?.candidates ?? [])[i];
        return { evaluate: async () => (c ? { name: c.name, href: null } : null), click: async () => actions.push(['click', c.name]), hover: async () => actions.push(['hover', c.name]), focus: async () => {} }; },
    };
  };
  return { actions, launchPersistentContext: async () => { const p = mkPage(); return { route: async () => {}, pages: () => [p], newPage: async () => p, close: async () => {}, addInitScript: async () => {} }; } };
}

test('a Motion drawn step with a hostile URL is skipped before navigation/query/action/capture; classic capture:false still replays', async () => {
  const dir = tmp(); const prof = path.join(dir, '.browser-profile-drift'); fs.mkdirSync(prof);
  const L = `${APP}/testing-program/policies?company_id=1150`, EVIL = 'https://evil.example/drawn?company_id=1150';
  const script = { name: 'm', engine: 'motion', environment: { startUrl: L }, recording: { id: 'r' }, steps: [
    { index: 0, action: 'navigate', url: L, value: L, route: '/testing-program/policies?company_id=1150', media: { pre: 'a.png' } },
    { index: 1, action: 'view', url: EVIL, route: '/drawn', capture: false, drawn: true, drawnReason: 'unreachable state', motionSceneId: 's02', target: { role: 'button', name: 'Delete everything' } },
    { index: 2, action: 'click', url: L, route: '/testing-program/policies?company_id=1150', capture: false, target: { role: 'button', tag: 'button', name: 'Open filters' } },
    { index: 3, action: 'click', url: L, route: '/testing-program/policies?company_id=1150', media: { pre: 'c.png' }, target: { role: 'button', tag: 'button', name: 'Open filters' } }] };
  const sp = path.join(dir, 's.json'); fs.writeFileSync(sp, JSON.stringify(script));
  const fc = fakeChromium({ [L]: { candidates: [{ role: 'button', tag: 'button', name: 'Open filters' }] } });
  const origFetch = globalThis.fetch; globalThis.fetch = async () => ({ json: async () => ({ running: false }) });
  try {
    const run = await captureRun({ scriptPath: sp, profileDir: prof, outDir: path.join(dir, 'run'), log: () => {}, chromium: fc,
      ensureSession: async () => ({ status: 'already_signed_in', companyIds: [1150] }), limits: { stepMs: 5000, totalMs: 30000, settleMs: 0, idleMs: 0, manualLoginMs: 0, loadingWaitMs: 0 } });
    assert.ok(!fc.actions.some((a) => String(a[1]).includes('evil.example')), 'no goto/query/screenshot ever touched the drawn step URL');
    assert.deepEqual(run.steps.map((s) => s.index), [0, 1, 2, 3], 'rows keep their original indices');
    const d = run.steps[1];
    assert.equal(d.status, 'drawn_not_checked'); assert.equal(d.label, 'drawn, not checked'); assert.equal(d.checked, false); assert.equal(d.screenshot, undefined);
    assert.deepEqual(run.coverage.drawnNotChecked, [1]);
    // the ordinary capture:false action (not drawn) replayed and was clicked, exactly as classic does
    assert.ok(run.steps[2].screenshot); assert.equal(run.steps[2].clicked, true);
    assert.equal(fc.actions.filter((a) => a[0] === 'click').length, 2);
    assert.equal(isDrawnStep({ capture: false }), false, 'capture:false alone is never a drawn skip');
    // compare: the drawn row is reported, not compared, and is not a missing image
    const recDir = path.join(dir, 'rec'); fs.mkdirSync(recDir);
    const cmpRun = path.join(dir, 'cmp'); fs.mkdirSync(cmpRun);
    fs.writeFileSync(path.join(cmpRun, 'run.json'), JSON.stringify({ ...run, steps: [run.steps[1], { index: 9, action: 'click' }] }));
    const cmp = compareRun({ runDir: cmpRun, recordingsDir: recDir });
    assert.equal(cmp.steps[0].classification, 'drawn_not_checked'); assert.equal(cmp.steps[0].checked, false);
    assert.equal(cmp.steps[1].classification, 'not_captured');
  } finally { globalThis.fetch = origFetch; }
});

test('video verdict: drawn rows never vote, coverage is reported separately, all-drawn is never complete or no-change', () => {
  const row = (index, verdict, code = 'x') => ({ index, verdict, reasons: [{ verdict, code, detail: code }], chromeChanged: false });
  const mixed = videoVerdict([row(0, 'unchanged'), row(1, 'drawn_not_checked', 'drawn_not_checked'), row(2, 'slide_update', 'ui_changed')]);
  assert.equal(mixed.verdict, 'slide_update'); assert.equal(mixed.complete, false);
  assert.deepEqual(mixed.coverage, { checkedCaptured: 2, drawnNotChecked: 1, unverified: 0 });
  assert.match(mixed.summary, /1 drawn, not checked/); assert.doesNotMatch(mixed.summary, /not verified/);
  const allDrawn = videoVerdict([row(0, 'drawn_not_checked'), row(1, 'drawn_not_checked')]);
  assert.equal(allDrawn.verdict, 'unverified'); assert.equal(allDrawn.complete, false);
  assert.equal(allDrawn.reasons[0].code, 'no_captured_coverage');
  const unchanged = videoVerdict([row(0, 'unchanged'), row(1, 'drawn_not_checked')]);
  assert.equal(unchanged.verdict, 'unchanged'); assert.equal(unchanged.complete, false, 'a drawn slide is never "all steps checked"');
  // classic (no drawn rows): identical shape and wording to before
  const classic = videoVerdict([row(0, 'unchanged'), row(1, 'unverified', 'prerequisite_unverified')]);
  assert.equal(classic.complete, false); assert.equal(classic.coverage, undefined); assert.match(classic.summary, /1 step\(s\) not verified \(prerequisite_unverified\)\.$/);
  assert.deepEqual(motionCoverage({ steps: [row(0, 'unchanged'), row(1, 'drawn_not_checked'), row(2, 'unverified')] }),
    { checkedCaptured: 1, drawnNotChecked: 1, unverified: 1, allChecked: false, label: '1 captured slide(s) checked; 1 drawn, not checked' });
});

// ---- replay / structure preflight on the synthetic published project ----
function project() {
  const fx = makeMotionRepo();
  const script = structuredClone(fx.script);
  // full replay metadata (fixture steps are minimal)
  script.steps.forEach((s, i) => Object.assign(s, { url: `${APP}/page?company_id=1150`, route: '/page?company_id=1150', ts: 1000 + i * 10 }));
  script.steps[0].target = { role: 'button', name: 'Go' };
  script.steps[2] = { ...script.steps[2], drawn: true };
  return { spec: structuredClone(fx.spec), script };
}

test('preflight: supported published structure (scene order != script order, copied duplicate reference, added drawn step) passes', () => {
  const { spec, script } = project();
  const r = preflightMotionReplay({ baselineSpec: spec, baselineScript: script, script: structuredClone(script) });
  assert.deepEqual(r.plan.map((p) => [p.index, p.kind, p.sceneId]), [[0, 'captured', 's02'], [1, 'captured', 's01'], [2, 'drawn', 's03']]);
  assert.deepEqual(r.coverage, { captured: 2, drawnNotChecked: 1, actions: 0 });
  // copied slide: a second scene cloned from the same capture, mapped to its own step (same media.pre)
  const s2 = structuredClone(spec), sc2 = structuredClone(script);
  s2.scenes.push({ ...structuredClone(s2.scenes[2]), id: 's04', stepId: 'step_b' });
  sc2.steps.splice(2, 0, { ...structuredClone(sc2.steps[0]), index: 2, motionSceneId: 's04', ts: 1015 });
  sc2.steps[3].index = 3;
  assert.equal(preflightMotionReplay({ baselineSpec: s2, baselineScript: sc2, script: structuredClone(sc2) }).coverage.captured, 3);
  // deleted capture with its required non-capture action retained (capture:false, not drawn) is an action row
  const sc3 = structuredClone(script); sc3.steps.splice(1, 0, { index: 1, action: 'click', url: `${APP}/page?company_id=1150`, capture: false, ts: 1005, target: { name: 'Open' } });
  sc3.steps[2].index = 2; sc3.steps[3].index = 3;
  assert.deepEqual(preflightMotionReplay({ baselineSpec: spec, baselineScript: sc3, script: structuredClone(sc3) }).plan.map((p) => p.kind), ['captured', 'action', 'captured', 'drawn']);
});

test('preflight holds: structural mismatch, lost prerequisites, missing metadata, drawn mapped to a capture', () => {
  const { spec, script } = project();
  const pre = (sc, extra = {}) => () => preflightMotionReplay({ baselineSpec: spec, baselineScript: sc, script: structuredClone(sc), ...extra });
  // detection script differs from the published baseline (added / deleted / reordered / edited target)
  let cur = structuredClone(script); cur.steps.pop();
  holds(() => preflightMotionReplay({ baselineSpec: spec, baselineScript: script, script: cur }), 'motion_structure_mismatch');
  cur = structuredClone(script); cur.steps.reverse();
  holds(() => preflightMotionReplay({ baselineSpec: spec, baselineScript: script, script: cur }), 'motion_structure_mismatch');
  cur = structuredClone(script); cur.steps[0].target.name = 'Other';
  holds(() => preflightMotionReplay({ baselineSpec: spec, baselineScript: script, script: cur }), 'motion_structure_mismatch');
  // reordered slides: a same-page action replayed after a step recorded later
  let sc = structuredClone(script); sc.steps[1].action = 'click'; sc.steps[1].target = { name: 'X' }; sc.steps[1].ts = 900;
  holds(pre(sc), 'motion_replay_prerequisite_unverified');
  // missing navigation address
  sc = structuredClone(script); delete sc.steps[0].url; holds(pre(sc), 'motion_replay_prerequisite_unverified');
  // added captured step without full metadata (no recording time / no target)
  sc = structuredClone(script); delete sc.steps[1].ts; holds(pre(sc), 'motion_replay_prerequisite_unverified');
  sc = structuredClone(script); delete sc.steps[0].target; holds(pre(sc), 'motion_replay_prerequisite_unverified');
  // a deleted slide whose same-page action is no longer replayed (exact, with the recording's step list)
  sc = structuredClone(script); sc.steps[1].action = 'click'; sc.steps[1].target = { name: 'X' };
  holds(pre(sc, { recordingSteps: [{ ts: 1000, action: 'click' }, { ts: 1005, action: 'click' }, { ts: 1010, action: 'click' }] }), 'motion_replay_prerequisite_unverified');
  // drawn step that is capturable / a drawn slide whose step replays
  sc = structuredClone(script); sc.steps[2].capture = true; holds(pre(sc), 'motion_scene_mapping_invalid');
  sc = structuredClone(script); delete sc.steps[2].drawn; holds(pre(sc), 'motion_scene_mapping_invalid');
});

test('a change on (or linked to) a drawn slide holds the entire repair', () => {
  const { spec, script } = project();
  const { plan } = preflightMotionReplay({ baselineSpec: spec, baselineScript: script, script: structuredClone(script) });
  const rows = plan.map((p) => ({ sceneId: p.sceneId, source: p.kind === 'drawn' ? 'drawn' : 'capture' }));
  assert.equal(assertChangesAvoidDrawn({ rows, changes: [{ sceneId: 's01' }] }), true);
  holds(() => assertChangesAvoidDrawn({ rows, changes: [{ sceneId: 's03' }] }), 'motion_drawn_change_unproved');
  holds(() => assertChangesAvoidDrawn({ rows, changes: [{ sceneId: 's01', linkedScenes: ['s03'] }] }), 'motion_drawn_change_unproved');
});
