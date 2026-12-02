// Hadrius Studio Motion chat: the slide chat's eyes. Claude may look at ONE slide's screenshot and nothing else.
//
// The bridge's strict runner (tools/ai-bridge.mjs motionChatAsk) calls withSlideImage(file, run): the project-owned PNG
// is copied into a fresh private temporary folder that holds only that copy, and the Claude CLI runs with that folder as
// its working directory and these limits (slideVisionOptions):
//   --tools Read                 the only built-in tool there is (no Bash, Edit, Write, Glob, Grep, WebFetch ...)
//   --allowedTools Read(//<abs>)  the one pre-approved permission: reading that exact file (the "//" form is an absolute path)
//   --permission-mode dontAsk     anything not pre-approved is denied, never asked
//   --restricted                  user/project/local settings ignored (so no saved allow rule widens this); file tools
//                                 confined to the working directory (the temp folder with the one copy)
//   --strict-mcp-config           no MCP servers
//   --no-session-persistence      nothing saved
//   --max-turns 4                 one look, one answer, a little slack
// The folder is removed when the call ends, whatever happens. Model and effort are the strict ones the caller passes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VISION_MAX_TURNS = 4;
export const VISION_TIMEOUT_MS = 180000;
export const VISION_FILE = 'slide.png';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Claude Code's permission rule for reading exactly one absolute file ("//" prefix = absolute filesystem path). */
export function readRule(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || /[\s(),*?[\]{}]/.test(file)) throw new Error('the slide screenshot path cannot be scoped');
  return `Read(/${file})`;
}

/** The runner options for one look at `file` (the private copy) inside `dir` (its private folder). */
export function slideVisionOptions(file, dir) {
  if (path.dirname(file) !== dir) throw new Error('the slide screenshot copy is not in its own folder');
  return {
    builtinTools: ['Read'], allowedTools: readRule(file), permissionMode: 'dontAsk', restricted: true, strictMcp: true, noSessionPersistence: true,
    cwd: dir, maxTurns: VISION_MAX_TURNS, timeout: VISION_TIMEOUT_MS,
  };
}

/** The trusted last line the runner adds to the slide prompt: where the screenshot copy is. */
export function visionPrompt(prompt, file) {
  return `${prompt}\nSLIDE_SCREENSHOT_FILE: ${file}\nRead that one file with the Read tool to see the slide (it is the only file you can read), then reply with the JSON only.`;
}

/** Copy the PNG at `src` into a fresh private folder (only that file, read-only), run fn(copy, dir), always remove it. */
export async function withSlideImage(src, fn, { tmpRoot = os.tmpdir() } = {}) {
  if (typeof src !== 'string' || !path.isAbsolute(src)) throw new Error('the slide screenshot path is not absolute');
  const st = fs.lstatSync(src);
  if (!st.isFile() || st.isSymbolicLink()) throw new Error('the slide screenshot is not a file');
  const head = Buffer.alloc(8), fd = fs.openSync(src, 'r');
  try { fs.readSync(fd, head, 0, 8, 0); } finally { fs.closeSync(fd); }
  if (!head.equals(PNG_SIGNATURE)) throw new Error('the slide screenshot is not a PNG');
  // realpath: on macOS os.tmpdir() is behind the /var -> /private/var link, and the permission rule must name the real path.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpRoot, 'kbs-slide-vision-')));
  try {
    fs.chmodSync(dir, 0o700);
    const copy = path.join(dir, VISION_FILE);
    fs.copyFileSync(src, copy, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(copy, 0o400);
    return await fn(copy, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
