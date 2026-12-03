#!/usr/bin/env node
// M7 P9 LOCAL DRY RUN of the Motion narration repair (synthetic narration change; nothing published, uploaded or posted;
// no ElevenLabs, model, ASR service or network call).
//
//   node tools/drift/motion-narration-dryrun.mjs --name <published Motion video> --scene s05 --donor s06 \
//        --out out/drift-runs/motion-narration-dryrun-<id> [--tamper-frame s09] [--tamper-take s10]
//
// SYNTHETIC on purpose:
//   - the "approved rewrite" of --scene is the published line of --donor, with a synthetic same-intent proof object
//     (no review model ran); it exists only to exercise the repair path;
//   - FAKE VOICE: the "new take" is a byte copy of --donor's published take (a real take of a different length, so the
//     scene is retimed and every later scene shifts); ElevenLabs is never called and 0 characters are spent;
//   - FAKE ASR: the "transcript" is the known text of whichever take file plays in each slot (take bytes -> its line),
//     fed into the real renderer/motion_drift_qa.py transcript checks. It is not speech recognition.
// Everything else is real: exact control render, candidate render, decoded evidence, lossless frame capture, soundtrack
// reproduction/stems, candidate re-render, certificate. Negative runs (each must FAIL certification):
//   --tamper-frame: the candidate render also consumed an unapproved change to a LATER unchanged slide (restored right
//     after rendering, so every file check passes);
//   --tamper-take: the candidate render also consumed another take's bytes for a LATER unchanged line (restored after);
//   ASR: the passing candidate re-checked with a fake transcript that still hears the old line / hears nothing there.
// Writes only under --out. Reads out/_motion/<name> (never writes it).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MotionHold } from './motion-contracts.mjs';
import { resolvePublishedSnapshot } from './motion-inputs.mjs';
import { defaultDeps } from './motion-render-repairs.mjs';
import { renderMotionNarrationRepair, certifyMotionNarrationResult, narrationDefaultDeps } from './motion-narration.mjs';
import { drawSynthetic } from './motion-repair-dryrun.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const hashFile = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const PY = fs.existsSync(path.join(REPO, '.venv', 'bin', 'python')) ? path.join(REPO, '.venv', 'bin', 'python') : 'python3';
const tokens = (s) => String(s).toLowerCase().replaceAll("'", '').match(/[a-z0-9]+/g) ?? [];

/** FAKE VOICE: the donor's frozen published take, copied as the new take (deterministic, local, 0 characters). */
export function donorVoice(snap, donor) {
  const src = path.join(snap.snapshotRoot, snap.spec.scenes.find((s) => s.id === donor).audio);
  return async ({ request }) => {
    const takes = request.lines.map((l) => {
      const dest = path.join(request.dir, 'takes', `${l.id}-fake-voice-${hashFile(src).slice(0, 12)}.mp3`);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
      return { id: l.id, path: dest, sha256: hashFile(dest), cached: true, characters: 0, operationId: null };
    });
    return { ok: true, voice: request.voice, model: 'FAKE-LOCAL-VOICE (donor take copy)', takes, spent: 0, need: 0, creditsBefore: null };
  };
}

/** FAKE ASR: each slot "hears" the known line of the take bytes that play there; `override` replaces a slot's words. */
export function fakeTranscript(snap, { override = {} } = {}) {
  const textOf = new Map();
  for (const s of snap.spec.scenes) if (s.audio) textOf.set(hashFile(path.join(snap.snapshotRoot, s.audio)), String(s.audioText || '').trim());
  return async ({ request, candRoot, candSpec }) => {
    const segments = request.lines.map((l) => {
      const scene = candSpec.scenes.find((s) => s.id === l.id);
      const heard = override[l.id] ?? textOf.get(hashFile(path.join(candRoot, scene.audio))) ?? '';
      const ws = tokens(heard), span = Math.max(0.01, (l.end - l.start) / Math.max(1, ws.length));
      return { text: heard, words: ws.map((w, i) => ({ w, s: l.start + i * span, e: l.start + (i + 1) * span })) };
    });
    const code = `
import json, sys
from renderer import motion_drift_qa as q
req = json.load(sys.stdin); segs = req.pop('fakeSegments')
try:
    out = q.certify_motion_transcript(req, transcriber=lambda media, wd: segs)
except q.MotionHoldError as e:
    print(json.dumps({'ok': False, 'code': e.code, 'detail': e.detail})); sys.exit(2)
print(json.dumps({'ok': True, **out}))`;
    return new Promise((resolve) => {
      const p = spawn(PY, ['-c', code], { cwd: REPO, env: { PATH: process.env.PATH, HOME: process.env.HOME, PYTHONDONTWRITEBYTECODE: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '', err = '';
      p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
      p.on('close', () => { let r; try { r = JSON.parse(out.trim().split('\n').pop()); } catch { r = { ok: false, code: 'motion_asr_unavailable', detail: err.slice(-300) }; }
        if (!r.ok) resolve(Promise.reject(new MotionHold(r.code, r.detail))); else resolve(r); });
      p.stdin.end(JSON.stringify({ ...request, fakeSegments: segments }));
    });
  };
}

function syntheticNarration(snap, scene, donor) {
  const s = snap.spec.scenes.find((x) => x.id === scene), d = snap.spec.scenes.find((x) => x.id === donor);
  if (!s?.audio || !d?.audio || scene === donor) throw new Error('--scene and --donor must be two different spoken slides');
  const text = d.narration;
  return [{ sceneId: scene, old: s.narration, new: text,
    proof: { synthetic: 'motion-narration-dryrun: no review model ran', review: { narration: { status: 'rewrite', suggestedNarration: text } },
      verification: { narration: { text, preservesIntent: true } } } }];
}

async function certifyOutcome(name, out, deps) {
  try { const cert = await certifyMotionNarrationResult({ repo: REPO, name, out }, deps); return { ok: true, cert }; }
  catch (e) { if (!(e instanceof MotionHold)) throw e; return { ok: false, code: e.code, detail: e.detail }; }
}

export async function dryRun({ name, scene, donor, out, tamperFrame = null, tamperTake = null }) {
  const t0 = Date.now();
  fs.mkdirSync(out, { recursive: false });
  fs.writeFileSync(path.join(out, 'README.txt'), [
    'M7 P9 local dry run of the Motion NARRATION repair. SYNTHETIC narration change, FAKE voice (a copy of another published take of',
    'a different length), FAKE ASR (each slot "hears" the known line of the take bytes playing there). No ElevenLabs, model, ASR or',
    'network call; nothing published, uploaded or posted; out/_motion was only read. repair/ must certify; tamper-*/ must fail.', ''].join('\n'));
  const snap = await resolvePublishedSnapshot({ repo: REPO, name });
  const narration = syntheticNarration(snap, scene, donor);
  const base = { ...defaultDeps(REPO), ...narrationDefaultDeps(REPO), log: (m) => console.error(`[narration-dryrun] ${m}`), voice: donorVoice(snap, donor) };
  const transcriptFor = (opts, repairDir = null) => { const f = fakeTranscript(snap, opts); return async ({ request }) => {
    const candRoot = path.join(repairDir || path.dirname(path.dirname(request.out)), 'roots', 'candidate');
    const candSpec = JSON.parse(fs.readFileSync(path.join(candRoot, 'out', '_motion', name, 'spec.json'), 'utf8'));
    return f({ request, candRoot, candSpec });
  }; };
  const deps = { ...base, transcript: transcriptFor() };
  const summary = { schema: 1, kind: 'motion-narration-dryrun', name, scene, donor, synthetic: { narration: true, voice: 'donor take copy', asr: 'take-identity fake' },
    startedAt: new Date(t0).toISOString(), narration: narration.map(({ sceneId, old, new: nw }) => ({ sceneId, old, new: nw })) };
  const write = () => fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 1) + '\n');
  // ---- the approved repair ----
  const r = await renderMotionNarrationRepair({ repo: REPO, name, narration, out: path.join(out, 'repair') }, deps);
  summary.repair = { status: r.status, holdCode: r.holdCode ?? null, holdDetail: r.holdDetail ?? null, control: r.control, candidate: r.candidate, timing: r.timing, voice: r.voice,
    textReplacements: r.narration?.textReplacements ?? null };
  write();
  if (r.status === 'rendered') {
    const c = await certifyOutcome(name, path.join(out, 'repair'), deps);
    summary.certificate = c.ok ? { ok: true, verification: path.join(out, 'repair', 'verification.json'), frames: c.cert.scope.frames, protectedRuns: c.cert.scope.protected.length,
      protectedFrames: c.cert.video.protectedCompared, dirty: c.cert.scope.dirty, shiftFrames: c.cert.scope.policy.shiftFrames, retimeFrames: c.cert.scope.retime.frames,
      video: c.cert.video, control: c.cert.control, audio: { reproduction: c.cert.audio.reproduction, music: c.cert.audio.music, voiceSegments: c.cert.audio.voice.segments.length,
        unchangedTakes: c.cert.audio.unchangedTakes.length, changedTakes: c.cert.audio.changedTakes, neighbours: c.cert.audio.neighbourTakes }, transcript: c.cert.transcript } : c;
    write();
    if (c.ok) {
      // ASR negatives on the SAME certified candidate: old words still heard; nothing heard in the changed slot.
      const reqBase = { out: null, candidate: path.join(out, 'repair', 'candidate.mp4'), candidateSha256: r.candidate.sha256,
        lines: JSON.parse(fs.readFileSync(path.join(out, 'repair', 'certify', 'timeline-candidate.json'), 'utf8')).scenes.filter((s) => s.audio).map((s) => {
          const contentOffset = c.cert.scope.policy.contentOffset; const sp = JSON.parse(fs.readFileSync(path.join(out, 'repair', 'roots', 'candidate', 'out', '_motion', name, 'spec.json'), 'utf8'));
          return { id: s.id, text: String(sp.scenes.find((x) => x.id === s.id).narration).trim(), start: s.voiceAt + contentOffset, end: s.voiceAt + contentOffset + s.audioDur }; }),
        changed: narration.map((n) => ({ sceneId: n.sceneId, old: n.old, new: n.new })) };
      summary.asrNegatives = {};
      for (const [label, override] of [['old-words-heard', { [scene]: narration[0].old }], ['nothing-heard', { [scene]: '' }]]) {
        try { await transcriptFor({ override }, path.join(out, 'repair'))({ request: { ...reqBase, out: path.join(out, 'repair', `asr-negative-${label}`) } }); summary.asrNegatives[label] = { ok: true }; }
        catch (e) { if (!(e instanceof MotionHold)) throw e; summary.asrNegatives[label] = { ok: false, code: e.code, detail: e.detail }; }
      }
      write();
    }
  }
  // ---- tamper runs: each must fail certification ----
  const snapRow = (id) => snap.spec.scenes.find((s) => s.id === id);
  for (const [kind, target] of [['frame', tamperFrame], ['take', tamperTake]]) {
    if (!target) continue;
    const dir = path.join(out, `tamper-${kind}-${target}`);
    const tdeps = { ...deps, render: async (args) => {
      if (!args.root.endsWith(`${path.sep}roots${path.sep}candidate`)) return deps.render(args);
      const file = kind === 'frame' ? path.join(args.root, snapRow(target).image) : path.join(args.root, snapRow(target).audio);
      const keep = fs.readFileSync(file);
      if (kind === 'frame') drawSynthetic(file, file, { x: 700, y: 450, label: 'UNAPPROVED LEAK', color: [30, 120, 220] });
      else { const other = snap.spec.scenes.find((s) => s.audio && s.id !== target && s.id !== scene && s.audio !== snapRow(target).audio); fs.writeFileSync(file, fs.readFileSync(path.join(args.root, other.audio))); }
      try { return await deps.render(args); } finally {
        // Restore the slide/take (and its page), so the tampered bytes exist ONLY in the rendered video.
        fs.writeFileSync(file, keep); await deps.preview({ root: args.root, specPath: args.specPath });
      }
    } };
    const tr = await renderMotionNarrationRepair({ repo: REPO, name, narration, out: dir }, tdeps);
    summary[`tamper_${kind}`] = { target, status: tr.status, holdCode: tr.holdCode ?? null };
    if (tr.status === 'rendered') { const tc = await certifyOutcome(name, dir, deps); summary[`tamper_${kind}`].certificate = tc.ok ? { ok: true } : tc; }
    write();
  }
  summary.finishedAt = new Date().toISOString(); summary.wallSeconds = Math.round((Date.now() - t0) / 1000);
  summary.costs = { elevenLabsCharacters: 0, modelCalls: 0, networkCalls: 0, asrServiceCalls: 0 };
  write();
  return summary;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2), opt = (k) => (a.includes(k) ? a[a.indexOf(k) + 1] : null);
  const name = opt('--name'), scene = opt('--scene'), donor = opt('--donor'), outArg = opt('--out');
  if (!name || !scene || !donor || !outArg) { console.error('usage: motion-narration-dryrun.mjs --name <video> --scene sNN --donor sMM --out out/drift-runs/motion-narration-dryrun-<id> [--tamper-frame sNN] [--tamper-take sNN]'); process.exit(2); }
  const out = path.resolve(REPO, outArg);
  if (path.dirname(out) !== path.join(REPO, 'out', 'drift-runs') || !/^motion-narration-dryrun-[\w.-]+$/.test(path.basename(out))) { console.error('--out must be out/drift-runs/motion-narration-dryrun-<id>'); process.exit(2); }
  const s = await dryRun({ name, scene, donor, out, tamperFrame: opt('--tamper-frame'), tamperTake: opt('--tamper-take') });
  console.log(JSON.stringify({ repair: s.repair?.status, hold: s.repair?.holdCode, certificate: s.certificate?.ok ?? null, certHold: s.certificate?.code ?? null,
    asr: s.asrNegatives ?? null, tamperFrame: s.tamper_frame?.certificate ?? s.tamper_frame ?? null, tamperTake: s.tamper_take?.certificate ?? s.tamper_take ?? null, out }));
}
