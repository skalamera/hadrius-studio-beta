// M7 phase C: the ONE setting that turns Motion drift repair on. Default OFF.
//
// Motion drift (repair, release-bound approval, certified publish, promotion) runs only when BOTH
//   KBS_DRIFT_MOTION=1   (this feature)        and   KBS_STUDIO_V2=1   (Motion Studio itself)
// are set, in the process environment first, else in the repo .env (the bridge's repoEnv semantics). With either one
// unset, weekly drift, submission, the approval preview route and the executor behave exactly as before (classic).
// Import-safe and dependency-free on purpose: the classic automation imports nothing Motion-related while this is off.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MOTION_DRIFT_SETTING = 'KBS_DRIFT_MOTION';
export const MOTION_STUDIO_SETTING = 'KBS_STUDIO_V2';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function settingValue(key, { env = process.env, repo = REPO, readFile = fs.readFileSync } = {}) {
  const direct = String(env?.[key] ?? '').trim();
  if (direct) return direct;
  try {
    const line = String(readFile(path.join(repo, '.env'), 'utf8')).split('\n').find((l) => l.trim().startsWith(`${key}=`));
    return line ? line.slice(line.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '') : '';
  } catch { return ''; }
}

/** Motion Studio is on unless KBS_STUDIO_V2 is 0/false/off/no (M8 release default). */
export function motionStudioEnabled(opts = {}) {
  return !/^(0|false|off|no)$/i.test(settingValue(MOTION_STUDIO_SETTING, opts));
}

/** true only when KBS_DRIFT_MOTION=1 and Motion Studio is on (KBS_STUDIO_V2 not switched off). */
export function motionDriftEnabled(opts = {}) {
  return settingValue(MOTION_DRIFT_SETTING, opts) === '1' && motionStudioEnabled(opts);
}
