// M7 P6: control -> fit/patch -> candidate render for ONE published Motion video, visual-only, exact policy.
//
//   renderMotionRepair({repo, name, changes, out}, deps) -> {status:'rendered'|'held', ...}; then
//   certifyMotionResult({repo, name, out}, deps) (motion-qa.mjs) independently certifies the retained directory.
//
// Order is the gate: the unchanged CONTROL (frozen published inputs, frozen published renderer, 4 workers, scrubbed env,
// --max-characters 0) must reproduce the published MP4 exactly (decoded frames, native PTS, audio packets, PCM) before
// any recapture is fitted or a candidate is rendered (owner decision 1). Nothing is ever written in out/_motion; every
// render happens in a complete repo-shaped copy under `out`. No TTS, model, network, Drive, Pylon or bridge call.
// Not wired into the weekly automation (P7).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { MotionHold, hold, canon, MOTION_WORKERS, assertNoCallerScope } from './motion-contracts.mjs';
import { resolvePublishedSnapshot } from './motion-inputs.mjs';
import { buildRenderRoot, verifyRenderRoot, defaultRender, defaultDecode, defaultEnvironment, loadEvidence, compareEvidence, statTree, diffTrees } from './motion-probe.mjs';
import { validateMotionPatch, fitRecaptures, pythonFit, buildCandidateSpec, buildCandidateScript, stageCandidate } from './motion-patch.mjs';
import { playerStateTrace } from './motion-scope.mjs';
import { narrationEdits } from '../motion-spec.mjs';
import { assetHashes } from '../motion-publish.mjs';

const check = (ok, code, detail) => { if (!ok) hold(code, detail); };
const hashFile = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

/** Rebuild a root's player page with ITS OWN (frozen) renderer: `motion-render.mjs <spec> --preview-only`. */
export function defaultPreview({ root, specPath, timeoutMs = 120_000 }) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(root, 'tools', 'motion-render.mjs'), specPath, '--preview-only'], { cwd: root, env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'en_US.UTF-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    p.on('close', (code) => { clearTimeout(t); try { const r = JSON.parse(out.trim().split('\n').pop()); if (code === 0 && r.preview) return resolve(r.preview); } catch { /* fallthrough */ }
      reject(new MotionHold('motion_trace_invalid', `preview rebuild failed: ${err.trim().split('\n').pop()}`)); });
  });
}
export function defaultDuration(file) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; p.stdout.on('data', (d) => { out += d; });
    p.on('close', (code) => (code === 0 && Number.isFinite(Number(out.trim())) ? resolve(Number(out.trim())) : reject(new MotionHold('motion_encoder_guard_unmeasured', `duration of ${file}`))));
  });
}
export const defaultDeps = (repo) => ({
  render: defaultRender, decode: (mp4, dir) => defaultDecode(mp4, dir, { repo }), fit: (req) => pythonFit(req, { repo }),
  trace: playerStateTrace, preview: defaultPreview, duration: defaultDuration, environment: () => defaultEnvironment({ repo }), log: () => {},
  // P9 narration repair (motion-narration.mjs), loaded only when a narration change is actually repaired.
  voice: async (a) => (await import('./motion-narration.mjs')).pythonVoice({ repo, ...a }),
  audioQa: async (a) => (await import('./motion-narration.mjs')).pythonAudioQa({ repo, ...a }),
  transcript: async (a) => (await import('./motion-narration.mjs')).pythonTranscript({ repo, ...a }),
  timeline: async (a) => (await import('./motion-narration.mjs')).playerTimeline(a),
  capture: async (a) => (await import('./motion-narration.mjs')).captureFrames(a),
  // Ext C drawing: the Record-with-Claude drawn-screen generator. `ask` (the strict claude-opus-5-5 --effort high runner) is
  // NOT defaulted here: the weekly automation injects it only for a live, owner-approved run; without it a draw holds.
  drawScreen: async (input, d) => (await import('../motion-chat-drawn.mjs')).drawScreen(input, d),
});

export async function renderOnce({ id, root, specPath, out, render, workers, log }) {
  log(`render ${id} (${workers} workers)`);
  const run = await render({ root, specPath, workers });
  fs.mkdirSync(path.join(out, 'renders'), { recursive: true });
  fs.writeFileSync(path.join(out, 'renders', `${id}.stderr.log`), run.stderr || '');
  fs.writeFileSync(path.join(out, 'renders', `${id}.stdout.txt`), run.stdout || '');
  if (run.code !== 0 || run.timedOut) hold('motion_probe_render_failed', `${id} exited ${run.code}${run.timedOut ? ' (timed out)' : ''}: ${String(run.stderr || '').trim().split('\n').pop()}`);
  let line;
  try { line = JSON.parse(String(run.stdout).trim().split('\n').pop()); } catch { hold('motion_probe_render_failed', `${id} printed no result line`); }
  check(Array.isArray(line.revoiced) && line.revoiced.length === 0, 'motion_probe_revoice_required', `${id} revoiced`);
  const project = path.dirname(specPath);
  const produced = path.join(project, `${path.basename(project)}.motion.mp4`);
  check(path.resolve(line.video || '') === produced && fs.existsSync(produced), 'motion_probe_render_failed', `${id} did not write its own output`);
  const mp4 = path.join(out, `${id}.mp4`);
  fs.renameSync(produced, mp4);
  fs.rmSync(path.join(project, '_build'), { recursive: true, force: true });
  return { mp4, sha256: hashFile(mp4), bytes: fs.statSync(mp4).size, wallMs: run.wallMs, line: { duration: line.duration, frames: line.frames, contentOffset: line.contentOffset, warnings: line.warnings },
    previewSha256: hashFile(path.join(project, 'preview.html')) };
}

/**
 * changes: approved recaptures [{sceneId, raw:{path, sha256}, phase:'pre', target:{name, role}|null, bbox, viewport, moveProofSha256?}]
 * (in production P7 supplies them from the independently reviewed selection; here they are explicit inputs).
 */
export async function renderMotionRepair({ repo, name, changes, out, workers = MOTION_WORKERS, narration = null, voiceCharacters = 0, voiceJournal = null, structure = null, reach = null }, deps = defaultDeps(repo)) {
  // Ext C: drawn unreachable slides / added / cut / moved slides (alone or with recaptures) have their own render + certificate.
  if (structure) {
    check(!(Array.isArray(narration) && narration.length), 'motion_structure_unproved', 'a narration rewrite together with a structure change is not repaired automatically yet');
    return (await import('./motion-structure.mjs')).renderMotionStructureRepair({ repo, name, plan: { ...structure, ...(changes?.length ? { changes } : {}) }, out, workers, voiceCharacters, voiceJournal, reach }, deps);
  }
  // An approved same-intent narration rewrite (alone or with recaptures) has its own render + certificate (P9).
  if (Array.isArray(narration) && narration.length) {
    return (await import('./motion-narration.mjs')).renderMotionNarrationRepair({ repo, name, changes: changes || [], narration, out, workers, voiceCharacters, voiceJournal }, deps);
  }
  const log = deps.log || (() => {});
  check(workers === MOTION_WORKERS, 'motion_workers_unpinned', `workers=${workers} (owner decision: every render uses ${MOTION_WORKERS})`);
  assertNoCallerScope(changes, 'changes');
  check(typeof out === 'string' && path.isAbsolute(out), 'motion_unsafe_path', 'out must be absolute');
  check(!fs.existsSync(out), 'motion_output_exists', out);
  check(!path.resolve(out).startsWith(path.join(fs.realpathSync(repo), 'out', '_motion') + path.sep), 'motion_unsafe_path', 'out may not be inside a Motion project');
  fs.mkdirSync(out, { recursive: true });
  const result = { schema: 1, kind: 'motion-repair', name, workers, startedAt: new Date().toISOString(), status: 'running', costs: { elevenLabsCharacters: 0, modelCalls: 0, networkCalls: 0 } };
  const write = () => fs.writeFileSync(path.join(out, 'repair.json'), JSON.stringify(result, null, 1) + '\n');
  let snap = null;
  try {
    snap = await resolvePublishedSnapshot({ repo, name });
    result.baselineSha256 = snap.baselineSha256; result.publishId = snap.baseline.publishId; result.published = { mp4: snap.baseline.mp4.sha256, spec: snap.baseline.spec.sha256, renderer: snap.renderer };
    const edits = narrationEdits(structuredClone(snap.spec));
    check(edits.revoice.length === 0 && edits.drop.length === 0, 'motion_probe_revoice_required', 'the published narration does not match its takes');
    result.sourceBefore = statTree(snap.projectDir);
    // Bind the approved changes BEFORE any render: an invalid patch never spends a render.
    const bound = validateMotionPatch({ baselineSpec: snap.spec, baselineScript: snap.script, scenes: snap.scenes, changes });
    result.changes = changes;
    write();
    // ---- 1. control: frozen published inputs, unchanged ----
    const ctlRoot = buildRenderRoot(snap, path.join(out, 'roots', 'control'), { repo });
    const ctl = await renderOnce({ id: 'control', root: ctlRoot.root, specPath: ctlRoot.specPath, out, render: deps.render, workers, log });
    verifyRenderRoot(snap, ctlRoot.root);
    await deps.decode(snap.mp4Path, path.join(out, 'evidence', 'published'));
    await deps.decode(ctl.mp4, path.join(out, 'evidence', 'control'));
    const pubEv = loadEvidence(path.join(out, 'evidence', 'published')), ctlEv = loadEvidence(path.join(out, 'evidence', 'control'));
    check(pubEv.summary.file.sha256 === snap.baseline.mp4.sha256, 'motion_probe_evidence_invalid', 'decoded published file is not the baseline MP4');
    const cmp = compareEvidence(ctlEv, pubEv);
    result.control = { sha256: ctl.sha256, bytes: ctl.bytes, wallMs: ctl.wallMs, previewSha256: ctl.previewSha256, line: ctl.line, decodedEqual: cmp.decodedEqual, fileEqual: cmp.fileEqual,
      differingFrames: cmp.video.differingFrames, audio: cmp.audio };
    write();
    check(cmp.decodedEqual, 'motion_control_not_baseline', `the unchanged control differs from the published MP4 (${cmp.video.differingFrames} frames; pcm ${cmp.audio.pcmEqual}); no candidate rendered`);
    // ---- 2. fit the approved recaptures through M2 (geometry control first) ----
    const fit = await fitRecaptures({ bound, publishedProjectDir: path.join(snap.snapshotRoot, 'out', '_motion', name), baselineSpec: snap.spec, workDir: path.join(out, 'fit'), fit: deps.fit });
    const candSpec = buildCandidateSpec({ baselineSpec: snap.spec, name, rows: fit.rows });
    const candScript = buildCandidateScript({ baselineScript: snap.script, rows: fit.rows, bound });
    result.fit = { control: fit.control.map((r) => ({ sceneId: r.sceneId, fittedSha256: r.fittedSha256, target: r.target })),
      rows: fit.rows.map((r) => ({ sceneId: r.sceneId, image: r.image, fittedSha256: r.fittedSha256, target: r.target, viewport: r.viewport, rawMedia: r.rawMedia, rawSha256: r.rawSha256, input: r.input, source: r.source })) };
    write();
    // ---- 3. candidate: the same frozen inputs + only the fitted images/boxes ----
    const candRoot = buildRenderRoot(snap, path.join(out, 'roots', 'candidate'), { repo });
    const staged = stageCandidate({ root: candRoot.root, name, rows: fit.rows, spec: candSpec, script: candScript });
    const candAssets = assetHashes(candRoot.root, candSpec, candScript, staged.project);
    const changedImages = new Set(candSpec.scenes.filter((s) => bound.some((b) => b.sceneId === s.id)).map((s) => s.image));
    const changedCaptures = new Set(fit.rows.map((r) => `out/_motion/${name}/assets/captures/${r.rawMedia}`));
    const pubAssets = new Map(snap.assets.map((a) => [a.path, a]));
    for (const a of candAssets) if (!changedImages.has(a.path) && !changedCaptures.has(a.path)) check(pubAssets.get(a.path)?.sha256 === a.sha256, 'motion_render_source_changed', `candidate asset ${a.path}`);
    const cand = await renderOnce({ id: 'candidate', root: candRoot.root, specPath: staged.specPath, out, render: deps.render, workers, log });
    check(canon(JSON.parse(fs.readFileSync(staged.specPath, 'utf8'))) === canon(candSpec), 'motion_render_source_changed', 'the render rewrote the candidate spec');
    await deps.decode(cand.mp4, path.join(out, 'evidence', 'candidate'));
    const candEv = loadEvidence(path.join(out, 'evidence', 'candidate'));
    result.candidate = { sha256: cand.sha256, bytes: cand.bytes, wallMs: cand.wallMs, previewSha256: cand.previewSha256, line: cand.line, specSha256: hashFile(staged.specPath), scriptSha256: hashFile(staged.scriptPath),
      frames: candEv.frames.length, audioEqualToPublished: compareEvidence(candEv, pubEv).audio.pcmEqual };
    const touched = diffTrees(result.sourceBefore, statTree(snap.projectDir));
    check(touched.length === 0, 'motion_render_source_changed', touched.slice(0, 5).join(', '));
    result.status = 'rendered';
  } catch (e) {
    if (!(e instanceof MotionHold)) throw e;
    result.status = 'held'; result.holdCode = e.code; result.holdDetail = e.detail;
  }
  result.finishedAt = new Date().toISOString();
  write();
  return result;
}

export { MotionHold };
