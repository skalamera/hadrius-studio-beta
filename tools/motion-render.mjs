#!/usr/bin/env node
// Hadrius Studio — Motion (prototype): render an editable motion spec to MP4.
//
//   node tools/motion-render.mjs out/_motion/<name>/spec.json [--workers 4] [--no-bumpers] [--preview-only]
//
// 0. voices any edited narration line again in the video's own voice (renderer/motion_voice.py: ElevenLabs
//    only, never another voice) and updates the spec; if that is not possible nothing is rendered;
// 1. writes preview.html next to the spec (renderer/motion/player.html with the spec inlined, plus what the
//    player cannot work out itself: caption cues timed to the pauses in each take, and how much each
//    screenshot differs from the one before, which picks the transition): open it in a browser to scrub
//    the animation without rendering;
// 2. steps that same page frame by frame in headless Chromium (the player is a pure function of time,
//    so frames are exact and the work splits across pages) and encodes them with ffmpeg;
// 3. lays the cached narration takes at each scene's start over the ducked music bed, with the same
//    levels renderer/assemble.py uses;
// 4. crossfades the spec's bumper clips (logo, support card) on either side.
//
// Writes out/_motion/<name>/<name>.motion.mp4 and prints one JSON result line. Nothing here touches
// the existing render in out/<name>/, the library, Drive or Pylon.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { narrationEdits, applyTake, specVersion } from './motion-spec.mjs';
import { buildPageSpec, playerHtml } from './motion-page.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const specPath = args.find((a) => !a.startsWith('--') && a.endsWith('.json'));
if (!specPath) { console.error('usage: node tools/motion-render.mjs out/_motion/<name>/spec.json [--workers 4] [--no-bumpers] [--preview-only] [--max-characters N]'); process.exit(2); }
const opt = (flag, dflt) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : dflt);
const WORKERS = Math.max(1, Number(opt('--workers', 4)));
// The most ElevenLabs characters re-voicing may spend: the number the person confirmed. Unset = no cap (CLI use).
const MAX_CHARACTERS = args.includes('--max-characters') ? Number(opt('--max-characters')) : null;
if (MAX_CHARACTERS !== null && !(Number.isInteger(MAX_CHARACTERS) && MAX_CHARACTERS >= 0)) { console.error('--max-characters must be a whole number of characters'); process.exit(2); }
const VOICE_LUFS = -16, BUMPER_XF = 0.65;

const abs = (p) => (path.isAbsolute(p) ? p : path.resolve(ROOT, p));
const rel = (p) => (path.relative(ROOT, p).startsWith('..') ? p : path.relative(ROOT, p));
const log = (m) => console.error(`[motion] ${m}`);
const phase = (m) => log(`phase: ${m}`);
// Any failure that is not a refusal (refusals exit 2 with their own wording) prints exactly one line and exits 1.
let stopped = false;
const children = new Set();   // ffmpeg processes this render started; killed on failure so none outlive it
const track = (p) => { children.add(p); p.on('close', () => children.delete(p)); return p; };
// Playwright closes the browser on SIGTERM, which fails the frame loop; report that as a stop. Listening turns off
// Node's own exit on SIGTERM, so a stop that arrives before the browser exists still ends the render here.
process.on('SIGTERM', () => { stopped = true; setTimeout(() => fail(), 5000); });
const fail = (e) => { for (const p of children) p.kill('SIGKILL'); console.error(`Motion render failed: ${stopped ? 'stopped before it finished; the previous video is unchanged' : String(e?.message || e).split('\n')[0]}`); process.exit(1); };
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);
const ffprobe = (f, entries, extra = []) => execFileSync('ffprobe', ['-v', 'error', ...extra, '-show_entries', entries, '-of', 'csv=p=0', f], { encoding: 'utf8' }).trim();
const run = (cmd, argv) => new Promise((resolve, reject) => {
  const p = track(spawn(cmd, argv, { stdio: ['ignore', 'ignore', 'pipe'] })); let err = '';
  p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
  p.on('error', reject);
  p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}: ${err}`))));
});

const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
const dir = path.dirname(path.resolve(specPath));
const name = spec.name || path.basename(dir);
const fps = spec.fps || 30;
const bumpers = args.includes('--no-bumpers') ? { pre: [], post: [] } : { pre: spec.bumpers?.pre || [], post: spec.bumpers?.post || [] };

// ---- 0. narration: an edited line is voiced again in the video's own voice, or nothing is rendered ----
const edits = narrationEdits(spec);
const revoiced = [];
// A version 2 project's lines are voiced by the review (main plan §10.1 item 3); its render never voices or writes the spec.
if (Number(spec.version) >= 2 && (edits.revoice.length || edits.drop.length) && !args.includes('--preview-only')) {
  console.error(`The narration for ${[...edits.revoice.map((l) => l.id), ...edits.drop].join(', ')} was edited but has not been voiced in the review yet, so nothing was rendered.`);
  process.exit(2);
}
if (edits.revoice.length || edits.drop.length) {
  const ids = [...edits.revoice.map((l) => l.id), ...edits.drop].join(', ');
  if (args.includes('--preview-only')) log(`narration changed for ${ids}: the preview keeps the old timing until a full render voices it again`);
  else {
    const scene = (id) => spec.scenes.find((s) => s.id === id);
    if (edits.revoice.length) {
      const stop = (why) => { console.error(`The narration for ${edits.revoice.map((l) => l.id).join(', ')} was edited but could not be voiced again, so nothing was rendered: ${why}`); process.exit(2); };
      if (!spec.voice) stop('the spec has no "voice", so there is no telling which voice this video uses');
      phase('Voicing edited narration');
      const py = fs.existsSync(path.join(ROOT, '.venv', 'bin', 'python')) ? path.join(ROOT, '.venv', 'bin', 'python') : 'python3';
      const res = spawnSync(py, ['-m', 'renderer.motion_voice'], { cwd: ROOT, encoding: 'utf8', timeout: 600000, input: JSON.stringify({ voice: spec.voice, dir, lines: edits.revoice, reference: edits.reference, ...(MAX_CHARACTERS !== null ? { maxCharacters: MAX_CHARACTERS } : {}) }) });
      let out;
      try { out = JSON.parse(res.stdout.trim().split('\n').pop()); } catch { out = { ok: false, error: (res.stderr || res.error?.message || 'renderer/motion_voice.py returned no result').trim().split('\n').pop() }; }
      if (!out.ok) stop(out.error);
      for (const t of out.takes) {
        const s = scene(t.id), before = { audioDur: s.audio ? s.audioDur : 0, dur: s.dur };
        applyTake(s, { audio: rel(t.path), audioDur: Number(ffprobe(t.path, 'format=duration')) });
        revoiced.push({ id: t.id, voice: out.voice, characters: t.characters, cached: t.cached, audioDur: [before.audioDur, s.audioDur], dur: [before.dur, s.dur] });
        log(`${t.id}: voiced again in ${out.voice} (${t.cached ? 'already cached, 0' : t.characters} characters), line ${before.audioDur}s -> ${s.audioDur}s, scene ${before.dur}s -> ${s.dur}s`);
      }
    }
    for (const id of edits.drop) { applyTake(scene(id), null); log(`${id}: narration removed, take dropped`); }
    fs.writeFileSync(specPath, JSON.stringify(spec, null, 1));
  }
}

// Every file the spec points at has to exist before any frame is drawn.
const missing = [];
const need = (p, what) => { if (!p || !fs.existsSync(abs(p))) missing.push(`${what}: ${p}`); };
for (const s of spec.scenes) {
  if (s.type === 'step') need(s.image, `${s.id} image`);
  if (s.audio) need(s.audio, `${s.id} audio`);
}
if (spec.music) need(spec.music, 'music');
[...bumpers.pre, ...bumpers.post].forEach((p) => need(p, 'bumper'));
if (missing.length) { console.error(`motion spec points at files that are not there:\n  ${missing.join('\n  ')}`); process.exit(2); }

// ---- 1. preview.html: the player with the spec inlined and every path made absolute ----
const pageSpec = await buildPageSpec(spec, { abs, imageUrl: (s) => pathToFileURL(abs(s.image)).href });
const html = playerHtml(fs.readFileSync(path.join(ROOT, 'renderer', 'motion', 'player.html'), 'utf8'), pageSpec, pathToFileURL(path.join(ROOT, 'assets')).href);
const previewPath = path.join(dir, 'preview.html');
fs.writeFileSync(previewPath, html);
if (args.includes('--preview-only')) { console.log(JSON.stringify({ preview: previewPath })); process.exit(0); }

// ---- 2. frames ----
phase('Drawing frames');
const t0 = Date.now();
const tmp = path.join(dir, '_build'); fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp, { recursive: true });
const { chromium } = await import('playwright');
const browser = await chromium.launch();
let timeline;
try {
  const open = async () => {
    const page = await browser.newPage({ viewport: { width: spec.width || 1920, height: spec.height || 1080 }, deviceScaleFactor: 1 });
    page.on('pageerror', (e) => { throw e; });
    await page.goto(`${pathToFileURL(previewPath).href}?render=1`);
    await page.evaluate(() => window.motion.ready);
    return page;
  };
  const first = await open();
  timeline = await first.evaluate(() => window.motion.timeline);
  const frames = Math.ceil(timeline.total * fps);
  const n = Math.min(WORKERS, frames);
  const per = Math.ceil(frames / n);
  log(`${timeline.scenes.length} scenes, ${timeline.total.toFixed(2)}s, ${frames} frames at ${fps}fps on ${n} pages`);
  let done = 0;
  const tick = setInterval(() => log(`${done}/${frames} frames`), 2000);
  const chunk = async (k, page) => {
    const from = k * per, to = Math.min(frames, from + per);
    const cdp = await page.context().newCDPSession(page);
    // PNG frames are RGB: say so, and convert to tagged BT.709 limited range like every other Studio clip.
    const ff = track(spawn('ffmpeg', ['-y', '-v', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'png', '-i', '-',
      '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '15', '-r', String(fps), path.join(tmp, `seg_${k}.mp4`)], { stdio: ['pipe', 'ignore', 'pipe'] }));
    let err = ''; ff.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    const closed = new Promise((resolve, reject) => ff.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg (frames) exited ${code}: ${err}`)))));
    for (let f = from; f < to; f++) {
      await page.evaluate((t) => window.motion.seek(t), f / fps);
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true });
      if (!ff.stdin.write(Buffer.from(data, 'base64'))) await new Promise((r) => ff.stdin.once('drain', r));
      done++;
    }
    ff.stdin.end();
    await closed;
  };
  const pages = [first, ...(await Promise.all(Array.from({ length: n - 1 }, open)))];
  try { await Promise.all(pages.map((p, k) => chunk(k, p))); } finally { clearInterval(tick); }
  fs.writeFileSync(path.join(tmp, 'segs.txt'), pages.map((_, k) => `file 'seg_${k}.mp4'\n`).join(''));
} finally {
  await browser.close();
}
const silent = path.join(tmp, 'video.mp4');
await run('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(tmp, 'segs.txt'), '-c', 'copy', silent]);
const frameSeconds = (Date.now() - t0) / 1000;

// ---- 3. audio: narration at each scene's voiceAt over the ducked music bed (levels as in assemble.py) ----
phase('Mixing sound');
const total = timeline.total;
const inputs = ['-i', silent], filt = [], voice = [];
const voiceEq = spec.voiceFilter ? `${spec.voiceFilter},` : '';   // the per-voice treble lift assemble.py applies at mix time
let idx = 1;
const warnings = [];
for (const s of timeline.scenes) {
  if (!s.audio) continue;
  const d = Math.round(s.voiceAt * 1000);
  if (s.voiceAt + s.audioDur > s.out + 0.05 && s.end !== total) warnings.push(`${s.id}: narration (${s.audioDur.toFixed(1)}s) runs ${(s.voiceAt + s.audioDur - s.out).toFixed(1)}s into the next scene; raise its "dur"`);
  inputs.push('-i', abs(s.audio));
  try { const now = new Date(); fs.utimesSync(abs(s.audio), now, now); } catch { /* a take still in the TTS cache stays "in use" there */ }
  filt.push(`[${idx}:a]aresample=48000,${voiceEq}loudnorm=I=${VOICE_LUFS}:TP=-1.5:LRA=11,aresample=48000,adelay=${d}|${d},aresample=async=1:first_pts=0[a${idx}]`);
  voice.push(`[a${idx}]`); idx++;
}
const mix = [];
// Padded to the full length: the ducked music (sidechaincompress) ends with its sidechain, so an unpadded
// voice bus would cut the bed off right after the last line.
if (voice.length) filt.push(`${voice.join('')}amix=inputs=${voice.length}:duration=longest:normalize=0,apad=whole_dur=${total.toFixed(3)}[vox]`);
if (spec.music) {
  inputs.push('-stream_loop', '-1', '-i', abs(spec.music));
  filt.push(`[${idx}:a]aresample=48000,atrim=0:${total.toFixed(3)},afade=t=in:d=2,afade=t=out:st=${Math.max(total - 3, 0).toFixed(3)}:d=3,volume=-5dB[mus]`);
  if (voice.length) {
    filt.push('[vox]asplit=2[voxm][voxsc]', '[mus][voxsc]sidechaincompress=threshold=0.05:ratio=2:attack=40:release=600:makeup=1[musd]');
    mix.push('[voxm]', '[musd]');
  } else mix.push('[mus]');
} else if (voice.length) mix.push('[vox]');
const body = path.join(tmp, 'body.mp4');
if (mix.length) {
  filt.push(`${mix.join('')}amix=inputs=${mix.length}:duration=longest:normalize=0,atrim=0:${total.toFixed(3)},alimiter=limit=0.95[aout]`);
  await run('ffmpeg', ['-y', '-v', 'error', ...inputs, '-filter_complex', filt.join(';'), '-map', '0:v', '-map', '[aout]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-t', total.toFixed(3), body]);
} else {
  await run('ffmpeg', ['-y', '-v', 'error', '-i', silent, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-shortest', body]);
}

// ---- 4. bumpers: crossfade the logo / support cards on either side ----
// Written beside the result and renamed onto it at the end, so the previous video stays whole until this one is.
const result = path.join(dir, `${name}.motion.mp4`), final = path.join(dir, `${name}.motion.rendering.mp4`);
fs.rmSync(final, { force: true });
const clips = [...bumpers.pre.map(abs), body, ...bumpers.post.map(abs)];
if (clips.length === 1) {
  await run('ffmpeg', ['-y', '-v', 'error', '-i', body, '-c', 'copy', '-movflags', '+faststart', final]);
} else {
  phase('Adding the logo and support cards');
  const durs = clips.map((c) => Number(ffprobe(c, 'format=duration')));
  // Each clip's sound is cut or padded to its picture's length, so the audio crossfades land where the video ones do.
  const hasAudio = clips.map((c) => ffprobe(c, 'stream=codec_type', ['-select_streams', 'a']).includes('audio'));
  const inp = [], f = [];
  clips.forEach((c, i) => {
    inp.push('-i', c);
    f.push(`[${i}:v]fps=${fps},scale=${spec.width || 1920}:${spec.height || 1080},format=yuv420p,setsar=1,settb=AVTB[v${i}]`);
    f.push(hasAudio[i] ? `[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=0:${durs[i].toFixed(3)}[a${i}]` : `anullsrc=r=48000:cl=stereo,atrim=0:${durs[i].toFixed(3)}[a${i}]`);
  });
  let v = '[v0]', a = '[a0]', at = durs[0];
  for (let i = 1; i < clips.length; i++) {
    f.push(`${v}[v${i}]xfade=transition=fade:duration=${BUMPER_XF}:offset=${(at - BUMPER_XF).toFixed(3)}[xv${i}]`, `${a}[a${i}]acrossfade=d=${BUMPER_XF}:c1=tri:c2=tri[xa${i}]`);
    v = `[xv${i}]`; a = `[xa${i}]`; at += durs[i] - BUMPER_XF;
  }
  await run('ffmpeg', ['-y', '-v', 'error', ...inp, '-filter_complex', f.join(';'), '-map', v, '-map', a, '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p',
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', final]);
}

const duration = Number(ffprobe(final, 'format=duration'));
fs.renameSync(final, result);
fs.writeFileSync(path.join(dir, 'render.json'), JSON.stringify({ specVersion: specVersion(fs.readFileSync(specPath, 'utf8')), duration: Math.round(duration * 100) / 100,
  renderedAt: new Date().toISOString(), warnings, revoiced }, null, 1));
const contentOffset = bumpers.pre.length ? bumpers.pre.map(abs).reduce((t, c) => t + Number(ffprobe(c, 'format=duration')) - BUMPER_XF, 0) : 0;
warnings.forEach((w) => log(`warning: ${w}`));
console.log(JSON.stringify({ video: result, preview: previewPath, duration: Math.round(duration * 100) / 100, contentOffset: Math.round(contentOffset * 1000) / 1000,
  frames: Math.ceil(total * fps), frameSeconds: Math.round(frameSeconds), renderSeconds: Math.round((Date.now() - t0) / 1000), warnings, revoiced,
  scenes: timeline.scenes.map((s) => { const p = pageSpec.scenes.find((x) => x.id === s.id); return { id: s.id, start: Math.round(s.start * 1000) / 1000, end: Math.round(s.end * 1000) / 1000,
    transition: s.transition, ...(p.change != null ? { change: p.change } : {}), ...(p.cues?.length > 1 ? { cues: p.cues.map((c) => Math.round((s.voiceAt + c.at) * 100) / 100) } : {}) }; }) }));
