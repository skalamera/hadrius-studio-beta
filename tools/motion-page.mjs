// tools/motion-page.mjs: what the player page needs beyond the spec. Caption cues timed to the pauses in each
// take, and how much each screenshot differs from the one before (which picks the transition).
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { captionCues } from './motion-spec.mjs';

const run = (cmd, args) => new Promise((resolve) => execFile(cmd, args, { encoding: 'utf8', maxBuffer: 8e6 }, (_e, stdout = '', stderr = '') => resolve(`${stdout}${stderr}`)));
const memo = new Map();
const stamp = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
const cached = (key, make) => { if (!memo.has(key)) memo.set(key, make()); return memo.get(key); };

export const pausesIn = (file, dur, exec = run) => cached(`p|${file}|${stamp(file)}|${dur}`, async () => {
  const err = await exec('ffmpeg', ['-hide_banner', '-nostdin', '-i', file, '-af', 'silencedetect=noise=-38dB:d=0.12', '-f', 'null', '-']);
  const ends = [...err.matchAll(/silence_end: ([-0-9.]+)/g)].map((m) => Number(m[1]));
  return [...err.matchAll(/silence_start: ([-0-9.]+)/g)].map((m, i) => ({ start: Math.max(0, Number(m[1])), end: Math.min(ends[i] ?? dur, dur) }));
});

export const changedShare = (a, b, exec = run) => (a === b ? Promise.resolve(0) : cached(`c|${a}|${stamp(a)}|${b}|${stamp(b)}`, async () => {
  const out = await exec('ffmpeg', ['-v', 'error', '-nostdin', '-i', a, '-i', b, '-filter_complex',
    "[0]scale=480:270,format=gray[a];[1]scale=480:270,format=gray[b];[a][b]blend=all_mode=difference,lut=y='if(gt(val,24),255,0)',signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-", '-f', 'null', '-']);
  const m = /YAVG=([0-9.]+)/.exec(out);
  return m ? Math.round((Number(m[1]) / 255) * 1000) / 1000 : 1;   // unreadable = treat as a different screen
}));

// One scene at a time: a first load would otherwise start two ffmpeg processes per scene at once.
// audioUrl(scene) / musicUrl: where a live preview fetches each take and the music bed, so the player can play
// them in sync. Only the bridge preview passes them; the render CLI does not, so its page (and video) stay silent.
export async function buildPageSpec(spec, { abs, imageUrl, audioUrl, musicUrl, exec = run }) {
  const fromNarration = (spec.captions || 'narration') === 'narration', scenes = [];
  const withAudio = (s, out) => { const url = audioUrl && s.audio ? audioUrl(s) : null; return url ? { ...out, audioUrl: url } : out; };
  for (const [k, s] of spec.scenes.entries()) {
    if (s.type !== 'step') { scenes.push(withAudio(s, s)); continue; }
    const prev = spec.scenes[k - 1], out = withAudio(s, { ...s, image: imageUrl(s) });
    if (prev?.type === 'step') out.change = await changedShare(abs(prev.image), abs(s.image), exec);
    if (fromNarration && s.audio && (s.narration || '').trim()) {
      out.cues = captionCues(s.narration, s.audioDur, await pausesIn(abs(s.audio), s.audioDur, exec));
      if (out.cues.length) out.cues[0] = { ...out.cues[0], text: out.cues[0].text.replace(/^\p{Ll}/u, (c) => c.toUpperCase()) };
    }
    scenes.push(out);
  }
  return musicUrl && spec.music ? { ...spec, scenes, musicUrl } : { ...spec, scenes };
}

export const playerHtml = (template, pageSpec, assetsBase) => template.replaceAll('__ASSETS__', assetsBase).replace('/*__SPEC__*/null', () => JSON.stringify(pageSpec).replace(/</g, '\\u003c'));
