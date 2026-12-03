// M7 P5/P6 synthetic world: a fake Motion renderer/page/trace/fit/decoder that are mutually consistent, so the real
// orchestration (motion-render-repairs.mjs) and certifier (motion-qa.mjs) can run end to end without Chromium, ffmpeg,
// Python, TTS, a model or a network. Every byte is generated here.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { makeMotionRepo, fakeDecode, NAME } from './motion-fixture.mjs';

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const md5 = (b) => crypto.createHash('md5').update(b).digest('hex');
export const FPS = 30, PRE = 30, POST = 30, GOP = 30;            // content offset 1.0 s (fake card 1.65 s - 0.65 s crossfade)

/** The fake player: scenes back to back (no overlap), one state per frame = the scene and the bytes of its image. */
export function fakeTimeline(spec) {
  let t = 0;
  const scenes = spec.scenes.map((s) => { const r = { id: s.id, type: s.type, start: t, end: t + s.dur, out: t + s.dur, voiceAt: s.audio ? t : null, audio: s.audio || null, audioDur: s.audioDur || 0,
    transition: s.transitionOverride || 'plain', transitionDur: 0 }; t += s.dur; return r; });
  return { total: t, fps: spec.fps || FPS, scenes };
}
function states(root, spec) {
  const tl = fakeTimeline(spec), frames = Math.ceil(tl.total * tl.fps), out = [], vis = [];
  for (let f = 0; f < frames; f++) {
    const t = f / tl.fps, k = tl.scenes.findLastIndex((s) => s.start <= t), s = spec.scenes[k];
    const img = s.type === 'step' ? sha(fs.readFileSync(path.join(root, s.image))) : 'title';
    out.push(sha(`${s.id}|${img}|${canon(s.target ?? null)}`)); vis.push([s.id]);
  }
  return { tl, frames, states: out, visible: vis };
}
const canon = (v) => JSON.stringify(v);
const page = (root, spec) => JSON.stringify({ scenes: spec.scenes.map((s) => [s.id, s.type === 'step' ? sha(fs.readFileSync(path.join(root, s.image))) : null, s.target ?? null]) });

/** Final video evidence (fake MP4 = JSON the fake decoder reads). */
export function fakeMp4(root, spec, { leakBodyFrames = [], pcm = 'pcm', keyShift = null } = {}) {
  const { states: st } = states(root, spec);
  const body = st.map((s, i) => (leakBodyFrames.includes(i) ? sha(`leak-${i}`) : sha(`px-${s}`)));
  const all = [...Array.from({ length: PRE }, (_, i) => sha(`pre-${i}`)), ...body, ...Array.from({ length: POST }, (_, i) => sha(`post-${i}`))];
  const v = { frames: all.map((h, i) => ({ sha256: h, pts: i * 512, duration: 512, key: i % GOP === 0 || i === keyShift })),
    packets: Array.from({ length: 5 }, (_, i) => ({ sha256: sha(`pkt-${i}`), size: 10, pts: -1024 + i * 1024, dts: -1024 + i * 1024, duration: 1024, sideData: [] })), pcm };
  return Buffer.from(JSON.stringify(v));
}

/** Rewrite the fixture's published MP4 (and its baseline/live records) to what the fake renderer makes. */
export function makeRepairRepo(opts = {}) {
  const fx = makeMotionRepo(opts);
  const snapRoot = fx.snap;
  const bytes = fakeMp4(snapRoot, fx.spec);
  fs.writeFileSync(fx.mp4Path, bytes);
  fs.writeFileSync(path.join(fx.projectDir, `${NAME}.motion.mp4`), bytes);
  const b = JSON.parse(fs.readFileSync(path.join(fx.projectDir, 'baseline.json'), 'utf8'));
  b.mp4 = { ...b.mp4, sha256: sha(bytes), md5: md5(bytes), bytes: bytes.length }; b.drive.md5 = md5(bytes);
  fs.writeFileSync(path.join(fx.projectDir, 'baseline.json'), JSON.stringify(b, null, 1));
  const l = JSON.parse(fs.readFileSync(path.join(fx.projectDir, 'drive-live.json'), 'utf8'));
  Object.assign(l, { originalSha256: sha(bytes), publishedSha256: sha(bytes), driveMd5: md5(bytes) });
  fs.writeFileSync(path.join(fx.projectDir, 'drive-live.json'), JSON.stringify(l, null, 1));
  return { ...fx, baseline: b };
}

export function fakeDeps({ leakBodyFrames = [], candidatePcm = 'pcm', controlLeak = [], keyShift = null } = {}) {
  const calls = { render: [], fit: 0, trace: 0, decode: 0 };
  const render = async ({ root, specPath, workers }) => {
    const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
    const isCandidate = root.endsWith(`${path.sep}candidate`);
    calls.render.push({ root, workers, candidate: isCandidate });
    const project = path.dirname(specPath);
    fs.writeFileSync(path.join(project, 'preview.html'), page(root, spec));
    const video = path.join(project, `${spec.name}.motion.mp4`);
    fs.writeFileSync(video, fakeMp4(root, spec, isCandidate ? { leakBodyFrames, pcm: candidatePcm, keyShift } : { leakBodyFrames: controlLeak }));
    return { code: 0, stdout: JSON.stringify({ video, revoiced: [], frames: 0, duration: 1, contentOffset: 1 }), stderr: '', wallMs: 1 };
  };
  const fit = async (req) => {
    calls.fit++;
    const rows = req.changes.map((c) => {
      const raw = fs.readFileSync(path.join(req.recordingDir, c.rawMedia));
      const out = path.join(req.outDir, 'assets', 'slides', `${c.sceneId}.png`);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      // the "M2 fit" of an original capture reproduces the published slide; anything else is a new fitted image
      fs.writeFileSync(out, raw.toString().startsWith('raw-') ? `png-${c.sceneId}` : `fitted:${raw}`);
      return { sceneId: c.sceneId, image: `assets/slides/${c.sceneId}.png`, fittedPath: out, fittedSha256: sha(fs.readFileSync(out)), target: c.bbox ? { x: c.bbox.x, y: c.bbox.y, width: c.bbox.w, height: c.bbox.h } : null,
        viewport: { width: 1600, height: 900 }, rawMedia: c.rawMedia, rawSha256: c.rawSha256, input: { bbox: c.bbox, viewport: c.viewport }, source: {} };
    });
    return { ok: true, rows };
  };
  const trace = async ({ previewPath, spec, root }) => {
    calls.trace++;
    const s = states(root, spec);
    return { schema: 1, kind: 'motion-player-trace', fps: s.tl.fps, frames: s.frames, timeline: s.tl, pageSha256: sha(fs.readFileSync(previewPath)), states: s.states, visible: s.visible };
  };
  const preview = async ({ root, specPath }) => {
    const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
    const p = path.join(path.dirname(specPath), 'preview.html');
    fs.writeFileSync(p, page(root, spec));
    return p;
  };
  const dec = fakeDecode();
  return { calls, render, fit, trace, preview, decode: async (mp4, dir) => { calls.decode++; return dec(mp4, dir); }, duration: async () => 1.65, environment: async () => ({ fake: true }), log: () => {} };
}

export function recapture(fx, dir, { sceneId = 's01', bytes = 'new-capture-s01', extra = {} } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, `${sceneId}-recapture.png`);
  fs.writeFileSync(p, bytes);
  return { sceneId, raw: { path: p, sha256: sha(Buffer.from(bytes)) }, phase: 'pre', target: null, bbox: null, viewport: null, ...extra };
}
