// The slide chat's eyes (tools/motion-chat-vision.mjs) and the bridge runner that uses them. Fakes only: the `claude`
// here is a stand-in shell script on PATH that records its arguments and working folder; no model is called.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runClaude, scopedToolArgs } from '../tools/coverage-scan.mjs';
import { withSlideImage, slideVisionOptions, visionPrompt, readRule, VISION_MAX_TURNS, VISION_FILE } from '../tools/motion-chat-vision.mjs';
import { MOTION_MODEL, MOTION_EFFORT } from '../tools/motion-chat-policy.mjs';
import { slidePrompt } from '../tools/motion-chat-prompts.mjs';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
function tmp(t, prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

test('vision runner options: only Read, only that one file, dontAsk, restricted, no MCP, no session, 4 turns', () => {
  const dir = '/private/tmp/kbs-slide-vision-abc', file = `${dir}/slide.png`;
  const o = slideVisionOptions(file, dir);
  assert.deepEqual(o, {
    builtinTools: ['Read'], allowedTools: 'Read(//private/tmp/kbs-slide-vision-abc/slide.png)', permissionMode: 'dontAsk', restricted: true, strictMcp: true,
    noSessionPersistence: true, cwd: dir, maxTurns: 4, timeout: 180000,
  });
  assert.equal(VISION_MAX_TURNS, 4);
  assert.equal(readRule('/a/b.png'), 'Read(//a/b.png)');
  for (const bad of ['rel/b.png', '/a b/c.png', '/a/*.png', '/a/(x).png', '/a/b,c.png']) assert.throws(() => readRule(bad), undefined, bad);
  assert.throws(() => slideVisionOptions('/x/y/slide.png', '/x'), /own folder/);
  assert.deepEqual(scopedToolArgs(o), ['--tools', 'Read', '--permission-mode', 'dontAsk', '--restricted', '--strict-mcp-config', '--no-session-persistence']);
  assert.deepEqual(scopedToolArgs({}), [], 'every existing caller gets no extra arguments');
  assert.match(visionPrompt('P', file), /^P\nSLIDE_SCREENSHOT_FILE: \/private\/tmp\/kbs-slide-vision-abc\/slide\.png\n/);
});

test('withSlideImage: a fresh private folder holding only a read-only copy, removed afterwards (also on failure)', async (t) => {
  const root = tmp(t, 'vision-src-'), work = tmp(t, 'vision-tmp-');
  const src = path.join(root, 'slide_05.png');
  fs.writeFileSync(src, Buffer.concat([PNG, Buffer.from('tail')]));
  fs.writeFileSync(path.join(root, 'secret.txt'), 'never');
  let seen;
  const out = await withSlideImage(src, async (file, dir) => {
    seen = { file, dir, list: fs.readdirSync(dir), bytes: fs.readFileSync(file), mode: fs.statSync(file).mode & 0o777, dirMode: fs.statSync(dir).mode & 0o777 };
    return 'answer';
  }, { tmpRoot: work });
  assert.equal(out, 'answer');
  assert.deepEqual(seen.list, [VISION_FILE], 'nothing else is in the folder Claude works in');
  assert.equal(path.dirname(seen.file), seen.dir);
  assert.equal(path.dirname(seen.dir), work);
  assert.notEqual(path.dirname(seen.file), root, 'the project folder is never the working folder');
  assert.deepEqual(seen.bytes, fs.readFileSync(src));
  assert.deepEqual([seen.mode, seen.dirMode], [0o400, 0o700]);
  assert.equal(fs.existsSync(seen.dir), false, 'removed after the call');
  await assert.rejects(withSlideImage(src, async (file, dir) => { seen.dir2 = dir; throw new Error('model failed'); }, { tmpRoot: work }), /model failed/);
  assert.equal(fs.existsSync(seen.dir2), false, 'removed after a failure');
  assert.deepEqual(fs.readdirSync(work), []);
  // Only an absolute, real PNG file.
  fs.writeFileSync(path.join(root, 'fake.png'), 'not a png');
  fs.symlinkSync(src, path.join(root, 'link.png'));
  for (const bad of ['slide_05.png', path.join(root, 'fake.png'), path.join(root, 'link.png'), path.join(root, 'missing.png'), root]) {
    await assert.rejects(withSlideImage(bad, async () => assert.fail('must not run'), { tmpRoot: work }), undefined, bad);
  }
  assert.deepEqual(fs.readdirSync(work), []);
});

test('the strict runner passes exactly the scoped flags, runs in the private folder, pins the model and has no fallback', async (t) => {
  const bin = tmp(t, 'vision-bin-'), work = tmp(t, 'vision-tmp-'), root = tmp(t, 'vision-src-');
  const log = path.join(bin, 'args.json');
  // Records argv (NUL-safe via node) and its working folder, then answers like the CLI's JSON output.
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
require('fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), files: require('fs').readdirSync(process.cwd()) }));
process.stdout.write(JSON.stringify({ subtype: 'success', result: '{"kind":"refuse","message":"x"}', num_turns: 2, modelUsage: { 'claude-opus-5-5': { outputTokens: 10 } } }));
`, { mode: 0o755 });
  const keep = { PATH: process.env.PATH, KBS_AI_PROVIDER: process.env.KBS_AI_PROVIDER };
  t.after(() => { process.env.PATH = keep.PATH; if (keep.KBS_AI_PROVIDER === undefined) delete process.env.KBS_AI_PROVIDER; else process.env.KBS_AI_PROVIDER = keep.KBS_AI_PROVIDER; });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.KBS_AI_PROVIDER = 'codex';   // ignored: strict is Claude only
  const src = path.join(root, 's05.png');
  fs.writeFileSync(src, PNG);
  const meta = [];
  // The same call the bridge's motionChatAsk makes with `image`.
  const out = await withSlideImage(src, (file, dir) => runClaude(visionPrompt('PROMPT', file), { strict: true, model: MOTION_MODEL, effort: MOTION_EFFORT, onMeta: (m) => meta.push(m), ...slideVisionOptions(file, dir) }), { tmpRoot: work });
  assert.equal(out, '{"kind":"refuse","message":"x"}');
  const rec = JSON.parse(fs.readFileSync(log, 'utf8'));
  const a = rec.argv;
  const copy = path.join(rec.cwd, VISION_FILE);
  assert.equal(path.dirname(rec.cwd), work);
  assert.deepEqual(rec.files, [VISION_FILE], 'the CLI ran in a folder holding only the copy');
  assert.deepEqual(a.slice(0, 2), ['-p', `PROMPT\nSLIDE_SCREENSHOT_FILE: ${copy}\nRead that one file with the Read tool to see the slide (it is the only file you can read), then reply with the JSON only.`]);
  assert.deepEqual(a.slice(2), ['--output-format', 'json', '--max-turns', '4', '--model', 'claude-opus-5-5', '--effort', 'high',
    '--tools', 'Read', '--permission-mode', 'dontAsk', '--restricted', '--strict-mcp-config', '--no-session-persistence', '--allowedTools', `Read(/${copy})`]);
  assert.ok(!a.some((x) => x === '--mcp-config' || /fallback|add-dir|bypass|dangerously/i.test(x)), a.join(' '));
  assert.equal(meta[0].model, 'claude-opus-5-5');
  assert.equal(fs.existsSync(rec.cwd), false);
});

test('source pin: the bridge runner gives Claude the screenshot only through the scoped vision path, strict, no fallback', () => {
  const src = fs.readFileSync(new URL('../tools/ai-bridge.mjs', import.meta.url), 'utf8');
  assert.match(src, /import \{ withSlideImage, slideVisionOptions, visionPrompt \} from '\.\/motion-chat-vision\.mjs';/);
  const start = src.indexOf('const motionChatAsk'), body = src.slice(start, src.indexOf('}));', start) + 4);
  assert.match(body, /tools = false, image = null/);
  assert.match(body, /image\s*\n?\s*\? withSlideImage\(image, \(file, dir\) => runClaude\(visionPrompt\(prompt, file\), \{ strict: true, model: MOTION_MODEL, effort: MOTION_EFFORT, signal, onMeta, onProgress, \.\.\.slideVisionOptions\(file, dir\) \}\)\)/);
  assert.doesNotMatch(body, /fallback|addDirs/i);
  // The scoped options win: nothing after them in the vision call can widen the tools.
  const vision = body.slice(body.indexOf('withSlideImage'), body.indexOf(':', body.indexOf('slideVisionOptions(file, dir)')));
  assert.ok(vision.trim().endsWith('...slideVisionOptions(file, dir) }))'), vision);
  // The CLI runner: scoped flags replace the plain allow-list path only when asked; no-tools calls are unchanged.
  const cs = fs.readFileSync(new URL('../tools/coverage-scan.mjs', import.meta.url), 'utf8');
  assert.match(cs, /if \(noTools\) args\.push\('--tools', '', '--strict-mcp-config', '--no-session-persistence'\);\n\s*else \{\n\s*args\.push\(\.\.\.scopedToolArgs\(/);
  assert.match(cs, /env: claudeEnv\(\), \.\.\.\(cwd \? \{ cwd \} : \{\}\)/);
});

test('slide prompt: zoom semantics, the current zoom mode, scope all, the screenshot it can see, refuse when a control is not found', () => {
  const frame = { width: 3086, height: 1736 };
  const p = slidePrompt({ scene: { id: 's05', type: 'step', dur: 6, zoom: null, narration: 'The slider sets impact.' }, frame, message: 'remove all zooming on all slides', slides: 14 });
  assert.match(p, /zoom null \(zoomMode "auto"\) is AUTO: the camera zooms in on the highlight/);
  assert.match(p, /zoom 1 \(zoomMode "none"\) is the whole page with no zoom/);
  assert.match(p, /"remove the zoom", "no zoom" or "show the whole page" is zoom 1, never null/);
  assert.match(p, /"zoomMode":"auto"/);
  assert.match(slidePrompt({ scene: { id: 's05', zoom: 1 }, frame, message: 'x' }), /"zoomMode":"none"/);
  assert.match(slidePrompt({ scene: { id: 's05', zoom: 2 }, frame, message: 'x' }), /"zoomMode":"fixed"/);
  assert.match(p, /"scope":"all" and ONLY zoom, captionTop, transition and\/or voiceDelay; it is applied to every one of the video's 14 step slides/);
  assert.match(p, /target and dur are never "all"/);
  assert.match(p, /You can see this slide: its screenshot is the PNG file named on the line after the slide data \(3086x1736 pixels/);
  assert.match(p, /If you cannot find that control in the screenshot, reply refuse with a plain sentence/);
  assert.match(p, /inside 3086x1736, at least 4x4/);
  assert.doesNotMatch(p, /cannot see the screenshot/);
  assert.match(p, /never narration|cannot change the narration, caption text, voice/);
  // The request stays data, after the instructions.
  assert.ok(p.indexOf('remove all zooming') > p.indexOf('SLIDE_DATA'));
});
