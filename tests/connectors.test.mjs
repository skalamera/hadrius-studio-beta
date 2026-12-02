// tools/connectors.mjs (the Studio page's Connectors modal backend) and its wiring in tools/ai-bridge.mjs.
// Everything is injected: a TEMP .env (never the repo's), fake checks, fake fetch (no Google/Pylon/ElevenLabs/Anthropic),
// a recording execFile (Terminal is never opened). The bridge itself is never imported (it binds :8787).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  WRITABLE_KEYS, envValueProblem, updateEnvText, writeEnvKey, shellQuote, appleScriptString, terminalCommand, terminalArgv,
  createOAuthStates, pkceChallenge, extensionOrigin, loopbackHost, createConnectors, overallOf, CODEBASE_ADD_COMMAND, DRIVE_SETUP_SENTENCE,
} from '../tools/connectors.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const GOOD_PYLON = 'pylon_api_GOODTOKEN_1234567890abcdef';
const GOOD_EL = 'sk_0123456789abcdef0123456789abcdef0123456789abcdef';
const scratch = () => fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'connectors-test-'));
const CODEBASE_MISSING = "The hadrius-codebase MCP isn't registered with the Claude CLI. In a terminal run:  claude mcp add ...";

// ---------------------------------------------------------------- .env writer
test('updateEnvText replaces the key in place and keeps every other byte', () => {
  const src = '# Studio\r\nSTUDIO_USER=steph\n\n  # PYLON_API_TOKEN=commented\nexport PYLON_API_TOKEN="old"\r\nOTHER=1 # note\nPYLON_API_TOKENX=keep';
  const out = updateEnvText(src, 'PYLON_API_TOKEN', GOOD_PYLON);
  assert.equal(out, src.replace('export PYLON_API_TOKEN="old"\r', `export PYLON_API_TOKEN=${GOOD_PYLON}\r`));
  // Appending: no trailing newline -> one newline added before the key; trailing newline kept.
  assert.equal(updateEnvText('A=1', 'ELEVENLABS_API_KEY', GOOD_EL), `A=1\nELEVENLABS_API_KEY=${GOOD_EL}`);
  assert.equal(updateEnvText('A=1\n', 'ELEVENLABS_API_KEY', GOOD_EL), `A=1\nELEVENLABS_API_KEY=${GOOD_EL}\n`);
  assert.equal(updateEnvText('', 'ELEVENLABS_API_KEY', GOOD_EL), `ELEVENLABS_API_KEY=${GOOD_EL}\n`);
  // Duplicate lines of the same key all get the new value (the bridge reads the last, repoEnv the first).
  assert.equal(updateEnvText('PYLON_API_TOKEN=a\nX=1\nPYLON_API_TOKEN = b\n', 'PYLON_API_TOKEN', GOOD_PYLON), `PYLON_API_TOKEN=${GOOD_PYLON}\nX=1\nPYLON_API_TOKEN=${GOOD_PYLON}\n`);
});

test('only three keys, and only clean values, may be written', () => {
  assert.deepEqual([...WRITABLE_KEYS], ['GOOGLE_REFRESH_TOKEN', 'PYLON_API_TOKEN', 'ELEVENLABS_API_KEY']);
  for (const k of ['STUDIO_SHARED_SECRET', 'GOOGLE_CLIENT_SECRET', 'KBS_STUDIO_V2', 'PATH', 'pylon_api_token', 'PYLON_API_TOKEN ']) {
    assert.ok(envValueProblem(k, GOOD_PYLON), k);
    assert.throws(() => updateEnvText('', k, GOOD_PYLON));
  }
  const bad = ['', 'short', `${GOOD_PYLON}\nKBS_STUDIO_V2=1`, `${GOOD_PYLON}\r`, `"${GOOD_PYLON}"`, `${GOOD_PYLON}'`, `a b ${GOOD_PYLON}`, `${GOOD_PYLON}$HOME`,
    `${GOOD_PYLON}#x`, `${GOOD_PYLON}\\`, `${GOOD_PYLON}\u0000`, `${GOOD_PYLON}\t`, `${GOOD_PYLON}é`, 'x'.repeat(5000), null, 42, { a: 1 }];
  for (const v of bad) assert.ok(envValueProblem('PYLON_API_TOKEN', v), JSON.stringify(v));
  assert.ok(envValueProblem('ELEVENLABS_API_KEY', 'x'.repeat(300)));
  assert.equal(envValueProblem('PYLON_API_TOKEN', GOOD_PYLON), null);
  assert.equal(envValueProblem('GOOGLE_REFRESH_TOKEN', '1//0gAbC-dEf_GhIjKlMnOpQrStUvWxYz0123456789'), null);
  // The problem sentence never contains the value.
  const secret = 'pylon_SECRETVALUE_with space';
  assert.ok(!envValueProblem('PYLON_API_TOKEN', secret).includes('SECRETVALUE'));
});

test('writeEnvKey: atomic, mode 0600, other lines byte-for-byte, symlink written through, no temp files left', async () => {
  const dir = scratch();
  try {
    const envPath = path.join(dir, '.env');
    const before = '# keep me\nSTUDIO_SHARED_SECRET=s3cr3t\n\nPYLON_API_TOKEN=old\nGOOGLE_CLIENT_ID=abc.apps\n# tail';
    fs.writeFileSync(envPath, before, { mode: 0o644 });
    await writeEnvKey(envPath, 'PYLON_API_TOKEN', GOOD_PYLON);
    assert.equal(fs.readFileSync(envPath, 'utf8'), before.replace('PYLON_API_TOKEN=old', `PYLON_API_TOKEN=${GOOD_PYLON}`));
    assert.equal(fs.statSync(envPath).mode & 0o777, 0o600);
    await writeEnvKey(envPath, 'ELEVENLABS_API_KEY', GOOD_EL);
    assert.equal(fs.readFileSync(envPath, 'utf8'), `${before.replace('PYLON_API_TOKEN=old', `PYLON_API_TOKEN=${GOOD_PYLON}`)}\nELEVENLABS_API_KEY=${GOOD_EL}`);
    assert.equal(fs.statSync(envPath).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['.env']);
    // Refused writes change nothing.
    const now = fs.readFileSync(envPath);
    await assert.rejects(writeEnvKey(envPath, 'STUDIO_SHARED_SECRET', GOOD_PYLON));
    await assert.rejects(writeEnvKey(envPath, 'PYLON_API_TOKEN', `${GOOD_PYLON}\nKBS_STUDIO_V2=1`));
    assert.deepEqual(fs.readFileSync(envPath), now);
    // Concurrent writes are serialized: both land.
    await Promise.all([writeEnvKey(envPath, 'PYLON_API_TOKEN', `${GOOD_PYLON}A`), writeEnvKey(envPath, 'GOOGLE_REFRESH_TOKEN', '1//refresh-token-value-0123456789')]);
    const txt = fs.readFileSync(envPath, 'utf8');
    assert.ok(txt.includes(`PYLON_API_TOKEN=${GOOD_PYLON}A`) && txt.includes('GOOGLE_REFRESH_TOKEN=1//refresh-token-value-0123456789') && txt.startsWith('# keep me\nSTUDIO_SHARED_SECRET=s3cr3t\n\n'));
    // A symlinked .env stays a symlink; its target is updated.
    const real = path.join(dir, 'real.env'); fs.writeFileSync(real, 'A=1\n', { mode: 0o600 });
    const link = path.join(dir, 'link', '.env'); fs.mkdirSync(path.dirname(link)); fs.symlinkSync(real, link);
    await writeEnvKey(link, 'PYLON_API_TOKEN', GOOD_PYLON);
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    assert.equal(fs.readFileSync(real, 'utf8'), `A=1\nPYLON_API_TOKEN=${GOOD_PYLON}\n`);
    // A missing .env is created 0600.
    const fresh = path.join(dir, 'new', '.env'); fs.mkdirSync(path.dirname(fresh));
    await writeEnvKey(fresh, 'ELEVENLABS_API_KEY', GOOD_EL);
    assert.equal(fs.statSync(fresh).mode & 0o777, 0o600);
    // A failed rename leaves the original untouched and removes the temp file.
    const orig = fs.readFileSync(envPath);
    const failing = { ...fs, renameSync: () => { throw Object.assign(new Error('boom'), { code: 'EXDEV' }); } };
    await assert.rejects(writeEnvKey(envPath, 'PYLON_API_TOKEN', `${GOOD_PYLON}B`, { fsImpl: failing }), /Nothing was changed/);
    assert.deepEqual(fs.readFileSync(envPath), orig);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('tmp')), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- Terminal
test('Terminal launcher: fixed commands, osascript argv, quoting cannot be broken out of', () => {
  assert.equal(terminalCommand('claude'), 'claude auth login');
  assert.equal(terminalCommand('codebase'), 'claude mcp login hadrius-codebase');
  assert.equal(terminalCommand('codebase', { codebaseMissing: true }), 'claude mcp add --transport http hadrius-codebase https://mcp.hadriusapi.com/codebase --scope user && claude mcp login hadrius-codebase');
  assert.equal(CODEBASE_ADD_COMMAND, 'claude mcp add --transport http hadrius-codebase https://mcp.hadriusapi.com/codebase --scope user');
  assert.equal(terminalCommand('signin', { repoRoot: '/Users/me/Documents/hadrius-studio' }), "cd '/Users/me/Documents/hadrius-studio' && node tools/login.mjs");
  assert.equal(terminalCommand('rm -rf /'), null);
  assert.deepEqual(terminalArgv('claude auth login'), ['osascript', ['-e', 'tell application "Terminal" to activate', '-e', 'tell application "Terminal" to do script "claude auth login"']]);
  // A hostile repo path stays one shell word and one AppleScript string.
  const evil = `/tmp/it's "x" \\ $(touch /tmp/pwned) \`id\``;
  const cmd = terminalCommand('signin', { repoRoot: evil });
  assert.equal(cmd, `cd ${shellQuote(evil)} && node tools/login.mjs`);
  assert.equal(shellQuote("a'b"), `'a'\\''b'`);
  const [, args] = terminalArgv(cmd);
  assert.equal(args.length, 4);
  assert.equal(args[3], `tell application "Terminal" to do script ${appleScriptString(cmd)}`);
  // Undo the AppleScript escaping: the string literal decodes back to exactly the command.
  const lit = args[3].slice(args[3].indexOf('do script ') + 10);
  assert.ok(lit.startsWith('"') && lit.endsWith('"'));
  assert.equal(lit.slice(1, -1).replace(/\\(.)/g, '$1'), cmd);
  assert.ok(!/(^|[^\\])"/.test(lit.slice(1, -1)), 'no unescaped quote inside the literal');
});

// ---------------------------------------------------------------- OAuth states
test('OAuth state: single use, 10-minute expiry, PKCE S256', () => {
  let t = 1_000_000;
  const s = createOAuthStates({ now: () => t });
  const a = s.create();
  assert.match(a.state, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(a.challenge, crypto.createHash('sha256').update(a.verifier).digest('base64url'));
  assert.equal(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');  // RFC 7636 appendix B
  assert.equal(s.take(a.state), a.verifier);
  assert.equal(s.take(a.state), null, 'used once');
  const b = s.create();
  t += 10 * 60 * 1000 - 1; assert.equal(s.take(b.state), b.verifier);
  const c = s.create();
  t += 10 * 60 * 1000; assert.equal(s.take(c.state), null, 'expired');
  assert.equal(s.take(''), null); assert.equal(s.take(undefined), null); assert.equal(s.take('nope'), null);
  for (let i = 0; i < 50; i++) s.create();
  assert.ok(s.size() <= 20, 'bounded');
});

test('origin and host guards', () => {
  assert.equal(extensionOrigin({ headers: { origin: EXT } }), true);
  for (const o of [undefined, '', 'null', 'https://evil.example', 'chrome-extension://short', `${EXT}.evil.com`, 'moz-extension://abcdefghijklmnopabcdefghijklmnop']) assert.equal(extensionOrigin({ headers: { origin: o } }), false, String(o));
  assert.equal(loopbackHost({ headers: { host: '127.0.0.1:8787' } }, 8787), true);
  assert.equal(loopbackHost({ headers: { host: 'localhost:8787' } }, 8787), true);
  assert.equal(loopbackHost({ headers: { host: 'evil.example:8787' } }, 8787), false);
  assert.equal(overallOf([{ status: 'connected' }, { status: 'connected' }]), 'all');
  assert.equal(overallOf([{ status: 'connected' }, { status: 'unknown' }]), 'some');
  assert.equal(overallOf([{ status: 'disconnected' }, { status: 'unknown' }]), 'none');
});

// ---------------------------------------------------------------- the routes, over real HTTP with fakes
function harness({ env: env0 = {}, envText = '', profile = true } = {}) {
  const dir = scratch();
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath, envText, { mode: 0o600 });
  const profileDir = path.join(dir, 'profile');
  if (profile) fs.mkdirSync(profileDir);
  const env = { ...env0 };
  const s = { claude: { loggedIn: true, checkedAt: 1 }, codebase: { connected: true }, drive: { connected: true }, pylon: { connected: true },
    calls: [], spawned: [], fetched: [], saved: [], ages: [] };
  const fakeFetch = async (url, init = {}) => {
    const u = String(url);
    s.fetched.push({ url: u, init });
    const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
    if (u.startsWith('https://api.usepylon.com/knowledge-bases/')) return init.headers.Authorization === `Bearer ${GOOD_PYLON}` ? json(200, { data: {} }) : json(401, { error: 'unauthorized' });
    if (u === 'https://api.elevenlabs.io/v1/user/subscription') {
      if (init.headers['xi-api-key'] === 'sk_NETWORKDOWN_0123456789') throw new TypeError('fetch failed');
      return init.headers['xi-api-key'] === GOOD_EL ? json(200, { character_limit: 100000, character_count: 12345 }) : json(401, { detail: 'invalid_api_key' });
    }
    if (u === 'https://oauth2.googleapis.com/token') {
      const b = new URLSearchParams(String(init.body));
      s.tokenBody = Object.fromEntries(b);
      if (b.get('code') === 'GOODCODE') return json(200, { access_token: 'ya29.x', refresh_token: '1//NEW-refresh-token-0123456789', expires_in: 3599 });
      if (b.get('code') === 'NOREFRESH') return json(200, { access_token: 'ya29.x', expires_in: 3599 });
      return json(400, { error: 'invalid_grant' });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  const c = createConnectors({
    repoRoot: "/Users/me/hadrius studio's", envPath, profileDir, port: 8787, env,
    getEnv: (k) => String(env[k] || '').trim(),
    checks: {
      claude: async (o) => { s.ages.push(['claude', o.maxAgeMs]); return s.claude; },
      codebase: async (o) => { s.ages.push(['codebase', o.maxAgeMs]); return s.codebase; },
      drive: async (o) => { s.ages.push(['drive', o.maxAgeMs]); return s.drive; },
      pylon: async (o) => { s.ages.push(['pylon', o.maxAgeMs]); return s.pylon; },
    },
    codebaseMissingHint: CODEBASE_MISSING,
    execFile: (cmd, args, opts, cb) => { s.spawned.push([cmd, args]); setImmediate(() => cb(s.spawnError || null)); },
    fetchImpl: fakeFetch, onSaved: (k) => s.saved.push(k),
  });
  const server = http.createServer((req, res) => { const u = new URL(req.url, 'http://x'); res.setHeader('Access-Control-Allow-Origin', '*'); c.handle(req, res, u); });
  const ready = new Promise((r) => server.listen(0, '127.0.0.1', r));
  const call = async (method, p, { body, origin = EXT, host = '127.0.0.1:8787', type = 'application/json', raw } = {}) => {
    await ready;
    return new Promise((resolve, reject) => {
      const headers = { host };
      if (origin) headers.origin = origin;
      const data = raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : null;
      if (data !== null) { headers['content-type'] = type; headers['content-length'] = Buffer.byteLength(data); }
      const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers }, (res) => {
        let txt = ''; res.on('data', (d) => (txt += d)); res.on('end', () => { let json = null; try { json = JSON.parse(txt); } catch (_) { /* html */ } resolve({ status: res.statusCode, headers: res.headers, text: txt, json }); });
      });
      r.on('error', reject);
      if (data !== null) r.write(data);
      r.end();
    });
  };
  const close = () => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { c, s, env, envPath, profileDir, call, close, dir };
}
const SECRETS = [GOOD_PYLON, GOOD_EL, '1//NEW-refresh-token-0123456789', 'gsecret-value-123', 'pylon_api_BAD_0123456789abcdef'];
const noSecret = (txt) => { for (const v of SECRETS) assert.ok(!String(txt).includes(v), `secret leaked: ${v.slice(0, 8)}…`); };

test('GET /connectors: every connection, overall all/some/none, fresh bypasses the caches, no secrets', async (t) => {
  const H = harness({ env: { GOOGLE_CLIENT_ID: 'cid.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'gsecret-value-123', GOOGLE_REFRESH_TOKEN: '1//old-token-0123456789', PYLON_API_TOKEN: GOOD_PYLON, ELEVENLABS_API_KEY: GOOD_EL } });
  t.after(H.close);
  let r = await H.call('GET', '/connectors');
  assert.equal(r.status, 200);
  assert.equal(r.headers['access-control-allow-origin'], EXT);
  assert.deepEqual(r.json.connectors.map((x) => x.id), ['claude', 'codebase', 'drive', 'pylon', 'elevenlabs', 'signin']);
  assert.equal(r.json.overall, 'all'); assert.equal(r.json.connected, 6); assert.equal(r.json.total, 6);
  const el = r.json.connectors.find((x) => x.id === 'elevenlabs');
  assert.equal(el.detail, '87,655 of 100,000 characters left this month.');
  assert.match(r.json.connectors.find((x) => x.id === 'signin').detail, /only shows that one was saved, not that it is still valid/);
  for (const x of r.json.connectors) assert.ok(x.name && x.purpose && x.detail && x.checkedAt && x.connect, x.id);
  noSecret(r.text);
  assert.ok(H.s.ages.every(([, a]) => a === 60000));
  // EL is cached for 60 s; fresh=1 re-reads everything.
  const elCalls = () => H.s.fetched.filter((f) => f.url.includes('elevenlabs')).length;
  await H.call('GET', '/connectors'); assert.equal(elCalls(), 1);
  H.s.ages.length = 0;
  await H.call('GET', '/connectors?fresh=1'); assert.equal(elCalls(), 2);
  assert.deepEqual(H.s.ages.map(([, a]) => a), [0, 0, 0, 0]);
  // fresh=<id> refreshes only that one.
  H.s.ages.length = 0;
  await H.call('GET', '/connectors?fresh=claude');
  assert.deepEqual(H.s.ages, [['claude', 0], ['codebase', 60000], ['drive', 60000], ['pylon', 60000]]);
  // some
  H.s.pylon = { connected: false, detail: 'Pylon API returned HTTP 401' }; H.s.claude = { loggedIn: false, detail: "Claude isn't connected" };
  r = await H.call('GET', '/connectors?fresh=1');
  assert.equal(r.json.overall, 'some'); assert.equal(r.json.connected, 4);
  assert.equal(r.json.connectors[0].status, 'disconnected');
  // none
  H.s.codebase = { connected: false, detail: CODEBASE_MISSING }; H.s.drive = { connected: false, detail: 'x' };
  delete H.env.ELEVENLABS_API_KEY; fs.rmSync(H.profileDir, { recursive: true });
  r = await H.call('GET', '/connectors?fresh=1');
  assert.equal(r.json.overall, 'none'); assert.equal(r.json.connected, 0);
  const cb = r.json.connectors.find((x) => x.id === 'codebase');
  assert.equal(cb.connect.command, `${CODEBASE_ADD_COMMAND} && claude mcp login hadrius-codebase`);
  // unknown (check returned null) and a throwing check do not break the list
  H.s.claude = { loggedIn: null }; H.s.pylon = Promise.reject(new Error('kaput'));
  H.s.pylon.catch(() => {});
  r = await H.call('GET', '/connectors?fresh=1');
  assert.equal(r.json.connectors[0].status, 'unknown');
  assert.equal(r.json.connectors.find((x) => x.id === 'pylon').status, 'unknown');
});

test('Drive without client id/secret: no Connect, the README sentence; start refuses', async (t) => {
  const H = harness({ env: {} }); t.after(H.close);
  const r = await H.call('GET', '/connectors');
  const d = r.json.connectors.find((x) => x.id === 'drive');
  assert.equal(d.status, 'disconnected'); assert.equal(d.connect.kind, 'none'); assert.equal(d.detail, DRIVE_SETUP_SENTENCE);
  const s = await H.call('POST', '/connectors/drive/start', { body: {} });
  assert.equal(s.status, 409); assert.equal(s.json.error, DRIVE_SETUP_SENTENCE);
});

test('mutations need the extension origin, loopback host and JSON', async (t) => {
  const H = harness({ env: {} }); t.after(H.close);
  for (const origin of [null, 'https://evil.example', 'null']) {
    for (const [m, p, body] of [['POST', '/connectors/claude/connect', {}], ['POST', '/connectors/pylon', { token: GOOD_PYLON }], ['POST', '/connectors/elevenlabs', { key: GOOD_EL }], ['POST', '/connectors/drive/start', {}]]) {
      const r = await H.call(m, p, { body, origin });
      assert.equal(r.status, 403, `${m} ${p} ${origin}`);
      assert.equal(r.headers['access-control-allow-origin'], undefined);
    }
  }
  assert.equal((await H.call('POST', '/connectors/pylon', { body: { token: GOOD_PYLON }, host: 'evil.example:8787' })).status, 403);
  assert.equal((await H.call('POST', '/connectors/pylon', { raw: `token=${GOOD_PYLON}`, type: 'application/x-www-form-urlencoded' })).status, 415);
  assert.equal((await H.call('POST', '/connectors/pylon', { raw: '{nope', type: 'application/json' })).status, 400);
  assert.equal((await H.call('POST', '/connectors/pylon', { raw: JSON.stringify({ token: 'x'.repeat(10000) }) })).status, 413);
  assert.equal((await H.call('GET', '/connectors/pylon')).status, 405);
  assert.equal((await H.call('GET', '/connectors/claude/connect')).status, 405);
  assert.equal((await H.call('GET', '/connectors/drive/start')).status, 405, 'GET carries no Origin from the extension, so start is POST only');
  assert.equal(H.s.spawned.length, 0); assert.equal(H.s.fetched.length, 0);
  assert.equal(fs.readFileSync(H.envPath, 'utf8'), '');
});

test('Terminal connect: the exact osascript argv per connection, rate-limited, no request text reaches it', async (t) => {
  const H = harness({ env: {} }); t.after(H.close);
  let r = await H.call('POST', '/connectors/claude/connect', { body: { command: 'rm -rf ~' } });
  assert.equal(r.status, 200); assert.equal(r.json.message, 'Finish signing in in the Terminal window.');
  assert.deepEqual(H.s.spawned[0], terminalArgv('claude auth login'));
  r = await H.call('POST', '/connectors/claude/connect', { body: {} });
  assert.equal(r.status, 429); assert.equal(H.s.spawned.length, 1);
  await H.call('POST', '/connectors/codebase/connect', { body: {} });
  assert.deepEqual(H.s.spawned[1], terminalArgv('claude mcp login hadrius-codebase'));
  H.s.codebase = { connected: false, detail: CODEBASE_MISSING };
  await H.call('POST', '/connectors/signin/connect', { body: {} });
  assert.deepEqual(H.s.spawned[2], ['osascript', ['-e', 'tell application "Terminal" to activate', '-e', `tell application "Terminal" to do script "cd '/Users/me/hadrius studio'\\\\''s' && node tools/login.mjs"`]]);
  const H2 = harness({ env: {} }); t.after(H2.close);
  H2.s.codebase = { connected: false, detail: CODEBASE_MISSING };
  await H2.call('POST', '/connectors/codebase/connect', { body: {} });
  assert.deepEqual(H2.s.spawned[0], terminalArgv(`${CODEBASE_ADD_COMMAND} && claude mcp login hadrius-codebase`));
  H2.s.spawnError = new Error('osascript failed');
  r = await H2.call('POST', '/connectors/claude/connect', { body: {} });
  assert.equal(r.status, 502);
  assert.equal((await H2.call('POST', '/connectors/bash/connect', { body: {} })).status, 404);
});

test('Pylon: verified before saving; a rejected token saves nothing; nothing secret comes back', async (t) => {
  const H = harness({ env: {}, envText: '# mine\nSTUDIO_USER=me\n' }); t.after(H.close);
  let r = await H.call('POST', '/connectors/pylon', { body: { token: 'pylon_api_BAD_0123456789abcdef' } });
  assert.equal(r.status, 400); assert.match(r.json.error, /Pylon did not accept this token \(HTTP 401\)\. Nothing was saved\./);
  assert.equal(fs.readFileSync(H.envPath, 'utf8'), '# mine\nSTUDIO_USER=me\n'); assert.equal(H.env.PYLON_API_TOKEN, undefined); assert.deepEqual(H.s.saved, []);
  noSecret(r.text);
  r = await H.call('POST', '/connectors/pylon', { body: { token: `${GOOD_PYLON}\nKBS_STUDIO_V2=1` } });
  assert.equal(r.status, 400); assert.equal(H.s.fetched.length, 1, 'a malformed token is not even sent to Pylon');
  r = await H.call('POST', '/connectors/pylon', { body: { token: `  ${GOOD_PYLON}  ` } });
  assert.equal(r.status, 200); assert.deepEqual(r.json, { ok: true, saved: true, connected: true, message: 'Saved. Pylon is connected.' });
  noSecret(r.text);
  assert.equal(H.s.fetched.at(-1).url, 'https://api.usepylon.com/knowledge-bases/01dbe3ef-3f4e-46d5-ba0f-0cde759181ec');
  assert.equal(fs.readFileSync(H.envPath, 'utf8'), `# mine\nSTUDIO_USER=me\nPYLON_API_TOKEN=${GOOD_PYLON}\n`);
  assert.equal(fs.statSync(H.envPath).mode & 0o777, 0o600);
  assert.equal(H.env.PYLON_API_TOKEN, GOOD_PYLON); assert.deepEqual(H.s.saved, ['PYLON_API_TOKEN']);
});

test('ElevenLabs: verified with /v1/user/subscription before saving, balance returned, cache cleared', async (t) => {
  const H = harness({ env: { ELEVENLABS_API_KEY: 'sk_old_key_0123456789abcdef' } }); t.after(H.close);
  let list = await H.call('GET', '/connectors');
  assert.equal(list.json.connectors.find((x) => x.id === 'elevenlabs').status, 'disconnected');
  let r = await H.call('POST', '/connectors/elevenlabs', { body: { key: 'sk_NETWORKDOWN_0123456789' } });
  assert.equal(r.status, 400); assert.match(r.json.error, /could not be reached.*Nothing was saved/);
  r = await H.call('POST', '/connectors/elevenlabs', { body: { key: 'sk_wrong_0123456789abcdef' } });
  assert.equal(r.status, 400); assert.match(r.json.error, /did not accept the key \(HTTP 401\)/);
  assert.equal(fs.readFileSync(H.envPath, 'utf8'), ''); assert.equal(H.env.ELEVENLABS_API_KEY, 'sk_old_key_0123456789abcdef');
  r = await H.call('POST', '/connectors/elevenlabs', { body: { key: GOOD_EL } });
  assert.equal(r.status, 200); assert.equal(r.json.credits.remaining, 87655); noSecret(r.text);
  assert.equal(fs.readFileSync(H.envPath, 'utf8'), `ELEVENLABS_API_KEY=${GOOD_EL}\n`);
  assert.equal(H.env.ELEVENLABS_API_KEY, GOOD_EL); assert.deepEqual(H.s.saved, ['ELEVENLABS_API_KEY']);
  list = await H.call('GET', '/connectors');   // not fresh: the module's own cache was cleared by the save
  assert.equal(list.json.connectors.find((x) => x.id === 'elevenlabs').status, 'connected');
  noSecret(list.text);
  for (const f of H.s.fetched) assert.equal(f.url, 'https://api.elevenlabs.io/v1/user/subscription');
});

test('Drive OAuth: start URL (loopback, offline, consent, PKCE S256), callback validates single-use state, saves the token', async (t) => {
  const H = harness({ env: { GOOGLE_CLIENT_ID: 'cid.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'gsecret-value-123' }, envText: 'GOOGLE_CLIENT_ID=cid.apps.googleusercontent.com\nGOOGLE_REFRESH_TOKEN=\n# end\n' });
  t.after(H.close);
  let r = await H.call('GET', '/connectors');
  let d = r.json.connectors.find((x) => x.id === 'drive');
  assert.equal(d.connect.kind, 'oauth');
  r = await H.call('POST', '/connectors/drive/start', { body: {} });
  assert.equal(r.status, 200); noSecret(r.text);
  const url = new URL(r.json.url);
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  const qp = Object.fromEntries(url.searchParams);
  assert.equal(qp.client_id, 'cid.apps.googleusercontent.com');
  assert.equal(qp.redirect_uri, 'http://127.0.0.1:8787/connectors/drive/callback');
  assert.equal(qp.scope, 'https://www.googleapis.com/auth/drive');
  assert.equal(qp.access_type, 'offline'); assert.equal(qp.prompt, 'consent'); assert.equal(qp.response_type, 'code');
  assert.equal(qp.code_challenge_method, 'S256'); assert.match(qp.code_challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(!('client_secret' in qp));
  // Unknown state: refused, nothing exchanged.
  r = await H.call('GET', '/connectors/drive/callback?code=GOODCODE&state=forged', { origin: null });
  assert.equal(r.status, 400); assert.match(r.text, /expired or was already used/); assert.equal(H.s.fetched.length, 0);
  // Wrong host: refused before the state is consumed.
  r = await H.call('GET', `/connectors/drive/callback?code=GOODCODE&state=${qp.state}`, { origin: null, host: 'evil.example' });
  assert.equal(r.status, 403);
  r = await H.call('GET', `/connectors/drive/callback?code=GOODCODE&state=${qp.state}`, { origin: null });
  assert.equal(r.status, 200); assert.match(r.text, /Google Drive is connected\. You can close this tab\./);
  assert.match(r.headers['content-security-policy'], /default-src 'none'/);
  noSecret(r.text);
  assert.equal(H.s.tokenBody.code_verifier && crypto.createHash('sha256').update(H.s.tokenBody.code_verifier).digest('base64url'), qp.code_challenge);
  assert.equal(H.s.tokenBody.redirect_uri, 'http://127.0.0.1:8787/connectors/drive/callback');
  assert.equal(H.s.tokenBody.grant_type, 'authorization_code');
  assert.equal(fs.readFileSync(H.envPath, 'utf8'), 'GOOGLE_CLIENT_ID=cid.apps.googleusercontent.com\nGOOGLE_REFRESH_TOKEN=1//NEW-refresh-token-0123456789\n# end\n');
  assert.equal(fs.statSync(H.envPath).mode & 0o777, 0o600);
  assert.equal(H.env.GOOGLE_REFRESH_TOKEN, '1//NEW-refresh-token-0123456789'); assert.deepEqual(H.s.saved, ['GOOGLE_REFRESH_TOKEN']);
  // Replay: the state is gone.
  r = await H.call('GET', `/connectors/drive/callback?code=GOODCODE&state=${qp.state}`, { origin: null });
  assert.equal(r.status, 400); assert.equal(H.s.fetched.length, 1);
  // Google error / refused code / no refresh token: nothing saved, the state is still consumed.
  for (const [extra, re] of [['error=access_denied', /Google said: access_denied/], ['code=BADCODE', /Google refused the sign-in \(invalid_grant\)/], ['code=NOREFRESH', /lasting sign-in/]]) {
    const st = new URL((await H.call('POST', '/connectors/drive/start', { body: {} })).json.url).searchParams.get('state');
    r = await H.call('GET', `/connectors/drive/callback?${extra}&state=${st}`, { origin: null });
    assert.equal(r.status, 400); assert.match(r.text, re);
    assert.equal(H.c.states.take(st), null);
  }
  assert.deepEqual(H.s.saved, ['GOOGLE_REFRESH_TOKEN']);
  // Script in Google's error parameter is escaped.
  const st = new URL((await H.call('POST', '/connectors/drive/start', { body: {} })).json.url).searchParams.get('state');
  r = await H.call('GET', `/connectors/drive/callback?error=${encodeURIComponent('<script>alert(1)</script>')}&state=${st}`, { origin: null });
  assert.ok(!r.text.includes('<script>') && r.text.includes('&lt;script&gt;'));
});

test('OAuth state expiry is enforced by the route too', async (t) => {
  let now = 5_000_000;
  const H = harness({ env: { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'gsecret-value-123' } }); t.after(H.close);
  // A second instance with a controllable clock, same fakes.
  const c = createConnectors({ repoRoot: '/r', envPath: H.envPath, profileDir: H.profileDir, port: 8787, env: H.env, getEnv: (k) => H.env[k] || '', now: () => now,
    checks: { claude: async () => ({}), codebase: async () => ({}), drive: async () => ({}), pylon: async () => ({}) }, execFile: () => {}, fetchImpl: async () => { throw new Error('no network'); } });
  const { state } = c.states.create();
  now += 10 * 60 * 1000 + 1;
  const res = { headers: {}, setHeader() {}, removeHeader() {}, writeHead(code) { this.code = code; }, end(b) { this.body = b; } };
  await c.handle({ method: 'GET', headers: { host: '127.0.0.1:8787' } }, res, new URL(`http://x/connectors/drive/callback?code=GOODCODE&state=${state}`));
  assert.equal(res.code, 400); assert.match(res.body, /expired or was already used/);
});

// ---------------------------------------------------------------- the bridge wiring (source-pinned, never imported)
test('ai-bridge.mjs wiring: mounted before other routes, every identifier declared before use, reset helpers exported', () => {
  const src = fs.readFileSync(path.join(ROOT, 'tools/ai-bridge.mjs'), 'utf8');
  assert.match(src, /^import \{ createConnectors \} from '\.\/connectors\.mjs';$/m);
  const at = src.indexOf('const connectors = createConnectors({');
  assert.ok(at > 0);
  const block = src.slice(at, src.indexOf('\n});\n', at) + 4);
  const decl = (name) => {
    const m = src.match(new RegExp(`^(?:export )?(?:async )?function ${name}\\b|^(?:const|let|var) ${name}\\b|^import [^\\n]*\\b${name}\\b`, 'm'));
    return m ? m.index : -1;
  };
  // Read eagerly while createConnectors runs: must be declared ABOVE the block (consts are in the TDZ otherwise).
  for (const name of ['createConnectors', 'REPO_ROOT', 'PROFILE_DIR', 'PORT', 'repoEnv', 'checkClaudeAuth', 'checkCodebaseMcp', 'checkGoogleDrive', 'checkPylon', 'CODEBASE_MCP_MISSING_HINT', 'execFile', 'path']) {
    assert.ok(block.includes(name), `${name} used`);
    const i = decl(name);
    assert.ok(i >= 0 && i < at, `${name} declared before the connectors block`);
  }
  // Only read lazily (inside onSaved): declared anywhere at top level.
  for (const name of ['resetGoogleDriveState', 'resetPylonState', 'elCreditsCache']) {
    assert.ok(block.includes(name)); assert.ok(decl(name) >= 0, `${name} declared`);
  }
  const serverAt = src.indexOf('const server = http.createServer(');
  assert.ok(serverAt > at, 'the instance exists before the server');
  const handler = src.slice(serverAt, serverAt + 1200);
  const mount = handler.indexOf("if (u.pathname === '/connectors' || u.pathname.startsWith('/connectors/')) return connectors.handle(req, res, u);");
  assert.ok(mount > handler.indexOf('loadDotEnv();') && mount < handler.indexOf("u.pathname === '/decks'"));
  assert.match(fs.readFileSync(path.join(ROOT, 'tools/gdrive.mjs'), 'utf8'), /^export function resetGoogleDriveState\(\) \{ driveState = \{ connected: null, checkedAt: 0, detail: null \}; cachedToken = null; \}$/m);
  assert.match(fs.readFileSync(path.join(ROOT, 'tools/pylon.mjs'), 'utf8'), /^export function resetPylonState\(\) \{ pylonState = \{ connected: null, checkedAt: 0, detail: null \}; \}$/m);
  // The module never logs.
  assert.ok(!/console\.(log|warn|error|info)/.test(fs.readFileSync(path.join(ROOT, 'tools/connectors.mjs'), 'utf8')));
});
