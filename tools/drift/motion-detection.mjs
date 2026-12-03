// M7 P3: detection-side preflight for published Motion videos (replay prerequisites + structure), and the drawn-slide
// coverage summary. Import-safe, pure (no I/O, no browser, no model). Not wired into the weekly automation yet (P7).
//
// Why: a Motion script's steps are in SLIDE order (tools/motion-script.mjs), which after Studio edits (reorder, delete,
// copy, add, draw) can differ from the order the screens were recorded in. Replaying such a script can lose the
// navigation/action that put the app into the state a later slide shows; that is an unverifiable replay, never a UI
// regression. And the detection script must be structurally the published baseline's own script: a mismatch is a
// hold, never an automatic addition/deletion/reorder.
import { hold, MotionHold } from './motion-contracts.mjs';
import { sceneMap } from './motion-inputs.mjs';

const check = (ok, code, detail) => { if (!ok) hold(code, detail); };
const ACTIONS_WITH_TARGET = new Set(['click', 'hover', 'type', 'press', 'upload']);
const isHttp = (u) => { try { return ['https:', 'http:'].includes(new URL(u).protocol); } catch { return false; } };
const pathOf = (u) => { try { return new URL(u).pathname; } catch { return null; } };

/** What replay depends on, per step. Project-only fields (motionCapture, motionSource) are not part of it. */
export function replayProjection(step) {
  const t = step.target || null;
  return {
    index: step.index, action: step.action, url: step.url ?? null, route: step.route ?? null, value: step.value ?? null, key: step.key ?? null,
    pre: step.media?.pre ?? null, capture: step.capture !== false, drawn: step.drawn === true, sceneId: step.motionSceneId ?? null,
    target: t ? { name: t.name ?? null, role: t.role ?? null, tag: t.tag ?? null, css: t.css ?? null } : null,
  };
}

/**
 * Preflight one published Motion video before any replay. Holds:
 *   motion_structure_mismatch              detection script is not the baseline script (added/deleted/reordered/edited steps)
 *   motion_scene_mapping_invalid           (from sceneMap) captured slide without exactly one step, duplicate mapping, ...
 *   motion_replay_prerequisite_unverified  a replayed step cannot be shown to have its navigation/action predecessor
 * Returns the replay plan: every script step with its kind ('captured' | 'action' | 'drawn') at its ORIGINAL index.
 * `recordingSteps` (optional, [{ts, action, route|url}]) lets deleted required actions be detected exactly.
 */
export function preflightMotionReplay({ baselineSpec, baselineScript, script, recordingSteps = null, certified = null }) {
  check(script && Array.isArray(script.steps), 'motion_structure_mismatch', 'detection script has no steps');
  const rows = sceneMap(baselineSpec, baselineScript);
  // 1. Structure: the replayed script must be exactly the published baseline's script (projection), step for step.
  const base = baselineScript.steps.map(replayProjection), cur = script.steps.map(replayProjection);
  check(base.length === cur.length, 'motion_structure_mismatch', `baseline has ${base.length} steps, detection script ${cur.length}`);
  base.forEach((b, i) => check(JSON.stringify(b) === JSON.stringify(cur[i]), 'motion_structure_mismatch', `step ${i} differs from the published baseline`));
  // 2. Indices: unique, increasing (they are the report's row identity).
  let last = -1;
  for (const st of baselineScript.steps) { check(Number.isSafeInteger(st.index) && st.index > last, 'motion_structure_mismatch', `step index ${st.index} is not increasing`); last = st.index; }
  // 3. Drawn steps are inert and never capturable; captured slides have full replay metadata.
  const sceneOfStep = new Map(rows.filter((r) => r.scriptIndex !== null).map((r) => [r.scriptIndex, r]));
  const plan = baselineScript.steps.map((st, i) => {
    const row = sceneOfStep.get(i) || null;
    if (st.drawn === true) {
      check(st.capture === false, 'motion_scene_mapping_invalid', `drawn step ${st.index} is capturable`);
      check(!row || row.source === 'drawn', 'motion_scene_mapping_invalid', `drawn step ${st.index} maps to a captured slide`);
      return { scriptIndex: i, index: st.index, kind: 'drawn', sceneId: row?.sceneId ?? st.motionSceneId ?? null };
    }
    if (row?.source === 'drawn') hold('motion_scene_mapping_invalid', `step ${st.index} replays but its slide is drawn`);
    return { scriptIndex: i, index: st.index, kind: row ? 'captured' : 'action', sceneId: row?.sceneId ?? null };
  });
  // 4. Replay prerequisites, in replay (script) order over the non-drawn steps.
  const replayed = plan.filter((p) => p.kind !== 'drawn');
  check(replayed.length > 0 || plan.length > 0, 'motion_structure_mismatch', 'empty script');
  let prev = null, certifiedOrder = null;
  for (const p of replayed) {
    const st = baselineScript.steps[p.scriptIndex];
    const where = `step ${st.index}${p.sceneId ? ` (slide ${p.sceneId})` : ''}`;
    check(isHttp(st.url), 'motion_replay_prerequisite_unverified', `${where} has no address to replay from`);
    if (p.kind === 'captured') {
      check(typeof st.media?.pre === 'string' && st.media.pre.length > 0, 'motion_replay_prerequisite_unverified', `${where} has no recorded pre-action capture`);
      check(Number.isFinite(st.ts), 'motion_replay_prerequisite_unverified', `${where} has no recording time`);
      if (ACTIONS_WITH_TARGET.has(st.action)) check(st.target && (st.target.name || st.target.css), 'motion_replay_prerequisite_unverified', `${where} has no target to resolve`);
    }
    const samePage = prev && pathOf(st.url) === pathOf(baselineScript.steps[prev.scriptIndex].url);
    // Ext D: a slide a CERTIFIED structure repair inserted or moved (bound to the promoted baseline: certifiedStructure)
    // replays in today's order, which the flow detector observed on two captures and the certificate proved; its
    // recording time (+1 ms of its neighbour for a new step, the original for a moved one) says nothing about state.
    const certifiedPair = !!certified && !!prev && ((p.sceneId && certified.has(p.sceneId)) || (prev.sceneId && certified.has(prev.sceneId)));
    if (st.action !== 'navigate' && samePage && certifiedPair) (certifiedOrder ??= []).push(p.sceneId ?? st.index);
    if (st.action !== 'navigate' && samePage && !certifiedPair) {
      // The state this step shows was produced by the step replayed before it: it must have been recorded before it.
      const a = baselineScript.steps[prev.scriptIndex];
      check(Number.isFinite(a.ts) && Number.isFinite(st.ts) && a.ts < st.ts, 'motion_replay_prerequisite_unverified',
        `${where} is replayed after step ${a.index}, which was recorded later (reordered slides lose the state they showed)`);
      if (recordingSteps) {
        // A recorded same-page action between the two that the script no longer replays (deleted slide AND its action).
        const kept = new Set(baselineScript.steps.map((s) => s.ts));
        const lost = recordingSteps.filter((r) => r.ts > a.ts && r.ts < st.ts && !kept.has(r.ts) && r.action !== 'navigate' && r.action !== 'view');
        check(!lost.length, 'motion_replay_prerequisite_unverified', `${where} depends on recorded action(s) at ${lost.map((r) => r.ts).join(', ')} that are no longer replayed`);
      }
    }
    prev = p;
  }
  return {
    plan, ...(certifiedOrder ? { certifiedOrder } : {}), drawn: plan.filter((p) => p.kind === 'drawn').map((p) => p.sceneId), captured: plan.filter((p) => p.kind === 'captured').map((p) => p.sceneId),
    coverage: { captured: plan.filter((p) => p.kind === 'captured').length, drawnNotChecked: plan.filter((p) => p.kind === 'drawn').length, actions: plan.filter((p) => p.kind === 'action').length },
  };
}

/** Detection coverage from a classify report (P3.2): never "all checked" when a drawn slide exists. */
export function motionCoverage(report) {
  const steps = report?.steps || [];
  const drawn = steps.filter((s) => s.verdict === 'drawn_not_checked'), unverified = steps.filter((s) => s.verdict === 'unverified');
  const checked = steps.length - drawn.length - unverified.length;
  return { checkedCaptured: checked, drawnNotChecked: drawn.length, unverified: unverified.length, allChecked: drawn.length === 0 && unverified.length === 0 && checked > 0,
    label: drawn.length ? `${checked} captured slide(s) checked; ${drawn.length} drawn, not checked` : `${checked} captured slide(s) checked` };
}

/**
 * P3.4: a selected change may not lean on drawn content. If the approved change set names a drawn slide, or a selected
 * change's linked claim (same page) is only evidenced by a drawn slide, the whole repair holds.
 */
export function assertChangesAvoidDrawn({ rows, changes }) {
  const bySceneId = new Map(rows.map((r) => [r.sceneId, r]));
  for (const c of changes) {
    const r = bySceneId.get(c.sceneId);
    check(r, 'motion_scene_mapping_invalid', `change names unknown slide ${c.sceneId}`);
    check(r.source === 'capture', 'motion_drawn_change_unproved', `slide ${c.sceneId} is drawn, not checked: a drawn slide cannot be repaired from a capture`);
    for (const linked of c.linkedScenes || []) {
      const l = bySceneId.get(linked);
      check(l && l.source === 'capture', 'motion_drawn_change_unproved', `change on ${c.sceneId} is linked to drawn slide ${linked} without independent evidence`);
    }
  }
  return true;
}

export { MotionHold };
