#!/usr/bin/env node
// M7 P6 LOCAL DRY RUN (synthetic recapture; nothing published, uploaded or posted; no TTS/model/network).
//
//   node tools/drift/motion-repair-dryrun.mjs --name <published Motion video> --scene s05 \
//        --out out/drift-runs/motion-repair-dryrun-<id> [--leak-scene s10]
//
// 1. Synthesizes a "recapture" for ONE captured scene: a copy of that scene's own published raw capture with a clearly
//    synthetic red box labelled "SYNTHETIC DRIFT TEST" drawn under its target. It is evidence for this dry run only.
// 2. renderMotionRepair: exact control (must equal the published MP4) -> M2 fit -> candidate render (4 workers).
// 3. certifyMotionResult: independent certificate (derived scope, every protected frame, full soundtrack).
// 4. Leak test (--leak-scene): a second repair whose candidate render ALSO consumed an unapproved change to another
//    scene's slide (restored right after the render, so every source/spec check still passes): the certifier must FAIL
//    it on the decoded protected-frame comparison.
// Writes only under --out. Reads out/_motion/<name> (never writes it).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MotionHold } from './motion-contracts.mjs';
import { resolvePublishedSnapshot } from './motion-inputs.mjs';
import { recordedGeometry } from './motion-patch.mjs';
import { renderMotionRepair, defaultDeps } from './motion-render-repairs.mjs';
import { certifyMotionResult } from './motion-qa.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const hashFile = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const PY = fs.existsSync(path.join(REPO, '.venv', 'bin', 'python')) ? path.join(REPO, '.venv', 'bin', 'python') : 'python3';

/** Draw the synthetic marker (PIL) at (x, y) image pixels of a copy. */
export function drawSynthetic(src, dest, { x, y, label = 'SYNTHETIC DRIFT TEST', color = [220, 30, 30] }) {
  execFileSync(PY, ['-c', `
import sys
from PIL import Image, ImageDraw
src, dest, x, y, label, r, g, b = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), sys.argv[5], *map(int, sys.argv[6:9])
im = Image.open(src).convert('RGB'); d = ImageDraw.Draw(im)
w, h = im.size; x = max(0, min(x, w - 270)); y = max(0, min(y, h - 40))
d.rectangle([x, y, x + 260, y + 34], fill=(r, g, b)); d.text((x + 8, y + 11), label, fill=(255, 255, 255))
im.save(dest)
`, src, dest, String(Math.round(x)), String(Math.round(y)), label, ...color.map(String)], { stdio: 'pipe' });
  return dest;
}

export function syntheticChange({ snap, sceneId, dir }) {
  const row = snap.scenes.find((r) => r.sceneId === sceneId);
  if (!row || row.source !== 'capture') throw new Error(`${sceneId} is not a captured scene`);
  const step = snap.script.steps[row.scriptIndex];
  const raw = path.join(snap.snapshotRoot, 'out', '_motion', snap.name, row.originalMedia);
  const geo = recordedGeometry(step);
  const png = execFileSync(PY, ['-c', 'import sys\nfrom PIL import Image\nprint(*Image.open(sys.argv[1]).size)', raw], { encoding: 'utf8' }).trim().split(' ').map(Number);
  const k = geo.viewport ? png[0] / geo.viewport.w : 1;
  const at = geo.bbox ? { x: geo.bbox.x * k, y: (geo.bbox.y + geo.bbox.h) * k + 8 } : { x: png[0] * 0.3, y: png[1] * 0.4 };
  fs.mkdirSync(dir, { recursive: true });
  const dest = drawSynthetic(raw, path.join(dir, `synthetic-recapture-${sceneId}.png`), at);
  return { sceneId, raw: { path: dest, sha256: hashFile(dest) }, phase: 'pre', target: step.target ? { name: step.target.name ?? null, role: step.target.role ?? null } : null,
    bbox: geo.bbox, viewport: geo.viewport };
}

async function certify(name, out, deps) {
  try { return { ok: true, cert: await certifyMotionResult({ repo: REPO, name, out }, deps) }; }
  catch (e) { if (!(e instanceof MotionHold)) throw e; return { ok: false, code: e.code, detail: e.detail, mismatchRuns: e.mismatchRuns ?? null }; }
}

export async function dryRun({ name, scene, out, leakScene = null }) {
  const t0 = Date.now();
  fs.mkdirSync(out, { recursive: false });
  fs.writeFileSync(path.join(out, 'README.txt'), [
    'M7 P6 local dry run. SYNTHETIC: the "recapture" is a copy of the published capture with a red "SYNTHETIC DRIFT TEST" box.',
    'Nothing here was published, uploaded or posted. No TTS, model or network call was made. out/_motion was only read.',
    'repair/: control + candidate + certificate for the approved scene. leak/: same, but the candidate render also consumed an',
    'unapproved change to another slide (restored after rendering); its certificate must fail.', ''].join('\n'));
  const snap = await resolvePublishedSnapshot({ repo: REPO, name });
  const change = syntheticChange({ snap, sceneId: scene, dir: path.join(out, 'recaptures') });
  const deps = { ...defaultDeps(REPO), log: (m) => console.error(`[dryrun] ${m}`) };
  const summary = { schema: 1, kind: 'motion-repair-dryrun', name, scene, synthetic: true, startedAt: new Date(t0).toISOString(), change: { sceneId: change.sceneId, rawSha256: change.raw.sha256 } };
  const write = () => fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 1) + '\n');
  // ---- the approved repair ----
  const repair = await renderMotionRepair({ repo: REPO, name, changes: [change], out: path.join(out, 'repair') }, deps);
  summary.repair = { status: repair.status, holdCode: repair.holdCode ?? null, holdDetail: repair.holdDetail ?? null, control: repair.control, candidate: repair.candidate };
  write();
  if (repair.status === 'rendered') {
    const c = await certify(name, path.join(out, 'repair'), deps);
    summary.certificate = c.ok ? { ok: true, verification: path.join(out, 'repair', 'verification.json'), frames: c.cert.scope.frames, dirty: c.cert.scope.dirty, protectedRuns: c.cert.scope.protected,
      dirtyFrameCount: c.cert.video.dirtyFrameCount, protectedCompared: c.cert.video.protectedCompared, protectedMismatches: c.cert.video.protectedMismatches, differingFrames: c.cert.video.differingFrames,
      visualDirty: c.cert.scope.body.visualDirty, attribution: c.cert.scope.body.attribution, control: c.cert.control, audio: c.cert.audio } : c;
    write();
  }
  // ---- the leak test ----
  if (leakScene) {
    const leakRow = snap.scenes.find((r) => r.sceneId === leakScene);
    const leakDeps = { ...deps, render: async (args) => {
      if (!args.root.endsWith(`${path.sep}roots${path.sep}candidate`)) return deps.render(args);
      const img = path.join(args.root, leakRow.fittedImage), keep = fs.readFileSync(img);
      drawSynthetic(img, img, { x: 700, y: 450, label: 'UNAPPROVED LEAK', color: [30, 120, 220] });
      try { return await deps.render(args); } finally {
        // Restore the slide and its page, so the leaked pixels exist ONLY in the encoded frames: every source/spec/page
        // check passes and the decoded protected-frame comparison is what must catch it.
        fs.writeFileSync(img, keep); await deps.preview({ root: args.root, specPath: args.specPath });
      }
    } };
    const leak = await renderMotionRepair({ repo: REPO, name, changes: [change], out: path.join(out, 'leak') }, leakDeps);
    summary.leak = { scene: leakScene, status: leak.status, holdCode: leak.holdCode ?? null };
    if (leak.status === 'rendered') summary.leak.certificate = await certify(name, path.join(out, 'leak'), deps);
    write();
  }
  summary.finishedAt = new Date().toISOString(); summary.wallSeconds = Math.round((Date.now() - t0) / 1000);
  summary.costs = { elevenLabsCharacters: 0, modelCalls: 0, networkCalls: 0 };
  write();
  return summary;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2), opt = (k) => (a.includes(k) ? a[a.indexOf(k) + 1] : null);
  const name = opt('--name'), scene = opt('--scene'), outArg = opt('--out');
  if (!name || !scene || !outArg) { console.error('usage: motion-repair-dryrun.mjs --name <video> --scene sNN --out out/drift-runs/motion-repair-dryrun-<id> [--leak-scene sNN]'); process.exit(2); }
  const out = path.resolve(REPO, outArg);
  if (path.dirname(out) !== path.join(REPO, 'out', 'drift-runs') || !/^motion-repair-dryrun-[\w.-]+$/.test(path.basename(out))) { console.error('--out must be out/drift-runs/motion-repair-dryrun-<id>'); process.exit(2); }
  const s = await dryRun({ name, scene, out, leakScene: opt('--leak-scene') });
  console.log(JSON.stringify({ repair: s.repair?.status, control: s.repair?.control?.decodedEqual, certificate: s.certificate?.ok ?? null, dirty: s.certificate?.dirty ?? null,
    leak: s.leak ? { status: s.leak.status, certificateOk: s.leak.certificate?.ok ?? null, code: s.leak.certificate?.code ?? s.leak.holdCode } : null, out }));
}
