// M7 extension C (1 + 3): drift DRAWS a screen it cannot reach instead of holding, never draws a feature that was removed
// from the app, and says so in Slack. Pure / synthetic: no Chromium, model, network, Slack post or paid call.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { decideReach, planDraws, featureRemovedText, reachFromJob, drawSlide, stepChangesState, buildStructureSpec, buildStructureScript, validateStructurePlan,
  DRAW_LIMIT, REACH_FAILURE_CODES } from '../../tools/drift/motion-structure.mjs';
import { MotionHold, MOTION_HOLD_CODES } from '../../tools/drift/motion-contracts.mjs';
import { MOTION_HOLD_TEXT, motionHoldMessage, structureSummary, holdStatus } from '../../tools/drift/motion-holds.mjs';
import { featureRemovedMessage, featureRemovedLine, buildDriftMessage } from '../../tools/drift/slack.mjs';
import { holdRow } from '../../tools/drift/motion-automation.mjs';
import { sceneMap } from '../../tools/drift/motion-inputs.mjs';

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const isHold = (code) => (e) => e instanceof MotionHold && e.code === code;
const PAGE = 'apps/hadrius-app/pages/testing-program/calendar/index.tsx';
const frontend = (over = {}) => ({ commit: 'a'.repeat(40), paths: [PAGE, 'apps/hadrius-app/pages/overview.tsx'], recordedPaths: [PAGE, 'apps/hadrius-app/pages/overview.tsx'],
  labelInSource: (label, at) => ({ 'New Task': true, 'Add Task': true }[label] ?? false) && (over.goneLabels?.includes(label) ? at === 'recorded' : true), ...over });
const step = (name, route = '/testing-program/calendar') => ({ action: 'click', url: `https://app.hadrius.com${route}`, route, target: { name, role: 'button' } });

// ------------------------------------------------------------------------------------------- unreachable vs removed
test('unreachable: the page and the control still exist in the frontend source -> draw', () => {
  const r = decideReach({ step: step('New Task'), capture: { timedOut: true, error: 'timeout:click' }, frontend: frontend() });
  assert.equal(r.kind, 'unreachable');
  assert.match(r.reason, /timed out/);
  // A data label (a record name / date) was never in the source: still present, not "removed".
  assert.equal(decideReach({ step: step('Sunday, December 6th, 2026'), capture: { target: { status: 'missing' }, error: 'target_unverified' }, frontend: frontend() }).kind, 'unreachable');
});

test('removed: page file gone from the current source AND the live app 404s / redirects / lost the nav entry -> removed (never drawn)', () => {
  const gone = frontend({ paths: ['apps/hadrius-app/pages/overview.tsx'] });
  for (const capture of [{ httpStatus: 404, error: 'http_404' }, { error: 'redirect', finalUrl: 'https://app.hadrius.com/overview' }, { error: 'nav', navEntry: 'missing' }]) {
    const r = decideReach({ step: step('New Task'), capture, frontend: gone });
    assert.equal(r.kind, 'removed', JSON.stringify(capture));
    assert.match(r.what, /\/testing-program\/calendar page/);
    assert.ok(r.evidence.some((e) => /has no page in hadrius_frontend@aaaaaaaaaaaa/.test(e)));
  }
  // The control's label left the source (it was there when recorded) and the control is missing today.
  const r = decideReach({ step: step('New Task'), capture: { target: { status: 'missing' }, error: 'target_unverified' }, frontend: frontend({ goneLabels: ['New Task'] }) });
  assert.equal(r.kind, 'removed');
  assert.match(r.evidence[0], /"New Task" no longer appears anywhere/);
});

test('uncertain (hold, never draw): no source evidence, a redirect while the page still exists, or source says gone but the live app does not', () => {
  assert.equal(decideReach({ step: step('New Task'), capture: { httpStatus: 404 }, frontend: null }).kind, 'uncertain');
  assert.equal(decideReach({ step: step('New Task'), capture: { error: 'x', finalUrl: 'https://app.hadrius.com/overview' }, frontend: frontend() }).kind, 'uncertain');
  assert.equal(decideReach({ step: step('New Task'), capture: { error: 'x', navEntry: 'missing' }, frontend: frontend() }).kind, 'uncertain');
  assert.equal(decideReach({ step: step('New Task'), capture: { timedOut: true }, frontend: frontend({ paths: [] }) }).kind, 'uncertain', 'page gone in source, live only timed out');
  assert.equal(decideReach({ step: step('New Task'), capture: { error: 'x' }, frontend: frontend({ labelInSource: () => null }) }).kind, 'uncertain', 'label search failed');
  assert.equal(decideReach({ step: step('New Task'), capture: null, frontend: frontend() }).kind, 'reached');
  assert.equal(decideReach({ step: step('New Task'), capture: { target: { status: 'resolved' } }, frontend: frontend() }).kind, 'reached');
});

// ------------------------------------------------------------------------------------------- which slides are drawn
function pureSnap(n = 8, { drawn = [], actions = {} } = {}) {
  const ids = Array.from({ length: n }, (_, i) => `s${String(i + 1).padStart(2, '0')}`);
  const spec = { name: 'Demo', language: 'en', fps: 30, crossfade: 0.6, captions: 'narration', voice: 'el:v',
    scenes: [{ id: 'title', type: 'title', dur: 3.4 }, ...ids.map((id, i) => ({ id, type: 'step', action: 'click', dur: 4.5, narration: `Line ${id}.`, audioText: `Line ${id}.`, audio: `out/_motion/Demo/assets/takes/${id}.mp3`, audioDur: 2.6,
      image: `out/_motion/Demo/assets/slides/${id}.png`, target: { x: 10, y: 10, width: 50, height: 20 }, source: drawn.includes(id) ? 'drawn' : 'capture', overlays: [],
      ...(drawn.includes(id) ? { drawn: { html: `<p>${id}</p>`, reason: 'r', references: [], label: 'Drawn, not captured' } } : {}) }))] };
  const script = { name: 'Demo', steps: ids.map((id, i) => ({ index: i, action: actions[id]?.action ?? 'click', url: 'https://app.hadrius.com/testing-program/calendar', route: '/testing-program/calendar', ts: 100 + i,
    target: { name: actions[id]?.label ?? `Open ${id}`, role: 'button', bbox: { x: 10, y: 10, w: 50, h: 20 }, viewport: { w: 1600, h: 900 } }, motionSceneId: id,
    ...(drawn.includes(id) ? { capture: false, drawn: true } : { capture: true, media: { pre: `step_${id}.png` }, motionCapture: `assets/captures/step_${id}.png` }) })) };
  const scenes = sceneMap(spec, script);
  return { name: 'Demo', spec, script, scenes, snapshotRoot: '/nonexistent' };
}
const unreachable = (reason = 'the step timed out') => ({ kind: 'unreachable', what: 'x', evidence: [], reason });

test('only the unreachable slide is drawn when its step does not change data', () => {
  const snap = pureSnap();
  const r = planDraws({ snap, reach: { s03: unreachable() } });
  assert.deepEqual(r.draw.map((d) => d.sceneId), ['s03']);
  assert.equal(r.draw[0].cause, 'unreachable');
});

test('changesState: a stuck step that changes data is drawn with EVERY later slide (already-drawn slides stay)', () => {
  const snap = pureSnap(8, { actions: { s04: { label: 'Add Task' } }, drawn: ['s07'] });
  assert.equal(stepChangesState(snap.script.steps[3]), true);
  assert.equal(stepChangesState({ action: 'click', target: { name: 'Calendar' }, caption: "Let's schedule a new test" }), false, 'narration words are not the action');
  assert.equal(stepChangesState({ action: 'type', target: { name: 'Title' } }), true);
  const r = planDraws({ snap, reach: { s04: unreachable() } });
  assert.deepEqual(r.draw.map((d) => d.sceneId), ['s04', 's05', 's06', 's08']);
  assert.deepEqual(r.draw.slice(1).map((d) => d.cause), ['after_state_change', 'after_state_change', 'after_state_change']);
  assert.match(r.draw[1].reason, /step s04 changes data/);
});

test(`at most ${DRAW_LIMIT} drawn slides per video (existing drawn ones count), then hold in plain English`, () => {
  const snap = pureSnap(10, { actions: { s03: { label: 'Save' } }, drawn: ['s01'] });
  assert.throws(() => planDraws({ snap, reach: { s03: unreachable() } }), (e) => isHold('motion_draw_limit')(e) && /more than drift draws for one video \(6\)/.test(e.detail));
  assert.match(MOTION_HOLD_TEXT.motion_draw_limit, /more screens .* than drift draws for one video \(6\)/i);
});

test('a removed feature is never drawn: hold motion_feature_removed with the evidence and the explicit Slack sentence', () => {
  const snap = pureSnap();
  const removed = { kind: 'removed', what: 'the /testing-program/calendar page', evidence: ['/testing-program/calendar has no page in hadrius_frontend@abc', 'the live app answered 404 for /testing-program/calendar'], reason: 'http 404' };
  let err;
  assert.throws(() => planDraws({ snap, reach: { s02: unreachable(), s05: removed } }), (e) => { err = e; return isHold('motion_feature_removed')(e); });
  assert.equal(err.removed.length, 1);
  assert.equal(featureRemovedText(err.removed), 'Feature removed: the /testing-program/calendar page no longer exists in the app (/testing-program/calendar has no page in hadrius_frontend@abc; the live app answered 404 for /testing-program/calendar) — this video may need to be retired or re-recorded.');
  // The automation's hold row carries it (status: a hold, not a re-record), plain English, and the Slack text.
  const row = holdRow(err);
  assert.equal(row.reason, 'motion_feature_removed'); assert.equal(row.status, holdStatus('motion_feature_removed'));
  assert.match(row.slackText, /^Feature removed: the \/testing-program\/calendar page no longer exists in the app \(.*\) — this video may need to be retired or re-recorded\.$/);
  assert.match(row.message, /removed from the app.*retired or re-recorded/);
  // Slack text builder (never posts): explicit sentence, no Approve button.
  const msg = featureRemovedMessage({ video_name: 'Demo', video_title: 'Demo video', details: { removed: [{ sceneId: 's05', ...removed }] } });
  assert.equal(msg.text, featureRemovedLine(removed));
  assert.ok(msg.blocks.some((b) => b.text?.text?.includes('Slide s05: Feature removed: the /testing-program/calendar page no longer exists in the app')));
  assert.ok(!msg.blocks.some((b) => b.type === 'actions'), 'nothing to approve');
});

test('unproven reach holds (never draws a screen that may be gone)', () => {
  assert.throws(() => planDraws({ snap: pureSnap(), reach: { s02: { kind: 'uncertain', what: 'x', evidence: [], reason: 'the source could not be checked' } } }), isHold('motion_unreachable_unconfirmed'));
  for (const c of ['motion_feature_removed', 'motion_unreachable_unconfirmed', 'motion_draw_limit', 'motion_draw_failed', 'motion_structure_unproved', 'motion_added_step_unreviewed']) {
    assert.ok(MOTION_HOLD_CODES.includes(c), c); assert.ok(MOTION_HOLD_TEXT[c], c);
    assert.match(motionHoldMessage(c), /Nothing was changed; it will be checked again next week\.$/);
  }
});

test('weekly capture evidence -> reach per slide; mutation-guard stops (needs_fixture) are not "unreachable"', () => {
  const snap = pureSnap();
  const job = { steps: [
    { index: 1, verdict: 'unverified', reasons: [{ code: 'target_unverified', detail: 'recorded target "Open s02" is not resolved today' }], target: { status: 'missing' } },
    { index: 2, verdict: 'unverified', reasons: [{ code: 'needs_fixture', detail: 'replay stopped at data-changing step 1' }] },
    { index: 3, verdict: 'unverified', reasons: [{ code: 'not_captured', detail: 'timeout:step' }] },
    { index: 4, verdict: 'unchanged', reasons: [] }] };
  const r = reachFromJob({ snap, job, frontend: frontend({ labelInSource: () => false }) });
  assert.deepEqual(Object.keys(r).sort(), ['s02', 's04']);
  assert.equal(r.s02.kind, 'unreachable'); assert.equal(r.s04.kind, 'unreachable');
  assert.ok(REACH_FAILURE_CODES.includes('target_unverified'));
  assert.equal(reachFromJob({ snap, job, frontend: null }).s02.kind, 'uncertain', 'no frontend evidence: uncertain, so it holds');
});

// ------------------------------------------------------------------------------------------- the drawing itself
function pngOf(w, h) {
  const b = Buffer.alloc(33); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b); b.writeUInt32BE(13, 8); b.write('IHDR', 12); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b;
}
test('drawSlide reuses the Record-with-Claude generator: references = nearest OTHER captured slides, drawnBefore = neighbouring drawn slides, labelled', async () => {
  const snap = pureSnap(6, { drawn: ['s02'] });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'draw-'));
  snap.snapshotRoot = root;
  for (const r of snap.scenes.filter((x) => x.originalMedia)) { const f = path.join(root, 'out', '_motion', 'Demo', r.originalMedia); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, pngOf(1600, 900)); }
  let seen;
  const png = Buffer.from('drawn-png');
  const drawScreen = async (input, deps) => { seen = { input, deps }; return { png, sha256: sha(png), target: { x: 1, y: 2, width: 30, height: 20 }, viewport: { width: 1600, height: 900 }, html: '<p>x</p>', reason: 'r', references: [], label: 'Drawn, not captured', evidence: [{ ok: true }] }; };
  const ask = async () => 'unused';
  const d = await drawSlide({ snap, sceneId: 's04', reason: 'the click got stuck', cause: 'unreachable', viewport: { width: 1600, height: 900 }, drawnSoFar: [{ step: { id: 's03' }, html: '<p>s03 drawn now</p>' }] }, { drawScreen, ask });
  assert.equal(d.label, 'Drawn, not captured');
  assert.equal(seen.deps.ask, ask, 'the strict runner is the one injected (claude-opus-5-5 --effort high in production)');
  assert.deepEqual(seen.input.neighbors.map((n) => n.sceneId).sort(), ['s03', 's05'], 'nearest captured slides, never its own capture');
  assert.ok(!seen.input.neighbors.some((n) => n.sceneId === 's04'));
  assert.deepEqual(seen.input.drawnBefore.map((x) => x.html), ['<p>s02</p>', '<p>s03 drawn now</p>'], 'matching style: neighbouring drawn slides');
  assert.match(seen.input.blocked.known, /generic sample rows/);
  assert.match(seen.input.blocked.reason, /stuck/);
  await assert.rejects(drawSlide({ snap, sceneId: 's04', reason: 'x', cause: 'unreachable', viewport: { width: 1600, height: 900 } },
    { drawScreen: async () => ({ png, sha256: sha(png), viewport: { width: 1600, height: 900 }, label: 'something else' }), ask }), isHold('motion_draw_failed'));
  await assert.rejects(drawSlide({ snap, sceneId: 's04', reason: 'x', cause: 'unreachable', viewport: { width: 1600, height: 900 } },
    { drawScreen: async () => { throw new Error('No screen was drawn: Claude refused'); }, ask }), isHold('motion_draw_failed'));
  fs.rmSync(root, { recursive: true, force: true });
});

test('a drawn slide keeps its narration, take and length (no shift); its step becomes inert; the scene map stays valid', () => {
  const snap = pureSnap(5);
  const p = validateStructurePlan({ snap, plan: { draw: [{ sceneId: 's03', reason: 'the click got stuck', cause: 'unreachable' }] } });
  const built = buildStructureSpec({ baseSpec: snap.spec, name: 'Demo', plan: p, rows: { s03: { image: 'out/_motion/Demo/assets/slides/s03-abc.png', target: { x: 1, y: 2, width: 3, height: 4 } } },
    drawnMeta: { s03: { html: '<p/>', reason: 'r', references: [], label: 'Drawn, not captured', image: 'out/_motion/Demo/assets/drawn/x.png' } } });
  const s = built.spec.scenes.find((x) => x.id === 's03'), o = snap.spec.scenes.find((x) => x.id === 's03');
  assert.equal(s.source, 'drawn'); assert.equal(s.drawn.label, 'Drawn, not captured');
  for (const k of ['dur', 'narration', 'audio', 'audioDur', 'caption']) assert.deepEqual(s[k], o[k], k);
  assert.deepEqual(built.timing, { moved: [], retimed: [], changed: ['s03'] });
  assert.deepEqual(built.ops, [{ op: 'draw', sceneId: 's03', cause: 'unreachable' }]);
  const script = buildStructureScript({ baseScript: snap.script, plan: p });
  const st = script.steps.find((x) => x.motionSceneId === 's03');
  assert.equal(st.capture, false); assert.equal(st.drawn, true); assert.equal(st.motionCapture, undefined);
  assert.equal(sceneMap(built.spec, script).find((r) => r.sceneId === 's03').source, 'drawn');
  assert.throws(() => validateStructurePlan({ snap: pureSnap(5, { drawn: ['s03'] }), plan: { draw: [{ sceneId: 's03', reason: 'x', cause: 'unreachable' }] } }), isHold('motion_structure_unproved'), 'an already drawn slide is not drawn again');
});

test('drawn slides are listed in the Approve / Slack text', () => {
  const release = { narration: { mode: 'structure', structure: { ops: [{ op: 'draw', sceneId: 's08' }, { op: 'remove', sceneId: 's09' }, { op: 'retime', sceneId: 's10' }], drawn: ['s08'], order: ['s01'] } } };
  const lines = structureSummary(release);
  assert.match(lines[0], /^Drawn, not captured: slide s08 \(drift could not reach that screen today/);
  assert.match(lines[1], /^Cut: slide s09/);
  const msg = buildDriftMessage({ id: 'j1', kind: 'auto_update', video_name: 'Demo', details: { preview: { sha256: 'a'.repeat(64), path: '/x.mp4' }, motion: { releaseSha256: 'b'.repeat(64), structure: lines, article: 'No article text changes.' }, changes: [] } });
  const block = msg.blocks.find((b) => b.block_id === 'drift_motion_release').text.text;
  assert.match(block, /• Drawn, not captured: slide s08/);
  assert.match(block, /• Cut: slide s09/);
  assert.match(block, /Every slide that was not drawn, added, cut or moved is frame-for-frame identical/);
});
