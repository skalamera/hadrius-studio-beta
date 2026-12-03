#!/usr/bin/env node
// M7 extension C LOCAL DRY RUN of Motion STRUCTURE repairs (synthetic drift; nothing published, uploaded or posted; no
// Claude, ElevenLabs, ASR service or network call).
//
//   node tools/drift/motion-structure-dryrun.mjs --name Adding-Tests-to-the-Compliance-Calendar \
//        --out out/drift-runs/motion-structure-dryrun-<id> [--cases a,b,c,d,e,tamper] [--keep-media]
//
// Cases (each on render-root COPIES of the frozen published project; out/_motion is only read):
//   a  unreachable interior step  -> decideReach (real read-only hadrius_frontend checkout evidence) -> drawn slide
//   b  removed interior step      -> slide cut, later slides shift
//   c  added step                 -> new captured slide inserted, new reviewed line voiced (FAKE voice)
//   d  reorder of two adjacent    -> slides moved
//   e  feature removed            -> hold motion_feature_removed + the Slack text (built, never posted)
//   tamper: case b again, but the candidate render also consumed an unapproved change to a LATER unchanged slide
//           (restored right after rendering): certification must FAIL.
// SYNTHETIC on purpose: the drift findings (which step is unreachable / gone / new / moved), the "today" screenshot of
// the added step (a published capture with a marker drawn on it), the new line's review proof, FAKE DRAWING (the real
// Record-with-Claude drawScreen + renderDrawn pipeline, but the model is a deterministic local function returning fixed
// HTML), FAKE VOICE (a copy of another published take), FAKE ASR (each slot "hears" the known line of the take bytes
// that play there, fed into the real transcript checks). Everything else is real: exact control render, M2 fit,
// candidate render, decoded evidence, lossless frame capture, soundtrack reproduction/stems, re-render, certificate.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { MotionHold } from './motion-contracts.mjs';
import { resolvePublishedSnapshot } from './motion-inputs.mjs';
import { defaultDeps } from './motion-render-repairs.mjs';
import { narrationDefaultDeps } from './motion-narration.mjs';
import { donorVoice, fakeTranscript } from './motion-narration-dryrun.mjs';
import { drawSynthetic } from './motion-repair-dryrun.mjs';
import { decideReach, planDraws, renderMotionStructureRepair, certifyMotionStructureResult, structureSummary } from './motion-structure.mjs';
import { featureRemovedMessage } from './slack.mjs';
import { drawScreen } from '../motion-chat-drawn.mjs';
import { MOTION_MODEL } from '../motion-chat-policy.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FRONTEND = path.join(os.homedir(), 'Documents', 'Projects', 'hadrius_frontend');
const hashFile = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

/** Read-only evidence from the local hadrius_frontend checkout (git ls-files / git grep; no fetch, no write). */
export function localFrontend(dir = FRONTEND) {
  const git = (args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
  const commit = git(['rev-parse', 'HEAD']).trim();
  const paths = git(['ls-files', 'apps/hadrius-app/pages']).split('\n').filter(Boolean);
  const inSource = (label) => { try { git(['grep', '-q', '-F', '--', label, 'HEAD', '--', 'apps', 'packages']); return true; } catch { return false; } };
  return { commit, recordedCommit: commit, paths, recordedPaths: paths, labelInSource: (label) => inSource(label) };
}

/** FAKE MODEL for the drawn-screen generator: deterministic local HTML (Satoshi, generic sample rows, lucide icons). */
export function fakeDrawAsk() {
  return async (prompt, { onMeta }) => {
    onMeta?.({ model: MOTION_MODEL, turns: 1, costUsd: 0 });
    const rows = ['Quarterly access review', 'Vendor due-diligence check', 'Marketing review sample', 'Trade surveillance test'].map((t, i) =>
      `<tr><td style="padding:14px 18px;border-bottom:1px solid #eceaf3">${t}</td><td style="padding:14px 18px;border-bottom:1px solid #eceaf3;color:#6b6880">Sample owner ${i + 1}</td></tr>`).join('');
    const html = `<!doctype html><html><head><style>body{margin:0;font-family:Satoshi,sans-serif;background:#f7f6fb;color:#1d1b29}
.side{position:absolute;left:0;top:0;bottom:0;width:250px;background:#fff;border-right:1px solid #eceaf3;padding:24px}
.main{position:absolute;left:290px;top:40px;right:40px}
.badge{position:absolute;right:40px;bottom:30px;padding:8px 14px;border-radius:8px;background:#efeafd;color:#4c3dab;font-size:20px}
table{width:100%;border-collapse:collapse;background:#fff;font-size:22px}</style></head><body>
<div class="side"><div style="display:flex;gap:10px;align-items:center;font-size:24px"><span data-icon="calendar" aria-hidden="true"></span>Testing Program</div></div>
<div class="main"><h1 style="font-size:40px;margin:0 0 24px">Calendar</h1>
<div style="display:flex;gap:16px;margin-bottom:24px"><div data-target style="padding:12px 20px;border-radius:8px;background:#4c3dab;color:#fff;font-size:22px">Pick a due date</div>
<div style="padding:12px 20px;border-radius:8px;background:#fff;border:1px solid #d9d6e6;font-size:22px">Sample filter</div></div>
<table>${rows}</table></div><div class="badge">Drawn, not captured</div></body></html>`;
    return JSON.stringify({ kind: 'drawn', html, references: [], features: [] });
  };
}

const PRUNE = ['roots', 'renders', 'fit-structure', 'fit-recapture', 'voice', 'evidence'];
function prune(dir, keepMedia) {
  if (!fs.existsSync(dir) || keepMedia) return;
  for (const d of PRUNE) fs.rmSync(path.join(dir, d), { recursive: true, force: true });
  for (const f of fs.readdirSync(dir)) if (f.endsWith('.mp4')) fs.rmSync(path.join(dir, f));
  const c = path.join(dir, 'certify');
  if (fs.existsSync(c)) for (const d of fs.readdirSync(c)) if (/^(evidence-|audio$|transcript$)/.test(d)) {
    for (const keep of ['audio-report.json', 'transcript-report.json']) { const f = path.join(c, d, keep); if (fs.existsSync(f)) fs.copyFileSync(f, path.join(c, `${d}-${keep}`)); }
    fs.rmSync(path.join(c, d), { recursive: true, force: true });
  }
  const lossless = path.join(c, 'lossless.json');
  if (fs.existsSync(lossless)) { const j = JSON.parse(fs.readFileSync(lossless, 'utf8')); fs.writeFileSync(lossless, JSON.stringify({ schema: 1, runs: j.runs, compared: Object.keys(j.base).length, sha256: crypto.createHash('sha256').update(JSON.stringify(j)).digest('hex') }) + '\n'); }
}

async function certifyOutcome(name, dir, deps) {
  try { const cert = await certifyMotionStructureResult({ repo: REPO, name, out: dir }, deps); return { ok: true, cert }; }
  catch (e) { if (!(e instanceof MotionHold)) throw e; return { ok: false, code: e.code, detail: e.detail }; }
}
const certSummary = (c) => (c.ok ? { ok: true, frames: c.cert.scope.frames, protectedFrames: c.cert.video.protectedCompared, dirty: c.cert.scope.dirty, decodedExactPrefix: c.cert.video.decodedExactPrefix,
  lossless: c.cert.video.losslessSceneAligned, structure: c.cert.video.structure, shiftFrames: c.cert.scope.policy.shiftFrames, handed: c.cert.scope.policy.handed,
  audio: { reproduction: c.cert.audio.reproduction, music: c.cert.audio.music, voiceSegments: c.cert.audio.voice.segments.length, unchangedTakes: c.cert.audio.unchangedTakes.length, changedTakes: c.cert.audio.changedTakes },
  transcript: c.cert.transcript, reproduction: c.cert.video.reproduction } : c);

export async function dryRun({ name, out, cases = ['a', 'b', 'c', 'd', 'e', 'tamper'], keepMedia = false }) {
  const t0 = Date.now();
  fs.mkdirSync(out, { recursive: false });
  fs.writeFileSync(path.join(out, 'README.txt'), ['M7 extension C local dry run of Motion STRUCTURE repairs. SYNTHETIC drift findings, FAKE drawing model (fixed local HTML',
    'through the real drawScreen/renderDrawn), FAKE voice (copy of another published take), FAKE ASR. No Claude, ElevenLabs, ASR service or network call;',
    'nothing published, uploaded or posted; out/_motion was only read. a-d must certify; e must hold with the Slack text; tamper must fail.',
    'Large intermediates (render roots, MP4s, decoded frame lists) were deleted after each case; summary.json + certificates remain.', ''].join('\n'));
  const snap = await resolvePublishedSnapshot({ repo: REPO, name });
  const scene = (id) => snap.spec.scenes.find((s) => s.id === id);
  const step = (id) => snap.script.steps.find((s) => s.motionSceneId === id);
  const base = { ...defaultDeps(REPO), ...narrationDefaultDeps(REPO), log: (m) => console.error(`[structure-dryrun] ${m}`), voice: donorVoice(snap, 's08'), drawScreen, ask: fakeDrawAsk() };
  const tf = fakeTranscript(snap);
  const transcript = (dir) => async ({ request }) => {
    const candRoot = path.join(dir, 'roots', 'candidate');
    return tf({ request, candRoot, candSpec: JSON.parse(fs.readFileSync(path.join(candRoot, 'out', '_motion', name, 'spec.json'), 'utf8')) });
  };
  const summary = { schema: 1, kind: 'motion-structure-dryrun', name, startedAt: new Date(t0).toISOString(), synthetic: { findings: true, drawing: 'fixed local HTML via drawScreen', voice: 'donor take copy (s08)', asr: 'take-identity fake' }, cases: {} };
  const write = () => fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 1) + '\n');
  const frontend = localFrontend();
  summary.frontend = { checkout: FRONTEND, commit: frontend.commit, pageFiles: frontend.paths.length };
  const run = async (id, plan, { reach = null, tamper = null } = {}) => {
    const dir = path.join(out, id), t = Date.now();
    let deps = { ...base, transcript: transcript(dir) };
    if (tamper) deps = { ...deps, render: async (args) => {
      if (!args.root.endsWith(`${path.sep}roots${path.sep}candidate`)) return base.render(args);
      const file = path.join(args.root, scene(tamper).image), keep = fs.readFileSync(file);
      drawSynthetic(file, file, { x: 700, y: 450, label: 'UNAPPROVED LEAK', color: [30, 120, 220] });
      try { return await base.render(args); } finally { fs.writeFileSync(file, keep); await base.preview({ root: args.root, specPath: args.specPath }); }
    } };
    const r = await renderMotionStructureRepair({ repo: REPO, name, plan, out: dir, reach }, deps);
    const row = { plan: r.plan ?? plan, status: r.status, holdCode: r.holdCode ?? null, holdDetail: r.holdDetail ?? null, ops: r.ops ?? null, timing: r.timing ?? null,
      drawn: (r.drawn || []).map((d) => ({ sceneId: d.sceneId, sha256: d.sha256, target: d.target, label: d.label, modelCalls: d.evidence.length })), voice: r.voice, article: r.article ?? null,
      control: r.control ? { decodedEqual: r.control.decodedEqual, fileEqual: r.control.fileEqual } : null, candidate: r.candidate ? { sha256: r.candidate.sha256, frames: r.candidate.frames } : null };
    summary.cases[id] = row; write();
    if (r.status === 'rendered') {
      const c = await certifyOutcome(name, dir, { ...deps, render: base.render });
      row.certificate = certSummary(c);
      if (c.ok) row.approvalText = structureSummary({ narration: { mode: 'structure', structure: { ops: c.cert.video.structure.ops, drawn: c.cert.video.structure.drawn, order: [] } } });
    }
    row.wallSeconds = Math.round((Date.now() - t) / 1000);
    write(); prune(dir, keepMedia);
    return row;
  };
  // ---- a: unreachable interior step -> drawn ----
  if (cases.includes('a')) {
    const reach = { s08: decideReach({ step: step('s08'), capture: { timedOut: true, error: 'timeout:click', target: { status: 'missing' } }, frontend }) };
    summary.cases.a_reach = reach; write();
    const planned = planDraws({ snap, reach });
    await run('a-unreachable-drawn', { draw: planned.draw }, { reach });
  }
  // ---- b: removed interior step -> cut ----
  if (cases.includes('b')) await run('b-removed-cut', { remove: ['s09'] });
  // ---- c: added step -> inserted captured slide, new reviewed line, existing voice ----
  if (cases.includes('c')) {
    const raw = path.join(snap.snapshotRoot, 'out', '_motion', name, step('s05').motionCapture), today = path.join(out, 'today-added-step.png');
    drawSynthetic(raw, today, { x: 1500, y: 600, label: 'NEW STEP (SYNTHETIC)' });
    const text = scene('s08').narration;
    const g = step('s05').target;
    await run('c-added-inserted', { insert: [{ after: 's04', step: { action: 'click', url: step('s05').url, route: step('s05').route, title: 'New step', target: { name: g.name, role: g.role } },
      capture: { path: today, sha256: hashFile(today), bbox: { ...g.bbox }, viewport: { ...g.viewport } },
      narration: { text, proof: { synthetic: 'structure dry run: no review model ran', review: { narration: { status: 'new', suggestedNarration: text } }, verification: { narration: { text, preservesIntent: true } } } } }] });
  }
  // ---- d: reorder of two adjacent slides ----
  if (cases.includes('d')) {
    const order = snap.spec.scenes.filter((s) => s.type === 'step').map((s) => s.id);
    const k = order.indexOf('s07'); [order[k], order[k + 1]] = [order[k + 1], order[k]];
    await run('d-reordered', { order });
  }
  // ---- e: feature removed -> hold + Slack text ----
  if (cases.includes('e')) {
    const page = 'apps/hadrius-app/pages/testing-program/calendar/index.tsx';
    const gone = { ...frontend, paths: frontend.paths.filter((p) => p !== page) };     // SYNTHETIC: today's source without the calendar page
    const reach = { s04: decideReach({ step: step('s04'), capture: { httpStatus: 404, finalUrl: step('s04').url, error: 'http_404' }, frontend: gone }) };
    let held = null;
    try { planDraws({ snap, reach }); } catch (e) { if (!(e instanceof MotionHold)) throw e; held = e; }
    const msg = held?.removed ? featureRemovedMessage({ video_name: name, video_title: snap.spec.scenes[0].title, details: { removed: held.removed } }) : null;
    summary.cases['e-feature-removed'] = { synthetic: `today's frontend tree without ${page}`, reach, status: held ? 'held' : 'not held', holdCode: held?.code ?? null, holdDetail: held?.detail ?? null,
      slack: msg ? { text: msg.text, blocks: msg.blocks } : null, drawn: 0, rendered: 0 };
    write();
  }
  // ---- tamper: b again with an unapproved change to a later unchanged slide in the rendered candidate ----
  if (cases.includes('tamper')) await run('tamper-b-leak-s11', { remove: ['s09'] }, { tamper: 's11' });
  summary.finishedAt = new Date().toISOString(); summary.wallSeconds = Math.round((Date.now() - t0) / 1000);
  summary.costs = { claudeCalls: 0, elevenLabsCharacters: 0, asrServiceCalls: 0, networkCalls: 0, fakeModelCalls: Object.values(summary.cases).reduce((n, c) => n + (c.drawn || []).reduce((m, d) => m + (d.modelCalls || 0), 0), 0) };
  write();
  return summary;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2), opt = (k) => (a.includes(k) ? a[a.indexOf(k) + 1] : null);
  const name = opt('--name'), outArg = opt('--out');
  if (!name || !outArg) { console.error('usage: motion-structure-dryrun.mjs --name <video> --out out/drift-runs/motion-structure-dryrun-<id> [--cases a,b,c,d,e,tamper] [--keep-media]'); process.exit(2); }
  const out = path.resolve(REPO, outArg);
  if (path.dirname(out) !== path.join(REPO, 'out', 'drift-runs') || !/^motion-structure-dryrun-[\w.-]+$/.test(path.basename(out))) { console.error('--out must be out/drift-runs/motion-structure-dryrun-<id>'); process.exit(2); }
  const s = await dryRun({ name, out, cases: (opt('--cases') || 'a,b,c,d,e,tamper').split(','), keepMedia: a.includes('--keep-media') });
  console.log(JSON.stringify(Object.fromEntries(Object.entries(s.cases).filter(([k]) => !k.endsWith('_reach')).map(([k, c]) => [k, { status: c.status, hold: c.holdCode, cert: c.certificate?.ok ?? null, certHold: c.certificate?.code ?? null }]))));
}
