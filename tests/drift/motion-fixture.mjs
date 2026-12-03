// M7 synthetic fixtures: a repo-shaped tree holding one "published" Motion project and its M6 publish snapshot.
// Every byte is generated here (fake PNG/MP3/MP4 contents); no real capture, render, provider or network is involved.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { MOTION_RENDER_IDENTITY_FILES, rendererIdentity, assetHashes } from '../../tools/motion-publish.mjs';
import { sharedFingerprint } from '../../tools/motion-script.mjs';

export const PUBLISH_ID = '11111111-2222-4333-8444-555555555555';
export const NAME = 'Demo';
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const md5 = (b) => crypto.createHash('md5').update(b).digest('hex');
const put = (file, bytes) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes); };
const json = (v) => JSON.stringify(v, null, 1);

/** The fake "MP4" is the evidence the fake decoder will report: frames, audio packets and PCM bytes. */
export function fakeVideo({ frames = 6, change = {} } = {}) {
  const v = {
    frames: Array.from({ length: frames }, (_, i) => ({ sha256: sha(`frame-${i}`), pts: i * 512, duration: 512 })),
    packets: Array.from({ length: 5 }, (_, i) => ({ sha256: sha(`pkt-${i}`), size: 10, pts: -1024 + i * 1024, dts: -1024 + i * 1024, duration: 1024,
      sideData: i === 0 ? [{ side_data_type: 'Skip Samples', skip_samples: 1024 }] : [] })),
    pcm: 'pcm-samples',
  };
  if (change.frame !== undefined) v.frames[change.frame].sha256 = sha(`bad-${change.frame}`);
  if (change.gapAt !== undefined) v.frames[change.gapAt].pts += 512;
  if (change.pcm) v.pcm = 'pcm-samples-altered';
  if (change.noDts !== undefined) delete v.packets[change.noDts].dts;
  return Buffer.from(JSON.stringify(v));
}

export function makeMotionRepo({ language = 'en', narrationMismatch = false, duplicateMapping = false, replayable = false, article = null } = {}) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'motion-m7-')));
  const prefix = `out/_motion/${NAME}/`;
  const projectDir = path.join(repo, prefix);
  const snap = path.join(projectDir, 'publish', PUBLISH_ID, 'inputs');
  for (const f of MOTION_RENDER_IDENTITY_FILES) put(path.join(repo, f), f === 'tools/motion-render.mjs'
    // The encoder arguments motion-scope.mjs pins (as text only: this fake renderer never runs).
    ? `// renderer ${f}\nconst VOICE_LUFS = -16, BUMPER_XF = 0.65;\nconst per = Math.ceil(frames / n);\n'-c:v', 'libx264', '-preset', 'veryfast', '-crf', '15'\n'-c:v', 'libx264', '-preset', 'medium', '-crf', '18'\n`
    : `// renderer ${f}\n`);
  put(path.join(repo, 'assets/fonts/Satoshi-Regular.otf'), 'font-bytes');
  put(path.join(repo, 'assets/music_upbeat.wav'), 'music-bytes');
  put(path.join(repo, 'package.json'), '{"type":"module"}');
  fs.mkdirSync(path.join(repo, 'node_modules'));
  const scene = (id, extra) => ({ id, type: 'step', dur: 3, narration: `Line ${id}.`, audioText: `Line ${id}.`, audio: `${prefix}assets/takes/${id}.mp3`, audioDur: 2,
    image: `${prefix}assets/slides/${id}.png`, overlays: [], ...extra });
  const spec = { version: 2, engine: 'motion', language, output: article ? 'video+article' : 'video', module: 'Testing', name: NAME, fps: 30, width: 1920, height: 1080,
    voice: 'Elena', music: 'assets/music_upbeat.wav', bumpers: { pre: [`${prefix}assets/cards/logo.mp4`], post: [] },
    scenes: [{ id: 'title', type: 'title', title: 'Demo', dur: 2 },
      scene('s01', { source: 'capture', stepId: 'step_a' }), scene('s02', { source: 'capture', stepId: 'step_b' }),
      scene('s03', { source: 'drawn', stepId: null, drawn: { html: '<p/>', reason: 'unreachable', references: [] } })] };
  if (narrationMismatch) spec.scenes[1].narration = 'Edited but never voiced.';
  // Script order deliberately differs from scene order: the join is motionSceneId, never position.
  const script = { name: NAME, title: 'Demo', engine: 'motion', steps: [
    { index: 0, action: 'click', motionSceneId: 's02', motionCapture: 'assets/captures/step_b.png', media: { pre: 'step_b.png' }, capture: true },
    { index: 1, action: 'navigate', motionSceneId: duplicateMapping ? 's02' : 's01', motionCapture: 'assets/captures/step_a.png', media: { pre: 'step_a.png' }, capture: true },
    { index: 2, action: 'view', motionSceneId: 's03', capture: false }] };
  if (replayable) {
    // Phase C: an M6-publishable, replayable script (slide order = script order, stepId = capture name, start page,
    // recording id, addresses and recording times, a drawn marker) so detection preflight and M6 publishing both pass.
    spec.scenes[1].stepId = 'step_a.png'; spec.scenes[2].stepId = 'step_b.png';
    script.recording = { id: 'rec-demo' }; script.environment = { startUrl: 'https://app.hadrius.com/rules?company_id=1150' };
    script.steps = [
      { index: 0, action: 'navigate', motionSceneId: 's01', motionCapture: 'assets/captures/step_a.png', media: { pre: 'step_a.png' }, capture: true, url: 'https://app.hadrius.com/rules?company_id=1150', ts: 1, narration: 'Line s01.' },
      { index: 1, action: 'click', motionSceneId: 's02', motionCapture: 'assets/captures/step_b.png', media: { pre: 'step_b.png' }, capture: true, url: 'https://app.hadrius.com/rules?company_id=1150', ts: 2, narration: 'Line s02.',
        target: { name: 'Add rule', role: 'button', hint: { bbox: { x: 10, y: 20, w: 100, h: 30 }, viewport: { w: 1600, h: 900 } } } },
      { index: 2, action: 'view', motionSceneId: 's03', capture: false, drawn: true, url: 'https://app.hadrius.com/reports?company_id=1150', narration: 'Line s03.' }];
  }
  const files = {
    'spec.json': json(spec), 'script.json': json(script), 'review.json': json({ schema: 1, revision: 3, nextScene: 4, history: [], operations: {} }),
    'assets/slides/s01.png': 'png-s01', 'assets/slides/s02.png': 'png-s02', 'assets/slides/s03.png': 'png-s03',
    'assets/takes/s01.mp3': 'mp3-s01', 'assets/takes/s02.mp3': 'mp3-s02', 'assets/takes/s03.mp3': 'mp3-s03',
    'assets/captures/step_a.png': 'raw-a', 'assets/captures/step_b.png': 'raw-b', 'assets/cards/logo.mp4': 'card-logo',
  };
  for (const [rel, bytes] of Object.entries(files)) { put(path.join(projectDir, rel), bytes); put(path.join(snap, prefix, rel), bytes); }
  for (const f of MOTION_RENDER_IDENTITY_FILES) put(path.join(snap, f), fs.readFileSync(path.join(repo, f)));
  put(path.join(snap, 'assets/music_upbeat.wav'), 'music-bytes');
  const mp4 = fakeVideo();
  const mp4Rel = `${prefix}publish/${PUBLISH_ID}/${NAME}.mp4`;
  put(path.join(repo, mp4Rel), mp4);
  put(path.join(projectDir, `${NAME}.motion.mp4`), mp4);
  const specText = files['spec.json'];
  const shared = { name: NAME, title: 'Demo', steps: script.steps, engine: 'motion', driveVideoId: 'drive-file-0123456789',
    motionPublish: { publishId: PUBLISH_ID, specVersion: sha(specText).slice(0, 16) }, ...(article ? { pylonArticleId: article } : {}) };
  const baseline = { schema: 1, engine: 'motion', name: NAME, status: 'live', publishId: PUBLISH_ID, language, output: article ? 'video+article' : 'video',
    spec: { version: sha(specText).slice(0, 16), sha256: sha(specText), schema: 2 },
    script: { fingerprint: sharedFingerprint(shared), steps: 3, drawnSteps: [3] },
    renderer: { files: [...MOTION_RENDER_IDENTITY_FILES], sha256: rendererIdentity(snap) },
    assets: assetHashes(snap, spec, script, path.join(snap, prefix)),
    mp4: { file: mp4Rel, sha256: sha(mp4), md5: md5(mp4), bytes: mp4.length, duration: 1 },
    drive: { fileId: 'drive-file-0123456789', md5: md5(mp4), revisionId: 'rev-1', created: false },
    pylon: article ? { articleId: article, url: null, mode: 'video_src' } : null };
  put(path.join(projectDir, 'baseline.json'), json(baseline));
  put(path.join(projectDir, 'drive-live.json'), json({ schema: 1, name: NAME, jobId: PUBLISH_ID, originalSha256: sha(mp4), driveMd5: md5(mp4),
    publishedSha256: sha(mp4), engine: 'motion', specVersion: baseline.spec.version, driveFileId: 'drive-file-0123456789' }));
  put(path.join(repo, 'scripts', `${NAME}.script.json`), json({ ...script, engine: undefined }));   // a stale local classic mirror
  return { repo, projectDir, snap, prefix, baseline, shared, spec, script, mp4, mp4Path: path.join(repo, mp4Rel) };
}

/** The fake decoder: writes evidence in renderer/motion_evidence.py's exact file format from a fake MP4. */
export function fakeDecode({ truncate = false } = {}) {
  const canonRow = (o) => JSON.stringify(Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]])));
  return async (mp4, dir) => {
    const bytes = fs.readFileSync(mp4), v = JSON.parse(bytes.toString('utf8'));
    const frames = v.frames.map((f, i) => ({ index: i, pts: f.pts, bestEffort: f.pts, duration: f.duration, width: 1920, height: 1080, pixFmt: 'yuv420p', sha256: f.sha256, ...(f.key !== undefined ? { key: f.key } : {}) }));
    const packets = v.packets.map((p, i) => ({ index: i, ...p, flags: 'K__' }));
    const issues = [];
    for (let i = 1; i < frames.length; i++) if (frames[i].pts !== frames[i - 1].pts + frames[i - 1].duration) { issues.push(`video pts not contiguous at frame ${i}`); break; }
    if (packets.some((p) => !Number.isSafeInteger(p.dts))) issues.push('audio packet lacks dts');
    const vlist = (truncate ? frames.slice(0, -1) : frames).map((f) => canonRow(f) + '\n').join('');
    const alist = packets.map((p) => canonRow(p) + '\n').join('');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'video-frames.jsonl'), vlist);
    fs.writeFileSync(path.join(dir, 'audio-packets.jsonl'), alist);
    fs.writeFileSync(path.join(dir, 'audio-packets.framemd5'), 'framemd5\n');
    const meta = { video: { time_base: '1/15360' }, audio: { initial_padding: 1024 } };
    const summary = { schema: 1, kind: 'motion-decoded-evidence', file: { name: path.basename(mp4), sha256: sha(bytes), md5: md5(bytes), bytes: bytes.length },
      decoder: 'fake', metadata: meta, metadataSha256: sha('meta'),
      video: { frames: frames.length, timeBase: '1/15360', framesSha256: sha(JSON.stringify(frames.map((f) => f.sha256))) },
      audio: { packets: packets.length, framemd5Sha256: sha('framemd5'), pcm: { sha256: sha(v.pcm), md5: md5(v.pcm), bytes: v.pcm.length } },
      complete: issues.length === 0, issues,
      files: Object.fromEntries(['video-frames.jsonl', 'audio-packets.jsonl', 'audio-packets.framemd5'].map((f) => [f, sha(fs.readFileSync(path.join(dir, f)))])) };
    fs.writeFileSync(path.join(dir, 'evidence.json'), JSON.stringify(summary));
    return dir;
  };
}
