// Motion page: what the player needs beyond the spec, with ffmpeg replaced by canned output.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPageSpec, playerHtml } from '../tools/motion-page.mjs';

const SILENCE = '[silencedetect @ 0x1] silence_start: 1.2\n[silencedetect @ 0x1] silence_end: 1.5 | silence_duration: 0.3\n';
const fakeExec = () => {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push(args.includes('-af') ? 'pauses' : 'change');
    return args.includes('-af') ? SILENCE : 'frame:0\nlavfi.signalstats.YAVG=191.25\n';
  };
  return { exec, calls };
};
// Unique file names per test: the module caches probe results by path for the life of the process.
const spec = (tag, over = {}) => ({ name: 'X', captions: 'narration', ...over, scenes: [
  { id: 'title', type: 'title', title: 'X' },
  { id: 's01', type: 'step', image: `/a/${tag}-1.png`, audio: `/a/${tag}-1.mp3`, audioDur: 3, narration: 'first we open the page. Then we click it.' },
  { id: 's02', type: 'step', image: `/a/${tag}-2.png`, audio: `/a/${tag}-2.mp3`, audioDur: 2, narration: 'next one.' },
] });
const opts = (exec) => ({ abs: (p) => p, imageUrl: (s) => `file://${s.image}`, exec });

test('images become URLs, the second slide gets its change share, the first gets none', async () => {
  const { exec } = fakeExec();
  const out = await buildPageSpec(spec('a'), opts(exec));
  assert.equal(out.scenes[1].image, 'file:///a/a-1.png');
  assert.equal('change' in out.scenes[1], false);
  assert.equal(out.scenes[2].change, 0.75);
  assert.deepEqual(out.scenes[0], spec('a').scenes[0]);
});

test('a narrated slide gets cues and its first letter is capitalised', async () => {
  const { exec } = fakeExec();
  const out = await buildPageSpec(spec('b'), opts(exec));
  assert.ok(out.scenes[1].cues.length >= 1);
  assert.match(out.scenes[1].cues[0].text, /^First/);
});

test('captions from the caption field need no cues and no pause probe', async () => {
  const { exec, calls } = fakeExec();
  const out = await buildPageSpec(spec('c', { captions: 'caption' }), opts(exec));
  assert.equal(out.scenes.some((s) => 'cues' in s), false);
  assert.equal(calls.includes('pauses'), false);
});

test('the same files are probed once', async () => {
  const { exec, calls } = fakeExec();
  await buildPageSpec(spec('d'), opts(exec));
  const first = calls.length;
  await buildPageSpec(spec('d'), opts(exec));
  assert.equal(calls.length, first);
});

test('the page escapes a closing script tag and substitutes every asset base', () => {
  const html = playerHtml('<img src="__ASSETS__/a"><img src="__ASSETS__/b"><script>const SPEC = /*__SPEC__*/null;</script>', { caption: '</script><b>' }, 'file:///assets');
  assert.equal(html.includes('__ASSETS__'), false);
  assert.equal((html.match(/file:\/\/\/assets/g) || []).length, 2);
  assert.equal(html.match(/<\/script>/g).length, 1);
  assert.ok(html.includes('\\u003c/script>'));
});

test('the bridge preview gets a take URL per voiced scene and the music URL; without the options nothing is added', async () => {
  const { exec } = fakeExec();
  const withMusic = { ...spec('e'), music: 'assets/music_upbeat.wav' };
  withMusic.scenes = [{ ...withMusic.scenes[0], audio: '/a/e-0.mp3', audioDur: 1 }, ...withMusic.scenes.slice(1), { id: 's03', type: 'step', image: '/a/e-3.png', audio: null }];
  const live = await buildPageSpec(withMusic, { ...opts(exec), audioUrl: (s) => (s.id === 's02' ? null : `/motion/X/take/${s.id}`), musicUrl: '/motion/X/music' });
  assert.deepEqual(live.scenes.map((s) => s.audioUrl ?? null), ['/motion/X/take/title', '/motion/X/take/s01', null, null]);
  assert.equal(live.musicUrl, '/motion/X/music');
  const cli = await buildPageSpec(withMusic, opts(exec));
  assert.equal(cli.scenes.some((s) => 'audioUrl' in s), false);
  assert.equal('musicUrl' in cli, false);
  assert.equal('musicUrl' in (await buildPageSpec(spec('e'), { ...opts(exec), musicUrl: '/m' })), false);   // no music in the spec, no URL
});
