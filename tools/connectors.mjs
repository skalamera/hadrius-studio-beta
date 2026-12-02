// Hadrius Studio — the Studio page's Connectors modal (extension/studio-connectors.js): one status list for everything
// Studio depends on, and a way to connect each one that is not connected. Mounted by tools/ai-bridge.mjs (thin wiring
// only); every check, spawner, clock and network call is injected so tests never touch the real .env, Terminal, Google,
// Pylon or ElevenLabs.
//
// Routes (all under /connectors):
//   GET  /connectors[?fresh=1|<id>,<id>]   every connection's status (Bridge is the page's own /health check) + overall
//   POST /connectors/<claude|codebase|signin>/connect   opens macOS Terminal running one FIXED command (osascript)
//   POST /connectors/drive/start            a Google OAuth URL (loopback redirect, PKCE S256, single-use 10-minute state)
//   GET  /connectors/drive/callback         Google's redirect: checks state, exchanges the code, saves GOOGLE_REFRESH_TOKEN
//   POST /connectors/pylon       {token}    verifies the token with Pylon first, then saves PYLON_API_TOKEN
//   POST /connectors/elevenlabs  {key}      verifies the key with ElevenLabs first, then saves ELEVENLABS_API_KEY
// Secrets are never logged, echoed or returned: answers only say saved / connected / why not.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// ---------------------------------------------------------------- .env writing (security-critical)
/** The only keys this module may ever write. */
export const WRITABLE_KEYS = Object.freeze(['GOOGLE_REFRESH_TOKEN', 'PYLON_API_TOKEN', 'ELEVENLABS_API_KEY']);
const VALUE_RE = /^[A-Za-z0-9._~+/=:-]+$/;              // no whitespace, quotes, backslash, $, #, control characters
const VALUE_LEN = { GOOGLE_REFRESH_TOKEN: [20, 2048], PYLON_API_TOKEN: [16, 2048], ELEVENLABS_API_KEY: [16, 256] };
const LABEL = { GOOGLE_REFRESH_TOKEN: 'Google Drive token', PYLON_API_TOKEN: 'Pylon API token', ELEVENLABS_API_KEY: 'ElevenLabs API key' };

/** null when `value` may be written under `key`, else a plain sentence (never containing the value). */
export function envValueProblem(key, value) {
  if (!WRITABLE_KEYS.includes(key)) return 'That setting cannot be changed from Studio.';
  if (typeof value !== 'string') return `The ${LABEL[key]} is missing.`;
  const [min, max] = VALUE_LEN[key];
  if (value.length < min) return value.length ? `That ${LABEL[key]} is too short.` : `Paste the ${LABEL[key]} first.`;
  if (value.length > max) return `That ${LABEL[key]} is too long.`;
  if (!VALUE_RE.test(value)) return `That ${LABEL[key]} has characters a key never has (spaces, quotes or line breaks). Copy it again.`;
  return null;
}

const keyLineRe = (key) => new RegExp(`^(\\s*(?:export\\s+)?)${key}\\s*=.*?(\\r?)$`);
/** The .env text with `key` set to `value`: each line of that key is replaced in place (its `export ` prefix and line
 *  ending kept), or one line is appended. Every other byte of the text is unchanged. Throws on a bad key/value. */
export function updateEnvText(text, key, value) {
  const problem = envValueProblem(key, value);
  if (problem) throw Object.assign(new Error(problem), { code: 'bad_value' });
  const src = String(text ?? '');
  const re = keyLineRe(key);
  let found = false;
  const lines = src.split('\n').map((line) => {
    const m = line.match(re);
    if (!m) return line;
    found = true;
    return `${m[1]}${key}=${value}${m[2]}`;
  });
  if (found) return lines.join('\n');
  if (!src) return `${key}=${value}\n`;
  return src.endsWith('\n') ? `${src}${key}=${value}\n` : `${src}\n${key}=${value}`;
}

let writeChain = Promise.resolve();
/** Sets `key` in the .env at `envPath` atomically: temp file in the same folder (mode 0600, fsync), rename over the real
 *  file (a symlinked .env is written through to its target), folder fsync. The file stays mode 0600. Serialized. */
export function writeEnvKey(envPath, key, value, { fsImpl = fs } = {}) {
  const run = async () => {
    const problem = envValueProblem(key, value);
    if (problem) throw Object.assign(new Error(problem), { code: 'bad_value' });
    let target = envPath;
    try { target = fsImpl.realpathSync(envPath); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    let text = '';
    try { text = fsImpl.readFileSync(target, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const next = updateEnvText(text, key, value);
    const dir = path.dirname(target);
    const tmp = path.join(dir, `.${path.basename(target)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
    let fd = null;
    try {
      fd = fsImpl.openSync(tmp, 'wx', 0o600);
      fsImpl.writeSync(fd, next);
      fsImpl.fchmodSync(fd, 0o600);
      fsImpl.fsyncSync(fd);
      fsImpl.closeSync(fd); fd = null;
      fsImpl.renameSync(tmp, target);
    } catch (e) {
      if (fd !== null) { try { fsImpl.closeSync(fd); } catch (_) { /* closed */ } }
      try { fsImpl.unlinkSync(tmp); } catch (_) { /* never created or already renamed */ }
      throw new Error(`The .env file could not be written (${e.code || 'error'}). Nothing was changed.`);
    }
    try { fsImpl.chmodSync(target, 0o600); } catch (_) { /* best effort */ }
    try { const d = fsImpl.openSync(dir, 'r'); try { fsImpl.fsyncSync(d); } finally { fsImpl.closeSync(d); } } catch (_) { /* not supported */ }
    return { ok: true };
  };
  const p = writeChain.then(run, run);
  writeChain = p.catch(() => {});
  return p;
}

// ---------------------------------------------------------------- Terminal (fixed commands only)
/** A POSIX shell single-quoted string. */
export const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
/** An AppleScript string literal. */
export const appleScriptString = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
export const CODEBASE_ADD_COMMAND = 'claude mcp add --transport http hadrius-codebase https://mcp.hadriusapi.com/codebase --scope user';
/** The only commands Studio ever runs in Terminal. Nothing from a request reaches them. */
export function terminalCommand(id, { repoRoot, codebaseMissing = false } = {}) {
  if (id === 'claude') return 'claude auth login';
  if (id === 'codebase') return codebaseMissing ? `${CODEBASE_ADD_COMMAND} && claude mcp login hadrius-codebase` : 'claude mcp login hadrius-codebase';
  if (id === 'signin') return `cd ${shellQuote(repoRoot)} && node tools/login.mjs`;
  return null;
}
/** execFile argv for opening Terminal with `command`: osascript with -e arguments, no shell in between. */
export function terminalArgv(command) {
  return ['osascript', ['-e', 'tell application "Terminal" to activate', '-e', `tell application "Terminal" to do script ${appleScriptString(command)}`]];
}

// ---------------------------------------------------------------- Google OAuth (loopback + PKCE)
export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
const STATE_TTL_MS = 10 * 60 * 1000;
const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const pkceChallenge = (verifier) => b64url(crypto.createHash('sha256').update(verifier).digest());

/** Single-use OAuth states with an expiry, held in memory only. */
export function createOAuthStates({ now = () => Date.now(), random = (n) => crypto.randomBytes(n), ttlMs = STATE_TTL_MS, max = 20 } = {}) {
  const states = new Map();
  const prune = () => { const t = now(); for (const [k, v] of states) if (v.expiresAt <= t) states.delete(k); };
  return {
    create() {
      prune();
      while (states.size >= max) states.delete(states.keys().next().value);
      const state = b64url(random(32)), verifier = b64url(random(48));
      states.set(state, { verifier, expiresAt: now() + ttlMs });
      return { state, verifier, challenge: pkceChallenge(verifier) };
    },
    /** The verifier for `state`, consuming it; null when unknown, used or expired. */
    take(state) {
      if (typeof state !== 'string' || !state) return null;
      const v = states.get(state);
      states.delete(state);
      if (!v || v.expiresAt <= now()) return null;
      return v.verifier;
    },
    size: () => states.size,
  };
}

// ---------------------------------------------------------------- request guards
const EXT_ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}$/;
/** Only the extension's own pages may change anything: Origin must be chrome-extension://<id>. */
export const extensionOrigin = (req) => EXT_ORIGIN_RE.test(String(req.headers?.origin || ''));
/** Host must be this bridge on loopback (defeats DNS rebinding). */
export const loopbackHost = (req, port) => [`127.0.0.1:${port}`, `localhost:${port}`].includes(String(req.headers?.host || '').toLowerCase());

function readJson(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size <= limit) chunks.push(c); });     // an oversized body is drained, never kept
    req.on('end', () => { if (size > limit) return reject(Object.assign(new Error('too large'), { status: 413 })); try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('x'); resolve(v); } catch (_) { reject(Object.assign(new Error('bad json'), { status: 400 })); } });
    req.on('error', reject);
  });
}
const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export function resultPage(title, text, ok) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escHtml(title)}</title><style>body{font:15px/1.5 -apple-system,system-ui,sans-serif;background:#f4f7f5;color:#13251f;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}main{background:#fff;border:1px solid #dfe7e3;border-radius:14px;padding:26px 30px;max-width:460px}h1{font-size:18px;margin:0 0 8px;color:${ok ? '#166534' : '#ad3e3e'}}p{margin:0}</style></head><body><main><h1>${escHtml(title)}</h1><p>${escHtml(text)}</p></main></body></html>`;
}

// ---------------------------------------------------------------- the connections
export const CONNECTOR_IDS = ['claude', 'codebase', 'drive', 'pylon', 'elevenlabs', 'signin'];
const META = {
  claude: { name: 'Claude', purpose: 'Writes narration, plans and chat answers (the Claude CLI on this Mac).' },
  codebase: { name: 'Hadrius codebase MCP', purpose: 'Lets Claude check plans against the Hadrius source code.' },
  drive: { name: 'Google Drive', purpose: 'Stores recordings and finished videos in the Hadrius Academy folder.' },
  pylon: { name: 'Pylon', purpose: 'Publishes videos as Help Center articles.' },
  elevenlabs: { name: 'ElevenLabs', purpose: 'Voices the narration.' },
  signin: { name: 'Hadrius sign-in', purpose: "The recorder's own browser sign-in to Hadrius." },
};
export const DRIVE_SETUP_SENTENCE = 'Google Drive needs a one-time setup first: follow the "Google Drive" section in README.md to add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to .env. Then connect it here.';
const statusOf = (v) => (v === true ? 'connected' : v === false ? 'disconnected' : 'unknown');
export function overallOf(list) {
  const n = list.filter((c) => c.status === 'connected').length;
  return n === list.length ? 'all' : n === 0 ? 'none' : 'some';
}

/**
 * deps: {
 *   repoRoot, envPath, profileDir, port,
 *   env            the live environment to update after a save (process.env)
 *   getEnv(k)      a value as the bridge sees it (repoEnv)
 *   checks: { claude({maxAgeMs}) -> {loggedIn,detail}, codebase/drive/pylon({maxAgeMs}) -> {connected,detail} }
 *   codebaseMissingHint   the exact CODEBASE_MCP_MISSING_HINT text
 *   execFile(cmd, args, opts, cb)   Terminal launcher (osascript)
 *   fetchImpl, now, random, onSaved(key) (cache resets), writeEnv (tests), pylonKbId
 * }
 */
export function createConnectors(deps) {
  const now = deps.now || (() => Date.now());
  const fetchImpl = deps.fetchImpl || ((...a) => globalThis.fetch(...a));
  const env = deps.env || process.env;
  const getEnv = deps.getEnv || ((k) => String(env[k] || '').trim());
  const existsSync = deps.existsSync || fs.existsSync;
  const writeEnv = deps.writeEnv || ((k, v) => writeEnvKey(deps.envPath, k, v));
  const states = createOAuthStates({ now, random: deps.random });
  const redirectUri = `http://127.0.0.1:${deps.port}/connectors/drive/callback`;
  const lastLaunch = new Map();
  let elCache = { at: 0, key: null, value: null };

  // ---- ElevenLabs: key present and a fresh balance read works.
  async function checkElevenLabsKey(key) {
    try {
      const r = await fetchImpl('https://api.elevenlabs.io/v1/user/subscription', { headers: { 'xi-api-key': key }, signal: AbortSignal.timeout(8000) });
      if (r.status === 401 || r.status === 403) return { ok: false, status: false, reason: `ElevenLabs did not accept the key (HTTP ${r.status}).` };
      if (!r.ok) return { ok: false, status: null, reason: `ElevenLabs answered HTTP ${r.status}, so the key could not be checked.` };
      const d = await r.json().catch(() => null);
      const limit = Number(d?.character_limit), used = Number(d?.character_count);
      if (!Number.isFinite(limit) || !Number.isFinite(used)) return { ok: false, status: null, reason: 'ElevenLabs answered without a balance, so the key could not be checked.' };
      return { ok: true, status: true, credits: { remaining: Math.max(0, limit - used), limit } };
    } catch (e) { return { ok: false, status: null, reason: `ElevenLabs could not be reached (${e?.name === 'TimeoutError' ? 'timed out' : 'network error'}).` }; }
  }
  async function elevenLabs(fresh) {
    const key = getEnv('ELEVENLABS_API_KEY');
    if (!key) return { status: 'disconnected', detail: 'No ElevenLabs API key is saved on this Mac, so narration cannot be voiced with ElevenLabs.', checkedAt: now() };
    if (!fresh && elCache.key === key && now() - elCache.at < 60000) return elCache.value;
    const r = await checkElevenLabsKey(key);
    const value = r.ok
      ? { status: 'connected', detail: `${r.credits.remaining.toLocaleString('en-US')} of ${r.credits.limit.toLocaleString('en-US')} characters left this month.`, credits: r.credits, checkedAt: now() }
      : { status: statusOf(r.status), detail: r.reason, checkedAt: now() };
    elCache = { at: now(), key, value };
    return value;
  }

  async function list(fresh) {
    const want = (id) => fresh === true || (Array.isArray(fresh) && fresh.includes(id));
    const age = (id) => ({ maxAgeMs: want(id) ? 0 : 60000 });
    const safe = (p) => Promise.resolve().then(p).catch((e) => ({ failed: String(e?.message || e).slice(0, 160) }));
    const [claude, codebase, drive, pylon, el] = await Promise.all([
      safe(() => deps.checks.claude(age('claude'))), safe(() => deps.checks.codebase(age('codebase'))),
      safe(() => deps.checks.drive(age('drive'))), safe(() => deps.checks.pylon(age('pylon'))), safe(() => elevenLabs(want('elevenlabs'))),
    ]);
    const at = (s) => (s?.checkedAt ? s.checkedAt : now());
    const failed = (s) => (s?.failed ? `The check could not run: ${s.failed}` : null);
    const codebaseMissing = codebase?.connected === false && (codebase.detail === deps.codebaseMissingHint || /isn't registered/i.test(String(codebase.detail || '')));
    const hasClient = !!(getEnv('GOOGLE_CLIENT_ID') && getEnv('GOOGLE_CLIENT_SECRET'));
    const signedIn = existsSync(deps.profileDir);
    const rows = [
      { id: 'claude', status: statusOf(claude?.loggedIn), checkedAt: at(claude),
        detail: failed(claude) || (claude?.loggedIn === true ? 'The Claude CLI is signed in.' : claude?.detail || 'The Claude CLI sign-in could not be checked.'),
        connect: { kind: 'terminal', command: terminalCommand('claude') } },
      { id: 'codebase', status: statusOf(codebase?.connected), checkedAt: at(codebase),
        detail: failed(codebase) || (codebase?.connected === true ? 'The hadrius-codebase MCP is connected.' : codebase?.detail || 'The hadrius-codebase MCP could not be checked.'),
        connect: { kind: 'terminal', command: terminalCommand('codebase', { codebaseMissing }), missing: codebaseMissing } },
      { id: 'drive', status: hasClient ? statusOf(drive?.connected) : 'disconnected', checkedAt: at(drive),
        detail: !hasClient ? DRIVE_SETUP_SENTENCE : failed(drive) || (drive?.connected === true ? 'Studio can upload to Google Drive.'
          : !getEnv('GOOGLE_REFRESH_TOKEN') ? 'Google Drive is not signed in on this Mac yet.'
            : String(drive?.detail || 'Google Drive could not be checked.').replace(/redo the OAuth setup in README\.md\.?/, 'click Connect to sign in again.')),
        connect: hasClient ? { kind: 'oauth' } : { kind: 'none', reason: DRIVE_SETUP_SENTENCE } },
      { id: 'pylon', status: statusOf(pylon?.connected), checkedAt: at(pylon),
        detail: failed(pylon) || (pylon?.connected === true ? 'Studio can publish to the Pylon knowledge base.' : pylon?.detail === 'PYLON_API_TOKEN is not set in .env' ? 'No Pylon API token is saved on this Mac.' : pylon?.detail || 'Pylon could not be checked.'),
        connect: { kind: 'token', field: 'token', placeholder: 'Paste your Pylon API token' } },
      { id: 'elevenlabs', status: el?.status || 'unknown', checkedAt: at(el), detail: failed(el) || el?.detail, ...(el?.credits ? { credits: el.credits } : {}),
        connect: { kind: 'token', field: 'key', placeholder: 'Paste your ElevenLabs API key' } },
      { id: 'signin', status: signedIn ? 'connected' : 'disconnected', checkedAt: now(),
        detail: signedIn ? "A saved Hadrius sign-in exists for the recorder. This only shows that one was saved, not that it is still valid: if a recording lands on the sign-in page, sign in again."
          : 'The recorder has no saved Hadrius sign-in on this Mac.',
        connect: { kind: 'terminal', command: terminalCommand('signin', { repoRoot: deps.repoRoot }) } },
    ].map((r) => ({ ...r, ...META[r.id], checkedAt: new Date(r.checkedAt).toISOString() }));
    const connected = rows.filter((r) => r.status === 'connected').length;
    return { ok: true, checkedAt: new Date(now()).toISOString(), overall: overallOf(rows), connected, total: rows.length, connectors: rows };
  }

  // ---- saving a verified secret: .env first, then the live environment, then the caches
  async function save(key, value) {
    await writeEnv(key, value);
    env[key] = value;
    if (key === 'ELEVENLABS_API_KEY') elCache = { at: 0, key: null, value: null };
    try { deps.onSaved?.(key); } catch (_) { /* cache reset only */ }
  }

  function launchTerminal(id) {
    let codebaseMissing = false;
    return (async () => {
      if (id === 'codebase') {
        const s = await Promise.resolve(deps.checks.codebase({ maxAgeMs: 60000 })).catch(() => null);
        codebaseMissing = s?.connected === false && (s.detail === deps.codebaseMissingHint || /isn't registered/i.test(String(s.detail || '')));
      }
      const command = terminalCommand(id, { repoRoot: deps.repoRoot, codebaseMissing });
      const [cmd, args] = terminalArgv(command);
      await new Promise((resolve, reject) => {
        deps.execFile(cmd, args, { timeout: 15000 }, (err) => (err ? reject(err) : resolve()));
      });
      return command;
    })();
  }

  const send = (res, code, body, req) => {
    const origin = String(req?.headers?.origin || '');
    if (EXT_ORIGIN_RE.test(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
    else res.removeHeader?.('Access-Control-Allow-Origin');
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const html = (res, code, title, text, ok) => {
    res.removeHeader?.('Access-Control-Allow-Origin');
    res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'", 'Referrer-Policy': 'no-referrer' });
    res.end(resultPage(title, text, ok));
  };
  /** Mutations and the OAuth start: the extension's own pages, on this loopback bridge, only. */
  const guard = (req, res) => {
    if (!loopbackHost(req, deps.port)) { send(res, 403, { ok: false, error: 'Studio only accepts this from this Mac.' }, req); return false; }
    if (!extensionOrigin(req)) { send(res, 403, { ok: false, error: 'Only the Hadrius Studio extension can do this.' }, req); return false; }
    return true;
  };
  const jsonBody = async (req, res) => {
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) { send(res, 415, { ok: false, error: 'Send JSON.' }, req); return null; }
    try { return await readJson(req); } catch (e) { send(res, e.status || 400, { ok: false, error: e.status === 413 ? 'That is too long to be a key.' : 'Send JSON.' }, req); return null; }
  };

  async function verifyPylon(token) {
    const kbId = deps.pylonKbId || getEnv('PYLON_KB_ID') || '01dbe3ef-3f4e-46d5-ba0f-0cde759181ec';
    try {
      const r = await fetchImpl(`https://api.usepylon.com/knowledge-bases/${kbId}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) });
      if (r.ok) return null;
      if (r.status === 401 || r.status === 403) return `Pylon did not accept this token (HTTP ${r.status}). Nothing was saved.`;
      return `Pylon answered HTTP ${r.status}, so the token could not be checked. Nothing was saved; try again.`;
    } catch (e) { return `Pylon could not be reached (${e?.name === 'TimeoutError' ? 'timed out' : 'network error'}). Nothing was saved; try again.`; }
  }

  async function handle(req, res, u) {
    const p = u.pathname;
    try {
      if (req.method === 'GET' && p === '/connectors') {
        const f = String(u.searchParams.get('fresh') || '');
        const fresh = f === '1' ? true : f ? f.split(',').filter((x) => CONNECTOR_IDS.includes(x)) : false;
        return send(res, 200, await list(fresh), req);
      }
      const term = p.match(/^\/connectors\/(claude|codebase|signin)\/connect$/);
      if (term) {
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'Use POST.' }, req);
        if (!guard(req, res)) return undefined;
        const id = term[1];
        if (now() - (lastLaunch.get(id) || 0) < 5000) return send(res, 429, { ok: false, error: 'Terminal was opened a moment ago. Finish there, or try again in a few seconds.' }, req);
        lastLaunch.set(id, now());
        try { await launchTerminal(id); } catch (_) { return send(res, 502, { ok: false, error: 'Terminal could not be opened. Open Terminal yourself and run the command shown.' }, req); }
        return send(res, 200, { ok: true, started: true, message: 'Finish signing in in the Terminal window.' }, req);
      }
      if (p === '/connectors/drive/start') {
        // POST, not GET: Chrome sends no Origin on an extension page's GET, so only a POST can prove it came from Studio.
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'Use POST.' }, req);
        if (!guard(req, res)) return undefined;
        const clientId = getEnv('GOOGLE_CLIENT_ID');
        if (!clientId || !getEnv('GOOGLE_CLIENT_SECRET')) return send(res, 409, { ok: false, error: DRIVE_SETUP_SENTENCE }, req);
        const { state, challenge } = states.create();
        const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: DRIVE_SCOPE,
          access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state, code_challenge: challenge, code_challenge_method: 'S256' });
        return send(res, 200, { ok: true, url: `${GOOGLE_AUTH_URL}?${q}` }, req);
      }
      if (p === '/connectors/drive/callback') {
        if (req.method !== 'GET') return html(res, 405, 'Google Drive was not connected', 'Unexpected request.', false);
        if (!loopbackHost(req, deps.port)) return html(res, 403, 'Google Drive was not connected', 'Studio only accepts this from this Mac.', false);
        const verifier = states.take(u.searchParams.get('state'));
        if (!verifier) return html(res, 400, 'Google Drive was not connected', 'This sign-in link has expired or was already used. Go back to Studio and click Connect again.', false);
        if (u.searchParams.get('error')) return html(res, 400, 'Google Drive was not connected', `Google said: ${String(u.searchParams.get('error')).slice(0, 80)}. Go back to Studio and click Connect again.`, false);
        const code = u.searchParams.get('code');
        if (!code || code.length > 2048) return html(res, 400, 'Google Drive was not connected', 'Google did not send a sign-in code. Go back to Studio and click Connect again.', false);
        let data = null, status = 0;
        try {
          const r = await fetchImpl(GOOGLE_TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(15000),
            body: new URLSearchParams({ code, client_id: getEnv('GOOGLE_CLIENT_ID'), client_secret: getEnv('GOOGLE_CLIENT_SECRET'), redirect_uri: redirectUri, grant_type: 'authorization_code', code_verifier: verifier }) });
          status = r.status; data = await r.json().catch(() => null);
        } catch (_) { return html(res, 502, 'Google Drive was not connected', 'Google could not be reached. Go back to Studio and click Connect again.', false); }
        if (status < 200 || status >= 300) return html(res, 400, 'Google Drive was not connected', `Google refused the sign-in (${String(data?.error || `HTTP ${status}`).slice(0, 60)}). Go back to Studio and click Connect again.`, false);
        const token = typeof data?.refresh_token === 'string' ? data.refresh_token : '';
        if (!token) return html(res, 400, 'Google Drive was not connected', 'Google did not give Studio a lasting sign-in. Go back to Studio and click Connect again.', false);
        if (envValueProblem('GOOGLE_REFRESH_TOKEN', token)) return html(res, 400, 'Google Drive was not connected', 'Google sent a token Studio could not store. Nothing was saved.', false);
        try { await save('GOOGLE_REFRESH_TOKEN', token); } catch (_) { return html(res, 500, 'Google Drive was not connected', 'The .env file could not be written. Nothing was changed.', false); }
        return html(res, 200, 'Google Drive is connected', 'Google Drive is connected. You can close this tab.', true);
      }
      const tok = p.match(/^\/connectors\/(pylon|elevenlabs)$/);
      if (tok) {
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'Use POST.' }, req);
        if (!guard(req, res)) return undefined;
        const body = await jsonBody(req, res);
        if (!body) return undefined;
        const isPylon = tok[1] === 'pylon';
        const key = isPylon ? 'PYLON_API_TOKEN' : 'ELEVENLABS_API_KEY';
        const value = typeof body[isPylon ? 'token' : 'key'] === 'string' ? body[isPylon ? 'token' : 'key'].trim() : body[isPylon ? 'token' : 'key'];
        const problem = envValueProblem(key, value);
        if (problem) return send(res, 400, { ok: false, error: `${problem} Nothing was saved.` }, req);
        let credits = null;
        if (isPylon) {
          const why = await verifyPylon(value);
          if (why) return send(res, 400, { ok: false, error: why }, req);
        } else {
          const r = await checkElevenLabsKey(value);
          if (!r.ok) return send(res, 400, { ok: false, error: `${r.reason} Nothing was saved.` }, req);
          credits = r.credits;
        }
        try { await save(key, value); } catch (e) { return send(res, 500, { ok: false, error: 'The .env file could not be written. Nothing was changed.' }, req); }
        return send(res, 200, { ok: true, saved: true, connected: true, message: isPylon ? 'Saved. Pylon is connected.' : 'Saved. ElevenLabs is connected.', ...(credits ? { credits } : {}) }, req);
      }
      return send(res, 404, { ok: false, error: 'not found' }, req);
    } catch (e) {
      return send(res, 500, { ok: false, error: 'The connection check failed.' }, req);
    }
  }

  return { handle, list, states, redirectUri };
}
