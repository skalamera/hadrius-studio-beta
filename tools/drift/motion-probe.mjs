#!/usr/bin/env node
// M7 P1: the three-render repeatability probe for one published Motion video (exact policy).
//
//   node tools/drift/motion-probe.mjs --project out/_motion/<name> --baseline out/_motion/<name>/baseline.json \
//        --out out/drift-runs/motion-probe-<id> [--workers 4] [--keep-roots]
//
// Renders the PUBLISHED inputs (M6's frozen publish/<publishId>/inputs snapshot, including the renderer files that
// made the published MP4) three times, each in its own complete repo-shaped copy, with a scrubbed environment
// (PATH/HOME/LANG only: no ElevenLabs or other secrets), `--max-characters 0` as a second guard, and a fixed worker
// count. Narration must already match every take (no revoicing is possible or attempted). Each output and the published
// MP4 are decoded independently (renderer/motion_evidence.py: per-frame yuv420p sha256 + native PTS, audio packet
// payload/timing/priming, decoded PCM) and compared pairwise and against the published file.
//
// Outcome (plan P1.5, owner decision 2026-12-03 = EXACT policy, no similarity floor):
//   ready / policy 'exact'          all three renders and the published MP4 are decoded-identical
//   hold motion_control_not_baseline renders agree with each other but not with the published MP4 (renderer/setup drift)
//   hold motion_probe_not_repeatable renders disagree (per-frame PSNR/SSIM of the differences are recorded; no floor)
//   hold motion_probe_* / motion_render_source_changed  render/evidence failure or a touched source
// Costs: 0 (no TTS, model or network). Writes only under --out; out/_motion project folders are read, never written.
// Import-safe: nothing runs unless this file is the entry point. Not wired into the weekly automation (P7).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MotionHold, hold, canon, sha256 } from './motion-contracts.mjs';
import { resolvePublishedSnapshot, walkFiles } from './motion-inputs.mjs';
import { rendererIdentity, assetHashes } from '../motion-publish.mjs';
import { narrationEdits } from '../motion-spec.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const PROBE_RENDERS = 3;
export const OWNER_POLICY_DECISION = Object.freeze({
  policy: 'exact', decidedBy: 'owner', decidedAt: '2026-12-03',
  rule: 'An unchanged control render must reproduce the published M6 MP4\'s decoded frames, native timestamps, audio packets and PCM exactly; any difference is a renderer/setup hold. No similarity floor.',
  basis: 'manual three-render probe of Adding-Tests-to-the-Compliance-Calendar (~/.hermes/cache/scratch/m7-probe/REPORT.md): byte-identical renders and published MP4 ef194f8c…',
});
const check = (ok, code, detail) => { if (!ok) hold(code, detail); };
const hashBytes = (b) => crypto.createHash('sha256').update(b).digest('hex');

// ------------------------------------------------------------------------------------------- source snapshot
/** size+mtime of every entry under dir (links recorded, not followed): proof the probe touched nothing. */
export function statTree(dir) {
  const out = {};
  const visit = (abs, rel) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const r = rel ? `${rel}/${e.name}` : e.name, p = path.join(abs, e.name), st = fs.lstatSync(p);
      out[r] = [st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : 'file', st.isDirectory() ? 0 : st.size, st.mtimeMs, st.mode];
      if (e.isDirectory() && !e.isSymbolicLink()) visit(p, r);
    }
  };
  visit(dir, '');
  return out;
}
export function diffTrees(before, after) {
  const changed = [];
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) if (canon(before[k]) !== canon(after[k])) changed.push(k);
  return changed.sort();
}

// ------------------------------------------------------------------------------------------- render roots
/** A complete, independent, repo-shaped copy of the published inputs plus the environment the renderer reads. */
export function buildRenderRoot(snap, dest, { repo = snap.repo } = {}) {
  check(!fs.existsSync(dest), 'motion_output_exists', dest);
  for (const rel of snap.snapshotFiles) {
    const to = path.join(dest, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(snap.snapshotRoot, rel), to, fs.constants.COPYFILE_EXCL);
  }
  for (const f of snap.fonts) {
    const to = path.join(dest, f.path);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(repo, f.path), to, fs.constants.COPYFILE_EXCL);
  }
  if (fs.existsSync(path.join(repo, 'package.json'))) fs.copyFileSync(path.join(repo, 'package.json'), path.join(dest, 'package.json'));
  if (fs.existsSync(path.join(repo, 'node_modules'))) fs.symlinkSync(path.join(repo, 'node_modules'), path.join(dest, 'node_modules'));   // playwright (environment, pinned in the profile)
  return verifyRenderRoot(snap, dest);
}
/** Rehash a render root: published spec bytes, renderer identity and every pinned asset. */
export function verifyRenderRoot(snap, root) {
  const project = path.join(root, 'out', '_motion', snap.name);
  const specPath = path.join(project, 'spec.json');
  check(hashBytes(fs.readFileSync(specPath)) === snap.baseline.spec.sha256, 'motion_render_source_changed', 'render root spec.json');
  check(rendererIdentity(root) === snap.baseline.renderer.sha256, 'motion_render_source_changed', 'render root renderer files');
  const script = JSON.parse(fs.readFileSync(path.join(project, 'script.json'), 'utf8'));
  const got = assetHashes(root, snap.spec, script, project);
  check(canon(got.map((a) => [a.path, a.sha256, a.bytes])) === canon(snap.assets.map((a) => [a.path, a.sha256, a.bytes])), 'motion_render_source_changed', 'render root assets');
  for (const f of snap.fonts) check(hashBytes(fs.readFileSync(path.join(root, f.path))) === f.sha256, 'motion_render_source_changed', f.path);
  return { root, specPath, project, output: path.join(project, `${snap.name}.motion.mp4`) };
}

// ------------------------------------------------------------------------------------------- default (real) deps
function spawnBounded(cmd, argv, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn(cmd, argv, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', killed = false;
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr = (stderr + d).slice(-200_000); });
    const timer = setTimeout(() => { killed = true; p.kill('SIGTERM'); setTimeout(() => p.kill('SIGKILL'), 10_000).unref(); }, timeoutMs);
    p.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, signal: null, stdout, stderr: `${stderr}\n${e.message}`, wallMs: Date.now() - t0, timedOut: false }); });
    p.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr, wallMs: Date.now() - t0, timedOut: killed }); });
  });
}
/** The bridge's spawnRender invocation, minus every secret: PATH/HOME/LANG only. */
export async function defaultRender({ root, specPath, workers, timeoutMs = 20 * 60_000 }) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'en_US.UTF-8' };
  const argv = [path.join(root, 'tools', 'motion-render.mjs'), specPath, '--max-characters', '0', '--workers', String(workers)];
  return { argv: ['node', ...argv.map((a) => a.replace(root, '<root>'))], ...(await spawnBounded(process.execPath, argv, { cwd: root, env, timeoutMs })) };
}
export async function defaultDecode(mp4, outDir, { repo = REPO, timeoutMs = 20 * 60_000 } = {}) {
  const py = fs.existsSync(path.join(repo, '.venv', 'bin', 'python')) ? path.join(repo, '.venv', 'bin', 'python') : 'python3';
  const r = await spawnBounded(py, ['-m', 'renderer.motion_evidence', mp4, '--out', outDir], { cwd: repo, env: { PATH: process.env.PATH, HOME: process.env.HOME, PYTHONDONTWRITEBYTECODE: '1' }, timeoutMs });
  if (r.code !== 0) hold('motion_probe_evidence_invalid', `decoder exited ${r.code}: ${(r.stdout + r.stderr).trim().split('\n').pop()}`);
  return outDir;
}
/** Per-frame PSNR/SSIM of two MP4s (only run when frames differ; describes, never approves, a difference). */
export async function defaultMeasure(a, b, outDir, { timeoutMs = 20 * 60_000 } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const stats = {};
  for (const f of ['psnr', 'ssim']) {
    const log = path.join(outDir, `${f}.log`);
    const r = await spawnBounded('ffmpeg', ['-v', 'error', '-nostdin', '-i', a, '-i', b, '-lavfi', `[0:v][1:v]${f}=stats_file=${log}`, '-f', 'null', '-'], { cwd: outDir, env: process.env, timeoutMs });
    if (r.code !== 0) return { error: `${f} measurement failed` };
    stats[f] = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => {
      const n = Number(/n:(\d+)/.exec(line)?.[1]);
      const v = f === 'psnr' ? /psnr_avg:(\S+)/.exec(line)?.[1] : /All:(\S+)/.exec(line)?.[1];
      return [n - 1, v === 'inf' ? Infinity : Number(v)];
    });
  }
  return stats;
}
function cmdLine(cmd, args) { try { return execFileSync(cmd, args, { encoding: 'utf8' }).split('\n')[0].trim(); } catch { return null; } }
export async function defaultEnvironment({ repo = REPO } = {}) {
  let chromium = null;
  try { const pw = await import('playwright'); chromium = path.relative(os.homedir(), pw.chromium.executablePath()); } catch { chromium = null; }
  let playwright = null;
  try { playwright = JSON.parse(fs.readFileSync(path.join(repo, 'node_modules', 'playwright', 'package.json'), 'utf8')).version; } catch { playwright = null; }
  return { node: process.version, platform: process.platform, arch: process.arch, osRelease: os.release(), cpu: os.cpus()[0]?.model || null,
    ffmpeg: cmdLine('ffmpeg', ['-version']), ffprobe: cmdLine('ffprobe', ['-version']), playwright, chromium };
}

// ------------------------------------------------------------------------------------------- evidence
/** Load one evidence directory and verify it is complete and self-consistent (truncated/edited files hold). */
export function loadEvidence(dir) {
  let summary;
  try { summary = JSON.parse(fs.readFileSync(path.join(dir, 'evidence.json'), 'utf8')); } catch { hold('motion_probe_evidence_invalid', `${dir}/evidence.json is unreadable`); }
  check(summary?.schema === 1 && summary.kind === 'motion-decoded-evidence', 'motion_probe_evidence_invalid', `${dir} is not decoded evidence`);
  check(summary.complete === true && Array.isArray(summary.issues) && summary.issues.length === 0, 'motion_probe_evidence_invalid', `${dir}: ${(summary.issues || []).join('; ') || 'incomplete'}`);
  const read = (f) => {
    const bytes = fs.readFileSync(path.join(dir, f));
    check(summary.files?.[f] === hashBytes(bytes), 'motion_probe_evidence_invalid', `${dir}/${f} does not match its evidence hash`);
    return bytes.toString('utf8');
  };
  const frames = read('video-frames.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const packets = read('audio-packets.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  read('audio-packets.framemd5');
  check(frames.length === summary.video.frames && frames.length > 0, 'motion_probe_evidence_invalid', `${dir}: frame list truncated`);
  check(packets.length === summary.audio.packets && packets.length > 0, 'motion_probe_evidence_invalid', `${dir}: packet list truncated`);
  check(sha256(JSON.stringify(frames.map((f) => f.sha256))) === summary.video.framesSha256, 'motion_probe_evidence_invalid', `${dir}: frame hashes do not match the summary`);
  frames.forEach((f, i) => check(f.index === i && /^[a-f0-9]{64}$/.test(f.sha256 || '') && Number.isSafeInteger(f.pts), 'motion_probe_evidence_invalid', `${dir}: frame ${i}`));
  packets.forEach((p, i) => check(p.index === i && /^[a-f0-9]{64}$/.test(p.sha256 || '') && Number.isSafeInteger(p.pts) && Number.isSafeInteger(p.dts) && Number.isSafeInteger(p.duration),
    'motion_probe_evidence_invalid', `${dir}: audio packet ${i}`));
  check(summary.audio?.pcm && /^[a-f0-9]{64}$/.test(summary.audio.pcm.sha256 || '') && summary.audio.pcm.bytes > 0, 'motion_probe_evidence_invalid', `${dir}: PCM hash`);
  return { dir, summary, frames, packets };
}

/** Exact comparison of two decoded evidences. Metadata-only differences are reported, never folded into pixels. */
export function compareEvidence(a, b, { maxListed = 50 } = {}) {
  const n = Math.min(a.frames.length, b.frames.length);
  const pixel = [], timing = [];
  for (let i = 0; i < n; i++) {
    if (a.frames[i].sha256 !== b.frames[i].sha256) pixel.push(i);
    if (a.frames[i].pts !== b.frames[i].pts || a.frames[i].duration !== b.frames[i].duration) timing.push(i);
  }
  const pa = (x) => canon(x.packets.map((p) => [p.sha256, p.size])), pt = (x) => canon(x.packets.map((p) => [p.pts, p.dts, p.duration]));
  const pr = (x) => canon([x.packets.filter((p) => p.sideData?.length).map((p) => [p.index, p.sideData]), x.summary.metadata.audio.initial_padding]);
  const video = { framesA: a.frames.length, framesB: b.frames.length, frameCountEqual: a.frames.length === b.frames.length,
    identicalFrames: n - pixel.length, differingFrames: pixel.length + Math.abs(a.frames.length - b.frames.length), differing: pixel.slice(0, maxListed),
    timeBaseEqual: a.summary.video.timeBase === b.summary.video.timeBase, ptsEqual: timing.length === 0 && a.frames.length === b.frames.length, timingDiffers: timing.slice(0, maxListed) };
  const audio = { packetsA: a.packets.length, packetsB: b.packets.length, packetPayloadEqual: pa(a) === pa(b), packetTimingEqual: pt(a) === pt(b),
    primingEqual: pr(a) === pr(b), framemd5Equal: a.summary.audio.framemd5Sha256 === b.summary.audio.framemd5Sha256,
    pcmEqual: a.summary.audio.pcm.sha256 === b.summary.audio.pcm.sha256 && a.summary.audio.pcm.bytes === b.summary.audio.pcm.bytes };
  audio.complete = audio.packetsA === audio.packetsB && audio.packetsA > 0;
  const decodedEqual = video.frameCountEqual && video.differingFrames === 0 && video.ptsEqual && video.timeBaseEqual
    && audio.complete && audio.packetPayloadEqual && audio.packetTimingEqual && audio.primingEqual && audio.pcmEqual;
  return { decodedEqual, fileEqual: a.summary.file.sha256 === b.summary.file.sha256, metadataEqual: a.summary.metadataSha256 === b.summary.metadataSha256, video, audio };
}

function summarizeMetrics(stats, frames) {
  const pick = (list) => { const v = list.filter(([i]) => frames.has(i)).map(([, x]) => x).sort((x, y) => x - y); if (!v.length) return null;
    const q = (p) => v[Math.min(v.length - 1, Math.floor(p * (v.length - 1)))]; return { n: v.length, min: v[0], p01: q(0.01), p05: q(0.05), median: q(0.5) }; };
  return stats?.error ? stats : { psnr: pick(stats.psnr || []), ssim: pick(stats.ssim || []) };
}

// ------------------------------------------------------------------------------------------- orchestration
/**
 * Run the probe. deps: {render, decode, measure, environment, log}; all default to the real local tools. Tests inject
 * fakes. Never calls a voice/TTS/model/network function: none is accepted.
 */
export async function runMotionProbe({ repo = REPO, name, out, workers = 4, keepRoots = false }, deps = {}) {
  const render = deps.render || defaultRender, decode = deps.decode || ((mp4, dir) => defaultDecode(mp4, dir, { repo }));
  const measure = deps.measure || defaultMeasure, environment = deps.environment || (() => defaultEnvironment({ repo }));
  const log = deps.log || (() => {});
  check(Number.isSafeInteger(workers) && workers >= 1 && workers <= 32, 'motion_invalid_field', 'workers');
  check(typeof out === 'string' && path.isAbsolute(out), 'motion_unsafe_path', 'out must be absolute');
  check(!fs.existsSync(out), 'motion_output_exists', out);
  const startedAt = new Date().toISOString();
  fs.mkdirSync(out, { recursive: true });
  const result = { schema: 1, kind: 'motion-repeatability-probe', name, startedAt, workers, renders: [], comparisons: {}, costs: { elevenLabsCharacters: 0, modelCalls: 0, networkCalls: 0 } };
  const write = (f, v) => fs.writeFileSync(path.join(out, f), JSON.stringify(v, null, 1) + '\n');
  let snap = null, before = null;
  try {
    snap = await resolvePublishedSnapshot({ repo, name });
    result.baseline = { sha256: snap.baselineSha256, publishId: snap.baseline.publishId, mp4: snap.baseline.mp4.sha256, spec: snap.baseline.spec.sha256,
      renderer: snap.renderer, localEdited: snap.localEdited, drawn: snap.drawn, scenes: snap.scenes.length };
    // No text/take drift: a render must never need a voice. --max-characters 0 is a second guard, not the permission.
    const edits = narrationEdits(structuredClone(snap.spec));
    check(edits.revoice.length === 0 && edits.drop.length === 0, 'motion_probe_revoice_required', [...edits.revoice.map((l) => l.id), ...edits.drop].join(','));
    before = statTree(snap.projectDir);
    const repoRendererBefore = snap.renderer.current;
    fs.writeFileSync(path.join(out, 'published-spec.json'), snap.specBytes);
    for (let k = 1; k <= PROBE_RENDERS; k++) {
      const id = `r${k}`;
      const r = buildRenderRoot(snap, path.join(out, 'roots', id), { repo });
      log(`${name}: render ${k}/${PROBE_RENDERS} (${workers} workers)`);
      const run = await render({ root: r.root, specPath: r.specPath, workers });
      fs.mkdirSync(path.join(out, 'renders'), { recursive: true });
      fs.writeFileSync(path.join(out, 'renders', `${id}.stderr.log`), run.stderr || '');
      fs.writeFileSync(path.join(out, 'renders', `${id}.stdout.txt`), run.stdout || '');
      const row = { id, wallMs: run.wallMs, code: run.code, signal: run.signal || null, timedOut: !!run.timedOut, argv: run.argv || null };
      result.renders.push(row);
      if (run.code !== 0 || run.timedOut) hold('motion_probe_render_failed', `${id} exited ${run.code}${run.timedOut ? ' (timed out)' : ''}: ${String(run.stderr || '').trim().split('\n').pop()}`);
      let line;
      try { line = JSON.parse(String(run.stdout).trim().split('\n').pop()); } catch { hold('motion_probe_render_failed', `${id} printed no result line`); }
      row.result = { duration: line.duration, frames: line.frames, frameSeconds: line.frameSeconds, renderSeconds: line.renderSeconds, warnings: line.warnings, revoiced: line.revoiced, contentOffset: line.contentOffset };
      check(Array.isArray(line.revoiced) && line.revoiced.length === 0, 'motion_probe_revoice_required', `${id} revoiced ${JSON.stringify(line.revoiced)}`);
      check(path.resolve(line.video || '') === r.output && fs.existsSync(r.output), 'motion_probe_render_failed', `${id} did not write its own output`);
      verifyRenderRoot(snap, r.root);                                            // inputs unchanged by the render
      const mp4 = path.join(out, 'renders', `${id}.mp4`);
      fs.renameSync(r.output, mp4);
      row.sha256 = hashBytes(fs.readFileSync(mp4)); row.bytes = fs.statSync(mp4).size;
      if (!keepRoots) fs.rmSync(r.root, { recursive: true, force: true });
    }
    fs.rmSync(path.join(out, 'roots'), { recursive: true, force: true });
    // Decode everything independently.
    const evidence = {};
    for (const id of ['published', ...result.renders.map((r) => r.id)]) {
      const mp4 = id === 'published' ? snap.mp4Path : path.join(out, 'renders', `${id}.mp4`);
      log(`${name}: decoding ${id}`);
      await decode(mp4, path.join(out, 'evidence', id));
      evidence[id] = loadEvidence(path.join(out, 'evidence', id));
    }
    check(evidence.published.summary.file.sha256 === snap.baseline.mp4.sha256, 'motion_probe_evidence_invalid', 'decoded published file is not the baseline MP4');
    const ids = result.renders.map((r) => r.id);
    const pairs = [];
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) pairs.push([ids[i], ids[j]]);
    for (const id of ids) pairs.push([id, 'published']);
    for (const [a, b] of pairs) {
      const c = compareEvidence(evidence[a], evidence[b]);
      if (c.video.differingFrames > 0) {
        const file = (id) => (id === 'published' ? snap.mp4Path : path.join(out, 'renders', `${id}.mp4`));
        const m = await measure(file(a), file(b), path.join(out, 'metrics', `${a}-${b}`));
        const all = new Set(); for (let i = 0; i < Math.min(evidence[a].frames.length, evidence[b].frames.length); i++) if (evidence[a].frames[i].sha256 !== evidence[b].frames[i].sha256) all.add(i);
        c.video.metrics = summarizeMetrics(m, all);
      }
      result.comparisons[`${a}~${b}`] = c;
    }
    const after = statTree(snap.projectDir);
    const touched = diffTrees(before, after);
    result.sourceUnchanged = touched.length === 0 && rendererIdentity(repo) === repoRendererBefore;
    check(result.sourceUnchanged, 'motion_render_source_changed', touched.slice(0, 5).join(', ') || 'repo renderer changed');
    const renderPairs = Object.entries(result.comparisons).filter(([k]) => !k.endsWith('~published'));
    const basePairs = Object.entries(result.comparisons).filter(([k]) => k.endsWith('~published'));
    const repeatable = renderPairs.every(([, c]) => c.decodedEqual), reproduces = basePairs.every(([, c]) => c.decodedEqual);
    result.repeatable = repeatable; result.reproducesPublished = reproduces;
    result.wholeFileIdentical = Object.values(result.comparisons).every((c) => c.fileEqual);
    if (!repeatable) hold('motion_probe_not_repeatable', renderPairs.filter(([, c]) => !c.decodedEqual).map(([k]) => k).join(', '));
    if (!reproduces) hold('motion_control_not_baseline', basePairs.filter(([, c]) => !c.decodedEqual).map(([k]) => k).join(', '));
    result.status = 'ready'; result.policy = 'exact'; result.holdCode = null;
  } catch (e) {
    if (!(e instanceof MotionHold)) throw e;
    result.status = 'held'; result.policy = null; result.holdCode = e.code; result.holdDetail = e.detail;
    if (snap && before && result.sourceUnchanged === undefined) {
      const touched = diffTrees(before, statTree(snap.projectDir));
      result.sourceUnchanged = touched.length === 0;
      if (touched.length) result.sourceTouched = touched.slice(0, 20);
    }
    if (!keepRoots) fs.rmSync(path.join(out, 'roots'), { recursive: true, force: true });
  }
  result.finishedAt = new Date().toISOString();
  // Profile: the environment this result is pinned to (no paths, no times). A change invalidates the result.
  const env = await environment();
  const profile = snap ? { schema: 1, kind: 'motion-render-profile', renderer: { publishedIdentity: snap.baseline.renderer.sha256, snapshotIdentity: snap.renderer.snapshot,
    repoIdentity: snap.renderer.current, files: snap.baseline.renderer.files, encoderArgs: 'pinned by tools/motion-render.mjs bytes in the renderer identity' },
  page: { viewport: [snap.spec.width || 1920, snap.spec.height || 1080], deviceScaleFactor: 1, fps: snap.spec.fps || 30 }, workers,
  fonts: snap.fonts.map((f) => [f.path, f.sha256]), music: snap.assets.filter((a) => a.role === 'music').map((a) => [a.path, a.sha256]),
  cards: snap.assets.filter((a) => a.role === 'card').map((a) => [a.path, a.sha256]), takes: snap.assets.filter((a) => a.role === 'take').length,
  environment: env } : { schema: 1, kind: 'motion-render-profile', environment: env };
  const profileBytes = JSON.stringify(profile, null, 1) + '\n';
  fs.writeFileSync(path.join(out, 'profile.json'), profileBytes);
  result.profileSha256 = hashBytes(profileBytes);
  write('probe.json', result);
  const evidenceSha256 = hashBytes(fs.readFileSync(path.join(out, 'probe.json')));
  // P1.5: the policy this evidence supports, bound to the owner's decision. Profile bytes still need owner+QA approval
  // (plan P1.7 profile-approval.json); this file is not that approval.
  write('policy.json', { schema: 1, kind: 'motion-probe-policy', name, status: result.status, holdCode: result.holdCode, selectedPolicy: result.policy,
    ownerDecision: OWNER_POLICY_DECISION, consistentWithOwnerDecision: result.policy === OWNER_POLICY_DECISION.policy,
    profileSha256: result.profileSha256, evidenceSha256, profileApproval: null });
  return { ...result, out, evidenceSha256 };
}

// ------------------------------------------------------------------------------------------- CLI
function parseArgs(argv) {
  const a = { workers: 4, keepRoots: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--project') a.project = argv[++i];
    else if (k === '--baseline') a.baseline = argv[++i];
    else if (k === '--out') a.out = argv[++i];
    else if (k === '--workers') a.workers = Number(argv[++i]);
    else if (k === '--keep-roots') a.keepRoots = true;
    else throw new Error(`unknown argument ${k}`);
  }
  if (!a.project || !a.baseline || !a.out) throw new Error('usage: motion-probe.mjs --project out/_motion/<name> --baseline out/_motion/<name>/baseline.json --out out/drift-runs/motion-probe-<id> [--workers 4] [--keep-roots]');
  const project = path.resolve(REPO, a.project), name = path.basename(project);
  if (project !== path.join(REPO, 'out', '_motion', name)) throw new Error('--project must be out/_motion/<name>');
  if (path.resolve(REPO, a.baseline) !== path.join(project, 'baseline.json')) throw new Error('--baseline must be the project\'s baseline.json');
  const out = path.resolve(REPO, a.out);
  if (path.dirname(out) !== path.join(REPO, 'out', 'drift-runs') || !/^motion-probe-[\w.-]+$/.test(path.basename(out))) throw new Error('--out must be out/drift-runs/motion-probe-<id>');
  return { name, out, workers: a.workers, keepRoots: a.keepRoots };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  const r = await runMotionProbe({ repo: REPO, ...args }, { log: (m) => console.error(`[motion-probe] ${m}`) });
  console.log(JSON.stringify({ name: r.name, status: r.status, policy: r.policy, holdCode: r.holdCode, holdDetail: r.holdDetail || null, repeatable: r.repeatable ?? null,
    reproducesPublished: r.reproducesPublished ?? null, wholeFileIdentical: r.wholeFileIdentical ?? null, sourceUnchanged: r.sourceUnchanged ?? null,
    renders: r.renders.map((x) => ({ id: x.id, wallSeconds: Math.round(x.wallMs / 1000), sha256: x.sha256 })), profileSha256: r.profileSha256, out: r.out }));
  process.exit(r.status === 'ready' ? 0 : 3);
}
