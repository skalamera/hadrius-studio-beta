#!/usr/bin/env node
// KB Studio — local AI bridge for the recorder extension.
// Chrome extensions can't spawn processes, so this tiny HTTP server sits between the side panel
// and the `claude` CLI, running under YOUR authenticated seat (Hadrius enterprise) — no API key,
// no extra cost beyond your existing Claude Code plan.
//
// Run: node tools/ai-bridge.mjs   (leave it running while using the side panel's "Draft with AI")
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ALLOWED_MODULES, canonicalModule, inferModuleFromScript, claudeEnv, extractJson, GROUNDING_CONTRACT, assessGrounding, CLAUDE_NOT_CONNECTED_MSG, CLAUDE_MISSING_MSG, isClaudeAuthError, claudeConnectionError, runCodex, runAgy, runClaude, chatModel, chatEffort, codebaseReachable } from './coverage-scan.mjs';
import { claudeThenCodex } from './model-fallback.mjs';
import { pylonGetArticle, pylonUpdateArticleBody, pylonUploadAttachment, pylonCreateArticle, pylonDeleteArticle, pylonCollectionForModule, pylonListArticles, pylonArticleUrl, PYLON_MODULE_COLLECTION_MAP, PYLON_KNOWLEDGE_BASE_ID, PYLON_COLLECTION_ID, PYLON_OTHER_COLLECTION_ID, checkPylon, resetPylonState } from './pylon.mjs';
import { runPrWatch, FRONTEND_REPO } from './pr-watch.mjs';
import { googleDriveAuthorizedFetch, googleDriveConfigured, googleDriveUploadVideo, checkGoogleDrive, googleDriveProcessingStatus, googleDriveUploadRecording, googleDriveDownloadRecording, googleDriveUploadDeck, googleDriveListDeckFiles, googleDriveFetchFile, googleDriveDeleteDeck, SLIDE_DECKS_FOLDER_ID, resetGoogleDriveState, googleDriveFindVideo, googleDriveTrashFile, googleDriveMotionStore } from './gdrive.mjs';
import { getAcademyLessons, recordAcademyVideoLink, clearAcademyVideoLink } from './academy-lessons.mjs';
import { createDeckStudio } from './deck-studio.mjs';
import { createMotionStudio, freshElevenLabsCredits } from './motion-studio.mjs';
import { createMotionReview, pngSize } from './motion-review.mjs';
import { localLessons } from './motion-replace.mjs';
import { createMotionOpen } from './motion-open.mjs';
import { createMotionRecent } from './motion-recent.mjs';
import { createMotionChat } from './motion-chat.mjs';
import { createMotionPublisher, originRecord } from './motion-publish.mjs';
import { createMotionBundleAdapter } from './motion-bundle.mjs';
import { createMotionRecordingUploader } from './motion-recording-upload.mjs';
import { classicRenderRefusal } from './motion-script.mjs';
import { createConnectors } from './connectors.mjs';
import { MOTION_MODEL, MOTION_EFFORT } from './motion-chat-policy.mjs';
import { withSlideImage, slideVisionOptions, visionPrompt } from './motion-chat-vision.mjs';
import { drawScreen } from './motion-chat-drawn.mjs';
import { createJobsClient, serviceUrlFrom } from './drift/jobs.mjs';
import { createSlackClient, submitDriftJob as submitDriftJobCore } from './drift/slack.mjs';
import { executeJob as executeDriftJob, pollOnce as pollDriftJobsOnce, rollbackJob as rollbackDriftJob, localJobState as driftLocalJobState } from './drift/executor.mjs';
import { acquireLock as acquireDriftLock, DEFAULT_STATE_ROOT as DRIFT_EXEC_STATE_ROOT } from './drift/executor.mjs';
import { createDriveClient as createDriftDriveClient, createPylonClient as createDriftPylonClient, createLibraryClient as createDriftLibraryClient } from './drift/publish.mjs';
import { buildDriftMessage } from './drift/slack.mjs';
import { prepareSubmissions, dedupeAgainst, humanSummary, blocksToText } from './drift/weekly-submit.mjs';
import { previewBaseIsLive } from './drift/live-check.mjs';
import { createWeeklyRunner, createEarlyCheckQueue, readAllowlist, makeExcluder } from './drift/weekly-runner.mjs';
import { EXTRA_RENDER_MODULES, explicitModule, resolveModuleSync } from './drift/modules.mjs';
import { reshootPlan, reshootStepKey, reshootMerge, reshootExact } from './reshoot-plan.mjs';
import { assertRecordingIntegrity } from './recording-integrity.mjs';
import { normalizeLanguage, translationStatus, translationProblems, translationRequest, buildTranslationPrompt, parseTranslationReply, applyTranslation, buildLocalizedScript, localizedName, driveTitleFor, renderModeFor, allowsPylon, carryOverTranslations } from './translation.mjs';

const PORT = process.env.KBS_BRIDGE_PORT || 8787;
const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROFILE_DIR = process.env.KBS_PROFILE_DIR || path.join(REPO_ROOT, '.browser-profile');

// ---- .env (gitignored) — holds the shared-library secret so it never lives in extension code ----
// Only the keys the bridge itself uses are imported. ~/.hermes/.env in particular is shared with
// other tools and carries ANTHROPIC_API_KEY etc.; if those reached process.env they would be
// inherited by every `claude` we spawn and override the operator's `claude login` session.
const DOTENV_KEYS = new Set(['STUDIO_LIBRARY_URL', 'STUDIO_SHARED_SECRET', 'STUDIO_USER', 'PYLON_API_TOKEN', 'PYLON_KB_ID', 'PYLON_COLLECTION_ID', 'PYLON_OTHER_COLLECTION_ID', 'PYLON_AUTHOR_USER_ID', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN', 'GOOGLE_DRIVE_FOLDER_ID', 'PR_WATCH_USER']);
let LIBRARY_SECRET = (process.env.STUDIO_SHARED_SECRET || '').trim();

function loadDotEnv() {
  const parseEnv = (p) => {
    if (!fs.existsSync(p)) return;
    for (const raw of fs.readFileSync(p, 'utf8').split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('='); if (eq < 0) continue;
      const k = line.slice(0, eq).trim(); let v = line.slice(eq + 1).trim();
      if (!DOTENV_KEYS.has(k) && !k.startsWith('KBS_')) continue;
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (v) process.env[k] = v;
    }
  };
  parseEnv(path.join(REPO_ROOT, '.env'));
  const home = process.env.HOME || process.env.USERPROFILE;
  if (home) parseEnv(path.join(home, '.hermes/.env'));
  LIBRARY_SECRET = (process.env.STUDIO_SHARED_SECRET || '').trim();
}
loadDotEnv();
const LIBRARY_URL = process.env.STUDIO_LIBRARY_URL || 'https://pylon-webhook-service.vercel.app/api/studio-beta-scripts';
const WHOAMI = process.env.STUDIO_USER || process.env.USER || process.env.USERNAME || 'unknown';
// Dedicated beta endpoints in Neon so beta workflows never overlap with the original studio tables.
const COVERAGE_URL = LIBRARY_URL.includes('studio-beta-scripts')
  ? LIBRARY_URL.replace('studio-beta-scripts', 'studio-beta-coverage')
  : LIBRARY_URL.replace(/\/api\/studio-scripts.*/, '/api/studio-beta-coverage');
const HEALTH_CHECK_URL = LIBRARY_URL.replace(/\/api\/studio.*/, '/api/studio-health-check');
// Drift jobs (weekly drift findings awaiting approval): shared service on the library's host.
const driftJobs = createJobsClient({ baseUrl: serviceUrlFrom(LIBRARY_URL), getSecret: () => LIBRARY_SECRET });
let coverageScan = { running: false, startedAt: null, finishedAt: null, log: [], result: null, error: null };
let liteScan = { running: false, startedAt: null, finishedAt: null, log: [], error: null };
const WORKFLOWS_FILE = path.join(REPO_ROOT, 'data', 'workflows.json');

// ---- Auto-record plans for Academy curriculum lessons (To Record tab). Kept apart from the
// coverage workflows, whose store only knows the 6 app modules. Committed to the repo so the team
// gets the prepared plans on update instead of each machine spending ~10 Claude calls per lesson.
const ACADEMY_PLANS_FILE = path.join(REPO_ROOT, 'data', 'academy-plans.json');
const academyPlanKey = (module, title) => `${String(module || '').toLowerCase()}::${String(title || '').toLowerCase().replace(/^how[\s-]+to[\s-]+/, '').replace(/[^a-z0-9]+/g, '')}`;
function readAcademyPlans() { try { return JSON.parse(fs.readFileSync(ACADEMY_PLANS_FILE, 'utf8')); } catch { return {}; } }
function writeAcademyPlan(key, entry) {
  const all = readAcademyPlans(); all[key] = entry; // re-read first: other writers may have added entries
  fs.mkdirSync(path.dirname(ACADEMY_PLANS_FILE), { recursive: true });
  fs.writeFileSync(ACADEMY_PLANS_FILE, JSON.stringify(all, null, 2) + '\n');
}
/** Dry-run a plan in Hadrius Academy with the real recorder (no data changes). Takes an AI slot so
 * it never shares a browser profile with a real Auto-record. Returns null when it passed, else why. */
async function rehearseAcademyPlan(module, title, plan, log) {
  while (!aiSlots.length) await new Promise((r) => setTimeout(r, 5000));
  const slot = aiSlots.shift();
  try {
    const { runAiRecord, slotProfileDir } = await loadAiRecord();
    const item = { title, module, start_route: plan.startRoute || plan.start_route || '/overview', description: plan.purpose || plan.summary || '', trigger: plan.trigger || '', steps: plan.steps || [], prerequisites: plan.prerequisites || [] };
    const r = await runAiRecord(item, { onLog: (l) => { if (/rehearsal|✓|!|fail|gave up/i.test(l)) log(`    ${String(l).trim().slice(0, 180)}`); }, profileDir: slotProfileDir(slot), plan, rehearsal: true });
    return r?.rehearsal?.ok ? null : 'the rehearsal did not finish';
  } catch (e) {
    return `rehearsal failed: ${String(e?.message || e).replace(/\s+/g, ' ').slice(0, 220)}`;
  } finally {
    aiSlots.push(slot); pumpAiQueue();
  }
}
const academyPlanJob = { running: false, startedAt: 0, done: 0, total: 0, ready: 0, current: null, log: [] };
async function prepareAcademyPlans({ fresh = false, modules = null, rehearseOnly = false } = {}) {
  if (academyPlanJob.running) return;
  Object.assign(academyPlanJob, { running: true, startedAt: Date.now(), done: 0, total: 0, ready: 0, current: null, log: [] });
  const log = (l) => { academyPlanJob.log.push(l); console.log(`[academy-plans] ${l}`); };
  try {
    // A fresh read of 8 tabs can hit Google's rate limit (429); the cached list is fine for this.
    let data;
    try { data = await getAcademyLessons({ fresh: true }); }
    catch (e) { log(`fresh sheet read failed (${String(e.message || e).slice(0, 80)}); using the cached lesson list`); data = await getAcademyLessons({ fresh: false, maxAgeMs: 24 * 3600e3 }); }
    const have = readAcademyPlans();
    const todo = [];
    for (const m of data.modules) {
      if (m.noPlans) continue; // Onboarding: cross-module checklist, its lessons are planned on their module tabs
      if (modules && !modules.some((x) => x.toLowerCase() === m.module.toLowerCase())) continue;
      for (const l of m.lessons) {
        if (l.link) continue;
        const prev = have[academyPlanKey(m.module, l.title)];
        // Planned before rehearsal existed (or with a plan that passed the code check): rehearse it.
        if (rehearseOnly ? (prev && !prev.blocker && !prev.verified) : (fresh || !prev || (!prev.blocker && !prev.verified))) todo.push({ module: m.module, title: l.title, prev: prev && !prev.blocker && !fresh ? prev : null });
      }
    }
    academyPlanJob.total = todo.length;
    log(`${todo.length} lesson(s) to plan`);
    for (const { module, title, prev } of todo) {
      academyPlanJob.current = `${module}: ${title}`;
      try {
        if (prev) {
          const blocker = await rehearseAcademyPlan(module, title, prev.plan, log);
          writeAcademyPlan(academyPlanKey(module, title), { ...prev, blocker, verified: !blocker, rehearsedAt: new Date().toISOString() });
          if (!blocker) academyPlanJob.ready++;
          log(`${blocker ? '✗' : '✓'} ${module}: ${title}${blocker ? ` (${blocker})` : ' (rehearsed)'}`);
          academyPlanJob.done++; continue;
        }
        let plan = await generatePlanFromIdea({ userPrompt: `${title} in ${module}. Run in the Hadrius Academy company.` });
        for (let k = 0; k < 4 && autoRecordBlocker(plan); k++) {
          const en = await generatePlanFromIdea({
            userPrompt: `${title} in ${module}`,
            previousPlan: { title, module, startRoute: plan.startRoute || plan.start_route, summary: plan.summary || plan.purpose, steps: Array.isArray(plan.steps) ? plan.steps : [] },
            clarification: 'Inspect the codebase for this specific workflow and formulate an exhaustive, granular step-by-step walkthrough plan referencing exact visible button labels, fields, and dialog controls.',
          });
          if (en) plan = en;
        }
        let blocker = autoRecordBlocker(plan), rehearsedAt = null;
        // A plan read from the code isn't proof the recorder can do it (drag-only controls, a
        // feature off for Hadrius Academy, missing data), so dry-run it for real before offering it.
        if (!blocker) { academyPlanJob.current = `${module}: ${title} (rehearsing)`; blocker = await rehearseAcademyPlan(module, title, plan, log); rehearsedAt = new Date().toISOString(); }
        writeAcademyPlan(academyPlanKey(module, title), { module, title, plan: { ...plan, title }, blocker, verified: !blocker, rehearsedAt, preparedAt: new Date().toISOString(), preparedBy: WHOAMI });
        if (!blocker) academyPlanJob.ready++;
        log(`${blocker ? '✗' : '✓'} ${module}: ${title}${blocker ? ` (${blocker})` : ''}`);
      } catch (e) {
        log(`✗ ${module}: ${title} (error: ${String(e?.message || e).slice(0, 120)})`);
      }
      academyPlanJob.done++;
    }
  } catch (e) {
    log(`stopped: ${String(e?.message || e).slice(0, 200)}`);
  } finally {
    academyPlanJob.running = false; academyPlanJob.current = null;
    log(`finished: ${academyPlanJob.ready} of ${academyPlanJob.total} ready to auto-record`);
  }
}
const MANUAL_LINKS_FILE = path.join(REPO_ROOT, 'data', 'manual-links.json');
const DISMISSED_WORKFLOWS_FILE = path.join(REPO_ROOT, 'data', 'dismissed-workflows.json');

let cachedCoverage = { at: 0, data: null };
function invalidateCoverageCache() {
  cachedCoverage = { at: 0, data: null };
}
async function getCachedCoverage({ maxAgeMs = 90000, fresh = false } = {}) {
  if (!fresh && cachedCoverage.data && (Date.now() - cachedCoverage.at < maxAgeMs)) {
    return cachedCoverage.data;
  }
  const data = await libraryFetch('GET', null, null, COVERAGE_URL);
  cachedCoverage = { at: Date.now(), data };
  return data;
}

function candSlug(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 140);
}

// The plan proper — what the shared library stores on each candidate row so every install sees the
// same steps without a git pull. Coverage state (status, linked script, dismissed) is deliberately
// not part of it; that lives in the row's own columns.
const PLAN_FIELDS = ['purpose', 'startRoute', 'steps', 'sources', 'prerequisites', 'provisionable', 'blockerReason', 'suggestedSetupSteps', 'fileFixtureKind', 'evidence', 'trigger', 'priority', 'grounding'];

// Auto-record only makes sense when every step was verified against the source: a step the
// planner could not pin to an exact control is exactly where the browser agent gets stuck. The
// same rule gates the button in the panel and the /workflows/ai-record endpoint.
function autoRecordBlocker(wf) {
  const steps = Array.isArray(wf?.steps) ? wf.steps : [];
  if (steps.length < 3) return 'the plan has fewer than 3 steps';
  if (wf?.provisionable === 'structurally-blocked') return 'its prerequisites cannot be set up in this environment';
  const g = wf?.grounding;
  if (!g) return 'the plan has not been verified against the codebase yet — open View plan and run Enhance';
  if (g.confidence !== 'high') return `the plan is only ${g.confidence || 'partially'}-confidence`;
  if (Array.isArray(g.unverified) && g.unverified.length) return `${g.unverified.length} step(s) could not be pinned to an exact control`;
  return null;
}
function planPayload(wf) {
  if (!wf || !Array.isArray(wf.steps) || !wf.steps.length) return null;
  const plan = {};
  for (const f of PLAN_FIELDS) if (wf[f] !== undefined) plan[f] = wf[f];
  return plan;
}
// Keys whose local-only plan this process has already pushed to the shared library, so a busy
// panel polling GET /workflows doesn't re-upload the same plans every 90 seconds.
const pushedPlanKeys = new Set();

/** True when the shared row carries a plan that is newer than what this machine has locally. */
function sharedPlanIsNewer(sharedItem, localWf) {
  if (!sharedItem?.plan?.steps?.length) return false;
  if (!localWf?.steps?.length) return true;
  const sharedAt = Date.parse(sharedItem.plan_updated_at || '') || 0;
  const localAt = Date.parse(localWf.planUpdatedAt || '') || 0;
  return sharedAt > localAt;
}

function readManualLinks() {
  try { return fs.existsSync(MANUAL_LINKS_FILE) ? JSON.parse(fs.readFileSync(MANUAL_LINKS_FILE, 'utf8')) : []; }
  catch (_) { return []; }
}
function writeManualLinks(links) {
  try {
    fs.mkdirSync(path.dirname(MANUAL_LINKS_FILE), { recursive: true });
    fs.writeFileSync(MANUAL_LINKS_FILE, JSON.stringify(links, null, 2));
  } catch (_) {}
}

function readDismissedWorkflows() {
  try { return fs.existsSync(DISMISSED_WORKFLOWS_FILE) ? JSON.parse(fs.readFileSync(DISMISSED_WORKFLOWS_FILE, 'utf8')) : []; }
  catch (_) { return []; }
}
function writeDismissedWorkflows(list) {
  try {
    fs.mkdirSync(path.dirname(DISMISSED_WORKFLOWS_FILE), { recursive: true });
    fs.writeFileSync(DISMISSED_WORKFLOWS_FILE, JSON.stringify(list, null, 2));
  } catch (_) {}
}

// ---- Claude CLI login state. Every AI feature shells out to `claude`, whose OAuth login is separate
// from the desktop app's and expires silently. Check it cheaply (~0.2s) and cache, so the panel can
// show the fix up front and jobs fail fast with it instead of a bare OAuth error deep in a log.
// Claude is Studio's only AI provider, so these are the errors every AI feature shows when it can't run.
const CLAUDE_LOGIN_HINT = CLAUDE_NOT_CONNECTED_MSG;
const CLAUDE_MISSING_HINT = CLAUDE_MISSING_MSG;
let claudeAuth = { loggedIn: null, checkedAt: 0, detail: null };
function checkClaudeAuth({ maxAgeMs = 60000 } = {}) {
  if (Date.now() - claudeAuth.checkedAt < maxAgeMs) return Promise.resolve(claudeAuth);
  return new Promise((resolve) => {
    const child = execFile('claude', ['auth', 'status'], { timeout: 10000, env: claudeEnv() }, (err, stdout) => {
      let loggedIn = null, detail = null;
      if (err?.code === 'ENOENT') { loggedIn = false; detail = CLAUDE_MISSING_HINT; }
      else {
        try { loggedIn = !!JSON.parse(stdout).loggedIn; } catch { loggedIn = err ? false : null; }
        if (loggedIn === false) detail = CLAUDE_LOGIN_HINT;
      }
      claudeAuth = { loggedIn, checkedAt: Date.now(), detail };
      resolve(claudeAuth);
    });
    child.stdin?.end();
  });
}
/** Append the fix to an auth failure message and flip the cached state so the panel's banner appears. */
function withAuthHint(msg) {
  const s = String(msg);
  if (s.startsWith("Claude isn't connected")) return s;
  if (!isClaudeAuthError(s)) return s;
  claudeAuth = { loggedIn: false, checkedAt: Date.now(), detail: CLAUDE_LOGIN_HINT };
  return `${s} — ${CLAUDE_LOGIN_HINT}`;
}
/** Throw with the fix if the CLI is signed out — call before starting anything that needs `claude`. */
async function requireClaudeAuth() {
  const a = await checkClaudeAuth({ maxAgeMs: 0 });
  if (a.loggedIn === false) throw new Error(a.detail || CLAUDE_LOGIN_HINT);
}
/** Same check for every AI call, but cached: a known-good login is re-checked at most once a minute,
 *  a known-bad one every call (so signing in takes effect on the very next try). */
async function ensureClaudeConnected() {
  const a = await checkClaudeAuth({ maxAgeMs: claudeAuth.loggedIn === false ? 0 : 60000 });
  if (a.loggedIn === false) { const e = new Error(a.detail || CLAUDE_LOGIN_HINT); e.claudeNotConnected = true; throw e; }
}

// ---- hadrius-codebase MCP connection state — separate from the Claude CLI login above: this is
// its own OAuth session (`claude mcp login hadrius-codebase`), so a signed-in `claude` CLI can
// still have a dead/disconnected codebase MCP, silencing every source-grounded plan and consult.
const CODEBASE_MCP_LOGIN_HINT = 'The hadrius-codebase MCP isn\'t connected. In a terminal run:  claude mcp login hadrius-codebase   (finish the browser prompt), then try again — no restart needed.';
const CODEBASE_MCP_MISSING_HINT = 'The hadrius-codebase MCP isn\'t registered with the Claude CLI. In a terminal run:  claude mcp add --transport http hadrius-codebase https://mcp.hadriusapi.com/codebase --scope user';
// ---- App version + "is this install behind origin/main" — shown under the wordmark in the panel
// header. Base number reads package.json (a hand-maintained string nobody reliably bumps — it sat
// at "0.1.0" through dozens of real feature commits), so it's suffixed with the commit count and
// short SHA (standard semver build-metadata syntax: 0.1.0+142.a3f9c1d) computed from git below —
// that part changes on every single commit with no manual step, so the header always moves even
// when package.json's own number doesn't.
const PACKAGE_VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version || '0.0.0'; }
  catch { return '0.0.0'; }
})();
let LOCAL_VERSION = PACKAGE_VERSION;

function execGit(args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd: REPO_ROOT, timeout: 20000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || err.message).split('\n')[0]));
      resolve(stdout.trim());
    });
  });
}

// Runs once at startup — not a git checkout yet (a zip install before the first update.sh run)
// just leaves LOCAL_VERSION as the bare package.json number.
(async () => {
  try {
    const [count, sha] = await Promise.all([execGit(['rev-list', '--count', 'HEAD']), execGit(['rev-parse', '--short', 'HEAD'])]);
    LOCAL_VERSION = `${PACKAGE_VERSION}+${count}.${sha}`;
  } catch (_) {}
})();

let updateState = { checkedAt: 0, upToDate: null, latestVersion: null, commitsBehind: null, detail: null };
/** Compares local HEAD to origin/main by commit SHA, not just package.json's version string — a
 * real change can land without a version bump, and we'd rather say "5 commits behind" honestly
 * than nothing at all. */
async function checkForUpdate({ maxAgeMs = 5 * 60000 } = {}) {
  if (Date.now() - updateState.checkedAt < maxAgeMs) return updateState;
  // A zip install has no .git, so git can't compare it with origin/main. It's always worth
  // updating (update.sh turns the folder into a git clone in place, keeping .env), so offer the
  // one-click update instead of "fatal: not a git repository".
  if (!fs.existsSync(path.join(REPO_ROOT, '.git'))) {
    updateState = { checkedAt: Date.now(), upToDate: false, latestVersion: null, commitsBehind: null, notGit: true, detail: null };
    return updateState;
  }
  try {
    await execGit(['fetch', 'origin', 'main', '--quiet']);
    const [localSha, remoteSha] = await Promise.all([execGit(['rev-parse', 'HEAD']), execGit(['rev-parse', 'origin/main'])]);
    const upToDate = localSha === remoteSha;
    let latestVersion = null, commitsBehind = 0;
    if (!upToDate) {
      commitsBehind = parseInt(await execGit(['rev-list', '--count', `${localSha}..origin/main`]), 10) || 0;
      try { latestVersion = JSON.parse(await execGit(['show', 'origin/main:package.json'])).version || null; } catch (_) {}
    }
    updateState = { checkedAt: Date.now(), upToDate, latestVersion, commitsBehind, detail: null };
  } catch (e) {
    // Offline, no network, or not a git checkout yet (zip install before the first update.sh run)
    // — say "couldn't check" rather than false-alarming "update available".
    updateState = { checkedAt: Date.now(), upToDate: null, latestVersion: null, commitsBehind: null, detail: String(e.message || e).slice(0, 160) };
  }
  return updateState;
}

let codebaseMcpState = { connected: null, checkedAt: 0, detail: null };
function checkCodebaseMcp({ maxAgeMs = 60000 } = {}) {
  if (Date.now() - codebaseMcpState.checkedAt < maxAgeMs) return Promise.resolve(codebaseMcpState);
  return new Promise((resolve) => {
    // Probe hadrius-codebase directly via `claude mcp get hadrius-codebase` (~1s) rather than
    // `claude mcp list` (10-15s+), which health-checks 60+ other configured third-party servers
    // and regularly exceeded the 15s timeout, truncating stdout before hadrius-codebase was parsed.
    const child = execFile('claude', ['mcp', 'get', 'hadrius-codebase'], { timeout: 15000, env: claudeEnv() }, (err, stdout, stderr) => {
      let connected = null, detail = null;
      if (err?.code === 'ENOENT') { connected = false; detail = CLAUDE_MISSING_HINT; }
      else {
        const out = `${stdout || ''}\n${stderr || ''}`;
        if (/No MCP server named/i.test(out)) {
          connected = false;
          detail = CODEBASE_MCP_MISSING_HINT;
        } else {
          connected = /✔|connected/i.test(out) && !/✗|✘|failed|disconnected|needs authentication/i.test(out);
          if (!connected) detail = CODEBASE_MCP_LOGIN_HINT;
        }
      }
      codebaseMcpState = { connected, checkedAt: Date.now(), detail };
      resolve(codebaseMcpState);
    });
    child.stdin?.end();
  });
}

// ai-record.mjs compiles its in-page helpers with new Function() at import time, so a bad edit there
// (e.g. an unescaped regex inside the template string) throws on load — and without this wrapper that
// surfaced as a cryptic per-workflow "Invalid regular expression" on every plan and every job. Name
// the real cause instead, and check once at startup so it shows in the bridge log immediately.
async function loadAiRecord() {
  try { return await import('./ai-record.mjs'); }
  catch (e) { throw new Error(`tools/ai-record.mjs failed to load (fix the file, then restart the bridge): ${String(e?.message || e).split('\n')[0]}`); }
}
loadAiRecord().then(() => console.log('ai-record.mjs loaded OK')).catch((e) => console.error('!!', e.message));

/** Same sanitizer the side panel uses for script names (extension/sidepanel.js safeName). */
function safeName(name) { return String(name || 'untitled').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'untitled'; }

/** Fetch one library script by name, or null. */
async function libraryGetByName(name) {
  try { const r = await libraryFetch('GET', { name }); return r.item || (Array.isArray(r.items) ? r.items.find((i) => i.name === name) : null) || null; }
  catch { return null; }
}

/** Pylon article id -> { scriptName, driveVideoUrl }, for the panel's Recorded tab "Load script"
 * button and its Google Drive video link. Includes scripts stored in the shared Neon library
 * created by teammates, matching by pylonArticleId or normalized title/name slug. */
async function buildArticleScriptIndex(articles = []) {
  const index = new Map();
  const titleIndex = new Map();
  const libraryUpdated = new Map();   // shared library updated_at by script name (already in the list answer)
  const scriptsDir = path.join(REPO_ROOT, 'scripts');
  if (fs.existsSync(scriptsDir)) {
    for (const f of fs.readdirSync(scriptsDir)) {
      if (!f.endsWith('.script.json')) continue;
      try {
        const s = JSON.parse(fs.readFileSync(path.join(scriptsDir, f), 'utf8'));
        const sName = s.name || f.replace('.script.json', '');
        const entry = { scriptName: sName, driveVideoUrl: s.driveVideoUrl || null };
        if (s.pylonArticleId) index.set(String(s.pylonArticleId), entry);
        if (s.title) titleIndex.set(candSlug(s.title), entry);
        titleIndex.set(candSlug(sName), entry);
      } catch (_) {}
    }
  }

  // Also query the shared Neon library so teammate scripts link automatically
  if (LIBRARY_SECRET) {
    try {
      const remote = await libraryFetch('GET');
      const remoteItems = remote?.items || [];
      for (const item of remoteItems) {
        const sName = item.name;
        if (!sName || isInternalRecord(sName)) continue;
        const entry = { scriptName: sName, driveVideoUrl: item.driveVideoUrl || null };
        if (item.updated_at) libraryUpdated.set(sName, { at: item.updated_at, by: item.updated_by || null });
        if (item.title) {
          const slug = candSlug(item.title);
          if (!titleIndex.has(slug)) titleIndex.set(slug, entry);
        }
        const nameSlug = candSlug(sName);
        if (!titleIndex.has(nameSlug)) titleIndex.set(nameSlug, entry);
      }
    } catch (_) {}
  }

  // Fallback: match any unlinked articles by title or name slug
  for (const article of articles) {
    const artId = String(article.id);
    if (!index.has(artId)) {
      const artSlug = candSlug(article.title);
      const match = titleIndex.get(artSlug);
      if (match) {
        index.set(artId, match);
      }
    }
  }
  for (const entry of new Set([...index.values(), ...titleIndex.values()])) {
    const lib = libraryUpdated.get(entry.scriptName);
    entry.libraryUpdatedAt = lib?.at || null; entry.libraryUpdatedBy = lib?.by || null;
  }

  return index;
}

/**
 * A recipe-backed script has no steps to read a startUrl from, so any caller that builds one from
 * scratch (or from stale in-memory state — see the panel's toScript()) can end up sending null.
 * render.sh doesn't care (from-recipe.mjs ignores environment entirely), but there's no reason to
 * let a known-good value get overwritten with null in the library/local mirror. Best-effort: keep
 * whatever the script already had if the caller didn't supply one.
 */
async function backfillRecipeStartUrl(script) {
  if (script.environment?.startUrl) return script;
  if (!findRecipeForScriptName(safeName(script.name))) return script;
  const prior = (await libraryGetByName(safeName(script.name)))?.script?.environment?.startUrl;
  if (prior) script.environment = { ...(script.environment || {}), startUrl: prior };
  return script;
}

/**
 * Save a script to the shared library and mirror it into scripts/ so render.sh / cron can use it
 * offline. Single place for that pairing — used by the /library route and the AI recorder.
 */
// The panel's editor copy (toScript) has no idea a script was published — it never carries the
// Pylon article / Drive video links written onto the saved script afterwards. Saving it (the Save
// button, or the save every render does) replaced the stored script wholesale and dropped those
// links: the Recorded tab lost its "Load script" / Drive links, and the next render couldn't find
// the Drive file to update in place. Keep whatever the saved copy already had unless the incoming
// script sets the field itself.
// engine and motionPublish ride along too (M6): the classic editor's copy does not know a script became a Motion video,
// and a Save from it must not drop the mark drift and the Studio page read.
const PUBLISH_LINK_FIELDS = ['pylonArticleId', 'pylonArticleUrl', 'driveVideoId', 'driveVideoUrl', 'engine', 'motionPublish'];
async function carryOverPublishLinks(script) {
  // A Spanish translation (and its own Drive link) rides on the same script; an older panel's save
  // without it must not drop it either (tools/translation.mjs carryOverTranslations).
  const translationLinksSet = script.translations && Object.values(script.translations).every((t) => t?.driveVideoId !== undefined);
  if (PUBLISH_LINK_FIELDS.every((f) => script[f] !== undefined) && translationLinksSet) return;
  let existing = null;
  try {
    const local = path.join(REPO_ROOT, 'scripts', `${script.name}.script.json`);
    if (fs.existsSync(local)) existing = JSON.parse(fs.readFileSync(local, 'utf8'));
  } catch (_) {}
  if (!existing && LIBRARY_SECRET) existing = (await libraryGetByName(script.name))?.script || null;
  if (!existing) return;
  for (const f of PUBLISH_LINK_FIELDS) {
    if (script[f] === undefined && existing[f] !== undefined) script[f] = existing[f];
  }
  carryOverTranslations(script, existing);
}

// ---- recording screenshots, shared through Drive (tools/gdrive.mjs) ----
// The library carries a script's narration and captions, but its slides live only on the disk of
// whoever recorded it. Every save mirrors them to Drive, and a render on any other machine pulls the
// missing ones down first — so anyone can render anyone's shared script.
const recordingIdOf = (script) => String(script?.recording?.id || '').replace(/[^\w-]+/g, '');
const recordingDirOf = (id) => path.join(REPO_ROOT, 'out', '_recordings', id);
const recordingFilesOf = (script) => [...new Set((script?.steps || [])
  .filter((st) => st?.capture !== false && st?.media?.pre).map((st) => path.basename(st.media.pre)))];

// One upload at a time: they're background work, and two saves of the same new recording racing to
// create its Drive folder would each make one.
let recordingUploadChain = Promise.resolve();
function queueRecordingUpload(script) {
  const id = recordingIdOf(script);
  const files = recordingFilesOf(script);
  if (!id || !files.length || !googleDriveConfigured() || !fs.existsSync(recordingDirOf(id))) return recordingUploadChain;
  recordingUploadChain = recordingUploadChain.then(async () => {
    try {
      const sent = await googleDriveUploadRecording(id, recordingDirOf(id), files);
      if (sent) console.log(`[recordings] uploaded ${sent} screenshot(s) for "${script.name}" to Drive`);
    } catch (e) { console.warn(`[recordings] Drive upload for "${script.name}" failed: ${String(e?.message || e)}`); }
  });
  return recordingUploadChain;
}

/** Pull any of the script's screenshots this machine doesn't have. Returns how many came down. */
async function fetchRecordingFromDrive(script) {
  const id = recordingIdOf(script);
  if (!id || !googleDriveConfigured()) return 0;
  return googleDriveDownloadRecording(id, recordingDirOf(id), recordingFilesOf(script));
}

// Scripts saved before this existed only have their screenshots on the recorder's machine; push
// every local one up once at startup (already-uploaded files are skipped by name, so it's cheap).
function backfillRecordingUploads() {
  const dir = path.join(REPO_ROOT, 'scripts');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.script.json')); } catch { return; }
  for (const n of names) {
    try { queueRecordingUpload(JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'))); } catch (_) {}
  }
}

// ---- PR drift flags (tools/pr-watch.mjs) ----
// All flags live in one reserved library record, so every coworker's panel gets them in a single
// fetch without a backend change. Only the machine with PR_WATCH_USER set polls GitHub; everyone
// reads the record, and anyone can dismiss a flag.
const DRIFT_DOC_NAME = '_studio-drift-flags';
// Reserved library records (drift flags, team voices, ...) share this prefix; they aren't walkthroughs.
const isInternalRecord = (name) => String(name || '').startsWith('_studio-');
const PR_WATCH_USER = (process.env.PR_WATCH_USER || '').trim();
const PR_WATCH_INTERVAL_MS = 10 * 60 * 1000;

async function loadDriftFlags() {
  const doc = (await libraryGetByName(DRIFT_DOC_NAME))?.script?.drift;
  return doc && doc.scripts ? doc : { scripts: {} };
}
async function saveDriftFlags(doc) {
  await libraryFetch('POST', null, {
    script: { name: DRIFT_DOC_NAME, title: 'Studio drift flags (internal)', steps: [], drift: { ...doc, updatedAt: new Date().toISOString() } },
    updated_by: WHOAMI,
  });
}

const prWatchScriptCache = new Map(); // name -> { updated_at, script }
async function loadAllLibraryScripts() {
  const list = (await libraryFetch('GET'))?.items || [];
  const out = [];
  for (const item of list) {
    if (!item.name || isInternalRecord(item.name)) continue;
    const cached = prWatchScriptCache.get(item.name);
    if (cached && cached.updated_at === item.updated_at) { out.push(cached.script); continue; }
    const full = await libraryGetByName(item.name);
    if (!full?.script) continue;
    prWatchScriptCache.set(item.name, { updated_at: item.updated_at, script: full.script });
    out.push(full.script);
  }
  return out;
}

let prWatchRunning = false;
async function prWatchTick() {
  if (prWatchRunning || !LIBRARY_SECRET) return;
  prWatchRunning = true;
  try {
    const r = await runPrWatch({
      user: PR_WATCH_USER,
      statePath: path.join(REPO_ROOT, 'out', '_pr-watch-state.json'),
      mirrorDir: path.join(REPO_ROOT, 'out', '_frontend-mirror'),
      loadScripts: loadAllLibraryScripts, loadFlags: loadDriftFlags, saveFlags: saveDriftFlags,
    });
    if (r.prs) console.log(`[pr-watch] checked ${r.prs} merged PR(s) in ${FRONTEND_REPO}; ${r.flagged} new flag(s)`);
    if (r.flaggedScripts?.length) driftPrTriggerEnqueue(r.flaggedScripts);
  } catch (e) { console.warn(`[pr-watch] ${String(e?.message || e)}`); }
  finally { prWatchRunning = false; }
}

async function saveScript(script, extra = {}) {
  // Capture the real display title BEFORE sanitizing name into a filename-safe slug — safeName()
  // turns any non-word character (including an apostrophe) into a hyphen, so "policy's" became the
  // slug "policy-s", and every downstream reader that falls back to script.name (the video title
  // card, the Pylon article title) rendered it as "Policy S" instead of "Policy's".
  if (!script.title) script.title = script.name;
  script.name = safeName(script.name);
  await carryOverPublishLinks(script);
  await backfillRecipeStartUrl(script);
  const out = await libraryFetch('POST', null, { ...extra, script, updated_by: WHOAMI });
  try { fs.mkdirSync(path.join(REPO_ROOT, 'scripts'), { recursive: true }); fs.writeFileSync(path.join(REPO_ROOT, 'scripts', `${out.item.name}.script.json`), JSON.stringify(script, null, 2)); } catch (_) {}
  queueRecordingUpload(script);
  return out;
}

const TAXONOMY_PATH = path.join(REPO_ROOT, 'tools/coverage-taxonomy.json');
/**
 * A class-C/B workflow with a finished Phase 1 recipe (tools/recipe-*.mjs) can't be usefully
 * AI-recorded: its own precondition is consumed by the recording, so a captured replay breaks the
 * next time it runs (see render.sh's identical lookup, and README's "Phase 1 recipes" section).
 * Read fresh every call — the taxonomy is hand-edited between renders, not just at bridge startup.
 */
function findDoneRecipe(key) {
  if (!key) return null;
  try {
    const d = JSON.parse(fs.readFileSync(TAXONOMY_PATH, 'utf8'));
    const rec = d.items.find((i) => i.key === key && i.status === 'done' && i.recipe)?.recipe;
    if (!rec) return null;
    return fs.existsSync(path.resolve(REPO_ROOT, rec)) ? rec : null;
  } catch { return null; }
}
/** Same lookup, keyed by script name instead of coverage key — mirrors render.sh's own match exactly. */
function findRecipeForScriptName(name) {
  if (!name) return null;
  try {
    const d = JSON.parse(fs.readFileSync(TAXONOMY_PATH, 'utf8'));
    const n = String(name).toLowerCase();
    const rec = d.items.find((i) => i.status === 'done' && i.recipe && i.key.toLowerCase().endsWith(n))?.recipe;
    if (!rec) return null;
    return fs.existsSync(path.resolve(REPO_ROOT, rec)) ? rec : null;
  } catch { return null; }
}

/**
 * Is "Create with AI" allowed to run for this workflow? Opt-in by design: the agent burns 20-40
 * browser turns per attempt, and an unvetted workflow usually spends all of them discovering a
 * blocker a human would have seen instantly. So the default is "unvalidated" — no button, record it
 * by hand — and a workflow only becomes eligible once someone has actually seen it work.
 *
 *   ok           explicit ai_record:"ok" in the taxonomy, or a finished Phase 1 recipe (those never
 *                drive a browser at all — the job short-circuits to writing the trigger stub)
 *   blocked      explicit ai_record:"blocked" (ai_note says why), or tagged `file`: the agent's whole
 *                action set is click/type/press/wait, so an <input type="file"> is unreachable
 *   unvalidated  nobody has confirmed it works yet — treated as manual-only
 */
function aiRecordEligibility(key) {
  if (!key) return { mode: 'unvalidated', note: null };
  try {
    const d = JSON.parse(fs.readFileSync(TAXONOMY_PATH, 'utf8'));
    const it = d.items.find((i) => i.key === key);
    if (!it) return { mode: 'unvalidated', note: null };
    if (it.ai_record === 'ok' || it.ai_record === 'blocked') return { mode: it.ai_record, note: it.ai_note || null };
    if (it.status === 'done' && it.recipe) return { mode: 'ok', note: `Runs from its own recipe (${it.recipe}) — no browser driving.` };
    // `file`-tagged workflows used to be auto-blocked, because the agent's action set could not
    // reach a file picker at all. It can now (tools/upload-fixtures.mjs), so the mechanical barrier
    // is gone — but "can attach a file" is not "can finish the workflow", so they fall back to
    // unvalidated like anything else nobody has watched succeed yet.
    return { mode: 'unvalidated', note: null };
  } catch { return { mode: 'unvalidated', note: null }; }
}

/**
 * The shared coverage table may hold rows from older, broader scans. Filter every response to the
 * allow-list (tools/coverage-scan.mjs ALLOWED_MODULES) and recompute the summary from what's left,
 * so the panel's badge, progress bar and list all agree — and hand the panel the list to group by.
 */
// ---- Workflow plans: a source-code-derived, step-by-step plan per coverage item, generated in the
// background as soon as a workflow appears (after a scan, or on first panel load) so Create with AI
// and Record this both have it ready. The shared coverage API drops unknown fields, so plans live
// here (.coverage-plans.json) and are merged into /coverage responses.
const PLANS_FILE = path.join(REPO_ROOT, '.coverage-plans.json');
let plans = {}; // key -> { plan, generatedAt, title, model }
try { plans = JSON.parse(fs.readFileSync(PLANS_FILE, 'utf8')); } catch (_) {}
function savePlans() { try { fs.writeFileSync(PLANS_FILE, JSON.stringify(plans, null, 2)); } catch (e) { console.warn('could not save plans:', e.message); } }
// `model` is recorded because a plan's worth depends entirely on who wrote it: Claude here has the
// read-only hadrius-codebase MCP and derives steps from real source, but which Claude model (and how
// many tool turns it took) still varies. Without this field a cache of mixed provenance looks uniform, and "regenerate
// the weak ones" has no answer but the timestamps.
function setPlan(key, plan, title) { plans[key] = { plan, generatedAt: new Date().toISOString(), title, model: plan?.model || null, turns: plan?.turns ?? null }; savePlans(); }

const PLAN_CONCURRENCY = 2;
const planQueue = []; // items
const planQueued = new Set(); // keys in queue or in flight
let planActive = 0;
const planFailed = {}; // key -> error (last attempt)
function queuePlans(items) {
  let n = 0;
  for (const it of items) {
    // it.status only reads "dismissed" when the item ALSO has no matched script — once any script
    // is matched (even the wrong one, from the remote service's own fuzzy fallback), status
    // reflects that script's health instead, and a dismissed item would keep having plans
    // (re)generated for it forever. it.dismissed is the actual, reliable flag.
    if (!it?.key || plans[it.key] || planQueued.has(it.key) || it.dismissed) continue;
    planQueued.add(it.key); planQueue.push(it); n++;
  }
  if (n) pumpPlanQueue();
  return n;
}
function pumpPlanQueue() {
  while (planActive < PLAN_CONCURRENCY && planQueue.length) {
    const it = planQueue.shift();
    planActive++;
    (async () => {
      try {
        const { planFromCodebase } = await loadAiRecord();
        const plan = await planFromCodebase(it);
        setPlan(it.key, plan, it.title);
        delete planFailed[it.key];
        const grounded = (plan.turns ?? 0) > 1; // 1 turn = answered without opening the repo
        console.log(`plan ready: ${it.title} (${plan.steps?.length || 0} steps, ${plan.model || '?'}, ${plan.turns ?? '?'} turns)${grounded ? '' : '  <-- NOT codebase-grounded'}`);
      } catch (e) {
        planFailed[it.key] = withAuthHint(e?.message || e);
        console.warn(`plan failed: ${it.title}: ${planFailed[it.key]}`);
      } finally {
        planQueued.delete(it.key); planActive--;
        pumpPlanQueue();
      }
    })();
  }
}
const planStatus = () => ({ running: planActive, queued: planQueue.length, ready: Object.keys(plans).length, failed: Object.keys(planFailed).length });

function filterCoverage(cov) {
  const items = (cov.items || [])
    .map((it) => ({ ...it, module: canonicalModule(it.module) }))
    .filter((it) => it.module)
    .map((it) => ({ ...it, plan: plans[it.key]?.plan || null, plan_at: plans[it.key]?.generatedAt || null, plan_pending: planQueued.has(it.key), plan_error: planFailed[it.key] || null }))
    .map((it) => { const e = aiRecordEligibility(it.key); return { ...it, ai_record: e.mode, ai_note: e.note }; });
  // ai_record only governs whether the AGENT may attempt a workflow — it says nothing about whether
  // the workflow is worth recording. A blocked one is still a real coverage gap a human can fill by
  // hand, so it stays in the list and in these totals; only an explicit dismiss removes it.
  //
  // Filter on it.dismissed, NOT it.status === 'dismissed': the remote service only reports that
  // status when an item ALSO has no matched script. Once any script is matched — even the wrong
  // one, via the service's own fuzzy fallback matching — status reflects that script's health
  // instead, and a genuinely-dismissed item would keep inflating the covered/untested/etc. totals
  // and never disappear from the panel's default view.
  const active = items.filter((it) => !it.dismissed);
  const count = (s) => active.filter((it) => it.status === s).length;
  // dismissed is items.length - active.length (the true count by the flag), not passed through from
  // cov.summary — the remote service's own summary field undercounts for the identical reason.
  const summary = { ...(cov.summary || {}), total: active.length, covered: count('covered'), attention: count('attention'), untested: count('untested'), missing: count('missing'), dismissed: items.length - active.length };
  const modules = ALLOWED_MODULES.filter((m) => items.some((it) => it.module === m));
  return { ...cov, items, summary, modules, allowed_modules: ALLOWED_MODULES, plans: planStatus() };
}

// ---- AI-driven recording: one job per coverage key, small concurrency queue so several can run
// side by side (each gets its own isolated browser + cloned login profile) without overloading
// the machine or the `claude` CLI.
const AI_RECORD_CONCURRENCY = 3;
const AI_JOB_TTL_MS = 30 * 60 * 1000; // finished jobs are reported for this long, then evicted
const aiJobs = new Map(); // key -> { state: 'queued'|'running'|'done'|'failed', startedAt, finishedAt, log, error, result, item, controller }
const aiQueue = [];
let aiActive = 0;

const aiBusy = (j) => j.state === 'queued' || j.state === 'running';
function aiLog(key, m) { const j = aiJobs.get(key); if (!j) return; j.log.push(m); if (j.log.length > 300) j.log.shift(); }
function evictAiJobs() {
  const cutoff = Date.now() - AI_JOB_TTL_MS;
  for (const [key, j] of aiJobs) if (!aiBusy(j) && j.finishedAt && Date.parse(j.finishedAt) < cutoff) aiJobs.delete(key);
}
function aiJobView(j, { full = false } = {}) {
  // The list view stays light; a single job's view returns the whole retained log so a failed run
  // can be diagnosed from its first turns, not just its last 40 lines.
  return { state: j.state, running: j.state === 'running', queued: j.state === 'queued', startedAt: j.startedAt, finishedAt: j.finishedAt, log: full ? j.log.slice() : j.log.slice(-40), error: j.error, result: j.result };
}

// Each concurrent job runs in its own persistent browser profile (.browser-profile-ai-<slot>) with
// its own Hadrius sign-in — never a copy of the renderer's profile, since Cognito's refresh-token
// rotation makes two profiles sharing one login invalidate each other.
const aiSlots = Array.from({ length: AI_RECORD_CONCURRENCY }, (_, i) => i + 1);

/** Write narration onto an AI-recorded script's steps with the same writer "Draft with AI" uses. */
async function narrateRecordedSteps(script, log) {
  log('Writing narration…');
  try {
    let lines = parseNarrationLines(await runClaudeCli(buildPrompt(script.steps, script.name)), script.steps.length, narrationStepLines(script.steps));
    if (Array.isArray(lines)) {
      lines = sanitizeNarrationLines(lines);
      script.steps.forEach((s, i) => { const l = String(lines[i] || '').trim(); if (l) s.narration = l; });
    }
  } catch (e) {
    log(`  (narration skipped — ${String(e?.message || e).slice(0, 400)}; use ✨ Draft with AI in the editor)`);
  }
}

// ---- "Re-record with AI" for a script a merged PR made outdated ----
// The whole workflow is re-recorded (later steps depend on earlier ones having really happened), in
// the same Hadrius Academy company in prod as every AI recording, from a plan written against the CURRENT frontend code and told
// exactly what the PRs removed. Then the new steps are lined up against the old ones: wherever a step
// is still the same action on the same control, its existing narration and caption are kept; only
// new or changed steps get freshly written narration. Every screenshot is new, so the video shows
// today's UI. The script is saved under its own name, keeping its Drive/Pylon links, so the next
// render updates the published video and article in place. It is NOT rendered automatically.

function startRouteOf(script) {
  const raw = script.environment?.startUrl || script.steps?.find((s) => s.url)?.url || '';
  try {
    const u = new URL(raw);
    u.searchParams.delete('company_id');
    return u.pathname + (u.searchParams.toString() ? `?${u.searchParams}` : '');
  } catch { return script.steps?.find((s) => s.route)?.route || '/'; }
}

const stepKey = (s) => `${s?.action || ''}|${String(s?.target?.name || s?.target?.text || s?.target?.label || s?.target?.placeholder || s?.value || '').trim().toLowerCase()}`;

/** Longest-common-subsequence pairing of old and new steps by action + control: [[oldIdx, newIdx]]. */
function alignSteps(oldSteps, newSteps, keyOf = stepKey) {
  const a = oldSteps.map(keyOf), b = newSteps.map(keyOf);
  const same = (i, j) => a[i] === b[j] && !a[i].endsWith('|'); // a step with no control never "matches"
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
    dp[i][j] = same(i, j) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  }
  const pairs = [];
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (same(i, j)) { pairs.push([i, j]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) i++; else j++;
  }
  return pairs;
}

async function runRepairJob(key, job, slot) {
  const { signal } = job.controller;
  const log = (m) => aiLog(key, m);
  const { name, reshoot } = job.item;
  const old = (await libraryGetByName(name))?.script;
  if (!old) throw new Error(`"${name}" isn't in the shared library`);
  const flags = (await loadDriftFlags()).scripts[name]?.flags || [];
  const item = { title: old.title || formatHumanTitle(old.name), description: old.description || '', start_route: startRouteOf(old) };
  const failure = (flags.length
    ? 'This walkthrough was recorded before the app changed. Merged frontend PRs removed UI it used:\n'
      + flags.map((f) => `- PR #${f.pr} "${f.prTitle}": ` + f.items.map((it) => `step ${it.step} used the ${it.kind === 'route' ? 'page' : 'label'} "${it.value}", which no longer exists`).join('; ')).join('\n')
    : 'This walkthrough is being re-recorded against the current UI.')
    + '\nPlan against the CURRENT code. Where an old step\'s control is gone, find what replaced it; keep the rest of the workflow the same.';
  const previous = (old.steps || []).map((s, i) => `${i + 1}. ${s.action} ${s.target?.name || s.target?.text || s.value || s.route || ''}${s.narration ? ` — "${s.narration}"` : ''}`).join('\n');

  const { runAiRecord, planFromCodebase, slotProfileDir, viewForLesson } = await loadAiRecord();
  // Re-record in the view (admin or employee) most of the lesson's pages were in, from a start page in that view:
  // the app keeps the view per browser, and the wrong one redirects every page of the lesson away.
  Object.assign(item, (({ view, startRoute }) => ({ view, start_route: startRoute }))(viewForLesson(old.steps, item.start_route)));
  let plan;
  if (reshoot) {
    // Re-shoot: follow the saved recording's own steps instead of re-planning the workflow, so the
    // take shows the same lesson on today's UI and the existing narration lines up again. The
    // recorder still asks the source code for a revised plan if it gets stuck on a step.
    plan = reshootPlan(old);
    if (!plan.steps.length) throw new Error('nothing to re-shoot: the saved recording has no named click or typing steps');
    log(`Re-shooting the saved recording's own steps (${plan.steps.length} actions, no re-planning)…`);
  } else {
    log('Planning from the current frontend code…');
    plan = await planFromCodebase(item, { signal, failure, previous });
    if (plan.exists === false) throw new Error(`the planner says this workflow no longer exists as recorded: ${plan.summary || 'no detail'}`);
  }
  signal.throwIfAborted();
  log('Re-recording in Hadrius Academy in prod…');
  const { script: fresh } = await runAiRecord(item, { onLog: log, signal, profileDir: slotProfileDir(slot), plan, endFrame: true });
  signal.throwIfAborted();
  // Every take ends on one more slide of the finished state, so the result of the last action is on screen
  // (each step's slide shows the page BEFORE its action). A re-shoot keeps it out of narration writing and
  // pairing: it is a slide for the lesson's own closing line. A fresh re-record narrates it as the closing beat.
  const endStep = reshoot && fresh.steps.at(-1)?.endFrame ? fresh.steps.pop() : null;

  fresh.name = old.name;
  // A re-shoot that comes out as the same lesson uses none of the freshly written narration: every line on it
  // is the lesson's own. So it is merged first, and narration is written only for a take that differs, whose
  // added steps need words for whoever reviews it.
  if (!reshoot) await narrateRecordedSteps(fresh, log);
  const pairs = alignSteps(old.steps || [], fresh.steps, reshoot ? reshootStepKey : stepKey);
  let merged = null;
  if (reshoot) {
    // Keep the take as recorded, next to its slides, so the merge below can be redone later without
    // recording the lesson again.
    const keepRaw = () => {
      try {
        fs.writeFileSync(path.join(REPO_ROOT, 'out', '_recordings', fresh.recording.id, 'reshoot-raw.json'),
          JSON.stringify({ name, at: new Date().toISOString(), savedRecordingId: old.recording?.id || null, steps: fresh.steps, endStep, exactPairs: pairs }, null, 1));
      } catch (e) { log(`  (could not keep the raw take: ${String(e?.message || e).slice(0, 120)})`); }
    };
    keepRaw();
    merged = reshootMerge(old.steps || [], fresh.steps, pairs, endStep);
    if (!reshootExact(merged)) {
      // The take is finished and its actions cannot be undone, so a failure to write narration (a Claude
      // usage limit, an outage) must not lose it.
      try { await narrateRecordedSteps(fresh, log); keepRaw(); merged = reshootMerge(old.steps || [], fresh.steps, pairs, endStep); }
      catch (e) { log(`  (narration for the added steps was not written: ${String(e?.message || e).slice(0, 160)})`); }
    }
    fresh.steps = merged.steps;
  } else for (const [i, j] of pairs) {
    if (old.steps[i].narration) fresh.steps[j].narration = old.steps[i].narration;
    if (old.steps[i].caption) fresh.steps[j].caption = old.steps[i].caption;
  }
  signal.throwIfAborted();

  const now = new Date().toISOString();
  const { module } = await resolveScriptModule(name, { ...old, steps: fresh.steps, environment: fresh.environment });
  const updated = {
    ...old,
    // A re-shoot is the same lesson on new slides: its module (title-card badge, Drive folder, Pylon
    // collection) stays whatever the saved lesson had, set or not.
    ...(module && !reshoot ? { module } : {}),
    steps: fresh.steps,
    // The Record tab's checklist: the plan this re-record actually followed, not the old one. A
    // re-shoot followed the saved steps, so the lesson's own checklist still holds.
    ...(reshoot ? {} : { workflowPlan: plan.steps.map((st) => st.instruction) }),
    recording: fresh.recording,
    environment: fresh.environment,
    updatedAt: now,
    repairedFrom: { recordingId: old.recording?.id || null, at: now, prs: flags.map((f) => f.pr), ...(reshoot ? { reshoot: true } : {}) },
  };
  // A re-shoot is only the lesson again when it repeated every action, added none, and left no line without
  // a slide or saying a label the slide no longer shows. Anything else is kept beside its slides for a person
  // to look at (below), and the library keeps the lesson it had.
  const exact = !merged || reshootExact(merged);
  if (exact) await saveScript(updated);

  const doc = exact ? await loadDriftFlags() : { scripts: {} };
  if (doc.scripts[name]) {
    delete doc.scripts[name];
    (doc.dismissed ||= []).push({ name, pr: null, by: `${WHOAMI} (AI re-record)`, at: now });
    doc.dismissed = doc.dismissed.slice(-200);
    await saveDriftFlags(doc);
  }
  const kept = merged ? merged.kept : pairs.filter(([i]) => old.steps[i].narration).length;
  const pairedNew = new Set(pairs.map(([, j]) => j));
  job.result = {
    scriptName: name, title: item.title, module: module || null,
    steps: fresh.steps.length, oldSteps: (old.steps || []).length, kept, rewritten: fresh.steps.length - kept - (merged?.beats || 0),
    // 1-based numbers of the steps whose narration was newly written, for the review hint.
    newSteps: merged ? fresh.steps.map((s, j) => (s.narration && !old.steps.some((o) => o.narration === s.narration) ? j + 1 : 0)).filter(Boolean)
      : fresh.steps.map((_, j) => j + 1).filter((n) => !pairedNew.has(n - 1)),
    // A re-shoot reports how closely it repeated the saved lesson: saved actions it skipped, actions it
    // added, narrated moments re-seated on a slide, and lines that found no slide.
    // `guessed`: [saved step, slide] pairs (1-based) matched without a shared label, to look at first.
    ...(merged ? { reshoot: { planned: merged.planned, missed: merged.missed.map((i) => i + 1), extra: merged.extra.length, beats: merged.beats, lostLines: merged.lost.map((i) => i + 1), usedEndFrame: merged.usedEndFrame,
      guessed: merged.approx.map(([i, k]) => [i + 1, k + 1]), dropped: merged.dropped,
      // `declared`: actions the recorder itself tied to a saved step. `relabeled` / `retyped`: controls that
      // read differently today and fields given another value (1-based step and slide); `stale`: the saved
      // steps whose line says the old label or value. `saved`: whether the take replaced the lesson.
      declared: merged.declared, stale: merged.stale.map((i) => i + 1), saved: exact,
      relabeled: merged.relabeled.map((r) => ({ ...r, saved: r.saved + 1, slide: r.slide + 1 })), retyped: merged.retyped.map((r) => ({ ...r, saved: r.saved + 1, slide: r.slide + 1 })) } } : {}),
    prs: flags.map((f) => ({ pr: f.pr, title: f.prTitle, url: f.prUrl })),
    screenshotsToDrive: googleDriveConfigured(),
    hasPylonArticle: !!old.pylonArticleId, hasDriveVideo: !!old.driveVideoId || !!old.driveVideoUrl,
  };
  if (!exact) {
    // Kept next to its slides, as the script it would have been saved as.
    const takePath = path.join(REPO_ROOT, 'out', '_recordings', fresh.recording.id, 'reshoot-take.script.json');
    fs.writeFileSync(takePath, JSON.stringify(updated, null, 1));
    job.result.takePath = takePath;
    const why = [
      merged.missed.length && `${merged.missed.length} of its ${merged.planned} actions were not repeated`,
      merged.extra.length && `${merged.extra.length} action(s) were added`,
      merged.lost.length && `${merged.lost.length} narration line(s) found no slide`,
      merged.approx.length && `${merged.approx.length} step(s) were matched on a guess`,
      merged.stale.length && `${merged.stale.length} narration line(s) say a label or a value the slide no longer shows`,
    ].filter(Boolean).join('; ');
    throw new Error(`the re-shoot did not come out as the same lesson (${why}), so the library still has the lesson as it was. The take is kept for review: ${takePath}`);
  }
  job.state = 'done';
  log(merged
    ? `Saved "${name}": ${fresh.steps.length} slides (the lesson had ${(old.steps || []).length} steps); ${kept + merged.beats} of its narration lines are back on screen${merged.lost.length ? `, ${merged.lost.length} found no slide` : ''}; ${merged.missed.length} of its ${merged.planned} actions were not repeated, ${merged.extra.length} added. Load it to review, then Render to update the video.`
    : `Saved "${name}": ${fresh.steps.length} steps (was ${(old.steps || []).length}); kept narration on ${kept}, wrote ${fresh.steps.length - kept} new. Load it to review, then Render to update the video.`);
}

function pumpAiQueue() {
  evictAiJobs();
  while (aiActive < AI_RECORD_CONCURRENCY && aiQueue.length && aiSlots.length) {
    const key = aiQueue.shift();
    const job = aiJobs.get(key);
    if (!job || job.state !== 'queued') continue;
    aiActive++;
    const slot = aiSlots.shift();
    job.state = 'running'; job.startedAt = new Date().toISOString();
    (async () => {
      const { signal } = job.controller;
      const recipe = job.kind === 'repair' ? null : findDoneRecipe(job.item?.key);
      try {
        if (job.kind === 'repair') { await runRepairJob(key, job, slot); return; }
        if (recipe) {
          // This workflow already has a hand-written Phase 1 recipe — the same one render.sh
          // prefers over any recorded script. AI-driven exploration would just record a replay
          // that breaks the moment the recipe's precondition is consumed again, so skip straight
          // to the minimal empty-step trigger script (render.sh dispatches on script name + this
          // taxonomy entry, not on the script's own steps/environment — see renderer/from-recipe.mjs).
          aiLog(key, `This workflow already has a recipe (${recipe}) — creating a trigger script instead of AI-recording it.`);
          signal.throwIfAborted();
          // Prefer the coverage item's own linked_script over a fresh title-derived guess — the
          // title can drift (a re-scan rewording it, a manual rename) after the two were linked,
          // and re-deriving the name from scratch every time would silently orphan that link.
          const linkedName = job.item.linked_script ? safeName(job.item.linked_script) : null;
          const desired = safeName(job.item.title);
          let out;
          const existing = (linkedName && await libraryGetByName(linkedName)) || await libraryGetByName(desired);
          if (existing) {
            aiLog(key, `A script named "${existing.name}" already exists — leaving it as-is and linking to it.`);
            out = { item: { name: existing.name } };
          } else {
            out = await saveScript({
              version: 1,
              name: desired,
              captionsFromNarration: false,
              createdAt: new Date().toISOString(),
              environment: { startUrl: `https://app.hadrius.com${job.item.start_route || ''}?company_id=${process.env.KBS_COMPANY_ID || '1150'}` },
              steps: [],
            });
          }
          signal.throwIfAborted();
          await libraryFetch('PATCH', null, { key, linked_script: out.item.name, updated_by: WHOAMI }, COVERAGE_URL);
          job.result = { scriptName: out.item.name, steps: 0, recipe };
          job.state = 'done';
          aiLog(key, `Linked to "${out.item.name}" — this workflow renders from its own recipe, not from recorded steps.`);
          return;
        }
        const { runAiRecord, slotProfileDir } = await loadAiRecord();
        signal.throwIfAborted();
        const { script } = await runAiRecord(job.item, {
          onLog: (m) => aiLog(key, m), signal, profileDir: slotProfileDir(slot),
          plan: plans[key]?.plan || null, // prepared in the background when the workflow appeared
          onPlan: (p) => setPlan(key, p, job.item?.title), // keep revisions / consult answers for next time
          endFrame: true, // close on the finished state, not on the last click
        });
        // Cancel may have landed during the final turn — never publish a run the user stopped.
        signal.throwIfAborted();
        // Narration: the recorder leaves steps un-narrated (the agent's per-turn reasoning is kept
        // in step.aiReason for debugging only). Write real, codebase-grounded narration with the same
        // writer "Draft with AI" uses, so AI-recorded scripts read like the hand-recorded ones.
        await narrateRecordedSteps(script, (m) => aiLog(key, m));
        signal.throwIfAborted();
        // Never silently overwrite a script someone recorded by hand under the same name.
        const desired = safeName(script.name);
        if (await libraryGetByName(desired)) {
          script.name = `${desired}-ai`;
          aiLog(key, `A script named "${desired}" already exists — saving as "${script.name}" instead.`);
        }
        const out = await saveScript(script);
        try {
          await libraryFetch('PATCH', null, { key, linked_script: out.item.name, updated_by: WHOAMI }, COVERAGE_URL);
        } catch (linkErr) {
          aiLog(key, `  (remote library link skipped: ${linkErr.message || linkErr})`);
        }
        job.result = { scriptName: out.item.name, steps: script.steps.length };
        job.state = 'done';
        aiLog(key, `Saved as "${out.item.name}" and linked to this workflow.`);
      } catch (e) {
        job.error = signal.aborted ? 'cancelled' : withAuthHint(e?.message || e);
        job.state = 'failed';
        aiLog(key, signal.aborted ? 'Cancelled — nothing was saved.' : `✗ ${job.error}`);
      } finally {
        job.finishedAt = new Date().toISOString();
        job.item = null; job.controller = null; // don't keep the item / abort closure alive
        aiActive--;
        aiSlots.push(slot);
        pumpAiQueue();
      }
    })();
  }
}

async function libraryFetch(method, query, body, customUrl) {
  if (!LIBRARY_SECRET) throw new Error('Shared library is not configured on this machine: add STUDIO_SHARED_SECRET to ' + path.join(REPO_ROOT, '.env') + ' (ask Stephen for it), then restart the bridge (./setup.sh).');
  const base = customUrl || LIBRARY_URL;
  const url = base + (query ? '?' + new URLSearchParams(query).toString() : '');
  const r = await fetch(url, { method, headers: { Authorization: 'Bearer ' + LIBRARY_SECRET, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = { error: text.slice(0, 300) }; }
  if (!r.ok) throw new Error(json.error || `library returned HTTP ${r.status}`);
  return json;
}
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = ''; req.on('data', (c) => (body += c));
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(new Error('invalid JSON body')); } });
  });
}
function sendJson(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); }

// ---- Drift jobs: Slack approval for weekly drift updates (tools/drift/jobs.mjs, slack.mjs) ----
/** Create the job on the service (idempotent per fingerprint), post it to Slack once, record the ts.
 * Not wired to any scheduler yet: the weekly runner calls it once it produces job details. */
async function submitDriftJob(jobDetails, evidencePaths = null) {
  const slack = repoEnv('SLACK_STUDIO_BOT_TOKEN') ? createSlackClient({ getToken: () => repoEnv('SLACK_STUDIO_BOT_TOKEN') }) : null;
  return submitDriftJobCore({
    payload: { ...jobDetails, created_by: jobDetails.created_by || WHOAMI }, evidencePaths, jobs: driftJobs, slack,
    studioUrl: (job) => `${serviceUrlFrom(LIBRARY_URL).replace(/\/api\/studio-drift$/, '')}/api/studio-open?job=${job.id}`, log: (m) => console.log(m),
  });
}
const driftErrorStatus = (e) => (e?.code === 'not_configured' || e?.code === 'service_missing' ? 503 : e?.status === 409 ? 409 : e?.status >= 400 && e?.status < 500 ? e.status : 502);
/** Local evidence the extension may show: PNGs under the drift scratch dir, .drift-cache, or this repo's out/. */
function driftEvidenceFile(p) {
  if (typeof p !== 'string' || !p.endsWith('.png')) return null;
  const home = process.env.HOME || '';
  const roots = [process.env.HADRIUS_DRIFT_SCRATCH, home && path.join(home, '.hermes', 'cache', 'scratch'), path.join(REPO_ROOT, 'out'), path.join(REPO_ROOT, '.drift-cache')].filter(Boolean);
  try {
    const real = fs.realpathSync(p);
    return roots.some((r) => { try { const rr = fs.realpathSync(r); return real.startsWith(rr + path.sep); } catch { return false; } }) && fs.statSync(real).isFile() ? real : null;
  } catch { return null; }
}
let driftPollTimer = null;
const driftPreviewHashCache = new Map(); // `${path}:${size}:${mtime}` -> verified sha256
// ---- Executing approved drift jobs (tools/drift/executor.mjs + publish.mjs). Real clients are wired here so
// credentials stay in the bridge env. Off unless DRIFT_JOBS_EXECUTE=1.
const driftScriptPath = (n) => path.join(REPO_ROOT, 'scripts', `${safeName(n)}.script.json`);
async function driftLibraryGet(name) {
  try { const r = await libraryFetch('GET', { name }); return (r.item || (r.items || []).find((i) => i.name === name))?.script || null; }
  catch (e) { if (/^not found$/i.test(String(e?.message || ''))) return null; throw e; }
}
function driftExecDeps() {
  const slack = repoEnv('SLACK_STUDIO_BOT_TOKEN') ? createSlackClient({ getToken: () => repoEnv('SLACK_STUDIO_BOT_TOKEN') }) : null;
  return {
    jobs: driftJobs, whoami: WHOAMI, repo: REPO_ROOT, log: (m) => console.log(m),
    isBusy: () => !!render.running || motionStudio.busy(),   // a Motion render or draft build
    publishDeps: {
      drive: createDriftDriveClient({ fetchAuthorized: googleDriveAuthorizedFetch }),
      pylon: createDriftPylonClient({ getArticle: pylonGetArticle, uploadAttachment: pylonUploadAttachment, updateBody: pylonUpdateArticleBody, articleUrl: pylonArticleUrl }),
      library: createDriftLibraryClient({ get: driftLibraryGet, put: (script) => libraryFetch('POST', null, { script, updated_by: WHOAMI }) }),
      local: {
        read: (n) => { try { return JSON.parse(fs.readFileSync(driftScriptPath(n), 'utf8')); } catch { return null; } },
        write: (n, script) => { const f = driftScriptPath(n); fs.writeFileSync(`${f}.tmp`, JSON.stringify(script, null, 2) + '\n'); fs.renameSync(`${f}.tmp`, f); },
      },
      // New captures of the candidate: copied next to the other recordings and mirrored to Drive _recordings (additive).
      recordings: { async publish(id, dir) {
        const dest = recordingDirOf(id); fs.mkdirSync(dest, { recursive: true });
        const files = fs.readdirSync(dir).filter((f) => f.endsWith('.png'));
        for (const f of files) if (!fs.existsSync(path.join(dest, f))) fs.copyFileSync(path.join(dir, f), path.join(dest, f));
        await googleDriveUploadRecording(id, dest, files);
      } },
    },
    getTargets: async (name) => {
      const lib = await driftLibraryGet(name);
      let local = null; try { local = JSON.parse(fs.readFileSync(driftScriptPath(name), 'utf8')); } catch { /* library only */ }
      const s = lib || local || {};
      if (lib && local && ((local.driveVideoId && local.driveVideoId !== lib.driveVideoId) || (local.pylonArticleId && local.pylonArticleId !== lib.pylonArticleId))) {
        throw Object.assign(new Error('the local and shared scripts point at different Drive/Pylon ids; fix that before updating'), { code: 'target_ids_disagree' });
      }
      return { driveFileId: s.driveVideoId || null, pylonArticleId: s.pylonArticleId || null, title: s.title || null };
    },
    slackThreadReply: slack ? (job, text) => slack.call('chat.postMessage', { channel: job.slack_channel, thread_ts: job.slack_ts, text, unfurl_links: false, unfurl_media: false }) : null,
    undoUrl: (job) => `${serviceUrlFrom(LIBRARY_URL).replace(/\/api\/studio-drift$/, '')}/api/studio-open?job=${job.id}`,
    // M7 Motion drift (tools/drift/motion-execute.mjs): wired ONLY with KBS_DRIFT_MOTION=1 and KBS_STUDIO_V2=1. Off, a
    // Motion job is refused (motion_drift_disabled) and never routed to the classic publisher.
    ...(motionDriftOn() ? { motion: { repo: REPO_ROOT, publisher: motionPublish, studio: motionStudio, readShared: driftLibraryGet, projectState: (n) => motionReview.snapshot(n),
      drive: createDriftDriveClient({ fetchAuthorized: googleDriveAuthorizedFetch }), pylon: { getArticle: (id) => driftPylonArticle(id) }, log: (m) => console.log(m) } } : {}),
  };
}
// M8 release (owner go-ahead 2026-12-03): Motion Studio is ON for everyone by default; KBS_STUDIO_V2=0 (or false/off/no)
// in .env switches it off on that Mac (rollback). Motion drift repair stays opt-in (KBS_DRIFT_MOTION=1).
const studioV2On = () => !/^(0|false|off|no)$/i.test(String(repoEnv('KBS_STUDIO_V2') ?? '').trim());
const motionDriftOn = () => repoEnv('KBS_DRIFT_MOTION') === '1' && studioV2On();
let driftExecRunning = false;
async function runDriftJobPollOnce() {
  if (driftExecRunning) return { running: true, results: [] };
  driftExecRunning = true;
  try {
    const results = await pollDriftJobsOnce(driftExecDeps());
    for (const r of results) if (r.status !== 'skipped' || !/^(status_|in_progress_elsewhere)/.test(r.reason || '')) console.log(`[drift-exec] ${r.id}: ${r.status}${r.reason ? ` (${r.reason})` : ''}`);
    return { running: false, results };
  } catch (e) {
    console.log(`[drift-exec] poll failed: ${e?.message || e}`);
    throw e;
  } finally { driftExecRunning = false; }
}
/** Poll approved drift jobs every 10 min and execute them one at a time. Off unless DRIFT_JOBS_EXECUTE=1. */
function startDriftJobPoller() {
  if ((process.env.DRIFT_JOBS_EXECUTE || repoEnv('DRIFT_JOBS_EXECUTE')) !== '1' || driftPollTimer) return;
  const tick = () => { runDriftJobPollOnce().catch(() => {}); };
  console.log('[drift-exec] executor enabled (DRIFT_JOBS_EXECUTE=1): approved drift jobs are rendered, verified and published, one at a time, every 10 min');
  setTimeout(tick, 30000); driftPollTimer = setInterval(tick, 10 * 60 * 1000);
}

// ---- Weekly drift run + submit (tools/drift/weekly-runner.mjs, weekly-submit.mjs) ----
// POST /drift/weekly/run spawns weekly.mjs (read-only, fixture-guarded capture) as a child with a scrubbed env,
// then submits the run. POST /drift/weekly/submit turns a run dir into drift jobs. Both default to DRY RUN:
// jobs are created / Slack is posted only when the caller sends dryRun:false.
const DRIFT_SCRATCH = process.env.HADRIUS_DRIFT_SCRATCH || path.join(process.env.HOME || '', '.hermes', 'cache', 'scratch');
const DRIFT_WEEKLY_LOG = path.join(process.env.HOME || '', 'Library', 'Logs', 'kbstudio-drift-weekly.log');
const DRIFT_ALLOWLIST = path.join(REPO_ROOT, 'tools', 'drift', 'allowlist.json');
const driftStudioUrl = (job) => `${serviceUrlFrom(LIBRARY_URL).replace(/\/api\/studio-drift$/, '')}/api/studio-open?job=${job.id}`;
/** A weekly-* run directory directly under the drift scratch dir (or an archived/prepared run under .drift-cache/automation/runs or out/drift-runs) that has a summary.json; else null. */
function driftRunDir(p) {
  try {
    const real = fs.realpathSync(String(p || ''));
    if (!fs.existsSync(path.join(real, 'summary.json'))) return null;
    const root = fs.realpathSync(DRIFT_SCRATCH);
    if (path.dirname(real) === root && /^weekly-[\w.-]+$/.test(path.basename(real))) return real;
    const allowedRoots = [path.join(REPO_ROOT, '.drift-cache', 'automation', 'runs'), path.join(REPO_ROOT, 'out', 'drift-runs')];
    for (const r of allowedRoots) {
      try {
        const rr = fs.realpathSync(r);
        if (real.startsWith(rr + path.sep)) return real;
      } catch { /* root may not exist */ }
    }
    return null;
  } catch { return null; }
}
async function submitWeeklyRun({ runDir, names = null, dryRun = true, prsByName = {}, includeAutomaticRepairs = false }) {
  const dir = driftRunDir(runDir);
  if (!dir) throw Object.assign(new Error(`runDir must be a weekly-* run directory (with summary.json) directly under ${DRIFT_SCRATCH} or an archived run under .drift-cache/automation/runs`), { status: 400 });
  const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
  const autoRepairs = Boolean(includeAutomaticRepairs || (process.env.DRIFT_SUBMIT_AUTOMATIC_REPAIRS || repoEnv('DRIFT_SUBMIT_AUTOMATIC_REPAIRS')) === '1');
  const rows = prepareSubmissions({
    summary: readJson(path.join(dir, 'summary.json')), runDir: dir, names: Array.isArray(names) && names.length ? names : null, prsByName, pylonUrl: pylonArticleUrl, createdBy: WHOAMI,
    exclude: driftExcluder, // tools/drift/exclusions.json: excluded videos are never posted (throws = submit refused)
    includeAutomaticRepairs: autoRepairs,
    io: { readJson, readScript: (n) => readJson(path.join(REPO_ROOT, 'scripts', `${n}.script.json`)), readAssembly: (n) => readJson(path.join(REPO_ROOT, 'out', n, 'assembly.json')) },
  });
  let existing = null, existingError = null;
  if (rows.some((r) => r.decision === 'post')) {
    try { existing = (await driftJobs.list({ limit: 200 })).jobs || []; dedupeAgainst(rows, existing); } catch (e) { existingError = String(e?.message || e); }
  }
  if (!dryRun && existingError) throw Object.assign(new Error(`could not check existing drift jobs, not submitting: ${existingError}`), { status: 503 });
  // Preview-bound approvals: an update is offered only when its preview was built on the video live on Drive now
  // (read-only Drive metadata check, dry runs included so the report shows it).
  const liveDrive = createDriftDriveClient({ fetchAuthorized: googleDriveAuthorizedFetch });
  for (const r of rows) {
    if (r.decision !== 'post' || r.kind !== 'auto_update') continue;
    const live = await previewBaseIsLive(r.payload, { repo: REPO_ROOT, drive: liveDrive, readScript: (n) => readJson(path.join(REPO_ROOT, 'scripts', `${n}.script.json`)), pylon: { getArticle: driftPylonArticle } });
    r.liveCheck = live;
    if (!live.ok) { r.decision = 'skip'; r.reason = `preview_not_built_on_live_video:${live.reason}`; }
  }
  for (const r of rows) {
    if (r.decision !== 'post') continue;
    if (dryRun) {
      r.slackMessage = buildDriftMessage({ id: 'DRY-RUN-NOT-A-JOB', status: 'pending_approval', ...r.payload }, { studioUrl: driftStudioUrl({ id: 'DRY-RUN-NOT-A-JOB' }) });
      r.slackText = blocksToText(r.slackMessage);
    } else {
      try { const out = await submitDriftJob(r.payload); r.job = { id: out.job?.id ?? null, status: out.job?.status ?? null, created: !!out.created, duplicate: !!out.duplicate }; r.slack = out.slack; }
      catch (e) { r.decision = 'error'; r.reason = String(e?.message || e); }
    }
  }
  const counts = rows.reduce((a, r) => { a[r.decision] = (a[r.decision] || 0) + 1; return a; }, {});
  const generatedAt = new Date().toISOString();
  const base = dryRun ? 'submit-dry-run' : `submit-${generatedAt.replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}`;
  const report = { schema: 1, dryRun, runDir: dir, generatedAt, existingJobsChecked: !!existing, existingError, counts, videos: rows, reportPath: path.join(dir, `${base}.json`), summaryPath: path.join(dir, `${base}.md`) };
  fs.writeFileSync(report.reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  fs.writeFileSync(report.summaryPath, humanSummary(rows, { runDir: dir, dryRun, generatedAt }) + (existingError ? `\n_Existing jobs not checked: ${existingError}_\n` : ''), { mode: 0o600 });
  console.log(`[drift-weekly] submit ${dryRun ? 'DRY RUN' : 'LIVE'} ${dir}: ${JSON.stringify(counts)}`);
  return report;
}
// M7 Motion drift (KBS_DRIFT_MOTION=1 and KBS_STUDIO_V2=1 only): the scrubbed weekly child cannot read the shared library
// or Pylon, so before spawning it the bridge resolves every run video's shared script (and a Motion video's Pylon
// article, read-only through tools/pylon.mjs) into one hash-bound feed file (tools/drift/motion-shared-feed.mjs).
const driftPylonArticle = async (id) => { try { return await pylonGetArticle(id); } catch (e) { if (/\b404\b|not found/i.test(String(e?.message || ''))) return null; throw e; } };
const driftMotionFeed = {
  enabled: () => motionDriftOn(),
  build: async ({ id, names }) => {
    const F = await import('./drift/motion-shared-feed.mjs');
    const feed = await F.buildMotionSharedFeed({ names, libraryGet: driftLibraryGet, getArticle: driftPylonArticle });
    const ref = F.writeMotionSharedFeed(feed, path.join(DRIFT_SCRATCH, 'motion-shared'), { id });
    console.log(`[drift-weekly] ${id}: Motion shared feed ${ref.path} (sha256 ${ref.sha256.slice(0, 12)})`);
    return ref;
  },
};
const driftWeeklyRunner = createWeeklyRunner({
  repo: REPO_ROOT, scratch: DRIFT_SCRATCH, logPath: DRIFT_WEEKLY_LOG, log: (m) => console.log(m), motionFeed: driftMotionFeed,
  onFinished: async (run) => {
    if (run.captureDryRun) return { ok: true, skipped: 'capture_dry_run' };
    if (!fs.existsSync(path.join(run.outDir, 'summary.json'))) return { ok: false, error: 'weekly run wrote no summary.json' };
    const r = await submitWeeklyRun({ runDir: run.outDir, dryRun: run.submitDryRun, prsByName: run.prsByName });
    return { ok: true, dryRun: r.dryRun, counts: r.counts, report: r.reportPath, summary: r.summaryPath };
  },
});
// PR-triggered early checks: DRIFT_PR_TRIGGER=1 -> flagged allowlisted videos get an early run (dry-run submit);
// DRIFT_PR_TRIGGER=post -> same, but the submit is live. Off by default.
const driftPrTriggerMode = () => { const v = (process.env.DRIFT_PR_TRIGGER || repoEnv('DRIFT_PR_TRIGGER') || '').trim(); return v === '1' || v === 'post' ? v : ''; };
const driftExcluder = makeExcluder({ repo: REPO_ROOT });
const driftEarlyQueue = createEarlyCheckQueue({ statePath: path.join(REPO_ROOT, 'out', '_drift-early-queue.json'), debounceMs: 30 * 60 * 1000, maxPerDay: 6 });
function driftPrTriggerEnqueue(items) {
  if (!driftPrTriggerMode() || !items?.length) return;
  let allowed; try { allowed = new Set(readAllowlist(DRIFT_ALLOWLIST)); } catch { allowed = new Set(); } // unreadable allowlist = queue nothing
  // Temporary module exclusions (tools/drift/exclusions.json): recorded as 'excluded', never queued. Unreadable = queue nothing.
  let r; try { r = driftEarlyQueue.enqueue(items, { allowed, exclude: driftExcluder }); } catch (e) { console.log(`[drift-weekly] PR trigger: exclusions unreadable, nothing queued (${e?.message || e})`); return; }
  console.log(`[drift-weekly] PR trigger queued ${r.added.length} video(s)${r.skipped.length ? `; not in allowlist: ${r.skipped.join(', ')}` : ''}${r.excluded?.length ? `; excluded: ${r.excluded.join(', ')}` : ''}`);
}
function driftPrTriggerTick() {
  const mode = driftPrTriggerMode();
  if (!mode) return;
  let batch; try { batch = driftEarlyQueue.take({ busy: driftWeeklyRunner.busy, exclude: driftExcluder }); } catch (e) { console.log(`[drift-weekly] PR early check skipped: ${e?.message || e}`); return; }
  if (!batch) return;
  const r = driftWeeklyRunner.start({ names: batch.names, source: 'pr', submitDryRun: mode !== 'post', prsByName: batch.prsByName });
  if (!r.started) { driftEarlyQueue.requeue(batch); console.log(`[drift-weekly] PR early check not started (${r.error}); requeued`); }
  else console.log(`[drift-weekly] PR early check started for ${batch.names.join(', ')} -> ${r.run.outDir}`);
}

/** The bridge's own prompts (narration, translations, auto-heal, plans): Claude first, with Codex as the fallback
 *  (tools/model-fallback.mjs). Codex gets the same read-only codebase MCP the Claude call has. */
async function runClaudeCli(prompt) {
  const provider = String(process.env.KBS_AI_PROVIDER || 'claude').toLowerCase();
  if (provider === 'agy' || provider === 'gemini') return runAgy(prompt, { timeout: 300000 });
  if (provider === 'codex') return runCodex(prompt, { timeout: 300000 });
  return claudeThenCodex.run(() => runClaudeOnlyCli(prompt), () => runCodex(prompt, { timeout: 300000 }), {
    onFallback: (why) => console.warn(`[model] Claude failed (${why.replace(/\s+/g, ' ').slice(0, 200)}); answering with Codex`),
    third: () => runAgy(prompt, { timeout: 300000 }),
    onThirdFallback: (why) => console.warn(`[model] Codex failed (${why.replace(/\s+/g, ' ').slice(0, 200)}); answering with Agy`),
  });
}

async function runClaudeOnlyCli(prompt) {
  await ensureClaudeConnected();
  return new Promise((resolve, reject) => {
    // The hadrius-codebase MCP server (added by setup.sh via `claude mcp add`) lets the model
    // ground narration in real code instead of guessing — read-only tools only, nothing that
    // writes or queries live customer data.
    const allowedTools = [
      'mcp__hadrius-codebase__search_code',
      'mcp__hadrius-codebase__read_file',
      'mcp__hadrius-codebase__file_tree',
      'mcp__hadrius-codebase__list_directory',
      'mcp__hadrius-codebase__list_repos',
      'mcp__hadrius-codebase__get_framework',
      'mcp__hadrius-codebase__get_policy',
      'mcp__hadrius-codebase__search_by_tag',
    ].join(',');
    const args = ['-p', prompt, '--output-format', 'json', '--max-turns', '40', '--allowedTools', allowedTools];
    const child = execFile('claude', args, { maxBuffer: 1024 * 1024 * 20, timeout: 300000, env: claudeEnv() }, (err, stdout, stderr) => {
      if (err && !stdout) {
        const friendly = claudeConnectionError(err, stderr);
        if (friendly) claudeAuth = { loggedIn: false, checkedAt: Date.now(), detail: friendly.message.startsWith(CLAUDE_MISSING_HINT) ? CLAUDE_MISSING_HINT : CLAUDE_LOGIN_HINT };
        return reject(friendly || new Error(stderr || err.message));
      }
      try {
        const parsed = JSON.parse(stdout);
        if (parsed.is_error || (parsed.subtype && parsed.subtype !== 'success')) {
          if (parsed.result) {
            try {
              extractJson(parsed.result);
              return resolve(parsed.result);
            } catch (_) {}
          }
          const msg = parsed.result || parsed.subtype || stderr || 'unknown error';
          const friendly = claudeConnectionError(null, msg);
          if (friendly) claudeAuth = { loggedIn: false, checkedAt: Date.now(), detail: CLAUDE_LOGIN_HINT };
          return reject(friendly || new Error(`claude: ${msg}`));
        }
        resolve(parsed.result ?? stdout);
      } catch (_) {
        resolve(stdout.trim());
      }
    });
    child.stdin?.end();
  });
}

async function generatePlanFromIdea({ userPrompt, previousPlan, clarification }) {
  let prompt = `You are an expert technical lead and product educator on the Hadrius compliance web app (repo "hadrius_frontend", app code under apps/hadrius-app/src/).
The user has an idea for a video walkthrough: "${userPrompt}".
Your job is to inspect the real codebase using the hadrius-codebase MCP tools (search_code, read_file, list_directory, file_tree) and produce a strictly grounded, step-by-step walkthrough plan.
Routing is two-layer: apps/hadrius-app/pages/** are thin route files; the real UI lives under apps/hadrius-app/src/pages/coreloop/** (module display names do not match folder names — search for labels and route strings rather than guessing folders).

${GROUNDING_CONTRACT}

IMPORTANT RULES:
1. Read everything the plan touches before writing it: the page behind the start route and every dialog/drawer/menu/wizard component a step uses. Then output the final JSON.
2. Determine which of the 6 Hadrius modules this workflow belongs to:
   - "Testing program"
   - "People oversight"
   - "Branches"
   - "Communications"
   - "Marketing"
   - "Account surveillance"
   (or "Other" if genuinely none of these).
3. Step 1 MUST ALWAYS be the starting navigation step: "Navigate to <Module> > <Tab>".
4. Followed by 3 to 10 clear, imperative steps. Each step must reference exact visible UI labels in quotes, e.g. Click "Add policy", Enter policy name in "Policy title", Click "Save".
5. Also determine "prerequisites": what must already exist in the app (a record in a specific status, a permission, a feature flag, a second entity) before these steps are actually possible — a fresh/typical company might not have it by default. Skip file uploads (already handled automatically by the recorder). List each as a short plain-English line; empty array if nothing special is required. Set "provisionable" to one of "none-needed", "likely-already-present", "self-serve-quick", "needs-deliberate-setup", or "structurally-blocked" (cannot be created through the UI at all here) — if "structurally-blocked", also set "blockerReason" to the specific, cited reason.
6. Return ONLY a valid JSON object (no markdown fence, no surrounding prose) in this exact shape:
{
  "title": "Clean, human-readable walkthrough title (e.g. How to add a new policy)",
  "module": "Testing program",
  "startRoute": "/testing-program/policies",
  "summary": "One sentence summary of the workflow.",
  "steps": [
    "Navigate to Testing program > Policies",
    "Click \\"Add policy\\" to open the dialog.",
    ...
  ],
  "sources": ["apps/hadrius-app/src/..."],
  "prerequisites": ["short line each: role, data or setting required"],
  "provisionable": "none-needed",
  "blockerReason": "",
  "step_grounding": [
    { "step": 1, "file": "apps/hadrius-app/src/components/.../nav config file", "quote": "the label as it appears in code", "verified": true },
    { "step": 2, "file": "apps/hadrius-app/src/pages/coreloop/.../dialog.tsx", "quote": "<Button>Add policy</Button>", "verified": true }
  ],
  "confidence": "high"
}
"step_grounding" MUST have exactly one entry per step, in order. Set "verified": false with a "reason" for any step you could not confirm in the source.
`;

  if (previousPlan) {
    prompt += `\n\nPREVIOUS PROPOSED PLAN:\n${JSON.stringify(previousPlan, null, 2)}`;
  }
  if (clarification) {
    prompt += `\n\nUSER'S CLARIFICATION & REQUESTED CHANGES:\n"${clarification}"\nAdjust the plan according to their feedback and the codebase.`;
  }

  const rawOutput = await runClaudeCli(prompt);

  const plan = extractJson(String(rawOutput));
  if (!plan || !Array.isArray(plan.steps) || !plan.steps.length) {
    throw new Error('AI could not generate a valid step-by-step plan for this idea. Please try clarifying your request.');
  }
  // Verification record computed from the per-step proof, not the model's headline claim. A plan
  // with no per-step proof correctly comes out "low".
  plan.grounding = assessGrounding(plan);
  delete plan.step_grounding;
  delete plan.confidence;

  // Ensure Step 1 has navigation
  const first = plan.steps[0] || '';
  const hasNav = /^(navigate to|open|go to)\s+/i.test(first);
  if (!hasNav && plan.startRoute) {
    const tab = plan.startRoute.split('/').filter(Boolean).pop()?.replace(/[-_]/g, ' ') || 'Overview';
    const tabLabel = tab.charAt(0).toUpperCase() + tab.slice(1);
    plan.steps.unshift(`Navigate to ${plan.module || 'Workflow'} > ${tabLabel}`);
  }

  return plan;
}

/** Shared plan context block both step-editing prompts below prefix onto their own instructions. */
function planContextBlock({ module, workflow, steps, markIndex }) {
  const lines = (steps || []).map((s, i) => `${i + 1}${i === markIndex ? '  <-- INSERT HERE' : ''}. ${typeof s === 'string' ? s : (s.instruction || '')}`);
  return `WORKFLOW: ${workflow?.title || '(untitled)'}
Module: ${module || workflow?.module || '(unknown)'}
Start route: ${workflow?.startRoute || workflow?.start_route || '(unknown)'}
Summary: ${workflow?.summary || workflow?.purpose || '(none given)'}

FULL PLAN FOR CONTEXT (do not rewrite these — you are only producing the ONE step described below):
${lines.join('\n') || '(no steps yet)'}`;
}

/**
 * "Ground in codebase" for a brand-new step a person is inserting by hand. Takes their rough idea
 * of what the step should do and turns it into the same precise, source-verified instruction style
 * as the rest of the plan — exact visible button/field text in quotes — so it doesn't leave
 * Auto-record stuck guessing at a label that doesn't exist on the page.
 */
async function groundNewStepFromCodebase({ module, workflow, steps, insertAt, rawIdea }) {
  const prompt = `You are grounding ONE new step being inserted into an existing, source-verified walkthrough plan for the Hadrius compliance web app (repo "hadrius_frontend", app code under apps/hadrius-app/src/). Use ONLY the hadrius-codebase MCP tools (search_code, read_file, list_directory, file_tree) — read the real component behind the surrounding steps' page/dialog before answering.

${planContextBlock({ module, workflow, steps, markIndex: insertAt })}

THE PERSON'S ROUGH IDEA FOR THE NEW STEP (rewrite this, don't just repeat it):
"${rawIdea}"

Find the exact page/dialog/component this step happens in (inferred from the surrounding steps above) and rewrite the idea into ONE precise, imperative instruction sentence in the same style as the plan — reference the EXACT visible button/field/tab label in quotes, e.g. Click "Archive policy", Enter the date in "Due date". If you cannot confirm a matching control in the source, say so honestly rather than inventing a label.

Return ONLY a JSON object, no markdown fence, no other text:
{"instruction": "the rewritten step", "verified": true|false, "file": "apps/... or empty if not verified", "quote": "the exact code snippet proving the label, or empty", "reason": "only when verified is false — what you could not confirm"}`;

  const raw = await runClaudeCli(prompt);
  const out = extractJson(String(raw));
  if (!out?.instruction) throw new Error('AI did not return a usable step');
  return { instruction: String(out.instruction).trim(), verified: out.verified === true, file: out.file || null, quote: out.quote || null, reason: out.reason || null };
}

/**
 * Per-step "Edit with AI" — re-grounds or rewrites ONE existing step, either against a free-text
 * ask from the person, or (no instruction given) just re-verifies its labels against the current
 * codebase, which is exactly what a step needs after the underlying UI changed out from under it.
 */
async function refineStepWithCodebase({ module, workflow, steps, stepIndex, instruction }) {
  const current = steps?.[stepIndex];
  const currentText = typeof current === 'string' ? current : (current?.instruction || '');
  if (!currentText) throw new Error('no step at that position');

  const ask = instruction?.trim()
    ? `THE PERSON'S REQUESTED CHANGE:\n"${instruction.trim()}"\nApply it, and verify the result against the source.`
    : `No specific change was requested — just RE-VERIFY this step against the current codebase and correct anything that has drifted (a renamed button, a moved control, a label that no longer exists) while keeping its intent the same.`;

  const prompt = `You are revising ONE step of an existing, source-verified walkthrough plan for the Hadrius compliance web app (repo "hadrius_frontend", app code under apps/hadrius-app/src/). Use ONLY the hadrius-codebase MCP tools (search_code, read_file, list_directory, file_tree) — read the real component behind this step before answering.

${planContextBlock({ module, workflow, steps, markIndex: stepIndex })}

THE STEP TO REVISE (step ${stepIndex + 1}):
"${currentText}"

${ask}

Return ONLY a JSON object, no markdown fence, no other text:
{"instruction": "the revised step", "verified": true|false, "file": "apps/... or empty if not verified", "quote": "the exact code snippet proving the label, or empty", "reason": "only when verified is false — what you could not confirm"}`;

  const raw = await runClaudeCli(prompt);
  const out = extractJson(String(raw));
  if (!out?.instruction) throw new Error('AI did not return a usable step');
  return { instruction: String(out.instruction).trim(), verified: out.verified === true, file: out.file || null, quote: out.quote || null, reason: out.reason || null };
}

/** The numbered step list every narration prompt shows the model ("6. [click] button \"Save\""). */
function narrationStepLines(steps) {
  return steps.map((s, i) => {
    const t = s.target || {};
    if (s.endFrame) return `${i + 1}. [result] shows the finished state after the last action (nothing is clicked; the closing line goes here)`;
    if (s.action === 'navigate') return `${i + 1}. [navigate] arrives on route ${s.route || s.value}`;
    if (s.action === 'press') return `${i + 1}. [press ${s.key}]`;
    if (s.action === 'type') return `${i + 1}. [type] enters "${s.value}" into ${t.label || t.placeholder || t.name || 'a field'}${t.heading ? ` (section: ${t.heading})` : ''}`;
    return `${i + 1}. [click] ${t.role || 'element'} "${t.name || t.text || ''}"${t.heading ? ` (section: ${t.heading})` : ''}${t.inDialog ? ' (in a dialog)' : ''}`;
  });
}

/** The step narration writer's answer format (all three prompts share it). Every line carries the
 *  number of the step it was written for plus a word-for-word copy of that step's list entry, so the
 *  reply can be checked. Lines used to come back as a bare array matched to steps by position: a model
 *  that dropped a silent "" moved every later line early, and models also tend to write each line as a
 *  lead-in to the NEXT action. Either way the narration ran ahead of the screen. */
function narrationOutputSpec(n) {
  return `Output ONLY a JSON array with one object per numbered step (${n} objects, steps 1 to ${n} in order), no other text.
Each object is {"step": <number>, "does": "<that step's entry from the list above, copied word for word>", "line": "<the narration>"}.
TIMING, the most important rule: a line is heard while ITS OWN step's screen is on, with that step's control highlighted and before it is used. So a line may only be about its own step: what that control is for and why we use it here. Never describe what the next step does or what shows up after this one; that line belongs on the next step's object. If a line would set up the next step, move it there and leave this step's line "".
  BAD:  {"step": 2, "does": "2. [click] button \\"New rule\\"", "line": "We'll pick the rule type that fits."}   (that is step 3's action)
  GOOD: {"step": 2, "does": "2. [click] button \\"New rule\\"", "line": "Let's add a new rule for this team."}
For a silent step keep its object with "line": "". Never leave a step out.
Example format:
[
  {"step": 1, "does": "1. [navigate] arrives on route /controls", "line": "We'll start in the Controls list, where your active compliance rules live."},
  {"step": 2, "does": "2. [click] button \\"Edit\\"", "line": "Selecting Edit opens this control up for changes."},
  {"step": 3, "does": "3. [type] enters \\"Covers trade review\\" into Description", "line": "Here we'll update the description to reflect what the control actually covers."},
  {"step": 4, "does": "4. [click] button \\"Next\\"", "line": ""},
  {"step": 5, "does": "5. [click] button \\"Save\\"", "line": "Saving locks in the updated procedures right away."}
]`;
}

/** A narration reply -> exactly n lines, each on the step it was written for. Step-numbered objects
 *  are placed by number (a step left out stays silent). When the prompt's numbered step list is passed
 *  as `entries`, each object's copied "does" entry must be its own step's: a reply whose numbering
 *  drifted from the steps it describes throws. A bare list of strings can only be matched by position,
 *  which is safe only with exactly one entry per step. Every throw makes the caller fall back to the
 *  other model instead of putting narration on the wrong screens. */
function parseNarrationLines(reply, n, entries = null) {
  const text = String(reply ?? '').trim();
  // Candidate JSON texts: the whole reply, each code fence, and every balanced [...] that opens like a
  // JSON array, so prose around the JSON (even prose with brackets, like "[navigate]") can't break it.
  const cands = [text];
  for (const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) cands.push(m[1]);
  for (let i = text.indexOf('['); i !== -1; i = text.indexOf('[', i + 1)) {
    if (!/^\[\s*[{"\]]/.test(text.slice(i, i + 40))) continue;
    let depth = 0, inStr = false, esc = false;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true;
      else if (c === '[' || c === '{') depth++;
      else if ((c === ']' || c === '}') && --depth === 0) { cands.push(text.slice(i, j + 1)); break; }
    }
  }
  let arr = null;
  for (const t of cands) {  // the longest array wins; on a tie the later one (a model's own correction)
    let v;
    try { v = JSON.parse(t); } catch { continue; }
    if (v && !Array.isArray(v) && typeof v === 'object') v = v.steps || v.lines || v.narration || null;
    if (Array.isArray(v) && (!arr || v.length >= arr.length)) arr = v;
  }
  if (!Array.isArray(arr)) throw new Error(`the narration reply was not a JSON array (it began: "${text.slice(0, 60).replace(/\s+/g, ' ')}")`);
  if (arr.some((x) => x && typeof x === 'object')) {
    const norm = (s) => String(s || '').toLowerCase().replace(/\\"/g, '"').replace(/["'\s]+/g, ' ').trim();
    const bare = (s) => s.replace(/^\d+\.\s*/, '');
    const known = entries ? entries.map((e) => bare(norm(e))) : null;
    const lines = new Array(n).fill(null);
    const drift = [];
    for (const x of arr) {
      const k = Number(x?.step);
      if (!Number.isInteger(k) || k < 1 || k > n || lines[k - 1] !== null) continue;
      const does = norm(x.does);
      const num = does.match(/^(\d+)\./);
      if ((num && Number(num[1]) !== k) || (known && bare(does) && bare(does) !== known[k - 1] && known.includes(bare(does)))) drift.push(k);
      lines[k - 1] = String(x.line ?? x.narration ?? '').trim();
    }
    if (drift.length) throw new Error(`the narration reply's step numbers drifted from the steps it describes (steps ${drift.slice(0, 6).join(', ')})`);
    if (lines.every((l) => l === null)) throw new Error('the narration reply had no usable step numbers');
    return lines.map((l) => l || '');
  }
  if (arr.length !== n) throw new Error(`the narration reply had ${arr.length} lines for ${n} steps, so they could not be matched to steps`);
  return arr.map((x) => String(x ?? '').trim());
}

/**
 * Post-process narration lines to eliminate robotic command clichés and
 * ensure natural storytelling flow with breathing room on routine transitions.
 */
function sanitizeNarrationLines(lines) {
  if (!Array.isArray(lines)) return lines;
  return lines.map((raw) => {
    let line = String(raw || '').trim();
    if (!line) return '';

    // Strip surrounding quotes if wrapped
    if ((line.startsWith('"') && line.endsWith('"')) || (line.startsWith("'") && line.endsWith("'"))) {
      line = line.slice(1, -1).trim();
    }

    // Pure mechanical command artifacts -> leave silent for breathing room
    if (/^click\s+(?:the\s+)?(?:next|continue|done|proceed|back|submit|save)(?:\s+button)?\.?$/i.test(line)) {
      return '';
    }
    if (/^click\s+(?:this|that|the)\s+button\.?$/i.test(line)) {
      return '';
    }
    if (/^type\s+(?:this|that|here)\.?$/i.test(line)) {
      return '';
    }

    // Soften "Click Next to continue to..." -> "Continue to..."
    line = line.replace(/^[Cc]lick\s+(?:the\s+)?next(?:\s+button)?\s+to\s+continue(?:\s+to)?\s*/i, 'Continue to ');

    // Soften "Click this/the button to ..." -> "Select this to ..."
    line = line.replace(/^[Cc]lick\s+(?:the|this|that)\s+button\s+to\s+/i, 'Select this to ');

    // Soften "Click the [X] button" -> "Select [X]"
    line = line.replace(/\b[Cc]lick\s+(?:on\s+)?(?:the\s+)?(.+?)\s+button\b/g, (m, btn) => `select ${btn}`);

    // Soften leading "Click on " / "Click "
    line = line.replace(/^[Cc]lick\s+on\s+/i, 'Select ');
    line = line.replace(/^[Cc]lick\s+/i, 'Select ');

    // Soften leading "Type [text] into [field]" -> "Enter [text] into [field]"
    line = line.replace(/^[Tt]ype\s+(?:in|into)?\s*/i, 'Enter ');

    // Soften "Hit [X]" -> "Select [X]"
    line = line.replace(/^[Hh]it\s+/i, 'Select ');

    // Never speak brand name Hadrius out loud in narration
    line = line.replace(/\bHadrius\b/g, 'the platform');

    if (line.length > 0) {
      line = line.charAt(0).toUpperCase() + line.slice(1);
    }
    return line;
  });
}

// One narration line, rewritten per the panel's "Rephrase with AI" choice. Plain prompt (no
// codebase tools needed).
const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hasWord = (text, w) => new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(w)}(?:s|es|ed|ing|'s)?(?=$|[^\\p{L}\\p{N}])`, 'iu').test(text);
// The model sometimes self-corrects mid-reply ({"text": A} ... "corrected:" {"text": B}); the last
// well-formed object is its final answer. Never fall back to the raw reply, which carries the chatter.
function lastTextObject(raw) {
  const found = [...String(raw).matchAll(/\{\s*"text"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}/g)];
  for (let k = found.length - 1; k >= 0; k--) { try { const t = JSON.parse(found[k][0]).text; if (t) return t; } catch {} }
  return null;
}

async function rephraseNarrationLine({ line, mode, words, step, before, after, scriptName }) {
  const quoted = words.map((w) => `"${w}"`).join(', ');
  const wordCount = line.split(/\s+/).filter(Boolean).length;
  const ask = {
    auto: 'Rephrase it in your own judgment: keep the meaning, make it sound more natural and engaging.',
    avoid: `Rephrase it WITHOUT using any of these words or phrases (in any form or capitalization): ${quoted}. Keep the meaning.`,
    use: `Rephrase it so it naturally includes ALL of these words or phrases: ${quoted}. Keep the meaning.`,
    shorter: `Make it noticeably shorter (the current line is ${wordCount} words; aim for about ${Math.max(3, Math.round(wordCount * 0.6))}). Keep the key point.`,
    longer: `Make it somewhat longer (the current line is ${wordCount} words; aim for about ${Math.round(wordCount * 1.5) + 2}, still under 28 words), adding useful context about what is happening or why it matters. Do not invent product behavior.`,
  }[mode];
  const ctx = [
    scriptName ? `Video: "${scriptName}"` : '',
    step ? `On-screen action for this line: ${step}` : '',
    before ? `Previous narration line: "${String(before).trim()}"` : '',
    after ? `Next narration line: "${String(after).trim()}"` : '',
  ].filter(Boolean).join('\n');
  const prompt = (extra = '') => `You are editing ONE voiceover line in a screen-recorded product walkthrough video.
${ctx}

Current line: "${line}"

Task: ${ask}
${extra}
Rules: it is spoken aloud, so write one or two natural sentences; no em dashes; don't narrate mouse clicks ("click", "tap", "hit"); call the product "the platform", never "Hadrius"; never state specific sample names, emails, or dates; flow naturally from the previous line into the next one. Give a different wording than the current line.

Check your line against the task before replying, then respond with exactly ONE JSON object and nothing else: {"text": "<the new line>"}`;

  const check = (t) => {
    if (mode === 'avoid') { const hit = words.filter((w) => hasWord(t, w)); if (hit.length) return `Your last attempt still used: ${hit.map((w) => `"${w}"`).join(', ')}. Remove them.`; }
    if (mode === 'use') { const miss = words.filter((w) => !hasWord(t, w)); if (miss.length) return `Your last attempt was missing: ${miss.map((w) => `"${w}"`).join(', ')}. Include them.`; }
    return null;
  };
  const ask1 = async (extra) => {
    const raw = await runClaudeCli(prompt(extra));
    const t0 = lastTextObject(raw);
    if (!t0) throw new Error('the model did not return a rephrased line');
    const t = sanitizeNarrationLines([t0])[0] || '';
    if (!t) throw new Error('the model returned an empty line');
    return t;
  };
  let text = await ask1();
  let problem = check(text);
  if (problem) { text = await ask1(`\n${problem}\nAttempt was: "${text}"\n`); problem = check(text); }
  return { text, ...(problem ? { warning: problem.replace(/^Your last attempt/, 'The rewrite') } : {}) };
}

function buildPrompt(steps, scriptName) {
  const lines = narrationStepLines(steps).join('\n');

  return `You are writing voiceover narration for a screen-recorded product walkthrough video titled "${scriptName || 'walkthrough'}".
Below is the exact, ordered sequence of recorded UI actions for the web app:

${lines}

You have access to the codebase via search_code / read_file / get_policy / list_repos (repo: hadrius_backend and others).
Before writing narration, if it would make a line more accurate or specific, search the codebase for the real logic behind
what's happening in that step (e.g. what a cadence option actually does, what a status transition triggers, what a setting controls).
Use this to ground narration in real behavior, not guesses — but don't force it into every line.

Write voiceover narration that flows like an engaging, natural STORY — like a knowledgeable, friendly guide walking a colleague through the workflow.

CRITICAL RULES — NEVER BE ROBOTIC:
1. STRICT BAN ON MECHANICAL COMMANDS:
   - NEVER say: "Click this button", "Click that button", "Click Next", "Click Submit", "Click on...", "Hit...", "Tap...", "Type this", "Type that", or "Enter [text] into the field".
   - The viewer sees the mouse clicks and keystrokes on screen. Do NOT narrate physical movements or dictate mechanical actions.
   - Instead, explain user intent, workflow purpose, and what is being accomplished:
     * BAD: "Click this button." -> GOOD: "Let's open up the control details to make our updates."
     * BAD: "Click Next." -> GOOD: "" (silent breathing room) OR "With details in place, we can move into ownership."
     * BAD: "Type the description." -> GOOD: "Here, we'll clarify what the control actually covers."
     * BAD: "Click Save." -> GOOD: "Saving locks in the new procedures right away, keeping your records in sync."
     * BAD: "Click the status dropdown and select Active." -> GOOD: "We'll set the status to Active so the rule begins monitoring immediately."

2. COHESIVE STORYTELLING & NATURAL FLOW:
   - Weave the sequence into a smooth, connected story from start to finish:
     * Opening: Set the stage and state the goal naturally (e.g. "We'll start in the Controls list to update our procedures.").
     * Progression: Connect steps using varied narrative bridges ("With that configured, we can now...", "From here, let's...", "Next, we'll link...", "This ensures that...").
     * Variety: Vary sentence structures and rhythm. Do NOT start every line with "Now..." or "Next...".
     * Closing: Conclude with the result or impact.

3. BREATHING ROOM (SILENT MECHANICAL TRANSITIONS):
   - Routine mechanical transitions (clicking 'Next' between wizard steps, closing dialogs, dismissals, or minor tab switches) do NOT all need speaking lines.
   - For these steps, output an EMPTY string "" (no narration). A great video lets the visuals breathe rather than talking over every micro-click.

4. PLATFORM & PRIVACY CONVENTIONS:
   - Platform naming: Refer to the system as "the platform" (never say the brand name "Hadrius" out loud).
   - Genericize sample data: The recorded names, emails, dates, and test titles are SAMPLE DATA. NEVER state specific names (e.g. "John", "Acme", "2026-04-01") out loud. Always describe them generically by role ("the test owner", "the reviewer", "the employee", "this test", "the due date").

5. PACING:
   - Keep each spoken line concise (under 18 words) so it speaks naturally without rushing or overlapping.

${narrationOutputSpec(steps.length)}`;
}

// A recipe's own log() calls double as its slides' captions (see tools/stage-lib.mjs) — accurate,
// but written in an engineer's internal shorthand ("[act] recipients: searching..."), not narration.
// This mirrors buildPrompt above but takes that caption text directly instead of
// recorded steps, since a recipe caption is already a human-written phrase, not a raw DOM target.
function buildRecipePrompt(captions, scriptName) {
  const lines = captions.map((c, i) => `${i + 1}. ${c}`).join('\n');
  return `You are writing voiceover narration for a screen-recorded product walkthrough video titled "${scriptName || 'walkthrough'}".
This workflow is demonstrated by a recipe script — below is the ordered sequence of what happens on screen, described in internal engineering shorthand:

${lines}

You have access to the codebase via search_code / read_file / get_policy / list_repos (repo: hadrius_backend and others).
Before writing narration, if it would make a line more accurate or specific, search the codebase for the real logic behind
what's happening in that step (e.g. what a status transition actually triggers, what a setting controls). Use this to
ground narration in real behavior, not guesses — but don't force it into every line.

Rewrite EACH numbered line above into voiceover narration that flows like an engaging, cohesive STORY — guiding the viewer naturally through what is happening, why it matters, and how each step connects to the next.

CRITICAL RULES — NEVER BE ROBOTIC:
1. STRICT BAN ON MECHANICAL COMMANDS:
   - NEVER say: "Click this", "Click that", "Click Next", "Click Submit", "Hit...", "Type this", "Type that".
   - Viewers see the actions on screen. Describe user intent, business purpose, and workflow milestones instead of mechanical commands.
   - For pure mechanical transitions or intermediate steps (e.g. clicking 'Next' in a wizard), output an EMPTY string "" to give the video natural breathing room.
2. COHESIVE STORYTELLING & NATURAL FLOW:
   - Weave the sequence into a smooth, connected story.
   - Opening introduces the workflow goal; middle explains context; closing highlights the finished state.
   - Vary transitions and sentence structures. Do not start every sentence with "Now..." or "Next...".
3. PLATFORM & PRIVACY CONVENTIONS:
   - Refer to the system as "the platform" (never say "Hadrius").
   - Genericize sample data: never state specific employee names, firm names, dates, or specific record titles aloud.
4. PACING:
   - Keep each line under 18 words.

Output ONLY a JSON array of strings, exactly one per numbered line (${captions.length} items total), no other text.`;
}

// ---- Publish a finished render as a Pylon knowledge base article (best-effort, fire-and-forget
// from the render-completion handler below). Reuses each slide's already-generalized narration —
// the same text spoken in the video, already checked to never name real people/tests/certifications
// — as the source material, so the article and the video always agree.
const MAX_KB_SCREENSHOTS = 5;

function buildKbArticlePrompt(title, narratedSlides, sourceFile) {
  const lines = narratedSlides.map((s) => `${s.slide}. ${s.text}`).join('\n');
  const groundingStep = sourceFile
    ? `Before writing anything, read ${sourceFile} in the hadrius_backend/hadrius_frontend repos (whichever it's in) via read_file — that's the actual component implementing this workflow. Use it to verify every claim below against the real code: the exact button/label text, what each status value actually means, what a bulk action really applies to (one row vs. every selected row), what's optional vs. required, and what happens next. If anything in the narration below looks inconsistent with what the source file actually does, trust the source file and describe the real behavior instead — don't just restate the narration. If the file doesn't fully explain something, search_code / read_file nearby files (the same directory, or an imported hook/dialog) rather than guessing.`
    : `You have access to the Hadrius codebase via search_code / read_file / list_directory / file_tree — no specific source file is known for this workflow, so search for the component that implements it (try the workflow's own words, and its module) and read it before writing, to verify button labels, status meanings, and what a bulk action actually applies to. Don't guess if the code is there to check.`;
  return `You are writing a knowledge base article for the Hadrius compliance platform's customer help center, covering the workflow "${title}".

Below is the ordered narration from a walkthrough video of this exact workflow — each line is numbered by the slide it corresponds to in the video (numbers are not sequential 1..N; they're the video's own slide numbers, some slides have no narration and are omitted):

${lines}

${groundingStep}

Write a real knowledge base article — not a caption dump. Organize it into a short intro paragraph (what this covers and when you'd do it), then the body as either flowing paragraphs or a numbered step list (whichever reads more naturally for this workflow — not necessarily one step per narration line; group related actions together), and a brief closing note if there's a natural one (e.g. what happens next). Write it the way a real support/documentation team would, in a clear and professional tone.

Pick at most ${MAX_KB_SCREENSHOTS} of the numbered slides above that would most usefully appear as a screenshot in the article — key visual moments, not every step — and insert the placeholder [[SCREENSHOT:N]] (N = that slide's number) on its own line at the point in the article where it belongs.

Rules:
- Never state a specific person's name, employee name, company name, or the specific title of any test, certification, disclosure, template, or finding — describe them generically by role/purpose, exactly as the narration already does.
- The article body is raw HTML, not a JSON string — write it naturally. It's fine (expected, even) to quote a real button/label name like "Save Changes" using ordinary double quotes; don't avoid them or escape them, there is nothing to escape here.
- body_html must be simple HTML only: <p>, <h2>, <h3>, <ul>/<ol>/<li>, <strong>, <em>. No <script>, <style>, inline styles, classes, or a top-level <h1>/title (the title is stored separately).
- Output EXACTLY this format, no other text before or after:
SCREENSHOTS: [4, 9]
---BODY---
<p>...</p>...[[SCREENSHOT:4]]...`;
}
async function findCoverageInfo(scriptName) {
  try {
    const cov = await libraryFetch('GET', null, null, COVERAGE_URL);
    const item = cov.items?.find((i) => i.linked_script === scriptName);
    return { title: item?.title || null, sourceFile: item?.source_file || null, module: item?.module || null };
  } catch { return { title: null, sourceFile: null, module: null }; }
}

/**
 * Which module a rendered script belongs to, for its Drive folder and Pylon collection: the
 * script's own module (set when it was recorded from a planned workflow), else the coverage
 * table's record for it, else inferred from the app pages the recording visited — which is what
 * sorts manual recordings (no module of their own) instead of dumping them in "Other".
 * `inferred` is true when the answer came from the URLs, so callers can persist it onto the script.
 */
// Render-bar picks beyond the coverage modules: Academy curriculum tabs with no app module of
// their own, plus "Other". They're always explicit (never inferred). Platform and Employee
// Training have their own Drive folders (gdrive.mjs) and Pylon collections (pylon.mjs).
// (Defined in tools/drift/modules.mjs, shared with the drift job's exclusions; imported above.)

// Voices offered in the render bar. ElevenLabs names are the voices' names in the ElevenLabs library.
const NARRATION_VOICES = [
  { value: 'el:CvD6hF1BJzAFN428j1cO', label: 'Kristen', group: 'ElevenLabs', detail: 'Warm, corporate, steady' },
  { value: 'el:IDHS58OMlK9jZvRdhEVy', label: 'Jennifer', group: 'ElevenLabs', detail: 'Calm AI explainer' },
  { value: 'el:ZoiZ8fuDWInAcwPXaVeq', label: 'Josh', group: 'ElevenLabs', detail: 'Warm, smooth, steady (male)' },
  { value: 'el:Qp6Fte34lBUOY2WbPaa2', label: 'Ben', group: 'ElevenLabs', detail: 'ElevenLabs voice clone' },
  { value: 'el:1sOroIqNuijWLU6m22Wr', label: 'Helen', group: 'ElevenLabs', detail: 'ElevenLabs voice clone' },
  { value: 'el:ASKgFTYhNapAxfCKAxbr', label: 'Vince', group: 'ElevenLabs', detail: 'ElevenLabs voice clone' },
  { value: 'el:vTckqxNLVCsRq5sZsOrw', label: 'Elena', group: 'ElevenLabs', detail: 'ElevenLabs voice' },
  // VoiceStudio profiles are matched by NAME on each machine (profile ids differ per install); the
  // id here is only the fallback when VoiceStudio can't be asked. Import a .ovsvoice to add one.
  { value: 'vs:4bfebca6', vsName: 'The Upbeat', label: 'The Upbeat', group: 'VoiceStudio', detail: 'Local VoiceStudio' },
  { value: 'vs:02be33d6', vsName: 'Stephen', label: 'Stephen', group: 'VoiceStudio', detail: "Stephen's cloned voice (import Stephen.ovsvoice into VoiceStudio)" },
  { value: 'mac:Samantha', label: 'Samantha', group: 'macOS', detail: 'Built-in Mac voice' },
];
/** A value from the repo .env as renderer/tts.py sees it (env var first, then .env). The bridge's
 * loadDotEnv only imports an allow-list, and the narration keys aren't on it on purpose: exporting
 * them would hand renders ~/.hermes/.env's values over the repo's. */
function repoEnv(k) {
  if ((process.env[k] || '').trim()) return process.env[k].trim();
  try {
    const line = fs.readFileSync(path.join(REPO_ROOT, '.env'), 'utf8').split('\n').find((l) => l.trim().startsWith(`${k}=`));
    return line ? line.slice(line.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '') : '';
  } catch { return ''; }
}
// Any VoiceStudio profile id is accepted (they're per-install); other providers must be listed
// (built in above, or added by a teammate through the render bar's "+ Add voice").
function narrationVoiceValue(v) { const s = String(v || '').trim(); return NARRATION_VOICES.some((x) => x.value === s) || customVoices.some((x) => `el:${x.id}` === s) || /^vs:[\w-]{4,40}$/.test(s) ? s : ''; }

// ---- Team-added ElevenLabs voices (render bar "+ Add voice") ----
// One reserved shared-library record holds the list, so a voice anyone adds shows up in every
// teammate's picker (same pattern as _studio-drift-flags). Mirrored to out/_custom-voices.json so
// the list survives a library outage and narrationVoiceValue() can check it synchronously.
const VOICES_DOC_NAME = '_studio-voices';
const CUSTOM_VOICES_FILE = path.join(REPO_ROOT, 'out', '_custom-voices.json');
const EL_VOICE_ID_RE = /^[A-Za-z0-9]{20}$/;
function cleanCustomVoices(list) {
  const seen = new Set();
  return (Array.isArray(list) ? list : []).filter((v) => v && EL_VOICE_ID_RE.test(String(v.id || '')) && String(v.label || '').trim() && !seen.has(v.id) && seen.add(v.id))
    .map((v) => ({ id: v.id, label: String(v.label).trim().slice(0, 40), detail: String(v.detail || '').trim().slice(0, 120), addedBy: v.addedBy || null, addedAt: v.addedAt || null }));
}
let customVoices = (() => { try { return cleanCustomVoices(JSON.parse(fs.readFileSync(CUSTOM_VOICES_FILE, 'utf8')).voices); } catch { return []; } })();
let customVoicesFetchedAt = 0;
function mirrorCustomVoices() {
  try { fs.mkdirSync(path.dirname(CUSTOM_VOICES_FILE), { recursive: true }); fs.writeFileSync(CUSTOM_VOICES_FILE, JSON.stringify({ voices: customVoices }, null, 2)); } catch {}
}
/** The shared list. `fresh` adds a cache-busting param: the library's GET is CDN-cached for 60 s,
 * and a read-modify-write on a stale copy would drop a voice a teammate just added. Throws on a
 * library error (a missing record is just an empty list) so callers never mistake an outage for "none". */
async function fetchSharedVoices({ fresh = false } = {}) {
  try {
    const r = await libraryFetch('GET', { name: VOICES_DOC_NAME, ...(fresh ? { fresh: String(Date.now()) } : {}) });
    return cleanCustomVoices(r?.item?.script?.voices);
  } catch (e) {
    if (/not found/i.test(String(e?.message))) return [];
    throw e;
  }
}
async function refreshCustomVoices({ force = false } = {}) {
  if (!LIBRARY_SECRET || (!force && Date.now() - customVoicesFetchedAt < 60_000)) return customVoices;
  try {
    customVoices = await fetchSharedVoices({ fresh: force });
    customVoicesFetchedAt = Date.now();
    mirrorCustomVoices();
  } catch (e) { console.warn(`[voices] shared voice list unavailable, using the local copy: ${e.message}`); }
  return customVoices;
}
/** ElevenLabs characters left on the plan (the same /v1/user/subscription numbers renderer/tts.py
 * checks before a render): { remaining, limit, used, resetsAt } or null when unknown. Cached 2 min
 * so opening the panel doesn't hit ElevenLabs every time; `force` refreshes (after a render). */
let elCreditsCache = { at: 0, value: null };
async function elevenLabsCredits({ force = false } = {}) {
  const key = repoEnv('ELEVENLABS_API_KEY');
  if (!key) return null;
  if (!force && elCreditsCache.value && Date.now() - elCreditsCache.at < 120_000) return elCreditsCache.value;
  try {
    const r = await fetch('https://api.elevenlabs.io/v1/user/subscription', { headers: { 'xi-api-key': key }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return elCreditsCache.value;
    const d = await r.json();
    const limit = Number(d.character_limit) || 0, used = Number(d.character_count) || 0;
    const value = { remaining: Math.max(0, limit - used), limit, used,
      resetsAt: d.next_character_count_reset_unix ? new Date(d.next_character_count_reset_unix * 1000).toISOString() : null };
    elCreditsCache = { at: Date.now(), value };
    return value;
  } catch { return elCreditsCache.value; }
}
/** Look a voice up in this machine's ElevenLabs account: { name, category } or a user-facing error. */
async function lookupElevenLabsVoice(id) {
  const key = repoEnv('ELEVENLABS_API_KEY');
  if (!key) return { error: 'This machine has no ElevenLabs key (ELEVENLABS_API_KEY in .env), so the voice can\'t be checked.' };
  let r;
  try { r = await fetch(`https://api.elevenlabs.io/v1/voices/${id}`, { headers: { 'xi-api-key': key }, signal: AbortSignal.timeout(10000) }); }
  catch (e) { return { error: `Couldn't reach ElevenLabs: ${e.message}` }; }
  if (r.status === 401) return { error: 'ElevenLabs rejected this machine\'s API key.' };
  if (r.status === 400 || r.status === 404) return { error: 'ElevenLabs has no voice with that ID in our account. If it\'s from the Voice Library, add it to "My Voices" in ElevenLabs first, then try again.' };
  if (!r.ok) return { error: `ElevenLabs returned HTTP ${r.status}.` };
  const d = await r.json().catch(() => ({}));
  return { name: String(d.name || '').trim(), category: d.category || null };
}
/** This machine's VoiceStudio profiles: name -> id, or null when VoiceStudio isn't running. */
async function voiceStudioProfiles() {
  try {
    const r = await fetch(`${(repoEnv('VOICESTUDIO_URL') || 'http://127.0.0.1:3900').replace(/\/$/, '')}/v1/audio/voices`, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return null;
    const d = await r.json();
    return new Map((d.voices || []).filter((x) => x.type === 'profile').map((x) => [String(x.name).toLowerCase(), x.voice_id]));
  } catch { return null; }
}
// The team's standard narration voice: every published video is narrated by Elena. Every user's picker
// starts here, and any render that arrives without a pick (Auto-record batches, re-renders of older
// scripts) uses it too.
const DEFAULT_NARRATION_VOICE = 'el:vTckqxNLVCsRq5sZsOrw'; // Elena
/** Elena when this machine can use ElevenLabs; otherwise VoiceStudio, then the first usable voice. */
function defaultNarrationVoice(voices) {
  const ok = (v) => voices.find((x) => x.value === v && x.available);
  return (ok(DEFAULT_NARRATION_VOICE) || voices.find((x) => x.vsName === 'The Upbeat' && x.available) || voices.find((x) => x.available) || voices[0]).value;
}
/** Child-process env carrying the voice pick to renderer/tts.py (unset = the .env default chain). */
function narrationEnv(voice) {
  const v = narrationVoiceValue(voice);
  const env = { ...process.env };
  if (v) env.NARRATION_VOICE = v; else delete env.NARRATION_VOICE;
  return env;
}
async function resolveScriptModule(name, scriptObj, coverageModule) {
  // A coverage module, or a deliberate render-bar pick (Platform, Employee Training, Other); don't re-infer over it.
  // Same order as the drift job's exclusions (tools/drift/modules.mjs resolveModuleSync); only the coverage lookup
  // (library service) lives here.
  if (explicitModule(scriptObj?.module)) { const r = resolveModuleSync(scriptObj); return { module: r.module, inferred: r.inferred }; }
  const cov = coverageModule !== undefined ? coverageModule : (await findCoverageInfo(name)).module;
  const r = resolveModuleSync(scriptObj, cov);
  return { module: r.module, inferred: r.inferred };
}

function formatHumanTitle(str) {
  if (!str) return 'Walkthrough';
  let t = String(str).trim();
  if (t.includes('-') && (!t.includes(' ') || t.startsWith('How-to-') || t.startsWith('how-to-'))) {
    t = t.replace(/^How-to-/i, 'How to ').replace(/-/g, ' ');
  } else {
    t = t.replace(/^How-to-/i, 'How to ');
  }
  return t.replace(/\s+/g, ' ').trim();
}

function titleCaseFromScriptName(name) {
  return formatHumanTitle(name);
}

/**
 * Merge `fields` into the saved script (local mirror + shared library) by RE-READING it at write
 * time. The Drive upload and the Pylon publish run concurrently after a render; each used to hold a
 * copy read minutes earlier and write the whole thing back, so whichever finished last silently
 * erased the other's link (most scripts ended up with pylonArticleId but no driveVideoId). The
 * read-merge-write here is synchronous, so the two can't interleave inside it. `tag` prefixes the
 * warnings. Returns the merged script, or null if there's no saved script to update.
 */
async function patchSavedScript(name, fields, tag) {
  const scriptPath = path.join(REPO_ROOT, 'scripts', `${name}.script.json`);
  let merged = null;
  try {
    if (!fs.existsSync(scriptPath)) return null;
    merged = { ...JSON.parse(fs.readFileSync(scriptPath, 'utf8')), ...fields };
    fs.writeFileSync(scriptPath, JSON.stringify(merged, null, 2));
  } catch (e) {
    console.warn(`[${tag}] Could not write onto the saved script:`, e.message);
    return null;
  }
  if (LIBRARY_SECRET) {
    try { await libraryFetch('POST', null, { script: merged, updated_by: WHOAMI }); }
    catch (e) { console.warn(`[${tag}] Could not sync to shared script library:`, e.message); }
  }
  return merged;
}

// Mirrors a rendered video into stephen@hadrius.com's Google Drive as an "Anyone with the link"
// viewer copy, alongside the Pylon KB article, then writes the link back onto the saved script so
// the Recorded tab can show a Drive icon next to the Pylon one.
//
// A re-render replaces the SAME Drive file (see googleDriveUploadVideo) rather than creating a new
// one, so the share link embedded in the Circle training modules keeps working and picks up the new
// video. The saved driveVideoId is what identifies that file across re-renders.
async function startDriveUpload(name, videoPath) {
  const title = formatHumanTitle(name);
  const scriptPath = path.join(REPO_ROOT, 'scripts', `${name}.script.json`);
  let scriptObj = null;
  if (fs.existsSync(scriptPath)) {
    try { scriptObj = JSON.parse(fs.readFileSync(scriptPath, 'utf8')); } catch (_) {}
  }
  // Same module resolution publishRenderToPylon uses (resolveScriptModule): the script's own module,
  // then the coverage table, then inferred from the pages the recording visited.
  const { module, inferred } = await resolveScriptModule(name, scriptObj);
  const drive = await googleDriveUploadVideo(videoPath, title, module, { existingId: scriptObj?.driveVideoId });
  await patchSavedScript(name, { driveVideoId: drive.id, driveVideoUrl: drive.url, ...(inferred ? { module } : {}) }, 'gdrive');
  // Fill the lesson's link cell on the Academy curriculum sheet. Best-effort: never fails the upload.
  recordAcademyVideoLink({ title: scriptObj?.title || title, module, url: drive.url })
    .then((r) => console.log(`[academy-sheet] "${title}": ${r.status}${r.cell ? ` (${r.cell})` : ''}${r.current ? ` — cell already has ${r.current}` : ''}${r.where ? ` — ${r.where.join(', ')}` : ''}`))
    .catch((e) => console.warn(`[academy-sheet] couldn't write the link for "${title}": ${String(e?.message || e)}`));
  return drive;
}

// A translated render (e.g. Spanish) goes to the SAME module folder as the English video, named
// "<English title> (Spanish)", and replaces its own file on re-render via translations.<lang>.driveVideoId.
// The English driveVideoId, the Academy sheet link and the Pylon article are never touched by it.
async function startTranslatedDriveUpload(baseName, lang, videoPath) {
  const title = driveTitleFor(formatHumanTitle(baseName), lang);
  const scriptPath = path.join(REPO_ROOT, 'scripts', `${baseName}.script.json`);
  let scriptObj = null;
  try { scriptObj = JSON.parse(fs.readFileSync(scriptPath, 'utf8')); } catch (_) {}
  const { module } = await resolveScriptModule(baseName, scriptObj);
  const drive = await googleDriveUploadVideo(videoPath, title, module, { existingId: scriptObj?.translations?.[lang]?.driveVideoId });
  await patchSavedTranslation(baseName, lang, { driveVideoId: drive.id, driveVideoUrl: drive.url }, 'gdrive');
  return drive;
}

/** Merge fields into script.translations[lang] on the saved script, re-read at write time. */
async function patchSavedTranslation(name, lang, fields, tag) {
  let current = null;
  try { current = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'scripts', `${name}.script.json`), 'utf8')); } catch (_) { return null; }
  const translations = { ...(current.translations || {}) };
  translations[lang] = { ...(translations[lang] || {}), ...fields };
  return patchSavedScript(name, { translations }, tag);
}

async function publishRenderToPylon(name, outDir) {
  const reportPath = path.join(outDir, 'report.json');
  const videoPath = path.join(outDir, `${name}.mp4`);
  if (!fs.existsSync(reportPath)) throw new Error('missing report.json');
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  const slides = report.slides || [];
  if (!slides.length) throw new Error('no slides to build an article from');

  const { title: coverageTitle, sourceFile: coverageSource, module: coverageModule } = await findCoverageInfo(name);
  let scriptObj = null;
  const scriptPath = path.join(REPO_ROOT, 'scripts', `${name}.script.json`);
  if (fs.existsSync(scriptPath)) {
    try { scriptObj = JSON.parse(fs.readFileSync(scriptPath, 'utf8')); } catch (_) {}
  }
  const rawTitle = scriptObj?.title || scriptObj?.name || coverageTitle || name;
  const title = formatHumanTitle(rawTitle);
  const { module, inferred: moduleInferred } = await resolveScriptModule(name, scriptObj, coverageModule);
  const sourceFile = scriptObj?.sourceFiles?.[0] || coverageSource;
  const narratedSlides = slides.filter((s) => (s.narration || s.caption || '').trim()).map((s) => ({ slide: s.slide, text: (s.narration || s.caption).trim() }));
  if (!narratedSlides.length) throw new Error('no narrated slides to write from');

  const prompt = buildKbArticlePrompt(title, narratedSlides, sourceFile);
  const result = await runClaudeCli(prompt);
  // A delimiter split, not JSON.parse — asking the model to hand-write body_html as an escaped JSON
  // string value was fragile in practice: an ordinary quote inside the HTML (quoting a real button
  // label, which the prompt explicitly invites) is exactly the kind of thing models occasionally
  // fail to escape correctly, and one bad quote breaks the whole response. Raw HTML after a plain
  // text marker has nothing to escape at all.
  // Tolerate the model dressing the marker up (bolding it, extra dashes/spaces, a code fence
  // around it) before giving up — a strict indexOf() on the exact literal was failing runs where
  // Claude's output was otherwise perfectly usable, just not byte-for-byte "---BODY---".
  const markerMatch = result.match(/\**-{2,}\s*BODY\s*-{2,}\**/i);
  if (!markerMatch) {
    console.warn(`[pylon] "${name}" — model output missing the ---BODY--- marker. Raw output (first 2000 chars):\n${result.slice(0, 2000)}`);
    throw new Error('model output missing the ---BODY--- marker');
  }
  const markerAt = markerMatch.index;
  const screenshotsLine = result.slice(0, markerAt);
  let bodyHtml = result.slice(markerAt + markerMatch[0].length).trim();
  bodyHtml = bodyHtml.replace(/^```(?:html)?\s*/i, '').replace(/```\s*$/, '').trim();
  if (!bodyHtml) throw new Error('model returned an empty article body');
  const screenshotsMatch = screenshotsLine.match(/\[[\d,\s]*\]/);
  let rawScreenshots = [];
  try { rawScreenshots = screenshotsMatch ? JSON.parse(screenshotsMatch[0]) : []; } catch { rawScreenshots = []; }
  const screenshotSlides = [...new Set(rawScreenshots.filter((n) => slides.some((s) => s.slide === n)))].slice(0, MAX_KB_SCREENSHOTS);
  for (const n of screenshotSlides) {
    const slide = slides.find((s) => s.slide === n);
    // assemble.py writes annotated/<file> (highlight + pointer burned in) for every slide with a
    // target; fall back to the bare capture for slides that had nothing to point at.
    const annotatedPath = path.join(outDir, 'annotated', slide.file);
    const slidePath = fs.existsSync(annotatedPath) ? annotatedPath : path.join(outDir, 'slides', slide.file);
    const placeholder = `[[SCREENSHOT:${n}]]`;
    if (!bodyHtml.includes(placeholder)) continue;
    try {
      const att = await pylonUploadAttachment(slidePath, `${title} — step ${n}`);
      bodyHtml = bodyHtml.replaceAll(placeholder, `<img src="${att.url}" alt="${title} — screenshot">`);
    } catch (e) {
      console.warn(`  screenshot upload failed for slide ${n}: ${e.message} — dropping placeholder`);
      bodyHtml = bodyHtml.replaceAll(placeholder, '');
    }
  }
  bodyHtml = bodyHtml.replace(/\[\[SCREENSHOT:\d+\]\]/g, ''); // any the model referenced but we didn't upload

  // Embed video using Pylon's native video player component
  if (fs.existsSync(videoPath)) {
    try {
      const videoAtt = await pylonUploadAttachment(videoPath, title);
      const videoFileName = path.basename(videoPath);
      const videoHtml = `<video src="${videoAtt.url}" data-width="100%" alt="${videoFileName}" title="${videoFileName}" class="kb-video" controls="true" preload="metadata"></video>\n`;
      bodyHtml = `${videoHtml}${bodyHtml}`;
    } catch (e) {
      console.warn(`  video upload failed: ${e.message} — publishing article without video`);
    }
  }

  const article = await pylonCreateArticle({ title, bodyHtml, collectionId: pylonCollectionForModule(module) });

  const targetModule = canonicalModule(module) || module || 'Testing program';

  // 0. Link the saved script to the article it was published from, both directions: the script
  // gets the article id/url (so a re-render knows an article already exists for it), and
  // /pylon/articles reads this same field back to offer a "Load script" button per article.
  // Merged onto a fresh read (not written from the scriptObj read at the top of this function) so
  // the concurrent Drive upload's driveVideoId isn't clobbered.
  if (scriptObj) {
    const fields = { pylonArticleId: article.id, pylonArticleUrl: pylonArticleUrl(article), ...(moduleInferred ? { module } : {}) };
    Object.assign(scriptObj, fields);
    await patchSavedScript(name, fields, 'pylon');
  }

  // 1. Record in local manual links
  try {
    const links = new Set(readManualLinks());
    links.add(title);
    writeManualLinks([...links]);
    invalidateCoverageCache();
  } catch (_) {}

  // 2. Sync to shared team repository (Neon)
  if (LIBRARY_SECRET && targetModule && title) {
    try {
      const candKey = candSlug(`${targetModule}-${title}`);
      // Ensure candidate exists in Neon table
      await libraryFetch('POST', null, {
        candidates: [{
          key: candKey,
          module: targetModule,
          title: title,
          description: `Walkthrough video: ${name}`,
          start_route: scriptObj?.environment?.startUrl || scriptObj?.steps?.[0]?.route || '/overview',
          source_file: scriptObj?.steps?.[0]?.sources?.[0] || null,
          priority: 'medium',
          updated_by: WHOAMI
        }],
        full_scan: false
      }, COVERAGE_URL);

      // Mark candidate as linked to this walkthrough script
      await libraryFetch('PATCH', null, {
        key: candKey,
        linked_script: name,
        updated_by: WHOAMI
      }, COVERAGE_URL);
    } catch (e) {
      console.warn('[pylon] Could not sync link to shared repository:', e.message);
    }
  }

  // 3. Update local workflows.json
  try {
    if (fs.existsSync(WORKFLOWS_FILE)) {
      const data = JSON.parse(fs.readFileSync(WORKFLOWS_FILE, 'utf8'));
      if (Array.isArray(data.modules)) {
        let modObj = data.modules.find(m => m.module.toLowerCase() === targetModule.toLowerCase());
        if (!modObj) {
          modObj = { module: targetModule, workflows: [] };
          data.modules.push(modObj);
        }
        let wf = (modObj.workflows || []).find(w => w.title.toLowerCase() === title.toLowerCase());
        if (wf) {
          wf.linkedScript = name;
          wf.status = 'covered';
        } else {
          modObj.workflows.unshift({
            title,
            purpose: `Walkthrough video: ${name}`,
            startRoute: scriptObj?.environment?.startUrl || scriptObj?.steps?.[0]?.route || '/overview',
            priority: 'medium',
            steps: (scriptObj?.steps || []).map(s => s.instruction || s.caption || s.narration || '').filter(Boolean),
            sources: [],
            linkedScript: name,
            status: 'covered'
          });
        }
        fs.writeFileSync(WORKFLOWS_FILE, JSON.stringify(data, null, 2));
      }
    }
  } catch (_) {}

  return article;
}

function buildAutoHealPrompt(step, candidates, route) {
  const t = step.target || {};
  return `You are an automated code-aware debugger repairing a broken browser walkthrough step that failed due to UI drift or code changes in the Hadrius web app.

BROKEN STEP:
- Action: ${step.action}
- Route: ${route || step.route || 'unknown'}
- Narration / User Intent: "${step.narration || ''}"
- Caption: "${step.caption || ''}"
- Original Target Fingerprint:
${JSON.stringify(t, null, 2)}

LIVE CANDIDATE ELEMENTS EXTRACTED FROM THE PAGE:
${JSON.stringify(candidates, null, 2)}

INSTRUCTIONS:
1. USE MCP TOOLS (mcp__hadrius-codebase__search_code, mcp__hadrius-codebase__read_file) to search the Hadrius frontend codebase (e.g. apps/hadrius-app/src/) for this route, component, or the previous button text "${t.text || t.name || ''}".
2. Inspect the component code or recent git changes to see how this button/control was renamed, what new data-testid, aria-label, or icon button replaces it, or if it was moved into a dropdown/actions menu.
3. Match the code findings against the LIVE CANDIDATE ELEMENTS list above.
4. Output ONLY a JSON object in this exact format (no markdown fences, no extra text):
{
  "candidateId": <integer matching candidateId from the candidates list, or null if not found>,
  "confidence": <number between 0.0 and 1.0>,
  "codeEvidence": "<1-2 sentences citing exact file/component code found via MCP>",
  "explanation": "<short plain English sentence explaining why this candidate replaces the broken step>"
}`;
}

// Create ✨ tab: AI slide decks built from recorded screenshots (tools/deck-studio.mjs).
const deckStudio = createDeckStudio({
  REPO_ROOT, libraryFetch, hasLibrary: () => !!LIBRARY_SECRET, safeName, formatHumanTitle,
  googleDriveDownloadRecording, googleDriveConfigured, inferModuleFromScript, claudeEnv, extractJson, WHOAMI,
  drive: {
    configured: googleDriveConfigured, folderId: SLIDE_DECKS_FOLDER_ID, uploadDeck: googleDriveUploadDeck,
    listDeckFiles: googleDriveListDeckFiles, fetchFile: googleDriveFetchFile, deleteDeck: googleDriveDeleteDeck,
  },
});

// Motion (behind KBS_STUDIO_V2=1; off, every /motion request answers { enabled: false }): tools/motion-studio.mjs.
// The one instance whose per-project gate every Motion writer shares (main plan §10.2).
// Studio v2 (decision E, main plan 10.1 item 8): Claude calls made for a Motion draft run the Claude CLI only, pinned to
// chatModel()/chatEffort(), with no Codex/Agy fallback (runClaude strict). The prompt, reply parser and clean-up are the
// ones "Stop & draft narration" uses; the classic /narrate and /translate paths keep runClaudeCli unchanged.
const MOTION_CLAUDE_TOOLS = ['search_code', 'read_file', 'file_tree', 'list_directory', 'list_repos', 'get_framework', 'get_policy', 'search_by_tag'].map((tool) => `mcp__hadrius-codebase__${tool}`).join(',');
const motionClaude = (prompt, { signal } = {}) => runClaude(prompt, { strict: true, signal, model: chatModel(), effort: chatEffort(), allowedTools: MOTION_CLAUDE_TOOLS, maxTurns: 40, timeout: 300000 });
async function writeMotionNarration(script, { signal } = {}) {
  const reply = await motionClaude(buildPrompt(script.steps, script.title || script.name), { signal });
  return sanitizeNarrationLines(parseNarrationLines(reply, script.steps.length, narrationStepLines(script.steps)));
}
const motionStudio = createMotionStudio({
  REPO_ROOT, enabled: studioV2On, classicRenderRunning: () => !!render.running,
  drafts: {
    safeName, formatHumanTitle, narrate: writeMotionNarration, claude: motionClaude, fetchRecording: fetchRecordingFromDrive,
    hasElevenLabsKey: () => !!repoEnv('ELEVENLABS_API_KEY'), defaultVoice: () => DEFAULT_NARRATION_VOICE,
    acceptVoice: async (v) => { await refreshCustomVoices(); return narrationVoiceValue(v); },   // a teammate may have just added it
    lookupVoice: lookupElevenLabsVoice,
    credits: () => freshElevenLabsCredits({ key: repoEnv('ELEVENLABS_API_KEY') }),          // fresh or unknown, never a cached number
    pickedModule: explicitModule,
    resolveModule: async (name, script) => { try { return (await resolveScriptModule(name, script)).module || ''; } catch { return ''; } },
  },
});
// M3 review (tools/motion-review.mjs): the one writer of a version 2 project's spec + script + history + costs, over the
// same studio gate (main plan §10.2). Mounted before motionStudio.handle; anything it does not own falls through to M1.
// Save is local only: a draft name already used by a local script (scripts/<name>.script.json) is refused, never overwritten,
// unless the owner linked the draft to that classic lesson ("Replace lesson", tools/motion-replace.mjs): the link reads
// the lesson's script fresh from the shared library (else scripts/) for its Drive/Pylon ids; the suggestion reads only
// local scripts/. motionLibraryGet is declared further down and only called per request.
const motionReview = createMotionReview({
  studio: motionStudio, REPO_ROOT, enabled: studioV2On, whoami: WHOAMI,   // receipts name who (Library Updated by)
  nameExists: (name) => fs.existsSync(path.join(REPO_ROOT, 'scripts', `${name}.script.json`)),
  getLesson: async (name) => (await motionLibraryGet(name))?.script || motionSavedScript(name),
  lessons: () => localLessons(REPO_ROOT),
  // Re-shoot over a lesson's own published Motion video: the publisher's read-only service checks (motionPublish is
  // declared further down and only called per request).
  checkMotionLesson: (name, lesson) => motionPublish.checkMotionLesson(name, lesson),
});
// M4 Edit tab (tools/motion-open.mjs): GET/POST /motion/open and GET/POST /motion/:id/revoice-all, sharing the one studio
// gate and the one review writer. Opening reads the saved script from the shared library first WITHOUT the /library route
// (its fallback writes scripts/): a library error refuses the open instead of falling back to an older local copy. The
// voice list is the in-memory picker (no refresh, no mirror write). Case (d) rebuild and M6 download are not wired yet,
// so they answer "cannot" in plain words.
async function motionSavedScript(name) {
  if (LIBRARY_SECRET) {
    try {
      const r = await libraryFetch('GET', { name });
      const item = r?.item || (Array.isArray(r?.items) ? r.items.find((i) => i.name === name) : null);
      if (item?.script) return item.script;
    } catch (e) { if (!/not found/i.test(String(e?.message))) throw e; }
  }
  try { return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'scripts', `${safeName(name)}.script.json`), 'utf8')); } catch { return null; }
}
const motionVoiceList = async () => {
  const seen = new Set();
  return [...NARRATION_VOICES.map((v) => ({ value: v.value, label: v.label })), ...customVoices.map((v) => ({ value: `el:${v.id}`, label: v.label }))]
    .filter((v) => /^el:[A-Za-z0-9]{20}$/.test(v.value) && !seen.has(v.value) && seen.add(v.value));
};
// M6: the shared Motion project store (Hadrius Academy/_motion/<name>/ on Drive). Reads never create anything; writes only on
// the publisher Mac (KBS_MOTION_PUBLISHER_HOST = this hostname, or unset on a single-publisher setup).
const motionWriterAllowed = () => { const host = repoEnv('KBS_MOTION_PUBLISHER_HOST'); return !host || host === os.hostname(); };
const motionBundleStore = googleDriveMotionStore({ canWrite: motionWriterAllowed });
const motionOpen = createMotionOpen({
  REPO_ROOT, studio: motionStudio, review: motionReview, enabled: studioV2On, whoami: WHOAMI,
  getScript: motionSavedScript, voices: motionVoiceList, defaultVoice: DEFAULT_NARRATION_VOICE, fetchRecording: fetchRecordingFromDrive,
  bundle: createMotionBundleAdapter({ store: motionBundleStore, configured: googleDriveConfigured }), originOf: (shared) => originRecord(shared),
});
// Library (tools/motion-recent.mjs): GET /motion/recent (Recently recorded) and GET /motion/times (Created / Updated
// columns). Reads only: stat() and small JSON files under out/_motion, out/_recordings and scripts/; nothing is written.
const motionRecent = createMotionRecent({ REPO_ROOT, enabled: studioV2On, whoami: WHOAMI });
// M5 chat (tools/motion-chat.mjs): describe -> clarify -> grounded plan -> approve -> Hadrius Academy capture -> M2 build
// -> M3 review, and the per-slide visual chat. Every Claude call is the Claude CLI pinned to claude-opus-5-5 at high
// effort (owner decision, main plan 10.1 item 8): runClaude strict, no Codex/Agy fallback; the controller also refuses any
// answer whose actual model (modelUsage) differs. The capture borrows one AI-recorder browser slot (its own signed-in
// profile) and gives it back; Academy (company 1150) is fixed inside the controller. Mounted before every other /motion
// handler. Nothing here publishes, uploads or saves.
// `image` (the slide chat): Claude may Read exactly one file, a private copy of that slide's screenshot, and nothing else
// (tools/motion-chat-vision.mjs has the exact limits); same strict model and effort, no fallback.
// `draw` (drawn screens, tools/motion-chat-drawn.mjs drawRunnerOptions, built there and never from a request): the
// read-only codebase MCP + company_features + Read of the private reference copies only, --permission-mode dontAsk,
// built-ins NOT narrowed (ToolSearch must stay or the MCP tools are unreachable); same strict model and effort.
// `onProgress` (the chat's live activity: tools used, files read, Claude's notes): the strict call streams (stream-json);
// its answer, model check and cost are the same as without it.
const motionChatAsk = (prompt, { signal, onMeta, onProgress = null, tools = false, image = null, draw = null } = {}) => (image
  ? withSlideImage(image, (file, dir) => runClaude(visionPrompt(prompt, file), { strict: true, model: MOTION_MODEL, effort: MOTION_EFFORT, signal, onMeta, onProgress, ...slideVisionOptions(file, dir) }))
  : draw ? runClaude(prompt, { strict: true, model: MOTION_MODEL, effort: MOTION_EFFORT, signal, onMeta, onProgress, allowedTools: draw.allowedTools, permissionMode: draw.permissionMode,
    noSessionPersistence: draw.noSessionPersistence, cwd: draw.cwd, maxTurns: draw.maxTurns, timeout: draw.timeout })
  : runClaude(prompt, { strict: true, model: MOTION_MODEL, effort: MOTION_EFFORT, signal, onMeta, onProgress,
    ...(tools ? { allowedTools: MOTION_CLAUDE_TOOLS, maxTurns: 40, timeout: 600000 } : { noTools: true, maxTurns: 2, timeout: 120000 }) }));
async function motionRecorderSlot({ signal } = {}) {
  const { slotProfileDir } = await loadAiRecord();
  while (!aiSlots.length) {
    if (signal?.aborted) throw new Error('cancelled');
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (signal?.aborted) throw new Error('cancelled');
  const slot = aiSlots.shift();
  let released = false;
  return { profileDir: slotProfileDir(slot), release: () => { if (released) return; released = true; aiSlots.push(slot); pumpAiQueue(); } };
}
// Whether a published video's Pylon article is still a draft, for the Record with Claude chat's status line. Never blocks a
// chat read for long: a cached answer, else one Pylon read raced against 1.5 s (null = not known yet). A "still a draft"
// answer is kept only 30 s, so publishing the article in Pylon shows in the chat on the next look; "live" is kept 10 min.
const pylonDraftSeen = new Map();   // articleId -> { at, draft: bool|null, pending: Promise|null }
async function pylonArticleDraft(articleId) {
  const hit = pylonDraftSeen.get(articleId);
  if (hit && Date.now() - hit.at < (hit.draft === true ? 30e3 : 10 * 60e3)) return hit.draft;
  const rec = hit || { at: 0, draft: null, pending: null };
  if (!rec.pending) {
    rec.pending = pylonGetArticle(articleId).then((a) => { rec.draft = a ? !a.is_published : null; }, () => {}).finally(() => { rec.at = Date.now(); rec.pending = null; });
    pylonDraftSeen.set(articleId, rec);
  }
  await Promise.race([rec.pending, new Promise((r) => setTimeout(r, 1500))]);
  return rec.draft;
}
const motionChat = createMotionChat({
  REPO_ROOT, studio: motionStudio, review: motionReview, enabled: studioV2On,
  ask: motionChatAsk, sourceReachable: () => codebaseReachable({ maxAgeMs: 0 }),
  record: async (item, options) => (await loadAiRecord()).runAiRecord(item, options),
  recorderSlot: motionRecorderSlot, voices: motionVoiceList, pickModule: explicitModule, projectHeld: (id) => motionOpen.held(id),
  imageSize: (file) => pngSize(file),
  // What became of a chat's draft (tools/motion-chat-video.mjs): whether the current render is the published file (the
  // publisher's light status, hashed once per size+mtime) and whether its Pylon article is still a draft (cached reads).
  publishedCurrent: async (name) => { const p = (await motionPublish.status(name, { light: true }))?.published; return p ? !!p.current : null; },
  pylonDraft: (articleId) => pylonArticleDraft(articleId),
  // Drawn screens (M5 Task 10): a blocked screen the recorder proved, or a drawn slide's redraw; Satoshi and the app's
  // icon set are the defaults of tools/motion-drawn.mjs (assets/fonts, assets/drawn-icons).
  draw: (input) => drawScreen(input, { ask: motionChatAsk }),
  // Before anything is done in Academy: the ElevenLabs key and a fresh, nonzero balance (unknown is a hold).
  preflight: async () => {
    if (!repoEnv('ELEVENLABS_API_KEY')) return 'Nothing was approved: this Mac has no ElevenLabs key, and Motion videos are narrated by ElevenLabs only.';
    const credits = await freshElevenLabsCredits({ key: repoEnv('ELEVENLABS_API_KEY') });
    if (!credits) return 'Nothing was approved: the ElevenLabs balance could not be checked. Try again when it can be read.';
    if (credits.remaining === 0) return 'Nothing was approved: ElevenLabs has no characters left this month, so the narration cannot be voiced.';
    return null;
  },
});

// M6 publish (tools/motion-publish.mjs): GET/POST /motion/:id/publish, /publish/prepare, /publish/video.mp4 and POST
// /motion/:id/unpublish. Publishing is its own reviewed step after Save (never automatic): the request is bound to the
// exact MP4 SHA-256 and the server-built review hash, and every replace needs its own confirmation token. It writes where
// a classic render writes (Drive in place with the old revision kept, the Pylon article's video only or a new reviewed
// draft, the shared script + scripts/ mirror, the Academy sheet) plus the project bundle and the drift baseline, journaled
// for Undo. The article text is drafted only by POST /prepare: strict Claude claude-opus-5-5 at high effort, no fallback,
// and a draft whose actual model differs is refused.
const motionLibraryGet = async (name) => {
  try {
    const r = await libraryFetch('GET', { name, fresh: String(Date.now()) }), item = r.item || (r.items || []).find((i) => i.name === name);
    return item?.script ? { script: item.script, updatedBy: item.updated_by || null, updatedAt: item.updated_at || null } : null;
  } catch (e) { if (/not found/i.test(String(e?.message || ''))) return null; throw e; }
};
async function draftMotionArticle({ title, slides, sourceFile }) {
  let meta = null;
  const result = await runClaude(buildKbArticlePrompt(title, slides, sourceFile || undefined), { strict: true, model: MOTION_MODEL, effort: MOTION_EFFORT, allowedTools: MOTION_CLAUDE_TOOLS, maxTurns: 40, timeout: 600000, onMeta: (m) => { meta = m; } });
  return { result, model: meta?.model || null, turns: meta?.turns ?? null };
}
const motionPublish = createMotionPublisher({
  REPO_ROOT, studio: motionStudio, reviewService: motionReview, store: motionBundleStore, enabled: studioV2On, whoami: WHOAMI, log: (m) => console.log(m),
  writerAllowed: motionWriterAllowed, draftArticle: draftMotionArticle, collectionFor: pylonCollectionForModule,
  classicBusy: (name) => !!render.running || (render.name === name && [render.drive, render.pylon].some((x) => x?.status === 'pending')),
  driftLock: () => acquireDriftLock(path.join(DRIFT_EXEC_STATE_ROOT, 'executor.lock')),
  driveConnected: () => checkGoogleDrive({ maxAgeMs: 0 }), libraryConfigured: () => !!LIBRARY_SECRET, pylonConnected: () => checkPylon({ maxAgeMs: 0 }),
  drive: createDriftDriveClient({ fetchAuthorized: googleDriveAuthorizedFetch }),
  uploadVideo: googleDriveUploadVideo, findVideo: googleDriveFindVideo, trashFile: (id) => googleDriveTrashFile(id),
  uploadRecordings: createMotionRecordingUploader({ uploadRecording: googleDriveUploadRecording, downloadRecording: googleDriveDownloadRecording }),
  pylon: {
    getArticle: async (id) => { try { return await pylonGetArticle(id); } catch (e) { if (/\b404\b|not found/i.test(String(e?.message || ''))) return null; throw e; } },
    uploadAttachment: pylonUploadAttachment, updateBody: pylonUpdateArticleBody, articleUrl: pylonArticleUrl, deleteArticle: pylonDeleteArticle,
    createPrepared: ({ title, bodyHtml, collectionId }) => pylonCreateArticle({ title, bodyHtml, collectionId, isPublished: false }),
  },
  library: { get: motionLibraryGet, put: (script) => libraryFetch('POST', null, { script, updated_by: WHOAMI }), remove: (name) => libraryFetch('DELETE', { name }) },
  scriptPath: driftScriptPath, resolveModule: async (name, script) => (await resolveScriptModule(name, script)).module, formatTitle: formatHumanTitle, driveTitleFor,
  sheet: { record: recordAcademyVideoLink, clear: clearAcademyVideoLink },
});

// Studio page Connectors modal (tools/connectors.mjs): GET /connectors (every connection's status), Terminal sign-ins,
// the Google Drive OAuth loopback, and verified Pylon/ElevenLabs keys. Writes only GOOGLE_REFRESH_TOKEN, PYLON_API_TOKEN
// and ELEVENLABS_API_KEY to .env (atomic, 0600), then updates process.env and the caches so no restart is needed.
const connectors = createConnectors({
  repoRoot: REPO_ROOT, envPath: path.join(REPO_ROOT, '.env'), profileDir: PROFILE_DIR, port: PORT, env: process.env, getEnv: repoEnv,
  checks: { claude: checkClaudeAuth, codebase: checkCodebaseMcp, drive: checkGoogleDrive, pylon: checkPylon },
  codebaseMissingHint: CODEBASE_MCP_MISSING_HINT, execFile,
  onSaved: (key) => {
    if (key === 'GOOGLE_REFRESH_TOKEN') resetGoogleDriveState();
    if (key === 'PYLON_API_TOKEN') resetPylonState();
    if (key === 'ELEVENLABS_API_KEY') elCreditsCache = { at: 0, value: null };
  },
});

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const u = new URL(req.url, 'http://x');
  loadDotEnv();
  if (u.pathname === '/connectors' || u.pathname.startsWith('/connectors/')) return connectors.handle(req, res, u);
  if (u.pathname === '/decks' || u.pathname.startsWith('/decks/')) return deckStudio.handle(req, res, u);
  if (u.pathname === '/motion' || u.pathname.startsWith('/motion/')) {
    if (motionRecent.owns(u)) return motionRecent.handle(req, res, u);      // GET /motion/recent, /motion/times (Library, reads only)
    if (motionChat.owns(u)) return motionChat.handle(req, res, u);          // /motion/chat/** and /motion/:id/slides/:sceneId/chat (M5)
    if (motionOpen.owns(u)) return motionOpen.handle(req, res, u);          // /motion/open and /motion/:id/revoice-all (M4)
    if (await motionOpen.guard(req, res, u)) return undefined;              // whole-video voicing hold, narration lock
    if (motionPublish.owns(u)) return motionPublish.handle(req, res, u);    // /motion/:id/publish[/prepare|/video.mp4], /unpublish (M6)
    if (await motionReview.handle(req, res, u)) return undefined;
    return motionStudio.handle(req, res, u);
  }

  // ---- Drift jobs (Updates modal in the panel). GET /drift/jobs?status=&kind= proxies the shared
  // service; POST /drift/jobs/:id/decision {decision, note, expectedVersion} decides as WHOAMI (CAS).
  if (req.method === 'POST' && u.pathname === '/drift/jobs/test') {
    // Synthetic "routing check — do not act" job: proves the Slack message, thread images, buttons and
    // write-back end to end without touching any real video. Uses the How-to-Find-a-Project-ID pilot's
    // recorded vs. recaptured screenshot as sample evidence when those files exist on this machine.
    try {
      const { before = null, after = null, kind = 'auto_update', tag = new Date().toISOString(), preview = null } = await readJsonBody(req);
      // Optional local MP4 to exercise the preview upload (first thread reply). The job carries no certified
      // automaticResult, so approving it is refused by the executor (not_previewed) and nothing is ever published.
      const previewFile = preview ? driftEvidenceFile(String(preview)) : null;
      if (preview && (!previewFile || !/\.mp4$/i.test(previewFile))) return sendJson(res, 400, { ok: false, error: 'preview must be an .mp4 under the drift scratch dir, out/ or .drift-cache' });
      const name = 'routing-check-do-not-process';
      const isAuto = kind !== 'manual_rerecord';
      const change = {
        step: 1, index: 0, verdict: isAuto ? 'slide_update' : 'full_rerecord', action: 'navigate', changeTypes: isAuto ? ['screenshot', 'narration'] : ['screenshot'],
        reasonCodes: ['routing_check'], why: ['ROUTING CHECK — synthetic job to test Slack approval. Do not act on it.'],
        narrationFlagged: false, oldNarration: 'This is the old narration line (test only).', newNarration: isAuto ? 'This is the proposed new narration line (test only).' : null,
        metrics: null, before: before ? { path: before } : null, after: after ? { path: after } : null, diff: null,
      };
      const details = {
        schema: 1,
        video: { name, title: 'ROUTING CHECK — do not act', module: null, stepCount: 3 },
        links: { drive: null, pylon: null, studio: null },
        detection: { source: 'routing_check', prs: [], runAt: new Date().toISOString(), verdict: change.verdict, complete: true, summary: `Synthetic test job (${tag}). Approve or deny it to test the buttons; nothing will be updated.`, contactSheet: null },
        reasons: change.why, changes: [change],
        untouched: { steps: [2, 3], narrationUnchangedSteps: [2, 3], unverified: [], framesPreservedPct: 66.7, oldDurationSec: 27, newDurationSec: 27.4 },
        elevenLabsChars: isAuto ? change.newNarration.length : 0,
        rerecordReason: isAuto ? [] : ['ROUTING CHECK — synthetic re-record job. Do not act on it.'],
        ...(isAuto && previewFile ? { preview: { path: previewFile, sha256: crypto.createHash('sha256').update(fs.readFileSync(previewFile)).digest('hex') } } : {}),
      };
      const fingerprint = 'routing-check-' + crypto.createHash('sha256').update(`${kind}|${tag}`).digest('hex').slice(0, 16);
      const out = await submitDriftJob({ video_name: name, video_title: details.video.title, kind: isAuto ? 'auto_update' : 'manual_rerecord', fingerprint, details, created_by: WHOAMI });
      return sendJson(res, 200, { ok: true, id: out.job?.id, status: out.job?.status, slack: out.slack });
    } catch (e) {
      return sendJson(res, driftErrorStatus(e), { ok: false, error: String(e?.message || e) });
    }
  }

  if (req.method === 'POST' && u.pathname === '/drift/weekly/submit') {
    try {
      const body = await readJsonBody(req);
      const r = await submitWeeklyRun({ runDir: body.runDir, names: body.names, dryRun: body.dryRun !== false, includeAutomaticRepairs: !!body.includeAutomaticRepairs });
      return sendJson(res, 200, { ok: true, ...r });
    } catch (e) { return sendJson(res, e?.status || driftErrorStatus(e), { ok: false, error: String(e?.message || e) }); }
  }
  if (req.method === 'POST' && u.pathname === '/drift/weekly/run') {
    try {
      const body = await readJsonBody(req);
      let allowlistPath = null;
      if (body.allowlist) {
        allowlistPath = body.allowlist === true ? DRIFT_ALLOWLIST : path.resolve(REPO_ROOT, String(body.allowlist));
        if (allowlistPath !== DRIFT_ALLOWLIST) return sendJson(res, 400, { ok: false, error: 'allowlist must be tools/drift/allowlist.json' });
      }
      if (!allowlistPath && !(Array.isArray(body.names) ? body.names.length : body.names)) return sendJson(res, 400, { ok: false, error: 'names or allowlist required' });
      // Capture identity: body.session, else DRIFT_CAPTURE_SESSION in .env ('owner' = the operator's Chrome sign-in,
      // which sees the same records as the original recordings; 'automation' = each tenant's automation account).
      const session = body.session != null ? String(body.session) : (repoEnv('DRIFT_CAPTURE_SESSION') || 'automation');
      const r = driftWeeklyRunner.start({ names: allowlistPath ? null : body.names, allowlistPath, source: String(body.source || 'manual'), submitDryRun: body.dryRun !== false, captureDryRun: !!body.captureDryRun, noJudge: !!body.noJudge, session });
      return sendJson(res, r.started ? 202 : (String(r.error).startsWith('busy') ? 409 : 400), { ok: !!r.started, ...r });
    } catch (e) { return sendJson(res, 400, { ok: false, error: String(e?.message || e) }); }
  }
  if (req.method === 'GET' && u.pathname === '/drift/weekly/status') {
    return sendJson(res, 200, { ok: true, ...driftWeeklyRunner.status(), prTrigger: driftPrTriggerMode() || 'off', earlyQueue: driftEarlyQueue.state() });
  }
  if (req.method === 'GET' && u.pathname === '/drift/jobs') {
    try {
      const out = await driftJobs.list({ status: u.searchParams.get('status') || undefined, kind: u.searchParams.get('kind') || undefined, limit: u.searchParams.get('limit') || 50 });
      const jobs = (out.jobs || []).map((j) => (j.status === 'published' || j.status === 'failed' ? { ...j, local: driftLocalJobState(j.id) } : j));
      // Say which before/after screenshots are on this Mac, so the Updates list shows "Not on this machine" without
      // requesting (and 404ing) each missing image.
      for (const j of jobs) {
        const ch = j?.details?.changes;
        if (Array.isArray(ch)) j.details = { ...j.details, changes: ch.map((c) => (c && typeof c === 'object' ? { ...c, localEvidence: { before: !!driftEvidenceFile(c.before?.path), after: !!driftEvidenceFile(c.after?.path) } } : c)) };
      }
      return sendJson(res, 200, { ok: true, jobs, pending: jobs.filter((j) => j.status === 'pending_approval' || j.status === 'needs_rerecord').length, me: WHOAMI });
    } catch (e) { return sendJson(res, driftErrorStatus(e), { ok: false, error: String(e?.message || e), code: e?.code || null }); }
  }
  if (req.method === 'POST' && u.pathname === '/drift/jobs/poll') {
    try {
      const out = await runDriftJobPollOnce();
      return sendJson(res, 200, { ok: true, ...out });
    } catch (e) { return sendJson(res, driftErrorStatus(e), { ok: false, error: String(e?.message || e) }); }
  }
  const driftDecisionMatch = req.method === 'POST' && u.pathname.match(/^\/drift\/jobs\/([0-9a-f-]{36})\/decision$/i);
  if (driftDecisionMatch) {
    try {
      const body = await readJsonBody(req);
      const out = await driftJobs.decide({ id: driftDecisionMatch[1], decision: String(body.decision || ''), by: WHOAMI, via: 'extension', note: body.note ? String(body.note).slice(0, 1000) : null, expectedVersion: body.expectedVersion ?? null });
      console.log(`[drift-jobs] ${WHOAMI}: ${body.decision} ${driftDecisionMatch[1]}`);
      if (String(body.decision || '') === 'approve' && (process.env.DRIFT_JOBS_EXECUTE || repoEnv('DRIFT_JOBS_EXECUTE')) === '1') {
        setTimeout(() => { runDriftJobPollOnce().catch(() => {}); }, 250);
      }
      return sendJson(res, 200, { ok: true, job: out.job, slack: out.slack || null });
    } catch (e) { return sendJson(res, driftErrorStatus(e), { ok: false, error: String(e?.message || e), code: e?.code || null, job: e?.body?.job || null, decided_by: e?.body?.decided_by || null }); }
  }
  // One-click Undo of a published drift update (restores the previous Drive revision, Pylon body and shared
  // script). Only the machine that executed the job holds the rollback record.
  const driftRollbackMatch = req.method === 'POST' && u.pathname.match(/^\/drift\/jobs\/([0-9a-f-]{36})\/rollback$/i);
  if (driftRollbackMatch) {
    try {
      const out = await rollbackDriftJob(driftRollbackMatch[1], driftExecDeps());
      console.log(`[drift-exec] ${WHOAMI}: rollback ${driftRollbackMatch[1]} -> ${out.ok ? 'ok' : JSON.stringify(out.steps)}`);
      return sendJson(res, out.ok ? 200 : 409, { ok: out.ok, steps: out.steps, local: driftLocalJobState(driftRollbackMatch[1]) });
    } catch (e) {
      const code = e?.code || null;
      return sendJson(res, code === 'no_local_record' ? 404 : code === 'busy' ? 409 : code ? 400 : 500, { ok: false, code, error: String(e?.message || e) });
    }
  }
  // The exact certified video an approval would publish (job.details.preview), streamed only while its bytes still
  // hash to the previewed sha256. Range requests for seeking in the panel's <video>.
  const driftPreviewMatch = req.method === 'GET' && u.pathname.match(/^\/drift\/jobs\/([0-9a-f-]{36})\/preview$/i);
  if (driftPreviewMatch) {
    try {
      const { job } = await driftJobs.get(driftPreviewMatch[1]);
      const p = job?.details?.preview;
      // A Motion job (M7) is served only through the strict MP4 resolver (bound video + release), only when Motion drift
      // is on; classic jobs keep the existing path unchanged.
      const motionJob = job?.details?.execution?.engine === 'motion';
      const file = motionJob
        ? (motionDriftOn() ? (await import('./drift/motion-approval.mjs')).resolveMotionPreviewFile(job, { roots: [path.join(REPO_ROOT, '.drift-cache')] })?.file ?? null : null)
        : (p?.path ? driftEvidenceFile(p.path) : null);
      if (!file || !/\.mp4$/i.test(file)) return sendJson(res, 404, { ok: false, error: 'preview not on this machine' });
      const st = fs.statSync(file);
      const key = `${file}:${st.size}:${st.mtimeMs}`;
      if (driftPreviewHashCache.get(key) !== p.sha256) {
        const h = crypto.createHash('sha256'); await new Promise((ok, ko) => fs.createReadStream(file).on('data', (b) => h.update(b)).on('end', ok).on('error', ko));
        if (h.digest('hex') !== p.sha256) return sendJson(res, 409, { ok: false, error: 'the file on disk no longer matches the previewed video' });
        driftPreviewHashCache.set(key, p.sha256);
      }
      const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
      if (range) {
        const start = range[1] ? Number(range[1]) : Math.max(0, st.size - Number(range[2] || 0));
        const end = range[1] && range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
        if (!(start <= end && end < st.size)) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
        res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store' });
        return fs.createReadStream(file, { start, end }).pipe(res);
      }
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': st.size, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store' });
      return fs.createReadStream(file).pipe(res);
    } catch (e) { return sendJson(res, driftErrorStatus(e), { ok: false, error: String(e?.message || e) }); }
  }
  const driftEvidenceMatch = req.method === 'GET' && u.pathname.match(/^\/drift\/jobs\/([0-9a-f-]{36})\/evidence\/(\d{1,4})\/(before|after)$/i);
  if (driftEvidenceMatch) {
    try {
      const { job } = await driftJobs.get(driftEvidenceMatch[1]);
      const change = (job?.details?.changes || []).find((c) => String(c.step) === driftEvidenceMatch[2]);
      const file = driftEvidenceFile(change?.[driftEvidenceMatch[3]]?.path);
      if (!file) return sendJson(res, 404, { ok: false, error: 'evidence not on this machine' });
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=3600' });
      return fs.createReadStream(file).pipe(res);
    } catch (e) { return sendJson(res, driftErrorStatus(e), { ok: false, error: String(e?.message || e) }); }
  }
  if (req.method === 'GET' && u.pathname === '/drift/review') {
    const id = String(u.searchParams.get('id') || '').replace(/[^0-9a-f-]/gi, '').slice(0, 36);
    let title = 'this video';
    try { const { job } = await driftJobs.get(id); title = job?.video_title || job?.video_name || title; } catch { /* page still explains where to go */ }
    const h = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(`<!doctype html><meta charset="utf-8"><title>Review update · Hadrius Studio</title><body style="font:15px system-ui;max-width:520px;margin:60px auto;color:#13251f"><h2>Review the update to “${h(title)}”</h2><p>Open the <b>Hadrius Studio</b> side panel in Chrome and click <b>Updates</b> in the tab bar. The proposed change is listed there with before/after screenshots, and you can approve or deny it (same as the Slack buttons).</p><p style="color:#697872">Job ${h(id)}</p></body>`);
  }

  // ---- record-time capture ("Staged Studio" Phase 0): one slide per step, written as the person
  // clicks through, keyed by the step's captureId (stable across later edits/reordering) rather
  // than its list index. renderer/from-recording.mjs assembles a video straight from these — the
  // first render for a script never touches staging.
  const captureMatch = req.method === 'POST' && u.pathname.match(/^\/capture\/([^/]+)\/slide$/);
  if (captureMatch) {
    try {
      const recordingId = captureMatch[1].replace(/[^\w-]+/g, '');
      const body = await readJsonBody(req);
      const captureId = String(body.captureId || '').replace(/[^\w-]+/g, '');
      const m = /^data:image\/png;base64,(.+)$/.exec(body.dataUrl || '');
      if (!recordingId || !captureId || !m) throw new Error('missing recordingId, captureId, or a data:image/png;base64,... dataUrl');
      const dir = path.join(REPO_ROOT, 'out', '_recordings', recordingId);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `step_${captureId}.png`), Buffer.from(m[1], 'base64'));
      return sendJson(res, 200, { ok: true });
    } catch (e) { return sendJson(res, 400, { ok: false, error: String(e?.message || e) }); }
  }

  const getCaptureMatch = req.method === 'GET' && u.pathname.match(/^\/capture\/([^/]+)\/slide\/([^/]+)$/);
  if (getCaptureMatch) {
    const recordingId = getCaptureMatch[1].replace(/[^\w-]+/g, '');
    const filename = path.basename(getCaptureMatch[2]);
    const filePath = path.join(REPO_ROOT, 'out', '_recordings', recordingId, filename);
    // A loaded coworker's script: fetch the screenshot from Drive the first time the editor asks.
    if (!fs.existsSync(filePath) && recordingId && googleDriveConfigured()) {
      try { await googleDriveDownloadRecording(recordingId, path.dirname(filePath), [filename]); } catch (_) {}
    }
    if (fs.existsSync(filePath)) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600' });
      return fs.createReadStream(filePath).pipe(res);
    }
    return sendJson(res, 404, { ok: false, error: 'slide not found' });
  }

  // POST /resolve-module { script } -> { ok, module|null, source: 'script'|'coverage'|'inferred'|null, modules }
  // What module a render would file this script under (title-card badge, Drive folder, Pylon
  // collection), so the render bar can show it and let the user change it before rendering.
  if (req.method === 'POST' && u.pathname === '/resolve-module') {
    try {
      const raw = await new Promise((ok, bad) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => ok(b)); req.on('error', bad); });
      const { script: rs } = JSON.parse(raw || '{}');
      const rname = safeName(formatHumanTitle(rs?.title || rs?.name || ''));
      const ownRaw = String(rs?.module || '').trim();
      const own = explicitModule(ownRaw);
      let module = own, source = own ? 'script' : null;
      if (!module) {
        const r = await resolveScriptModule(rname, { ...(rs || {}), module: '' });
        module = explicitModule(r.module);
        source = module ? (r.inferred ? 'inferred' : 'coverage') : null;
      }
      return sendJson(res, 200, { ok: true, module, source, modules: [...ALLOWED_MODULES, ...EXTRA_RENDER_MODULES] });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: String(e?.message || e) });
    }
  }

  // ---- rendered-video preview for the step editor ----
  // GET /publish-links/<name> -> { ok, drive: url|null, pylon: url|null } — what a render would overwrite.
  // Local script first, then the shared library (a teammate may have published it).
  const publishLinksMatch = req.method === 'GET' && u.pathname.match(/^\/publish-links\/([^/]+)$/);
  if (publishLinksMatch) {
    const pname = safeName(formatHumanTitle(decodeURIComponent(publishLinksMatch[1])));
    let sc = null;
    try { sc = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'scripts', `${pname}.script.json`), 'utf8')); } catch (_) {}
    if (!sc?.driveVideoId && !sc?.pylonArticleId && LIBRARY_SECRET) {
      try { sc = (await libraryFetch('GET', { name: pname }))?.item?.script || sc; } catch (_) {}
    }
    const drive = sc?.driveVideoUrl || (sc?.driveVideoId ? `https://drive.google.com/file/d/${sc.driveVideoId}/view` : null);
    const pylon = sc?.pylonArticleUrl || (sc?.pylonArticleId ? pylonArticleUrl({ id: sc.pylonArticleId }) : null);
    const es = sc?.translations?.es;
    const driveEs = es?.driveVideoUrl || (es?.driveVideoId ? `https://drive.google.com/file/d/${es.driveVideoId}/view` : null);
    return sendJson(res, 200, { ok: true, drive, pylon, driveEs });
  }

  // GET /video/<name>/timeline -> { ok, video: bool, duration, fx, steps: [{ src, step, start, end, narration }] }
  // GET /video/<name>.mp4      -> the rendered MP4 (Range-aware so <video> can seek)
  const videoTimelineMatch = req.method === 'GET' && u.pathname.match(/^\/video\/([^/]+)\/timeline$/);
  if (videoTimelineMatch) {
    const vname = safeName(formatHumanTitle(decodeURIComponent(videoTimelineMatch[1])));
    const outDir = path.join(REPO_ROOT, 'out', vname);
    const mp4 = path.join(outDir, `${vname}.mp4`);
    const asmPath = path.join(outDir, 'assembly.json');
    if (!fs.existsSync(mp4) || !fs.existsSync(asmPath)) return sendJson(res, 200, { ok: true, video: false });
    try {
      const asm = JSON.parse(fs.readFileSync(asmPath, 'utf8'));
      // Older renders predate content_offset: intro (2.5s) + title card crossfaded (0.65s each).
      const off = typeof asm.content_offset === 'number' ? asm.content_offset
        : (asm.intro ? 2.5 - 0.65 : 0) + (asm.title_card ? 4.2 - 0.65 : 0);
      // Older reports lack slide.src; recover it from the recording's step order.
      let srcByStep = {};
      try {
        const sc = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'scripts', `${vname}.script.json`), 'utf8'));
        (sc.steps || []).forEach((st, i) => { if (st.media?.pre) srcByStep[i] = st.media.pre; });
      } catch (_) {}
      const steps = (asm.slides || []).map((s) => ({
        src: s.src || srcByStep[s.step] || null,
        step: s.step,
        start: +(off + (s.start || 0)).toFixed(2),
        end: +(off + (s.start || 0) + (s.sdur || 0)).toFixed(2),
        narration: s.narration || '',
      }));
      const mtime = fs.statSync(mp4).mtimeMs;
      return sendJson(res, 200, { ok: true, video: true, duration: asm.duration, mtime, fx: !!asm.fx, steps });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: String(e?.message || e) });
    }
  }
  const videoFileMatch = req.method === 'GET' && u.pathname.match(/^\/video\/([^/]+)\.mp4$/);
  if (videoFileMatch) {
    const vname = safeName(formatHumanTitle(decodeURIComponent(videoFileMatch[1])));
    const mp4 = path.join(REPO_ROOT, 'out', vname, `${vname}.mp4`);
    if (!fs.existsSync(mp4)) return sendJson(res, 404, { ok: false, error: 'no rendered video yet' });
    const size = fs.statSync(mp4).size;
    const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (range) {
      const start = range[1] ? parseInt(range[1], 10) : 0;
      const end = range[2] ? Math.min(parseInt(range[2], 10), size - 1) : size - 1;
      res.writeHead(206, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1, 'Cache-Control': 'no-cache' });
      return fs.createReadStream(mp4, { start, end }).pipe(res);
    }
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': size, 'Cache-Control': 'no-cache' });
    return fs.createReadStream(mp4).pipe(res);
  }

  // GET /voices -> the render bar's voice picker. `value` goes onto the script as script.voice and
  // reaches renderer/tts.py as NARRATION_VOICE; `available` says whether this machine can use it.
  if (req.method === 'GET' && u.pathname === '/voices') {
    const [profiles, , credits] = await Promise.all([voiceStudioProfiles(), refreshCustomVoices(), elevenLabsCredits({ force: u.searchParams.has('fresh') })]);
    const elKey = !!repoEnv('ELEVENLABS_API_KEY');
    const builtIn = new Set(NARRATION_VOICES.map((v) => v.value));
    const added = customVoices.filter((v) => !builtIn.has(`el:${v.id}`))
      .map((v) => ({ value: `el:${v.id}`, label: v.label, group: 'ElevenLabs', detail: v.detail || `Added by ${v.addedBy || 'a teammate'}`, custom: true }));
    const voices = [...NARRATION_VOICES, ...added].map((v) => {
      if (v.vsName) {
        const id = profiles?.get(v.vsName.toLowerCase());
        return { ...v, value: id ? `vs:${id}` : v.value, available: !!id,
          why: !profiles ? 'VoiceStudio isn\'t running on this machine' : !id ? `no "${v.vsName}" voice in this VoiceStudio${v.vsName === 'Stephen' ? ' (import Stephen.ovsvoice)' : ''}` : null };
      }
      return { ...v, available: v.value.startsWith('el:') ? elKey : v.value.startsWith('mac:') ? process.platform === 'darwin' : true,
        why: v.value.startsWith('el:') && !elKey ? 'needs ELEVENLABS_API_KEY in .env' : v.value.startsWith('mac:') && process.platform !== 'darwin' ? 'macOS only' : null };
    });
    return sendJson(res, 200, { ok: true, voices, default: defaultNarrationVoice(voices), elevenLabsCredits: credits });
  }

  // POST /voices { voiceId, label? } -> add an ElevenLabs voice to everyone's picker. The id is
  // checked against our ElevenLabs account first (so a typo can't land in the list), the name
  // defaults to the voice's ElevenLabs name, and the list is re-read fresh right before the write.
  if (req.method === 'POST' && u.pathname === '/voices') {
    try {
      const body = await readJsonBody(req);
      const id = String(body.voiceId || '').trim().replace(/^el:/, '');
      if (!EL_VOICE_ID_RE.test(id)) return sendJson(res, 400, { ok: false, error: 'That doesn\'t look like an ElevenLabs voice ID (20 letters and numbers, e.g. vTckqxNLVCsRq5sZsOrw).' });
      if (!LIBRARY_SECRET) return sendJson(res, 400, { ok: false, error: 'This machine isn\'t connected to the shared library (STUDIO_SHARED_SECRET in .env), so the voice can\'t be shared with the team.' });
      const shared = await fetchSharedVoices({ fresh: true });
      const existing = NARRATION_VOICES.find((v) => v.value === `el:${id}`) || shared.find((v) => v.id === id);
      if (existing) return sendJson(res, 409, { ok: false, error: `That voice is already in the list as "${existing.label}".`, value: `el:${id}` });
      const found = await lookupElevenLabsVoice(id);
      if (found.error) return sendJson(res, 400, { ok: false, error: found.error });
      const label = String(body.label || '').trim().slice(0, 40) || found.name || id;
      const taken = [...NARRATION_VOICES, ...shared].find((v) => String(v.label).toLowerCase() === label.toLowerCase());
      if (taken) return sendJson(res, 409, { ok: false, error: `There's already a voice called "${taken.label}". Pick a different display name.` });
      const voice = { id, label, detail: `ElevenLabs voice${found.name && found.name !== label ? ` "${found.name}"` : ''} · added by ${WHOAMI}`, addedBy: WHOAMI, addedAt: new Date().toISOString() };
      const next = cleanCustomVoices([...shared, voice]);
      await libraryFetch('POST', null, {
        script: { name: VOICES_DOC_NAME, title: 'Studio narration voices (internal)', steps: [], voices: next, updatedAt: voice.addedAt },
        updated_by: WHOAMI,
      });
      customVoices = next; customVoicesFetchedAt = Date.now(); mirrorCustomVoices();
      console.log(`[voices] ${WHOAMI} added ElevenLabs voice "${label}" (${id})`);
      return sendJson(res, 200, { ok: true, value: `el:${id}`, label, elevenLabsName: found.name || null });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: String(e?.message || e) });
    }
  }

  // ---- per-step narration preview: voices one line through renderer/tts.py, the same provider
  // chain and cache the render uses — so a previewed line costs nothing at the next render ----
  if (req.method === 'POST' && u.pathname === '/preview/narration') {
    try {
      const { text, voice } = await readJsonBody(req);
      const line = String(text || '').trim();
      if (!line) return sendJson(res, 400, { ok: false, error: 'no narration text to preview' });
      await refreshCustomVoices();
      const venvPython = path.join(REPO_ROOT, '.venv', 'bin', 'python');
      const python = fs.existsSync(venvPython) ? venvPython : 'python3';
      const out = await new Promise((resolve, reject) => {
        execFile(python, [path.join(REPO_ROOT, 'renderer', 'tts.py'), line], { cwd: REPO_ROOT, timeout: 150000, env: narrationEnv(voice) }, (err, stdout, stderr) => {
          if (err) return reject(new Error(String(stderr || err.message).trim().split('\n').pop()));
          try { resolve(JSON.parse(stdout.trim().split('\n').pop())); } catch { reject(new Error('tts.py returned no result')); }
        });
      });
      return sendJson(res, 200, { ok: true, url: `http://127.0.0.1:${PORT}/preview/audio/${path.basename(out.path)}`, provider: out.provider, cached: !!out.cached });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: String(e?.message || e) });
    }
  }

  // ---- per-step "Rephrase with AI": rewrites one narration line. mode = 'auto' (let AI decide),
  // 'avoid' / 'use' (with `words`), 'shorter', 'longer'. Word rules are checked on the reply and
  // the model gets one corrective retry, so an avoided word never slips back in silently ----
  if (req.method === 'POST' && u.pathname === '/rephrase/narration') {
    try {
      const { text, mode = 'auto', words, step, before, after, scriptName } = await readJsonBody(req);
      const line = String(text || '').trim();
      if (!line) return sendJson(res, 400, { ok: false, error: 'no narration to rephrase' });
      if (!['auto', 'avoid', 'use', 'shorter', 'longer'].includes(mode)) return sendJson(res, 400, { ok: false, error: `unknown mode: ${mode}` });
      const list = (Array.isArray(words) ? words : String(words || '').split(','))
        .map((w) => String(w).trim()).filter(Boolean).slice(0, 20);
      if ((mode === 'avoid' || mode === 'use') && !list.length) return sendJson(res, 400, { ok: false, error: `list the word(s) to ${mode}` });
      const out = await rephraseNarrationLine({ line, mode, words: list, step, before, after, scriptName });
      return sendJson(res, 200, { ok: true, ...out });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: String(e?.message || e) });
    }
  }

  // ---- translate a script's narration/captions/title (Spanish render option). Pure: returns the
  // merged translation for the panel to keep on its draft (script.translations.<lang>) and save with
  // the script; it writes nothing itself. Body: { script, language: 'es', only: 'missing'|'all', keys?: [stepKey] }.
  // Lines are stamped with the hash of the English they came from, so later English edits flag them. ----
  if (req.method === 'POST' && u.pathname === '/translate') {
    try {
      const { script, language: askedLanguage = 'es', only = 'missing', keys = null, title = undefined } = await readJsonBody(req);
      const language = normalizeLanguage(askedLanguage);
      if (language === 'en') return sendJson(res, 400, { ok: false, error: 'pick a language to translate into' });
      if (!script || !Array.isArray(script.steps)) return sendJson(res, 400, { ok: false, error: 'no script provided' });
      const ask = translationRequest(script, language, { only, keys: Array.isArray(keys) ? keys.map(String) : null, title });
      let translation = script.translations?.[language] || {};
      if (ask.title || ask.items.length) {
        // Batches keep each reply short enough to come back as clean JSON on long scripts.
        const BATCH = 25;
        let work = script;
        for (let i = 0; i < Math.max(1, ask.items.length); i += BATCH) {
          const part = { title: ask.title && i === 0, items: ask.items.slice(i, i + BATCH) };
          if (!part.title && !part.items.length) break;
          const raw = await runClaudeCli(buildTranslationPrompt(work, part, language));
          translation = applyTranslation(work, language, part, parseTranslationReply(raw));
          work = { ...work, translations: { ...(work.translations || {}), [language]: translation } };
        }
      }
      const status = translationStatus({ ...script, translations: { ...(script.translations || {}), [language]: translation } }, language);
      return sendJson(res, 200, { ok: true, language, translation, status: { ok: status.ok, title: status.title, missing: status.missing.length, stale: status.stale.length, problems: translationProblems(status) } });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: String(e?.message || e) });
    }
  }

  // ---- whether Drive has finished processing uploaded videos (the panel polls this for its
  // "Drive processing…" indicators until each link is actually playable) ----
  if (req.method === 'GET' && u.pathname === '/drive/status') {
    const ids = String(u.searchParams.get('ids') || '').split(',').map((s) => s.trim()).filter((s) => /^[\w-]+$/.test(s)).slice(0, 200);
    if (!ids.length) return sendJson(res, 200, { ok: true, status: {} });
    if (!googleDriveConfigured()) return sendJson(res, 200, { ok: true, status: Object.fromEntries(ids.map((id) => [id, null])) });
    try {
      return sendJson(res, 200, { ok: true, status: await googleDriveProcessingStatus(ids) });
    } catch (e) {
      return sendJson(res, 502, { ok: false, error: String(e?.message || e) });
    }
  }

  const previewAudioMatch = req.method === 'GET' && u.pathname.match(/^\/preview\/audio\/([\w-]+\.mp3)$/);
  if (previewAudioMatch) {
    const filePath = path.join(REPO_ROOT, 'out', '_cache', 'tts', previewAudioMatch[1]);
    if (!fs.existsSync(filePath)) return sendJson(res, 404, { ok: false, error: 'audio not found' });
    // Content-addressed filename, so the bytes behind a URL never change — safe to cache hard.
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': fs.statSync(filePath).size, 'Cache-Control': 'public, max-age=31536000, immutable' });
    return fs.createReadStream(filePath).pipe(res);
  }

  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      ok: true,
      product: 'hadrius-studio-beta',
      version: LOCAL_VERSION,
      library: !!LIBRARY_SECRET,
      user: WHOAMI,
      loggedIn: fs.existsSync(PROFILE_DIR),
    }));
  }

  // ---- status of the two things every AI feature depends on, for the panel's header indicators ----
  if (req.method === 'GET' && u.pathname === '/status/tools') {
    const fresh = u.searchParams.get('fresh') === '1';
    const [claude, codebase, drive, pylon] = await Promise.all([
      checkClaudeAuth({ maxAgeMs: fresh ? 0 : 60000 }),
      checkCodebaseMcp({ maxAgeMs: fresh ? 0 : 60000 }),
      checkGoogleDrive({ maxAgeMs: fresh ? 0 : 60000 }),
      checkPylon({ maxAgeMs: fresh ? 0 : 60000 }),
    ]);
    return sendJson(res, 200, {
      ok: true,
      claude: { connected: claude.loggedIn === true, detail: claude.loggedIn === false ? (claude.detail || CLAUDE_LOGIN_HINT) : claude.detail, fixCommand: 'claude auth login' },
      codebase: { connected: codebase.connected === true, detail: codebase.detail, fixCommand: 'claude mcp login hadrius-codebase' },
      drive: { connected: drive.connected === true, detail: drive.detail, fixCommand: null },
      pylon: { connected: pylon.connected === true, detail: pylon.detail, fixCommand: null },
    });
  }

  // ---- To Record: Academy curriculum sheet (lesson titles + done state per module) ----
  if (req.method === 'GET' && u.pathname === '/academy-lessons') {
    try {
      const data = await getAcademyLessons({ fresh: u.searchParams.get('fresh') === '1' });
      // Attach each remaining lesson's prepared plan (data/academy-plans.json), so the panel can
      // offer Auto-record for lessons with no coverage workflow — Platform/Employee Training included.
      const plans = readAcademyPlans();
      const modules = data.modules.map((m) => ({ ...m, lessons: m.lessons.map((l) => {
        const p = !l.link && plans[academyPlanKey(m.module, l.title)];
        // Auto-record only for a plan that passed a real rehearsal; anything else carries a blocker.
        return p ? { ...l, plan: p.plan, planBlocker: p.blocker || (p.verified ? null : 'not rehearsed yet') } : l;
      }) }));
      return sendJson(res, 200, { ok: true, ...data, modules, planJob: academyPlanJob.running ? { done: academyPlanJob.done, total: academyPlanJob.total, current: academyPlanJob.current } : null });
    } catch (e) {
      return sendJson(res, 502, { ok: false, error: `Couldn't read the Academy sheet: ${String(e?.message || e)}` });
    }
  }

  // POST /academy-plans/prepare { fresh?: bool, modules?: [] } -> starts a background job that, for
  // each remaining lesson without a prepared plan, generates a codebase-grounded plan and enhances it
  // (up to 4 passes) until it's high-confidence with every step verified. Every result is stored —
  // the blocker (or null) tells the panel whether Auto-record is offered. GET /academy-plans/status.
  if (req.method === 'POST' && u.pathname === '/academy-plans/prepare') {
    const body = await readJsonBody(req).catch(() => ({}));
    if (!academyPlanJob.running) prepareAcademyPlans({ fresh: !!body.fresh, rehearseOnly: !!body.rehearseOnly, modules: Array.isArray(body.modules) ? body.modules : null }).catch((e) => console.warn('[academy-plans]', e.message));
    return sendJson(res, 200, { ok: true, running: true, alreadyRunning: academyPlanJob.running && academyPlanJob.startedAt < Date.now() - 1000 });
  }
  if (req.method === 'GET' && u.pathname === '/academy-plans/status') {
    return sendJson(res, 200, { ok: true, ...academyPlanJob, log: academyPlanJob.log.slice(-30) });
  }

  // ---- one-click update: runs update.sh detached so it survives setup.sh restarting this bridge ----
  // POST /update -> { ok, started }. GET /update/status -> { ok, running, exitCode, log }.
  // State lives in out/_update/ (gitignored) because the bridge itself restarts mid-update.
  if (u.pathname === '/update' || u.pathname === '/update/status') {
    const dir = path.join(REPO_ROOT, 'out', '_update');
    const logPath = path.join(dir, 'update.log'), exitPath = path.join(dir, 'exit-code'), pidPath = path.join(dir, 'pid');
    const alive = () => { try { process.kill(parseInt(fs.readFileSync(pidPath, 'utf8'), 10), 0); return true; } catch (_) { return false; } };
    if (req.method === 'GET' && u.pathname === '/update/status') {
      const exitRaw = fs.existsSync(exitPath) ? fs.readFileSync(exitPath, 'utf8').trim() : '';
      const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').split('\n').slice(-15).join('\n') : '';
      return sendJson(res, 200, { ok: true, started: fs.existsSync(pidPath), running: !exitRaw && alive(), exitCode: exitRaw === '' ? null : parseInt(exitRaw, 10), log });
    }
    if (req.method === 'POST' && u.pathname === '/update') {
      if (render.running) return sendJson(res, 409, { ok: false, error: 'A render is running. Update once it finishes.' });
      if (fs.existsSync(pidPath) && !fs.existsSync(exitPath) && alive()) return sendJson(res, 200, { ok: true, started: false, alreadyRunning: true });
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      // detached = its own session, so launchd stopping the bridge (setup.sh reloads it) doesn't kill it.
      const out = fs.openSync(logPath, 'a');
      const child = spawn('/bin/bash', ['-c', 'bash update.sh; echo $? > "$1"', 'update', exitPath], {
        cwd: REPO_ROOT, detached: true, stdio: ['ignore', out, out],
        env: { ...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || '/usr/bin:/bin'}` },
      });
      fs.writeFileSync(pidPath, String(child.pid));
      child.unref();
      fs.closeSync(out);
      console.log(`[update] started update.sh (pid ${child.pid}), log ${logPath}`);
      return sendJson(res, 200, { ok: true, started: true });
    }
  }

  // ---- app version + whether this install is behind origin/main, for the header's version line ----
  if (req.method === 'GET' && u.pathname === '/version') {
    const fresh = u.searchParams.get('fresh') === '1';
    const update = await checkForUpdate({ maxAgeMs: fresh ? 0 : 5 * 60000 });
    return sendJson(res, 200, {
      ok: true,
      version: LOCAL_VERSION,
      upToDate: update.upToDate,
      latestVersion: update.latestVersion,
      commitsBehind: update.commitsBehind,
      notGit: !!update.notGit,
      checkError: update.detail,
    });
  }

  // ---- Studio Lite: source-grounded workflows and live Pylon collection contents ----
  if (u.pathname === '/workflows') {
    if (req.method === 'GET') {
      try {
        let localData = { modules: [] };
        if (fs.existsSync(WORKFLOWS_FILE)) {
          try { localData = JSON.parse(fs.readFileSync(WORKFLOWS_FILE, 'utf8')); } catch (_) {}
        }
        const manualLinksSet = new Set(readManualLinks());
        const dismissedSet = new Set(readDismissedWorkflows());

        if (LIBRARY_SECRET) {
          try {
            const sharedCov = await getCachedCoverage({ fresh: u.searchParams.get('fresh') === '1' });
            if (sharedCov && Array.isArray(sharedCov.items)) {
              for (const it of sharedCov.items) {
                if (it.dismissed || it.status === 'dismissed') {
                  dismissedSet.add(it.title);
                }
                if (it.linked_script || it.status === 'covered') {
                  manualLinksSet.add(it.title);
                }
              }

              const localWorkflowMap = new Map();
              for (const mod of localData.modules || []) {
                for (const wf of mod.workflows || []) {
                  localWorkflowMap.set(`${mod.module.toLowerCase()}::${wf.title.toLowerCase()}`, wf);
                }
              }

              const sharedByModule = new Map();
              for (const it of sharedCov.items) {
                const canon = canonicalModule(it.module);
                if (!canon) continue;
                if (!sharedByModule.has(canon)) sharedByModule.set(canon, []);
                sharedByModule.get(canon).push(it);
              }

              // Plans that the shared library has newer than this machine (to refresh the local
              // cache) and plans only this machine has (to push up), collected during the merge.
              const refreshedFromShared = [];
              const localOnlyToPush = [];

              const mergedModules = ALLOWED_MODULES.map((module) => {
                const sharedItems = sharedByModule.get(module) || [];
                const localMod = (localData.modules || []).find((m) => m.module.toLowerCase() === module.toLowerCase());
                const localWfs = localMod?.workflows || [];

                const workflows = [];
                const seenTitles = new Set();

                for (const it of sharedItems) {
                  if (dismissedSet.has(it.title) || it.dismissed || it.status === 'dismissed') continue;
                  const titleKey = it.title.toLowerCase();
                  seenTitles.add(titleKey);
                  const localMatch = localWorkflowMap.get(`${module.toLowerCase()}::${titleKey}`);
                  // The plan (steps, sources, prerequisites, …) comes from whichever copy is newer:
                  // the shared row's plan — written by whoever last edited it on any machine — or
                  // this machine's data/workflows.json. Coverage state (status, linked script) is
                  // always the shared row's. A newer shared plan is also written back into the
                  // local file below, so this install converges without anyone running git pull.
                  let plan = localMatch || null;
                  if (sharedPlanIsNewer(it, localMatch)) {
                    plan = { ...(localMatch || {}), ...it.plan, title: it.title, planUpdatedAt: it.plan_updated_at, planUpdatedBy: it.plan_updated_by || null };
                    refreshedFromShared.push({ module, workflow: plan });
                  }
                  workflows.push({
                    title: it.title,
                    purpose: plan?.purpose || it.description || '',
                    startRoute: plan?.startRoute || it.start_route || `/${candSlug(module)}`,
                    trigger: it.trigger || plan?.trigger || '',
                    priority: it.priority || plan?.priority || 'medium',
                    steps: plan?.steps?.length ? plan.steps : [
                      `Navigate to ${module} > ${(it.start_route || '').split('/').filter(Boolean).pop() || 'overview'}`,
                      `Follow the steps for ${it.title}`
                    ],
                    evidence: plan?.evidence || [],
                    sources: plan?.sources || [it.source_file].filter(Boolean),
                    prerequisites: Array.isArray(plan?.prerequisites) ? plan.prerequisites : [],
                    provisionable: plan?.provisionable || null,
                    blockerReason: plan?.blockerReason || '',
                    suggestedSetupSteps: Array.isArray(plan?.suggestedSetupSteps) ? plan.suggestedSetupSteps : [],
                    fileFixtureKind: plan?.fileFixtureKind || null,
                    grounding: plan?.grounding || null,
                    autoRecordBlocker: autoRecordBlocker(plan),
                    planUpdatedAt: plan?.planUpdatedAt || it.plan_updated_at || null,
                    planUpdatedBy: plan?.planUpdatedBy || it.plan_updated_by || null,
                    linkedScript: it.linked_script || null,
                    status: it.status || 'missing',
                    // The panel's own To-Record filter also excludes a workflow whose title
                    // fuzzy-matches a live Pylon article, independent of status/linkedScript — the
                    // same problem the server's no_auto_match flag was built to solve, just on the
                    // client side. Forward it so "Revert to To Record" overrides that check too;
                    // otherwise a title that still has a (correctly still-published) article stays
                    // permanently invisible in To Record no matter how many times it's reverted.
                    noAutoMatch: !!it.no_auto_match
                  });
                }

                for (const lWf of localWfs) {
                  if (!seenTitles.has(lWf.title.toLowerCase()) && !dismissedSet.has(lWf.title)) {
                    workflows.push(lWf);
                    if (planPayload(lWf)) localOnlyToPush.push({ module, wf: lWf });
                  }
                }

                return { module, workflows };
              });

              // Converge this machine's data/workflows.json on the shared plans that were newer.
              if (refreshedFromShared.length) {
                try {
                  const local = fs.existsSync(WORKFLOWS_FILE) ? JSON.parse(fs.readFileSync(WORKFLOWS_FILE, 'utf8')) : { modules: [] };
                  if (!Array.isArray(local.modules)) local.modules = [];
                  for (const { module, workflow } of refreshedFromShared) {
                    let mod = local.modules.find((m) => m.module.toLowerCase() === module.toLowerCase());
                    if (!mod) { mod = { module, workflows: [] }; local.modules.push(mod); }
                    const idx = mod.workflows.findIndex((w) => w.title.toLowerCase() === workflow.title.toLowerCase());
                    const merged = { ...(idx >= 0 ? mod.workflows[idx] : { status: 'missing' }), ...workflow };
                    if (idx >= 0) mod.workflows[idx] = merged; else mod.workflows.push(merged);
                  }
                  fs.writeFileSync(WORKFLOWS_FILE, JSON.stringify(local, null, 2) + '\n');
                  localData = local;
                  console.log(`[workflows] refreshed ${refreshedFromShared.length} plan(s) from the shared library`);
                } catch (e) {
                  console.warn('[workflows] Could not write refreshed plans to workflows.json:', e.message);
                }
              }

              // And push plans only this machine has (e.g. edited before the shared plan column
              // existed, or generated while offline) so everyone else picks them up. Fire-and-forget:
              // the response shouldn't wait on it, and a failure just means we try again next time.
              const toPush = localOnlyToPush.filter(({ module, wf }) => !pushedPlanKeys.has(candSlug(`${module}-${wf.title}`)));
              if (toPush.length) {
                const candidates = toPush.map(({ module, wf }) => ({
                  key: candSlug(`${module}-${wf.title}`), module, title: wf.title,
                  description: wf.purpose || '', start_route: wf.startRoute || `/${candSlug(module)}`,
                  source_file: wf.sources?.[0] || null, priority: wf.priority || 'medium', plan: planPayload(wf),
                }));
                for (const c of candidates) pushedPlanKeys.add(c.key);
                libraryFetch('POST', null, { candidates, full_scan: false, updated_by: WHOAMI }, COVERAGE_URL)
                  .then(() => { invalidateCoverageCache(); console.log(`[workflows] pushed ${candidates.length} local-only plan(s) to the shared library`); })
                  .catch((e) => { for (const c of candidates) pushedPlanKeys.delete(c.key); console.warn('[workflows] Could not push local-only plans:', e.message); });
              }

              // Add "Other" section at the bottom of the 6 modules
              const otherWorkflows = [];
              for (const it of sharedCov.items) {
                if (dismissedSet.has(it.title) || it.dismissed || it.status === 'dismissed') continue;
                const canon = canonicalModule(it.module);
                if (!canon) {
                  otherWorkflows.push({
                    title: it.title,
                    purpose: it.description || '',
                    startRoute: it.start_route || '/overview',
                    trigger: it.trigger || '',
                    priority: it.priority || 'medium',
                    steps: [
                      `Navigate to ${it.module} > ${(it.start_route || '').split('/').filter(Boolean).pop() || 'overview'}`,
                      `Follow the steps for ${it.title}`
                    ],
                    evidence: [],
                    sources: [it.source_file].filter(Boolean),
                    linkedScript: it.linked_script || null,
                    status: it.status || 'missing',
                    // The panel's own To-Record filter also excludes a workflow whose title
                    // fuzzy-matches a live Pylon article, independent of status/linkedScript — the
                    // same problem the server's no_auto_match flag was built to solve, just on the
                    // client side. Forward it so "Revert to To Record" overrides that check too;
                    // otherwise a title that still has a (correctly still-published) article stays
                    // permanently invisible in To Record no matter how many times it's reverted.
                    noAutoMatch: !!it.no_auto_match
                  });
                }
              }
              const localOther = (localData.modules || []).find((m) => m.module.toLowerCase() === 'other');
              if (localOther?.workflows) {
                for (const w of localOther.workflows) {
                  if (!dismissedSet.has(w.title) && !otherWorkflows.some((o) => o.title.toLowerCase() === w.title.toLowerCase())) {
                    otherWorkflows.push(w);
                  }
                }
              }

              mergedModules.push({
                module: 'Other',
                workflows: otherWorkflows
              });

              return sendJson(res, 200, {
                ok: true,
                scannedAt: sharedCov.summary?.last_scan_at || localData.scannedAt || new Date().toISOString(),
                modules: mergedModules,
                manualLinks: [...manualLinksSet],
                dismissed: [...dismissedSet],
                scan: liteScan,
                shared: true
              });
            }
          } catch (netErr) {
            console.warn('[workflows] Shared repository fetch failed, falling back to local:', netErr.message);
          }
        }

        return sendJson(res, 200, {
          ok: true,
          ...localData,
          manualLinks: [...manualLinksSet],
          dismissed: [...dismissedSet],
          scan: liteScan,
          shared: false
        });
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: String(e?.message || e) });
      }
    }
    if (req.method === 'POST') {
      if (liteScan.running) return sendJson(res, 409, { ok: false, error: 'a scan is already running', scan: liteScan });
      liteScan = { running: true, startedAt: new Date().toISOString(), finishedAt: null, log: [], error: null };
      const log = (message) => { liteScan.log.push(String(message)); if (liteScan.log.length > 200) liteScan.log.shift(); };
      void (async () => {
        try {
          let existingWorkflows = [];
          if (fs.existsSync(WORKFLOWS_FILE)) {
            try {
              const ld = JSON.parse(fs.readFileSync(WORKFLOWS_FILE, 'utf8'));
              for (const m of ld.modules || []) {
                for (const w of m.workflows || []) {
                  existingWorkflows.push({ module: m.module, ...w });
                }
              }
            } catch (_) {}
          }
          if (LIBRARY_SECRET) {
            try {
              const sc = await libraryFetch('GET', null, null, COVERAGE_URL);
              if (sc && Array.isArray(sc.items)) {
                for (const it of sc.items) {
                  if (!existingWorkflows.some((e) => e.title.toLowerCase() === it.title.toLowerCase())) {
                    existingWorkflows.push(it);
                  }
                }
              }
            } catch (_) {}
          }

          const { runScan } = await import('./coverage-scan.mjs');
          const result = await runScan({ useCache: false, log, existingWorkflows });
          const modules = ALLOWED_MODULES.map((module) => ({
            module,
            workflows: (result.candidates || []).filter((workflow) => workflow.module === module).map((workflow) => ({
              title: workflow.title,
              purpose: workflow.description || '',
              startRoute: workflow.start_route,
              trigger: workflow.trigger,
              priority: workflow.priority,
              steps: (workflow.steps || []).map((step) => step.instruction).filter(Boolean),
              evidence: (workflow.steps || []).map((step) => ({ instruction: step.instruction, route: step.route, controlLabel: step.control_label, ...step.evidence })),
              sources: workflow.sources || [],
              prerequisites: workflow.prerequisites || [],
              provisionable: workflow.provisionable || null,
              blockerReason: workflow.blocker_reason || '',
              grounding: workflow.grounding || null,
              planUpdatedAt: new Date().toISOString(),
              planUpdatedBy: WHOAMI
            }))
          }));
          if (modules.some((entry) => entry.workflows.length)) {
            fs.mkdirSync(path.dirname(WORKFLOWS_FILE), { recursive: true });
            fs.writeFileSync(WORKFLOWS_FILE, JSON.stringify({ scannedAt: new Date().toISOString(), modules }, null, 2));

            if (LIBRARY_SECRET) {
              try {
                const candidates = [];
                for (const m of modules) {
                  for (const w of m.workflows) {
                    candidates.push({
                      module: m.module,
                      title: w.title,
                      description: w.purpose || '',
                      start_route: w.startRoute,
                      trigger: w.trigger,
                      source_file: w.sources?.[0] || null,
                      priority: w.priority || 'medium',
                      plan: planPayload(w)
                    });
                  }
                }
                await libraryFetch('POST', null, { candidates, full_scan: false, updated_by: WHOAMI }, COVERAGE_URL);
                log('✓ Synced scan to shared team repository (Neon).');
              } catch (sharedErr) {
                console.warn('[workflows] Could not sync scan to shared repository:', sharedErr.message);
              }
            }
          }
          liteScan = { ...liteScan, running: false, finishedAt: new Date().toISOString() };
        } catch (e) {
          liteScan = { ...liteScan, running: false, finishedAt: new Date().toISOString(), error: withAuthHint(e?.message || e) };
        }
      })();
      return sendJson(res, 202, { ok: true, scan: liteScan });
    }
  }

  if (req.method === 'POST' && u.pathname === '/plan/generate') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const userPrompt = String(payload.userPrompt || '').trim();
        if (!userPrompt) throw new Error('Please describe the walkthrough idea or goal.');
        const plan = await generatePlanFromIdea({
          userPrompt,
          previousPlan: payload.previousPlan || null,
          clarification: payload.clarification ? String(payload.clarification).trim() : null
        });
        return sendJson(res, 200, { ok: true, plan });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: String(e?.message || e) });
      }
    });
    return;
  }

  if (req.method === 'POST' && u.pathname === '/workflows/enhance') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      try {
        const { module: modName, workflow, clarification } = JSON.parse(body || '{}');
        if (!workflow?.title) throw new Error('workflow title required');
        const targetModule = canonicalModule(modName || workflow.module) || modName || 'Testing program';

        const defaultClarification = 'Inspect the codebase for this specific workflow and formulate an exhaustive, granular step-by-step walkthrough plan referencing exact visible button labels, fields, and dialog controls.';
        const enhancedPlan = await generatePlanFromIdea({
          userPrompt: `${workflow.title} in ${targetModule}`,
          previousPlan: {
            title: workflow.title,
            module: targetModule,
            startRoute: workflow.startRoute || workflow.start_route,
            summary: workflow.purpose || workflow.description,
            steps: Array.isArray(workflow.steps) ? workflow.steps : []
          },
          clarification: clarification ? `${clarification}\n\n${defaultClarification}` : defaultClarification
        });

        return sendJson(res, 200, { ok: true, plan: enhancedPlan });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: String(e?.message || e) });
      }
    });
    return;
  }

  // ---- Ground a brand-new step being manually inserted into a plan ----
  if (req.method === 'POST' && u.pathname === '/workflows/step/ground') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      try {
        const { module: modName, workflow, steps, insertAt, rawIdea } = JSON.parse(body || '{}');
        if (!rawIdea?.trim()) throw new Error('rawIdea required — describe what this step should do');
        const result = await groundNewStepFromCodebase({ module: modName, workflow, steps, insertAt: Number.isInteger(insertAt) ? insertAt : (steps?.length || 0), rawIdea });
        return sendJson(res, 200, { ok: true, ...result });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: String(e?.message || e) });
      }
    });
    return;
  }

  // ---- Per-step "Edit with AI": refine or re-verify ONE existing step ----
  if (req.method === 'POST' && u.pathname === '/workflows/step/refine') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      try {
        const { module: modName, workflow, steps, stepIndex, instruction } = JSON.parse(body || '{}');
        if (!Number.isInteger(stepIndex)) throw new Error('stepIndex required');
        const result = await refineStepWithCodebase({ module: modName, workflow, steps, stepIndex, instruction });
        return sendJson(res, 200, { ok: true, ...result });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: String(e?.message || e) });
      }
    });
    return;
  }

  if (req.method === 'POST' && u.pathname === '/workflows/opportunity') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      try {
        const { module: modName, workflow } = JSON.parse(body || '{}');
        if (!workflow?.title) throw new Error('workflow title required');
        const targetModule = canonicalModule(modName || workflow.module) || modName || 'Testing program';
        const title = workflow.title.trim();

        // 1. Remove from dismissed-workflows.json and manual-links.json if present
        const dismissed = new Set(readDismissedWorkflows());
        if (dismissed.delete(title)) writeDismissedWorkflows([...dismissed]);

        const links = new Set(readManualLinks());
        if (links.delete(title)) writeManualLinks([...links]);

        // 2. Add or update in local data/workflows.json
        try {
          let data = { modules: [] };
          if (fs.existsSync(WORKFLOWS_FILE)) {
            data = JSON.parse(fs.readFileSync(WORKFLOWS_FILE, 'utf8'));
          }
          if (!Array.isArray(data.modules)) data.modules = [];
          let targetModObj = data.modules.find((m) => m.module.toLowerCase() === targetModule.toLowerCase());
          if (!targetModObj) {
            targetModObj = { module: targetModule, workflows: [] };
            data.modules.push(targetModObj);
          }
          if (!Array.isArray(targetModObj.workflows)) targetModObj.workflows = [];

          const existingIdx = targetModObj.workflows.findIndex((w) => w.title.toLowerCase() === title.toLowerCase());
          const fullWf = {
            title,
            purpose: workflow.summary || workflow.purpose || '',
            startRoute: workflow.startRoute || workflow.start_route || '/overview',
            trigger: workflow.trigger || '',
            priority: workflow.priority || 'medium',
            steps: Array.isArray(workflow.steps) ? workflow.steps : [],
            evidence: workflow.evidence || [],
            sources: workflow.sources || [workflow.source_file].filter(Boolean),
            prerequisites: Array.isArray(workflow.prerequisites) ? workflow.prerequisites : [],
            provisionable: workflow.provisionable || null,
            blockerReason: workflow.blockerReason || '',
            suggestedSetupSteps: Array.isArray(workflow.suggestedSetupSteps) ? workflow.suggestedSetupSteps : [],
            fileFixtureKind: workflow.fileFixtureKind || null,
            // A plan whose steps were changed without re-verifying (hand edits) has no grounding
            // record, which correctly hides Auto-record until Enhance re-grounds it.
            grounding: workflow.grounding && typeof workflow.grounding === 'object' ? workflow.grounding : null,
            status: 'missing',
            planUpdatedAt: new Date().toISOString(),
            planUpdatedBy: WHOAMI
          };
          if (existingIdx >= 0) {
            targetModObj.workflows[existingIdx] = fullWf;
          } else {
            targetModObj.workflows.unshift(fullWf);
          }
          fs.writeFileSync(WORKFLOWS_FILE, JSON.stringify(data, null, 2));
        } catch (fileErr) {
          console.warn('[workflows/opportunity] Could not write to local workflows.json:', fileErr.message);
        }

        // 3. Upsert into shared Neon repository (hadrius_studio_beta_workflow_candidates)
        if (LIBRARY_SECRET) {
          try {
            const candKey = candSlug(`${targetModule}-${title}`);
            await libraryFetch('POST', null, {
              candidates: [{
                key: candKey,
                module: targetModule,
                title,
                description: workflow.summary || workflow.purpose || '',
                start_route: workflow.startRoute || workflow.start_route || '/overview',
                source_file: workflow.sources?.[0] || workflow.source_file || null,
                priority: 'medium',
                updated_by: WHOAMI,
                plan: planPayload({
                  purpose: workflow.summary || workflow.purpose || '',
                  startRoute: workflow.startRoute || workflow.start_route || '/overview',
                  trigger: workflow.trigger || '',
                  priority: workflow.priority || 'medium',
                  steps: Array.isArray(workflow.steps) ? workflow.steps : [],
                  evidence: workflow.evidence || [],
                  sources: workflow.sources || [workflow.source_file].filter(Boolean),
                  prerequisites: Array.isArray(workflow.prerequisites) ? workflow.prerequisites : [],
                  provisionable: workflow.provisionable || null,
                  blockerReason: workflow.blockerReason || '',
                  suggestedSetupSteps: Array.isArray(workflow.suggestedSetupSteps) ? workflow.suggestedSetupSteps : [],
                  fileFixtureKind: workflow.fileFixtureKind || null,
                  grounding: workflow.grounding && typeof workflow.grounding === 'object' ? workflow.grounding : null,
                })
              }],
              full_scan: false
            }, COVERAGE_URL);
          } catch (sharedErr) {
            console.warn('[workflows/opportunity] Could not upsert to shared repository:', sharedErr.message);
          }
        }

        invalidateCoverageCache();
        return sendJson(res, 200, { ok: true });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: String(e?.message || e) });
      }
    });
    return;
  }

  if (req.method === 'POST' && u.pathname === '/workflows/dismiss') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      try {
        const { title, module: modName } = JSON.parse(body || '{}');
        if (!title) throw new Error('title required');
        const dismissed = new Set(readDismissedWorkflows());
        dismissed.add(title);
        writeDismissedWorkflows([...dismissed]);

        // Also remove from local workflows.json if present
        if (fs.existsSync(WORKFLOWS_FILE)) {
          try {
            const data = JSON.parse(fs.readFileSync(WORKFLOWS_FILE, 'utf8'));
            if (Array.isArray(data.modules)) {
              for (const mod of data.modules) {
                if (Array.isArray(mod.workflows)) {
                  mod.workflows = mod.workflows.filter((w) => w.title.toLowerCase() !== title.toLowerCase());
                }
              }
              fs.writeFileSync(WORKFLOWS_FILE, JSON.stringify(data, null, 2));
            }
          } catch (_) {}
        }

        // Delete or mark dismissed in shared Neon repository
        if (LIBRARY_SECRET) {
          try {
            const targetModule = modName || 'Testing program';
            const candKey = candSlug(`${targetModule}-${title}`);
            await libraryFetch('DELETE', { key: candKey }, null, COVERAGE_URL);
          } catch (sharedErr) {
            console.warn('[workflows/dismiss] Could not delete from shared repository:', sharedErr.message);
          }
        }

        invalidateCoverageCache();
        return sendJson(res, 200, { ok: true });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: String(e?.message || e) });
      }
    });
    return;
  }

  if (req.method === 'POST' && u.pathname === '/workflows/link') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      try {
        const { title, module: modName, unmark = false } = JSON.parse(body);
        if (!title) throw new Error('title required');
        const links = new Set(readManualLinks());
        if (unmark) links.delete(title);
        else links.add(title);
        const arr = [...links];
        writeManualLinks(arr);
        invalidateCoverageCache();

        if (LIBRARY_SECRET) {
          try {
            const targetModule = modName || 'Testing program';
            const candKey = candSlug(`${targetModule}--${title}`);
            // "status" isn't a stored column on this row at all — the coverage endpoint derives it
            // live by fuzzy-matching this row's TITLE against every script in the shared scripts
            // table, independent of linked_script. That's why clearing linked_script alone never
            // made "Revert to To Record" stick for a workflow with a real recording already in the
            // shared library: the very next GET found the same script by title similarity and
            // re-derived status: 'covered' regardless. The server now sets its own no_auto_match
            // flag whenever linked_script is explicitly cleared here (see studio-beta-coverage.ts),
            // which skips that fuzzy match entirely — nothing else needs to change on this end.
            await libraryFetch('PATCH', null, {
              key: candKey,
              linked_script: unmark ? null : (title || 'linked'),
              dismissed: !unmark,
              updated_by: WHOAMI
            }, COVERAGE_URL);
          } catch (sharedErr) {
            console.warn('[workflows/link] Could not sync to shared repository:', sharedErr.message);
          }
        }

        return sendJson(res, 200, { ok: true, manualLinks: arr });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: String(e?.message || e) });
      }
    });
    return;
  }

  // ---- Workflow AI Recording: drive browser with Playwright using the enhanced plan ----
  if (req.method === 'POST' && u.pathname === '/workflows/ai-record/stop') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      try {
        const { key } = JSON.parse(body || '{}');
        let stoppedAny = false;
        if (key) {
          const job = aiJobs.get(key);
          if (job && aiBusy(job)) {
            job.controller?.abort();
            job.state = 'failed';
            job.error = 'Cancelled by user';
            stoppedAny = true;
          }
        } else {
          for (const [k, job] of aiJobs.entries()) {
            if (aiBusy(job)) {
              job.controller?.abort();
              job.state = 'failed';
              job.error = 'Cancelled by user';
              stoppedAny = true;
            }
          }
        }
        return sendJson(res, 200, { ok: true, message: stoppedAny ? 'AI recording stopped' : 'No running job' });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: String(e?.message || e) });
      }
    });
    return;
  }

  if (u.pathname === '/workflows/ai-record') {
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', async () => {
        try {
          const { module: modName, workflow } = JSON.parse(body || '{}');
          if (!workflow?.title) throw new Error('workflow title required');
          const targetModule = canonicalModule(modName || workflow.module) || modName || 'Testing program';
          const title = workflow.title.trim();
          const startRoute = workflow.startRoute || workflow.start_route || '/overview';
          const key = candSlug(`${targetModule}-${title}`);

          const item = {
            key,
            title,
            module: targetModule,
            start_route: startRoute,
            description: workflow.purpose || workflow.summary || '',
            trigger: workflow.trigger || '',
            steps: Array.isArray(workflow.steps) ? workflow.steps : [],
            prerequisites: Array.isArray(workflow.prerequisites) ? workflow.prerequisites : []
          };

          const blocker = autoRecordBlocker({ steps: item.steps, provisionable: workflow.provisionable, grounding: workflow.grounding });
          if (blocker) return sendJson(res, 400, { ok: false, error: `Auto-record is unavailable for this plan: ${blocker}. Record it manually, or run Enhance plan so every step is verified first.` });

          const existing = aiJobs.get(key);
          if (existing && aiBusy(existing)) {
            return sendJson(res, 200, { ok: true, key, message: 'AI recording already running', job: aiJobView(existing) });
          }

          if (item.steps.length) {
            const normSteps = item.steps.map((s) => (typeof s === 'string' ? { instruction: s } : s));
            setPlan(key, { title, module: targetModule, steps: normSteps, summary: item.description, prerequisites: item.prerequisites }, title);
          }

          aiJobs.set(key, {
            state: 'queued',
            startedAt: null,
            finishedAt: null,
            log: [`Queued AI browser recording for "${title}"…`],
            error: null,
            result: null,
            item,
            controller: new AbortController()
          });

          aiQueue.push(key);
          pumpAiQueue();

          return sendJson(res, 202, { ok: true, key, message: `Queued AI recording for "${title}"` });
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: String(e?.message || e) });
        }
      });
      return;
    }

    if (req.method === 'GET') {
      const key = u.searchParams.get('key');
      if (!key) {
        const jobs = {};
        for (const [k, v] of aiJobs.entries()) jobs[k] = aiJobView(v);
        return sendJson(res, 200, { ok: true, jobs });
      }
      const job = aiJobs.get(key);
      if (!job) return sendJson(res, 404, { ok: false, error: 'Job not found' });
      return sendJson(res, 200, { ok: true, job: aiJobView(job, { full: true }) });
    }
  }

  if (req.method === 'GET' && u.pathname === '/pylon/articles') {
    try {
      const articles = await pylonListArticles();
      const articleScriptIndex = await buildArticleScriptIndex(articles);
      const modules = {};
      for (const [module, collectionId] of Object.entries(PYLON_MODULE_COLLECTION_MAP)) {
        const entry = {
          collectionId,
          collectionUrl: `https://app.usepylon.com/kb/${PYLON_KNOWLEDGE_BASE_ID}/collections/${collectionId}`,
          articles: articles.filter((article) => article.collection_id === collectionId).map((article) => {
            const linked = articleScriptIndex.get(String(article.id));
            return {
              id: article.id, title: article.title, url: pylonArticleUrl(article), isPublished: !!article.is_published,
              visibility: article.visibility_config?.visibility || 'internal_only', updatedAt: article.last_edited_at || article.created_at,
              createdAt: article.created_at || null, editedAt: article.last_edited_at || null, libraryUpdatedAt: linked?.libraryUpdatedAt || null, libraryUpdatedBy: linked?.libraryUpdatedBy || null,
              linkedScript: linked?.scriptName || null,
              driveVideoUrl: linked?.driveVideoUrl || null
            };
          })
        };
        const canon = ALLOWED_MODULES.find((m) => m.toLowerCase() === module.toLowerCase()) || module;
        modules[canon] = entry;
      }

      return sendJson(res, 200, { ok: true, modules, syncedAt: new Date().toISOString() });
    } catch (e) { return sendJson(res, 502, { ok: false, error: String(e?.message || e) }); }
  }

  // ---- shared script library (proxied to Vercel/Neon; secret stays in .env on this machine) ----
  if (u.pathname === '/library') {
    try {
      if (req.method === 'GET') {
        const name = u.searchParams.get('name');
        if (name) {
          const sName = safeName(name);
          const localScriptPath = path.join(REPO_ROOT, 'scripts', `${sName}.script.json`);
          if (fs.existsSync(localScriptPath)) {
            try {
              const sc = JSON.parse(fs.readFileSync(localScriptPath, 'utf8'));
              return sendJson(res, 200, { ok: true, item: { name, script: sc } });
            } catch (_) {}
          }
          if (LIBRARY_SECRET) {
            try {
              const remote = await libraryFetch('GET', { name });
              if (remote?.item?.script) {
                try {
                  fs.mkdirSync(path.join(REPO_ROOT, 'scripts'), { recursive: true });
                  fs.writeFileSync(localScriptPath, JSON.stringify(remote.item.script, null, 2));
                } catch (_) {}
                return sendJson(res, 200, { ok: true, ...remote });
              } else if (remote?.item) {
                return sendJson(res, 200, { ok: true, ...remote });
              }
            } catch (_) {}
          }
          return sendJson(res, 404, { ok: false, error: `Script "${name}" not found` });
        }

        let remoteItems = [];
        if (LIBRARY_SECRET) {
          try {
            const remote = await libraryFetch('GET', u.searchParams.get('attention') ? { attention: '1' } : null);
            remoteItems = remote.items || [];
          } catch (e) {
            console.warn('[library] Remote fetch failed:', e.message);
          }
        }

        const localItems = [];
        const scriptsDir = path.join(REPO_ROOT, 'scripts');
        if (fs.existsSync(scriptsDir)) {
          for (const f of fs.readdirSync(scriptsDir)) {
            if (!f.endsWith('.script.json') || isInternalRecord(f)) continue;
            try {
              const sc = JSON.parse(fs.readFileSync(path.join(scriptsDir, f), 'utf8'));
              const sName = sc.name || f.replace('.script.json', '');
              const sTitle = formatHumanTitle(sc.title || sc.name || sName);
              const mName = safeName(sName);
              const mp4Path = path.join(REPO_ROOT, 'out', mName, `${mName}.mp4`);
              localItems.push({
                name: sName,
                title: sTitle,
                module: sc.module || '',
                step_count: Array.isArray(sc.steps) ? sc.steps.length : 0,
                start_url: sc.environment?.startUrl || null,
                updated_at: sc.updatedAt || sc.createdAt || null,
                updated_by: sc.updated_by || 'local',
                mp4_ready: fs.existsSync(mp4Path),
                local: true
              });
            } catch (_) {}
          }
        }

        const seenNames = new Set();
        const merged = [];
        for (const r of remoteItems) {
          const sName = r.name;
          if (isInternalRecord(sName)) continue; // internal record, not a walkthrough
          seenNames.add(sName.toLowerCase());
          const mName = safeName(sName);
          const mp4Path = path.join(REPO_ROOT, 'out', mName, `${mName}.mp4`);
          merged.push({
            ...r,
            title: formatHumanTitle(r.title || r.name),
            mp4_ready: fs.existsSync(mp4Path)
          });
        }
        for (const l of localItems) {
          if (!seenNames.has(l.name.toLowerCase())) {
            merged.push(l);
          }
        }

        merged.sort((a, b) => new Date(b.updated_at || 0) - new Date(a.updated_at || 0));
        return sendJson(res, 200, { ok: true, count: merged.length, items: merged });
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req);
        if (body.report && body.name) {
          const out = await libraryFetch('POST', null, body);
          return sendJson(res, 200, { ok: true, ...out });
        }
        if (body.healed_step_index !== undefined && body.name && !body.script) {
          const out = await libraryFetch('POST', null, body);
          return sendJson(res, 200, { ok: true, ...out });
        }
        const { script, ...extra } = body;
        if (!script || !Array.isArray(script.steps)) throw new Error('no script provided');
        const out = await saveScript(script, extra);
        return sendJson(res, 200, { ok: true, ...out });
      }
      if (req.method === 'DELETE') {
        const name = u.searchParams.get('name'); if (!name) throw new Error('missing name');
        const out = await libraryFetch('DELETE', { name });
        try { fs.rmSync(path.join(REPO_ROOT, 'scripts', `${name}.script.json`), { force: true }); } catch (_) {}
        return sendJson(res, 200, { ok: true, ...out });
      }
    } catch (e) { return sendJson(res, 400, { ok: false, error: String(e?.message || e) }); }
  }

  // ---- workflow coverage: candidates discovered from the codebase vs. saved scripts ----
  if (u.pathname === '/coverage') {
    try {
      if (req.method === 'GET') return sendJson(res, 200, { ok: true, ...filterCoverage(await libraryFetch('GET', null, null, COVERAGE_URL)) });
      if (req.method === 'PATCH') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: true, ...(await libraryFetch('PATCH', null, { ...body, updated_by: WHOAMI }, COVERAGE_URL)) });
      }
      if (req.method === 'DELETE') {
        const key = u.searchParams.get('key'); if (!key) throw new Error('missing key');
        return sendJson(res, 200, { ok: true, ...(await libraryFetch('DELETE', { key }, null, COVERAGE_URL)) });
      }
      if (req.method === 'POST') { // direct upsert of candidates (used by cron / CLI)
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: true, ...(await libraryFetch('POST', null, { ...body, updated_by: body.updated_by || WHOAMI }, COVERAGE_URL)) });
      }
    } catch (e) { return sendJson(res, 400, { ok: false, error: String(e?.message || e) }); }
  }
  if (u.pathname === '/coverage/scan') {
    // Long-running: kick off in the background and let the panel poll /coverage/scan for progress.
    if (req.method === 'GET') return sendJson(res, 200, { ok: true, ...coverageScan });
    if (req.method === 'POST') {
      if (coverageScan.running) return sendJson(res, 409, { ok: false, error: 'a scan is already running', ...coverageScan });
      try { await requireClaudeAuth(); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message, claude_auth: claudeAuth }); }
      let body = {}; try { body = await readJsonBody(req); } catch (_) {}
      coverageScan = { running: true, startedAt: new Date().toISOString(), log: [], result: null, error: null };
      const log = (m) => { coverageScan.log.push(m); if (coverageScan.log.length > 200) coverageScan.log.shift(); };
      (async () => {
        try {
          let existingWorkflows = [];
          if (LIBRARY_SECRET) {
            try {
              const sc = await libraryFetch('GET', null, null, COVERAGE_URL);
              if (sc && Array.isArray(sc.items)) existingWorkflows = sc.items;
            } catch (_) {}
          }
          const { runScan } = await import('./coverage-scan.mjs');
          const r = await runScan({ onlyModule: body.module || null, log, useCache: body.rediscover !== true, existingWorkflows });
          const out = await libraryFetch('POST', null, { candidates: r.candidates, full_scan: r.full_scan, updated_by: WHOAMI }, COVERAGE_URL);
          log(`Saved ${out.upserted} candidates${out.pruned ? `, pruned ${out.pruned} stale` : ''}.`);
          // Start preparing step-by-step plans for every new workflow right away, in the background.
          try {
            const cov = filterCoverage(await libraryFetch('GET', null, null, COVERAGE_URL));
            const n = queuePlans(cov.items.filter((i) => i.status === 'missing'));
            if (n) log(`Preparing plans for ${n} workflow(s) in the background (${PLAN_CONCURRENCY} at a time).`);
          } catch (_) {}
          coverageScan = { ...coverageScan, running: false, finishedAt: new Date().toISOString(), result: { modules: r.modules.length, candidates: r.candidates.length, errors: r.errors, ...out } };
        } catch (e) {
          coverageScan = { ...coverageScan, running: false, finishedAt: new Date().toISOString(), error: withAuthHint(e?.message || e) };
        }
      })();
      return sendJson(res, 202, { ok: true, started: true });
    }
  }

  // ---- workflow plans: background generation status / kick-off ----
  // ---- "▶ AI" on one Workflow-guide step: decide the single action for the live page snapshot ----
  if (req.method === 'POST' && u.pathname === '/act') {
    try {
      const body = await readJsonBody(req);
      if (!body.step?.instruction || !body.snapshot?.elements) throw new Error('step and snapshot required');
      await requireClaudeAuth();
      const { decideSingleStep } = await loadAiRecord();
      const decision = await decideSingleStep(body);
      return sendJson(res, 200, { ok: true, ...decision });
    } catch (e) { return sendJson(res, 400, { ok: false, error: withAuthHint(e?.message || e) }); }
  }

  if (u.pathname === '/coverage/plans') {
    if (req.method === 'GET') return sendJson(res, 200, { ok: true, ...planStatus() });
    if (req.method === 'POST') { // queue plans for items that lack one (optionally only `keys`); idempotent
      try {
        let body = {}; try { body = await readJsonBody(req); } catch (_) {}
        const a = await checkClaudeAuth();
        if (a.loggedIn === false) return sendJson(res, 200, { ok: true, queued: 0, skipped: 'claude signed out', ...planStatus() });
        const cov = filterCoverage(await libraryFetch('GET', null, null, COVERAGE_URL));
        let items = cov.items.filter((i) => i.status === 'missing' || i.status === 'attention' || i.status === 'untested');
        if (Array.isArray(body.keys) && body.keys.length) { const want = new Set(body.keys); items = cov.items.filter((i) => want.has(i.key)); for (const k of body.keys) delete planFailed[k]; }
        if (body.force && Array.isArray(body.keys)) for (const k of body.keys) delete plans[k];
        const n = queuePlans(items);
        return sendJson(res, 202, { ok: true, queued: n, ...planStatus() });
      } catch (e) { return sendJson(res, 400, { ok: false, error: String(e?.message || e) }); }
    }
  }

  // ---- AI-driven recording: drive an isolated browser through a missing workflow automatically ----
  if (u.pathname === '/coverage/ai-record') {
    if (req.method === 'GET') {
      evictAiJobs();
      const jobs = {};
      for (const [key, j] of aiJobs) jobs[key] = aiJobView(j);
      return sendJson(res, 200, { ok: true, jobs, active: aiActive, concurrency: AI_RECORD_CONCURRENCY, claude_auth: claudeAuth });
    }
    if (req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const keys = Array.isArray(body.keys) ? body.keys : (body.key ? [body.key] : []);
        if (!keys.length) throw new Error('missing keys');
        await requireClaudeAuth(); // before cloning profiles and opening browsers that would all fail
        const cov = filterCoverage(await libraryFetch('GET', null, null, COVERAGE_URL));
        const started = [];
        const now = new Date().toISOString();
        for (const key of keys) {
          const existing = aiJobs.get(key);
          if (existing && aiBusy(existing)) continue;
          const item = cov.items.find((i) => i.key === key);
          if (!item) { aiJobs.set(key, { state: 'failed', startedAt: null, finishedAt: now, error: 'coverage item not found — try reloading the panel', log: [], result: null }); continue; }
          // Enforced here, not just hidden in the panel: a stale panel, the bulk path, or a direct
          // POST would otherwise still spend 20-40 browser turns on a workflow known not to work.
          if (item.ai_record !== 'ok') {
            const why = item.ai_record === 'blocked'
              ? `Create with AI is blocked for this workflow — record it by hand. ${item.ai_note || ''}`.trim()
              : 'Create with AI is not enabled for this workflow yet (nobody has confirmed the agent can complete it) — record it by hand, or mark it ai_record:"ok" in tools/coverage-taxonomy.json once you have seen it work.';
            aiJobs.set(key, { state: 'failed', startedAt: null, finishedAt: now, error: why, log: [], result: null });
            continue;
          }
          // The controller exists from the moment the job is queued, so a cancel that lands before
          // the job starts (or during the module import) is honoured rather than lost.
          aiJobs.set(key, { state: 'queued', startedAt: null, finishedAt: null, log: [`Queued "${item.title}"…`], error: null, result: null, item, controller: new AbortController() });
          aiQueue.push(key);
          started.push(key);
        }
        pumpAiQueue();
        return sendJson(res, 202, { ok: true, started, queued: aiQueue.length });
      } catch (e) { return sendJson(res, 400, { ok: false, error: String(e?.message || e) }); }
    }
    if (req.method === 'DELETE') {
      const key = u.searchParams.get('key'); if (!key) return sendJson(res, 400, { ok: false, error: 'missing key' });
      const job = aiJobs.get(key);
      if (job && aiBusy(job)) {
        const qi = aiQueue.indexOf(key);
        if (qi !== -1) { // never started: fail it here, nothing else will
          aiQueue.splice(qi, 1);
          job.state = 'failed'; job.error = 'cancelled'; job.finishedAt = new Date().toISOString(); job.item = null;
          aiLog(key, 'Cancelled before it started.');
        } else {
          aiLog(key, 'Cancelling…');
        }
        job.controller?.abort(); // running: aborts the claude child + closes the browser; the job's own finally records the outcome
      }
      return sendJson(res, 200, { ok: true });
    }
  }

  // ---- is the `claude` CLI signed in on this machine? (?fresh=1 bypasses the 60s cache) ----
  if (req.method === 'GET' && u.pathname === '/auth') {
    return sendJson(res, 200, { ok: true, ...(await checkClaudeAuth({ maxAgeMs: u.searchParams.has('fresh') ? 0 : 60000 })) });
  }

  // ---- PR drift flags: GET the shared record, POST /drift/dismiss { name, pr? } to clear ----
  if (u.pathname === '/drift' && req.method === 'GET') {
    try { return sendJson(res, 200, { ok: true, watching: !!PR_WATCH_USER, ...(await loadDriftFlags()) }); }
    catch (e) { return sendJson(res, 400, { ok: false, error: String(e?.message || e) }); }
  }
  if (u.pathname === '/drift/repair') {
    try {
      if (req.method === 'POST') {
        const { name, reshoot } = await readJsonBody(req);
        if (!name) throw new Error('missing name');
        const key = `repair:${name}`;
        const existing = aiJobs.get(key);
        if (!existing || !aiBusy(existing)) {
          await requireClaudeAuth();
          aiJobs.set(key, { kind: 'repair', state: 'queued', startedAt: null, finishedAt: null, log: [`Queued AI ${reshoot ? 're-shoot' : 're-record'} of "${name}"…`], error: null, result: null, item: { name, reshoot: !!reshoot }, controller: new AbortController() });
          aiQueue.push(key);
          pumpAiQueue();
        }
        return sendJson(res, 202, { ok: true, job: aiJobView(aiJobs.get(key)) });
      }
      const job = aiJobs.get(`repair:${u.searchParams.get('name') || ''}`);
      return sendJson(res, 200, { ok: true, job: job ? aiJobView(job) : null });
    } catch (e) { return sendJson(res, 400, { ok: false, error: String(e?.message || e) }); }
  }
  if (u.pathname === '/drift/dismiss' && req.method === 'POST') {
    try {
      const { name, pr } = await readJsonBody(req);
      if (!name) throw new Error('missing name');
      const doc = await loadDriftFlags();
      const entry = doc.scripts[name];
      if (entry) {
        entry.flags = pr ? entry.flags.filter((f) => f.pr !== pr) : [];
        if (!entry.flags.length) delete doc.scripts[name];
        (doc.dismissed ||= []).push({ name, pr: pr || null, by: WHOAMI, at: new Date().toISOString() });
        doc.dismissed = doc.dismissed.slice(-200);
        await saveDriftFlags(doc);
      }
      return sendJson(res, 200, { ok: true });
    } catch (e) { return sendJson(res, 400, { ok: false, error: String(e?.message || e) }); }
  }

  // ---- trigger / query Vercel health check ----
  if (u.pathname === '/health-check') {
    try {
      const out = await libraryFetch(req.method === 'POST' ? 'POST' : 'GET', null, null, HEALTH_CHECK_URL);
      return sendJson(res, 200, { ok: true, ...out });
    } catch (e) { return sendJson(res, 400, { ok: false, error: String(e?.message || e) }); }
  }

  // ---- Stephen-bot ticket decisions persistence ----
  const DECISIONS_FILE = path.join(process.env.HOME || '/Users/stephenskalamera', '.hermes', 'stephen_bot_ticket_decisions.json');
  if (u.pathname === '/ticket-decision' || u.pathname === '/ticket-decisions') {
    try {
      if (req.method === 'POST') {
        const body = await readJsonBody(req);
        const issueNum = String(body.issue_number || body.number || body.id || '').trim();
        if (!issueNum) throw new Error('missing issue_number');
        let decisions = {};
        if (fs.existsSync(DECISIONS_FILE)) {
          try { decisions = JSON.parse(fs.readFileSync(DECISIONS_FILE, 'utf8')); } catch (_) {}
        }
        decisions[issueNum] = {
          approval: body.approval !== undefined ? body.approval : (decisions[issueNum]?.approval || 'pending'),
          suggested_action: body.suggested_action || decisions[issueNum]?.suggested_action || '',
          custom_instructions: body.custom_instructions !== undefined ? body.custom_instructions : (decisions[issueNum]?.custom_instructions || ''),
          action_status: body.action_status || decisions[issueNum]?.action_status || (body.approval === 'yes' ? 'approved' : body.approval === 'no' ? 'rejected' : 'pending'),
          updated_at: new Date().toISOString(),
          notes: body.notes || decisions[issueNum]?.notes || '',
        };
        fs.writeFileSync(DECISIONS_FILE, JSON.stringify(decisions, null, 2));
        return sendJson(res, 200, { ok: true, status: 'saved', item: decisions[issueNum] });
      }
      if (req.method === 'GET') {
        let decisions = {};
        if (fs.existsSync(DECISIONS_FILE)) {
          try { decisions = JSON.parse(fs.readFileSync(DECISIONS_FILE, 'utf8')); } catch (_) {}
        }
        return sendJson(res, 200, { ok: true, decisions });
      }
    } catch (e) { return sendJson(res, 400, { ok: false, error: String(e?.message || e) }); }
  }

  // ---- last render report for a script: which steps failed / healed, with the failure screenshots ----
  if (req.method === 'GET' && u.pathname === '/report') {
    try {
      const name = String(u.searchParams.get('name') || '').replace(/[^\w.-]+/g, '-');
      if (!name) throw new Error('missing name');
      const outDir = path.join(REPO_ROOT, 'out', name);
      const rp = path.join(outDir, 'report.json');
      if (!fs.existsSync(rp)) return sendJson(res, 200, { ok: true, found: false });
      const r = JSON.parse(fs.readFileSync(rp, 'utf8'));
      const failed = (r.failed || []).map((f) => {
        let shot = null;
        try {
          const sp = f.screenshot ? (path.isAbsolute(f.screenshot) ? f.screenshot : path.join(REPO_ROOT, f.screenshot)) : null;
          if (sp && fs.existsSync(sp)) shot = 'data:image/png;base64,' + fs.readFileSync(sp).toString('base64');
        } catch (_) {}
        return { step: f.step, error: f.error, class: f.class || 'ui-drift', screenshot: shot };
      });
      const gated = (r.healed || []).filter((h) => h.how === 'mutation-gated').map((h) => h.step);
      const video = fs.existsSync(path.join(outDir, `${name}.mp4`)) ? path.join(outDir, `${name}.mp4`) : null;
      return sendJson(res, 200, { ok: true, found: true, finishedAt: r.finishedAt, slides: r.slides?.length ?? 0, healed: r.healed || [], failed, gated, video, outDir, loginRequired: !!r.loginRequired, mutationsAllowed: !!r.mutationsAllowed });
    } catch (e) { return sendJson(res, 400, { ok: false, error: String(e?.message || e) }); }
  }

  // ---- does this script name render via a Phase 1 recipe? Mirrors render.sh's own lookup exactly
  // (same taxonomy file, same endswith match on the script name) so the panel's editor can tell a
  // deliberately-empty recipe-trigger script apart from a genuinely empty/unsaved one, instead of
  // disabling Save/Render on every 0-step script.
  if (req.method === 'GET' && u.pathname === '/recipe') {
    return sendJson(res, 200, { ok: true, recipe: findRecipeForScriptName(u.searchParams.get('name')) });
  }

  if (req.method === 'POST' && req.url === '/narrate') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      try {
        const { steps, scriptName } = JSON.parse(body);
        if (!Array.isArray(steps) || !steps.length) throw new Error('no steps provided');

        const result = await runClaudeCli(buildPrompt(steps, scriptName));
        let lines = parseNarrationLines(result, steps.length, narrationStepLines(steps));
        if (!Array.isArray(lines)) throw new Error('model did not return a JSON array');
        lines = sanitizeNarrationLines(lines);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, lines, model: 'claude' }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    });
    return;
  }

  // ---- narrate a recipe's own captions (renderer/from-recipe.mjs, best-effort) — same writer as
  // /narrate above, just fed a recipe's log() captions directly instead of recorded steps ----
  if (req.method === 'POST' && req.url === '/narrate-recipe') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      try {
        const { captions, scriptName } = JSON.parse(body);
        if (!Array.isArray(captions) || !captions.length) throw new Error('no captions provided');

        const result = await runClaudeCli(buildRecipePrompt(captions, scriptName));
        const match = result.match(/\[[\s\S]*\]/);
        let lines = JSON.parse(match ? match[0] : result);
        if (!Array.isArray(lines)) throw new Error('Claude did not return a JSON array');
        lines = sanitizeNarrationLines(lines);
        return sendJson(res, 200, { ok: true, lines, model: 'claude' });
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: String(e?.message || e) });
      }
    });
    return;
  }

  // ---- auto-heal broken step: inspect live candidates + Hadrius codebase via MCP ----
  if (req.method === 'POST' && req.url === '/auto-heal') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      try {
        const { step, candidates, route } = JSON.parse(body);
        if (!step || !Array.isArray(candidates) || !candidates.length) {
          throw new Error('step and non-empty candidates array required');
        }

        const raw = await runClaudeCli(buildAutoHealPrompt(step, candidates, route));
        const match = raw.match(/\{[\s\S]*\}/);
        const result = JSON.parse(match ? match[0] : raw);

        if (!result || result.candidateId == null) {
          throw new Error('AI could not identify a confident replacement element on this page.');
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          candidateId: result.candidateId,
          confidence: result.confidence ?? 0.9,
          codeEvidence: result.codeEvidence || '',
          explanation: result.explanation || '',
          model: 'claude',
        }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    });
    return;
  }

  // ---- render: save the script into scripts/ and run render.sh in the background ----
  if (req.method === 'POST' && req.url === '/render') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      try {
        const { script, mode: askedMode = 'both', drive: uploadToDrive = true, language: askedLanguage } = JSON.parse(body);
        if (!script || !Array.isArray(script.steps)) throw new Error('no script provided');
        // Language: English (default) or a translation stored on the same script (tools/translation.mjs).
        // A translated render is video-only whatever the panel asked for: no Pylon article, ever.
        const language = normalizeLanguage(askedLanguage);
        const mode = renderModeFor(askedMode, language);
        // A recipe-backed script is deliberately steps: [] — render.sh dispatches it to its own
        // Phase 1 recipe (renderer/from-recipe.mjs), which never reads these steps or environment
        // at all, so neither guard below applies to it.
        const recipe = findRecipeForScriptName(safeName(script.name));
        if (!script.steps.length && !recipe) throw new Error('script has no steps');
        script.environment = script.environment || {};
        if (!script.environment.startUrl) script.environment.startUrl = script.steps.find((s) => s.url)?.url || null;
        if (!script.environment.startUrl && recipe) await backfillRecipeStartUrl(script);
        if (!script.environment.startUrl && !recipe) throw new Error('script has no start URL — re-record so the first step captures the page it was on');
        if (render.running) throw new Error('a render is already running');
        if (motionStudio.rendering()) throw new Error('a Motion render is running');
        if (motionStudio.building()) throw new Error('a Motion draft is being built');
        render.uploadToDrive = uploadToDrive !== false;
        // No pick: Josh when this machine has an ElevenLabs key, else the .env provider chain.
        await refreshCustomVoices(); // a teammate may have just added the picked voice
        script.voice = narrationVoiceValue(script.voice) || (repoEnv('ELEVENLABS_API_KEY') ? DEFAULT_NARRATION_VOICE : undefined);
        render.voice = script.voice || null;
        // Extra FX (render bar switch): saved on the script so CLI re-renders keep the same look.
        if (script.fx) script.fx = true; else delete script.fx;
        // Built before the title is reformatted below, since the translation's staleness hashes were
        // made from the title as the panel sent it. Throws (400) when any line is untranslated or
        // stale, so a Spanish render never silently falls back to English text.
        const translated = language !== 'en' ? buildLocalizedScript(script, language) : null;
        const rawTitle = (script.title || script.name || 'Untitled walkthrough').trim();
        const humanTitle = formatHumanTitle(rawTitle);
        const name = safeName(humanTitle);
        script.title = humanTitle;
        script.name = name;
        const scriptPath = path.join(REPO_ROOT, 'scripts', `${name}.script.json`);
        const outDir = path.join(REPO_ROOT, 'out', name);
        const reportPath = path.join(outDir, 'report.json');
        // M6 decision 12: a classic render (a preview too) wipes out/<name>/, rewrites scripts/<name>.script.json and replaces
        // the Drive file. For a published Motion video that strands its baseline, so it is refused whatever the flag says.
        {
          let saved = null;
          try { saved = JSON.parse(fs.readFileSync(scriptPath, 'utf8')); } catch (_) {}
          const shared = LIBRARY_SECRET ? (await motionLibraryGet(name).catch(() => null))?.script : null;   // an outage never blocks a classic preview
          const refusal = classicRenderRefusal(script.engine === 'motion' ? script : shared?.engine === 'motion' ? shared : saved);
          if (refusal) throw new Error(refusal);
        }
        // A translated render's voice pick belongs to that language, not to the English video: keep it
        // on translations.<lang>.voice and leave the script's own (English) voice as it was saved, so a
        // Spanish render in another voice never changes what the next English re-render sounds like.
        const renderVoice = script.voice;
        if (translated) {
          let savedVoice;
          try { savedVoice = JSON.parse(fs.readFileSync(scriptPath, 'utf8')).voice; } catch (_) {}
          script.translations = { ...(script.translations || {}), [language]: { ...(script.translations?.[language] || {}), ...(renderVoice ? { voice: renderVoice } : {}) } };
          if (savedVoice) script.voice = savedVoice; else delete script.voice;
        }

        // Validate before saving or taking any publish/cache shortcut. Fetch only genuine
        // recording assets; missing frames must never be synthesized from prior renders.
        const recordingId = String(script.recording?.id || '').replace(/[^\w-]+/g, '');
        if (!recordingId) throw new Error('script has no live recording id — make a new recording before rendering');
        const recordingDir = path.join(REPO_ROOT, 'out', '_recordings', recordingId);
        fs.mkdirSync(recordingDir, { recursive: true });
        try { await fetchRecordingFromDrive(script); }
        catch (e) { console.warn(`[recordings] Drive download for "${name}" failed: ${String(e?.message || e)}`); }
        const captureDigest = assertRecordingIntegrity(script, recordingDir);
        const keyWithCaptures = s => crypto.createHash('sha256').update(`${renderKeyForScript(s)}:${captureDigest}`).digest('hex');

        // An article-only publish may reuse only a render of this exact script and captures.
        let hasValidExistingRender = false;
        if (fs.existsSync(reportPath)) {
          try {
            const r = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
            const priorKey = JSON.parse(fs.readFileSync(path.join(outDir, 'render-key.json'), 'utf8')).key;
            if (Array.isArray(r.slides) && r.slides.length > 0 && priorKey === keyWithCaptures(script)) {
              hasValidExistingRender = true;
            }
          } catch (_) {}
        }

        if (mode === 'pylon' && hasValidExistingRender) {
          const prelude = [`Publishing Pylon KB article from existing render in out/${name}…`];
          Object.assign(render, {
            running: true,
            name,
            mode: 'pylon',
            phase: 'assembling',
            log: prelude,
            outDir,
            video: fs.existsSync(path.join(outDir, `${name}.mp4`)) ? path.join(outDir, `${name}.mp4`) : null,
            interactive: null,
            report: null,
            error: null,
            startedAt: Date.now(),
            finishedAt: null,
            pylon: { status: 'pending' },
          });
          try {
            const r = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
            render.report = {
              slides: r.slides?.length ?? 0,
              healed: r.healed?.length ?? 0,
              failed: r.failed ?? [],
              loginRequired: !!r.loginRequired,
              mutationsAllowed: !!r.mutationsAllowed,
              source: r.source || null,
            };
          } catch (_) {}

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, name, scriptPath, fastPath: true }));

          // Article-only: no re-render, so a module picked in the render bar has to reach the saved
          // script here, or publishRenderToPylon files the article under the old one.
          const pickedModule = explicitModule(script.module);
          if (pickedModule) await patchSavedScript(name, { module: pickedModule }, 'render');

          (async () => {
            try {
              render.log.push('Drafting article with Claude and uploading assets to Pylon…');
              const article = await publishRenderToPylon(name, outDir);
              render.running = false;
              render.phase = 'done';
              render.finishedAt = Date.now();
              const pylonUrl = article.url || (article.id ? `https://app.usepylon.com/kb/${PYLON_KNOWLEDGE_BASE_ID}/articles/${article.id}` : null);
              render.pylon = { status: 'done', id: article.id, title: article.title, url: pylonUrl };
              render.log.push(`✓ Pylon KB article created: ${article.id}`);
              console.log(`Pylon KB article created for "${name}": ${article.id}`);
            } catch (e) {
              render.running = false;
              render.phase = 'failed';
              render.finishedAt = Date.now();
              render.error = `Pylon article failed: ${String(e?.message || e)}`;
              render.pylon = { status: 'failed', error: String(e?.message || e) };
              render.log.push(`❌ Pylon article failed: ${String(e?.message || e)}`);
              console.warn(`Pylon KB article failed for "${name}": ${String(e?.message || e)}`);
            }
          })();
          return;
        }

        // Title card badge (the module name above the title) comes from script.module. Manual and
        // AI recordings usually have none, so resolve it the same way the Drive/Pylon publish does
        // (own module -> coverage table -> URL-route inference) and persist it before rendering;
        // otherwise the card falls back to a generic "HADRIUS ACADEMY" badge.
        try {
          const { module: resolvedModule } = await resolveScriptModule(name, script);
          if (resolvedModule && !canonicalModule(script.module)) script.module = resolvedModule;
        } catch (e) { console.warn(`[render] module resolution for "${name}" failed: ${String(e?.message || e)}`); }

        // Render used to only write the local mirror file — a script rendered straight from a
        // "Record this" session (skipping the Editor's explicit ☁ Save button) never reached the
        // shared library at all, so the Coverage tab kept showing it as "missing" forever even
        // though a real, working, rendered script existed. saveScript() does both, same as Save.
        let renderSaveWarning = null;
        if (mode === 'preview') {
          // A preview right after recording is a first draft for the editor's player only: keep it
          // local (no shared-library push, no Drive upload, no Pylon article — see the close handler).
          fs.mkdirSync(path.join(REPO_ROOT, 'scripts'), { recursive: true });
          fs.writeFileSync(scriptPath, JSON.stringify(script, null, 2));
        } else try {
          await saveScript(script);
        } catch (e) {
          renderSaveWarning = `couldn't push to the shared library (${String(e?.message || e).slice(0, 150)}) — rendering from the local copy only`;
          fs.mkdirSync(path.join(REPO_ROOT, 'scripts'), { recursive: true });
          fs.writeFileSync(scriptPath, JSON.stringify(script, null, 2));
        }

        const renderable = script.steps.filter((step) => step.capture !== false && step.media?.pre);
        if (!renderable.length) throw new Error('the recording has no captured slides');
        // A translated render works on its own copy (translated text, out/<name>__es, own render key and
        // caches), written outside scripts/ so it never shows up as a library script or gets wiped with
        // the English out/<name> by render.sh.
        let renderName = name, renderScriptPath = scriptPath, renderScript = script;
        if (translated) {
          renderName = localizedName(name, language);
          renderScript = { ...translated, name: renderName, module: script.module, voice: renderVoice, environment: script.environment, recording: script.recording };
          if (script.fx) renderScript.fx = true; else delete renderScript.fx;
          const langDir = path.join(REPO_ROOT, 'out', '_lang');
          fs.mkdirSync(langDir, { recursive: true });
          renderScriptPath = path.join(langDir, `${renderName}.script.json`);
          fs.writeFileSync(renderScriptPath, JSON.stringify(renderScript, null, 2));
        }
        const renderOutDir = path.join(REPO_ROOT, 'out', renderName);
        const publishOpts = { language, baseName: name };


        const prelude = [`Using ${renderable.length} slides captured during the live recording — no replay.`];
        if (translated) prelude.push(`Rendering the ${language === 'es' ? 'Spanish' : language} version into out/${renderName} (no Pylon article).`);
        if (renderSaveWarning) prelude.unshift(renderSaveWarning);
        const renderMode = mode || 'video';
        const renderKey = keyWithCaptures(renderScript);

        // Unchanged since the last render (typically the automatic editor preview)? The MP4 on disk
        // is already exactly what this render would produce — reuse it and go straight to publishing.
        const existingMp4 = path.join(renderOutDir, `${renderName}.mp4`);
        let priorKey = null;
        try { priorKey = JSON.parse(fs.readFileSync(path.join(renderOutDir, 'render-key.json'), 'utf8')).key; } catch (_) {}
        if (renderMode !== 'preview' && priorKey && priorKey === renderKey && fs.existsSync(existingMp4)) {
          const reuseMsg = `No changes since the last render — reusing that video instead of rendering again.`;
          Object.assign(render, {
            running: false, name: renderName, mode: renderMode, renderKey, language, phase: 'done',
            log: [...(renderSaveWarning ? [renderSaveWarning] : []), reuseMsg],
            outDir: renderOutDir, video: existingMp4,
            interactive: fs.existsSync(path.join(renderOutDir, 'interactive', 'index.html')) ? path.join(renderOutDir, 'interactive', 'index.html') : null,
            report: null, error: null, startedAt: Date.now(), finishedAt: Date.now(), pylon: null, drive: null, reused: true,
          });
          try {
            const r = JSON.parse(fs.readFileSync(path.join(renderOutDir, 'report.json'), 'utf8'));
            render.report = { slides: r.slides?.length ?? 0, healed: r.healed?.length ?? 0, failed: r.failed ?? [], loginRequired: false, mutationsAllowed: false, source: r.source || null };
          } catch (_) {}
          try { fs.writeFileSync(path.join(renderOutDir, 'render-key.json'), JSON.stringify({ key: renderKey, mode: renderMode })); } catch (_) {}
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, name: renderName, scriptPath, reused: true, language }));
          console.log(`[render] "${renderName}": unchanged since last render — reusing out/${renderName}/${renderName}.mp4`);
          publishFinishedRender(renderName, renderMode, publishOpts);
          return;
        }

        // Checked again right before the render is claimed: a Motion job may have started during the awaits above.
        if (motionStudio.busy()) throw new Error('a Motion render or draft build is running');
        Object.assign(render, {
          running: true,
          name: renderName,
          mode: renderMode,
          renderKey,
          language,
          reused: false,
          phase: 'assembling',
          log: prelude,
          outDir: renderOutDir,
          video: null,
          interactive: null,
          report: null,
          error: null,
          startedAt: Date.now(),
          finishedAt: null,
          pylon: renderMode !== 'video' && allowsPylon(language) ? { status: 'pending' } : null,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, name: renderName, scriptPath, language }));
        startRender(renderScriptPath, renderName, render.log, renderMode, renderKey, publishOpts);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    });
    return;
  }

  if (req.method === 'GET' && (u.pathname === '/render/status' || req.url === '/render/status')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, ...render, log: render.log.slice(-40) }));
  }

  if (req.method === 'POST' && (u.pathname === '/render/clear' || u.pathname === '/render/dismiss' || req.url === '/render/clear' || req.url === '/render/dismiss')) {
    // Never wipe the state of a render that is still going: its close handler reads render.outDir,
    // and resetting it mid-render used to crash the whole bridge (path.join(null)). The panel's
    // Clear button and the preview's auto-dismiss both call this, so it must be safe to call anytime.
    if (render.running) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, running: true, error: `A render of "${render.name}" is still running; it can be cleared once it finishes.` }));
    }
    Object.assign(render, {
      running: false,
      name: null,
      mode: 'both',
      phase: 'idle',
      log: [],
      outDir: null,
      video: null,
      interactive: null,
      report: null,
      error: null,
      startedAt: null,
      finishedAt: null,
      pylon: null,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (req.method === 'POST' && req.url === '/render/open') {
    // Reveal the finished output in Finder / file manager.
    const target = render.outDir && fs.existsSync(render.outDir) ? render.outDir : null;
    if (!target) { res.writeHead(404); return res.end(JSON.stringify({ ok: false, error: 'nothing to open' })); }
    const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
    spawn(opener, [target], { stdio: 'ignore', detached: true }).unref();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  res.writeHead(404); res.end();
});

// Render state — one at a time, polled by the side panel via /render/status.
const render = { running: false, name: null, mode: 'both', phase: 'idle', log: [], outDir: null, video: null, interactive: null, report: null, error: null, startedAt: null, finishedAt: null, pylon: null };

// Everything in a script that changes the rendered MP4: title, module, and each captured step's
// screenshot, narration, caption and highlight box, plus the voice and the Extra FX switch. Two renders
// with the same key produce the same video, so a final render right after an unchanged preview can
// reuse it instead of re-rendering. Extra FX joins the key only when on, so keys of plain renders made
// before the switch existed still match.
function renderKeyForScript(script) {
  const steps = (script.steps || []).filter((s) => s.capture !== false && s.media?.pre).map((s) => {
    const g = s.target?.hint?.bbox ? s.target.hint : (s.target || {});
    return [s.media.pre, (s.narration || '').trim(), (s.caption || '').trim(), g.bbox || null, g.viewport || null];
  });
  const payload = JSON.stringify([script.title || script.name, canonicalModule(script.module) || script.module || null,
    !!script.captionsFromNarration, script.recording?.id || null, steps, narrationVoiceValue(script.voice) || null,
    ...(script.fx ? ['fx:1'] : []),
    // A translated render's key also names its language (English keys are unchanged: no entry).
    ...(normalizeLanguage(script.language) !== 'en' ? [`lang:${normalizeLanguage(script.language)}`] : [])]);
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 24);
}

// After a video exists in out/<name>/: upload to Drive and draft the Pylon article as the mode asks.
// Shared by a fresh render's close handler and the "reuse the preview" fast path.
function publishFinishedRender(name, mode, { language = 'en', baseName = name } = {}) {
  // Translated (Spanish) renders: their own Drive file at most, and never anything in Pylon, whatever
  // mode was asked for — the Pylon article keeps the English video. Server-side guard (see also /render).
  if (!allowsPylon(language)) {
    render.pylon = null;
    if (render.video && googleDriveConfigured() && mode !== 'preview' && render.uploadToDrive !== false) {
      const driveOutDir = render.outDir;
      render.drive = { status: 'pending' };
      startTranslatedDriveUpload(baseName, language, render.video).then((drive) => {
        if (render.outDir === driveOutDir) render.drive = { status: 'done', ...drive };
        console.log(`Google Drive upload complete for "${name}" (${language}): ${drive.url}`);
      }).catch((e) => {
        if (render.outDir === driveOutDir) render.drive = { status: 'failed', error: String(e?.message || e) };
        console.warn(`Google Drive upload failed for "${name}" (${language}): ${String(e?.message || e)}`);
      });
    } else if (render.video) {
      render.drive = null;
    }
    console.log(`Render complete for "${name}" (${language} — ${mode === 'preview' ? 'local preview' : 'video only'}, no Pylon article)`);
    return;
  }
  if (render.video && googleDriveConfigured() && mode !== 'preview' && mode !== 'pylon' && render.uploadToDrive !== false) {
    const driveName = name, driveOutDir = render.outDir, driveVideoPath = render.video;
    render.drive = { status: 'pending' };
    startDriveUpload(driveName, driveVideoPath).then((drive) => {
      if (render.outDir === driveOutDir) render.drive = { status: 'done', ...drive };
      console.log(`Google Drive upload complete for "${driveName}": ${drive.url}`);
    }).catch((e) => {
      if (render.outDir === driveOutDir) render.drive = { status: 'failed', error: String(e?.message || e) };
      console.warn(`Google Drive upload failed for "${driveName}": ${String(e?.message || e)}`);
    });
  } else if (render.video) {
    render.drive = null;
  }
  if (mode === 'video' || mode === 'preview') {
    render.pylon = null;
    console.log(`Render complete for "${name}" (${mode === 'preview' ? 'editor preview, local only' : 'video only, skipping Pylon article'})`);
  } else {
    const pylonName = name, pylonOutDir = render.outDir;
    render.pylon = { status: 'pending' };
    publishRenderToPylon(pylonName, pylonOutDir).then((article) => {
      const pylonUrl = article.url || (article.id ? `https://app.usepylon.com/kb/${PYLON_KNOWLEDGE_BASE_ID}/articles/${article.id}` : null);
      if (render.outDir === pylonOutDir) render.pylon = { status: 'done', id: article.id, title: article.title, url: pylonUrl };
      console.log(`Pylon KB article created for "${pylonName}": ${article.id}`);
    }).catch((e) => {
      if (render.outDir === pylonOutDir) render.pylon = { status: 'failed', error: String(e?.message || e) };
      console.warn(`Pylon KB article failed for "${pylonName}": ${String(e?.message || e)}`);
    });
  }
}

function startRender(scriptPath, name, prelude = [], mode = 'both', renderKey = null, { language = 'en', baseName = name } = {}) {
  Object.assign(render, { running: true, name, mode, renderKey, language, phase: 'replaying', log: [...prelude], outDir: path.join(REPO_ROOT, 'out', name), video: null, interactive: null, report: null, error: null, startedAt: render.startedAt || Date.now(), finishedAt: null, pylon: null });
  const child = spawn('bash', [path.join(REPO_ROOT, 'render.sh'), scriptPath], { cwd: REPO_ROOT, env: { ...narrationEnv(render.voice), PATH: `${process.env.HOME}/.local/bin:${process.env.HOME}/.local/node/bin:${process.env.HOME}/.npm-global/bin:${process.env.PATH}:/opt/homebrew/bin:/usr/local/bin` } });
  const onLine = (chunk) => {
    for (const raw of String(chunk).split('\n')) {
      const line = raw.replace(/\x1b\[[0-9;]*m/g, '').trimEnd();
      if (!line) continue;
      render.log.push(line);
      if (render.log.length > 400) render.log.shift();
      if (/^video /.test(line) || /assemble|edge-tts|ffmpeg/i.test(line)) render.phase = 'assembling';
      if (/^slides \d+/.test(line)) render.phase = 'assembling';
    }
  };
  child.stdout.on('data', onLine);
  child.stderr.on('data', onLine);
  child.on('close', (code) => {
    render.running = false;
    render.finishedAt = Date.now();
    // Use this render's own output folder, not render.outDir, which other code may have reset.
    const outDir = path.join(REPO_ROOT, 'out', name);
    render.outDir = outDir;
    const video = path.join(outDir, `${name}.mp4`);
    const interactive = path.join(outDir, 'interactive', 'index.html');
    const reportPath = path.join(outDir, 'report.json');
    if (fs.existsSync(video)) render.video = video;
    if (fs.existsSync(interactive)) render.interactive = interactive;
    if (fs.existsSync(reportPath)) {
      try {
        const r = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
        render.report = { slides: r.slides?.length ?? 0, healed: r.healed?.length ?? 0, failed: r.failed ?? [], loginRequired: !!r.loginRequired, mutationsAllowed: !!r.mutationsAllowed, source: r.source || null };
        // Translated renders stay out of the shared library (its record is the English script's).
        if (LIBRARY_SECRET && language === 'en') {
          libraryFetch('POST', null, { name, report: r }).catch(() => {});
        }
      } catch (_) {}
    }
    if (code === 0 && (render.video || (mode === 'pylon' && render.report?.slides))) {
      render.phase = 'done';
      try { if (render.video) fs.writeFileSync(path.join(outDir, 'render-key.json'), JSON.stringify({ key: render.renderKey || null, mode })); } catch (_) {}
      publishFinishedRender(name, mode, { language, baseName });
    } else {
      render.phase = 'failed';
      // A recipe attaches to a real, already-open browser tab over CDP rather than the renderer's
      // own profile — there's no automatic sign-in window to wait for the way the replay path has.
      const loginMsg = !render.report?.loginRequired ? null : render.report.source === 'recipe'
        ? 'The Hadrius session in the recipe\'s browser tab (KBS_PORT) has expired. Sign back in there yourself, then click Render video again.'
        : 'The renderer\'s Hadrius session expired mid-render. Click Render video again — a sign-in window will open first.';
      // Class-aware summary (Phase 0 classification v0): a step whose start state was already
      // consumed by an earlier run reads very differently from a genuine UI change, so say which.
      const failedList = render.report?.failed || [];
      const byClass = (cls) => failedList.filter((f) => (f.class || 'ui-drift') === cls).length;
      const precondition = byClass('precondition'), timing = byClass('timing'), uiDrift = failedList.length - byClass('precondition') - byClass('timing');
      let failed = null;
      if (failedList.length) {
        const parts = [];
        if (precondition) parts.push(`${precondition} step(s) whose start state was already consumed by an earlier run — the video from the recording is still valid, this is not "Re-record"`);
        if (uiDrift) parts.push(`${uiDrift} step(s) could not be found on the page — the red step(s) show what happened and how to fix it`);
        if (timing) parts.push(`${timing} step(s) timed out waiting for the page to settle — try again`);
        failed = parts.join('; ') + '.';
      }
      render.error = loginMsg || failed || render.log.slice(-5).join('\n') || `render.sh exited with code ${code}`;
    }
  });
}

server.listen(PORT, '127.0.0.1', () => {
  console.log(`KB Studio AI bridge listening on http://127.0.0.1:${PORT}`);
  console.log('Uses your logged-in `claude` CLI session (run `claude auth status` to check).');
  console.log('Keep this running while using "Draft with AI" in the side panel. Ctrl+C to stop.');
  if (googleDriveConfigured()) setTimeout(backfillRecordingUploads, 5000);
  // Team-added voices: load the shared list now so a render that names one is accepted straight away.
  refreshCustomVoices({ force: true }).catch(() => {});
  startDriftJobPoller();
  setInterval(driftPrTriggerTick, 5 * 60 * 1000); // no-op unless DRIFT_PR_TRIGGER is set
  try { driftWeeklyRunner.recover(); } catch (e) { console.log(`[drift-weekly] recover failed: ${e?.message || e}`); }
  if (PR_WATCH_USER) {
    console.log(`[pr-watch] watching ${FRONTEND_REPO} for merged PRs as ${PR_WATCH_USER}, every ${PR_WATCH_INTERVAL_MS / 60000} min`);
    setTimeout(prWatchTick, 15000);
    setInterval(prWatchTick, PR_WATCH_INTERVAL_MS);
  }
});
