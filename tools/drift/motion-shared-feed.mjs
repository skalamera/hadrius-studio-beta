// M7 extension A: the fresh shared-library feed for Motion drift in the weekly run.
//
// The weekly child (tools/drift/weekly.mjs -> automation.mjs) runs with a scrubbed environment: no library secret, no
// Pylon token. Before spawning it, the bridge (which has both) resolves, for every video of the run, the shared library
// script and, for Motion scripts with a Pylon article, that article (read through tools/pylon.mjs pylonGetArticle), and
// writes them to ONE immutable feed file. The child receives `--motion-shared FILE --motion-shared-sha256 HEX`; the
// file's bytes must hash to HEX and every entry to its own hash, and the feed must be fresh (MOTION_FEED_MAX_AGE_MS).
// Anything missing, stale or tampered resolves to "unavailable", so a Motion video holds (motion_library_unavailable /
// motion_article_state_unavailable) exactly as without a feed; it is never treated as classic or as an empty article.
// Manual runs: node tools/drift/automation.mjs --run DIR --motion-shared FILE --motion-shared-sha256 HEX.
// Reached only when KBS_DRIFT_MOTION=1 and KBS_STUDIO_V2=1; import-safe, no network of its own (callers inject readers).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { canon } from './motion-contracts.mjs';

export const MOTION_FEED_KIND = 'motion-shared-feed';
/** A weekly run (capture + review + repair) of the full allowlist fits in this; older feeds are stale. */
export const MOTION_FEED_MAX_AGE_MS = 48 * 3600_000;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const entryHash = (v) => sha(canon(v));
const SAFE = /^[A-Za-z0-9][\w.-]*$/;
/** Only what articleState()/the article patch needs; nothing else from Pylon is kept. */
const ARTICLE_FIELDS = ['id', 'title', 'is_published', 'current_published_content_html', 'current_draft_content_html', 'approval_info'];
const isMotion = (s) => !!s && (s.engine === 'motion' || !!s.motionPublish);

const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => { const t = setTimeout(() => rej(new Error(`${what} timed out`)), ms); t.unref?.(); })]);

/**
 * Bridge side. libraryGet(name) -> shared script | null (throws when the library cannot be read);
 * getArticle(id) -> Pylon article | null (404). -> the feed object (not yet written).
 */
export async function buildMotionSharedFeed({ names, libraryGet, getArticle = null, now = () => new Date(), perCallMs = 30_000 }) {
  const scripts = {}, articles = {};
  for (const name of [...new Set(names)].filter((n) => SAFE.test(n))) {
    try {
      const script = await withTimeout(Promise.resolve(libraryGet(name)), perCallMs, 'library read');
      scripts[name] = script ? { status: 'ok', sha256: entryHash(script), script } : { status: 'absent' };
    } catch (e) { scripts[name] = { status: 'unavailable', detail: String(e?.message || e).slice(0, 200) }; continue; }
    const s = scripts[name].script, id = s?.pylonArticleId;
    if (!isMotion(s) || id == null || articles[String(id)]) continue;
    if (!getArticle) { articles[String(id)] = { status: 'unavailable', detail: 'Pylon is not wired' }; continue; }
    try {
      const a = await withTimeout(Promise.resolve(getArticle(String(id))), perCallMs, 'Pylon read');
      if (!a) { articles[String(id)] = { status: 'absent', readAt: now().toISOString() }; continue; }
      const article = Object.fromEntries(ARTICLE_FIELDS.filter((k) => a[k] !== undefined).map((k) => [k, a[k]]));
      articles[String(id)] = { status: 'ok', readAt: now().toISOString(), sha256: entryHash(article), article };
    } catch (e) { articles[String(id)] = { status: 'unavailable', detail: String(e?.message || e).slice(0, 200) }; }
  }
  return { schema: 1, kind: MOTION_FEED_KIND, resolvedAt: now().toISOString(), scripts, articles };
}

/** Write the feed once (never overwritten). -> {path, sha256} of the exact bytes. */
export function writeMotionSharedFeed(feed, dir, { id = crypto.randomUUID() } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `motion-shared-${String(id).replace(/[^\w.-]/g, '_')}.json`);
  const bytes = Buffer.from(JSON.stringify(feed) + '\n');
  fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
  return { path: file, sha256: sha(bytes) };
}

const unavailable = (reason) => ({ ok: false, reason, resolvedAt: null, sharedScript: () => undefined, articleState: async () => null });

/**
 * Child side. {path, sha256} -> {ok, reason?, resolvedAt, sharedScript(name), articleState(id)}.
 * sharedScript: script | null (no shared record) | undefined (unknown: unavailable/stale/tampered -> Motion holds).
 * articleState: the Pylon article | null.
 */
export function loadMotionSharedFeed(ref, { now = () => new Date(), maxAgeMs = MOTION_FEED_MAX_AGE_MS } = {}) {
  if (!ref || typeof ref.path !== 'string' || !path.isAbsolute(ref.path) || !/^[a-f0-9]{64}$/.test(ref.sha256 || '')) return unavailable('feed_unbound');
  let bytes;
  try {
    const st = fs.lstatSync(ref.path);
    if (!st.isFile() || st.isSymbolicLink()) return unavailable('feed_not_a_file');
    bytes = fs.readFileSync(ref.path);
  } catch { return unavailable('feed_missing'); }
  if (sha(bytes) !== ref.sha256) return unavailable('feed_hash_mismatch');
  let feed;
  try { feed = JSON.parse(bytes.toString('utf8')); } catch { return unavailable('feed_invalid'); }
  if (feed?.schema !== 1 || feed.kind !== MOTION_FEED_KIND || !feed.scripts || typeof feed.scripts !== 'object' || !feed.articles || typeof feed.articles !== 'object') return unavailable('feed_invalid');
  const at = Date.parse(feed.resolvedAt);
  const age = now().getTime() - at;
  if (!Number.isFinite(at) || age < -5 * 60_000 || age > maxAgeMs) return unavailable('feed_stale');
  const sharedScript = (name) => {
    const e = Object.hasOwn(feed.scripts, name) ? feed.scripts[name] : null;
    if (!e) return undefined;
    if (e.status === 'absent') return null;
    if (e.status !== 'ok' || !e.script || entryHash(e.script) !== e.sha256) return undefined;
    return structuredClone(e.script);
  };
  const articleState = async (id) => {
    const e = Object.hasOwn(feed.articles, String(id)) ? feed.articles[String(id)] : null;
    if (!e || e.status !== 'ok' || !e.article || entryHash(e.article) !== e.sha256) return null;
    return structuredClone(e.article);
  };
  return { ok: true, resolvedAt: feed.resolvedAt, sharedScript, articleState };
}
