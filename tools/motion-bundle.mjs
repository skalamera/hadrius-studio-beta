// Hadrius Studio Motion (M6): the project bundle that lets a teammate open a published video in the Editor.
// A bundle is a manifest plus content-addressed files in one Drive folder (Hadrius Academy/_motion/<name>/). Files are
// named by their SHA-256 and only ever added, so an upload sends what is missing and the manifest is the one thing that
// changes: replacing it is the visibility point (not an atomic multi-file commit). Everything that touches Drive goes
// through `store` (googleDriveMotionStore in tools/gdrive.mjs, or an in-memory fake in tests).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { specVersion } from './motion-spec.mjs';
import { writeDurableJson } from './motion-journal.mjs';
import { validateReviewState, ignoredEntry } from './motion-publish-review.mjs';

export const BUNDLE_FILES = Object.freeze(['spec.json', 'script.json', 'costs.json', 'render.json', 'review.json', 'baseline.json', 'drive-live.json']);
export const SHARED_MUSIC = 'assets/music_upbeat.wav';                 // the repo's own music bed, never bundled
const STATE = 'bundle.json';
const MAX_FILE = 512 * 1024 * 1024, MAX_TOTAL = 2 * 1024 * 1024 * 1024;
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const walk = (dir, rel) => (fs.existsSync(path.join(dir, rel)) ? fs.readdirSync(path.join(dir, rel), { withFileTypes: true })
  .flatMap((e) => (ignoredEntry(e.name) ? [] : e.isSymbolicLink() ? (() => { throw new Error('Bundle symlinks are forbidden.'); })() : e.isDirectory() ? walk(dir, `${rel}/${e.name}`) : e.isFile() ? [`${rel}/${e.name}`] : [])) : []);
const safe = (p) => typeof p === 'string' && (BUNDLE_FILES.includes(p) || (/^(assets|history)\/[\w./ -]+$/.test(p) && !p.split('/').some((seg) => !seg || seg.startsWith('.') || seg === '..')));
const content = (m) => ({ schema: 1, name: m.name, files: m.files });
export function validManifest(m, name) {
  if (!m || m.schema !== 1 || m.name !== name || !Array.isArray(m.files) || !m.files.length) return false;
  const paths = m.files.map((f) => f?.path);
  if (new Set(paths).size !== paths.length || paths.some((p, i) => i && String(paths[i - 1]).localeCompare(String(p)) >= 0)) return false;
  if (!paths.includes('spec.json') || !paths.includes('review.json') || !paths.includes('script.json')) return false;
  if (!m.files.every((f) => safe(f.path) && /^[0-9a-f]{64}$/.test(f.sha256 || '') && Number.isSafeInteger(f.bytes) && f.bytes >= 0 && f.bytes <= MAX_FILE)) return false;
  if (m.files.reduce((n, f) => n + f.bytes, 0) > MAX_TOTAL) return false;
  return m.contentSha256 === sha(JSON.stringify(content(m)));
}
const who = (m) => (m ? { savedBy: m.savedBy || 'Someone', savedAt: m.savedAt || null, specVersion: m.specVersion || null, contentSha256: m.contentSha256 } : null);
const when = (m) => (m?.savedAt ? ` on ${new Date(m.savedAt).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}` : '');
export const readBundleState = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, STATE), 'utf8')); } catch { return null; } };

export const blobName = (f) => `${f.sha256}${path.extname(f.path).toLowerCase()}`;
export const bundlePaths = (dir) => {
  const list = [...BUNDLE_FILES.filter((f) => fs.existsSync(path.join(dir, f))), ...walk(dir, 'assets'), ...walk(dir, 'history')].sort((a, b) => a.localeCompare(b));
  for (const rel of list) {
    let at = dir;
    for (const part of rel.split('/')) { at = path.join(at, part); if (fs.lstatSync(at).isSymbolicLink()) throw new Error('Bundle symlinks are forbidden.'); }
    if (!safe(rel)) throw new Error(`Unsafe bundle path (${rel}).`);
  }
  return list;
};
/** Remember which bundle version this Mac's project corresponds to (M4 reads specVersion as the base). */
export function markSynced(dir, head) {
  writeDurableJson(path.join(dir, STATE), { schema: 1, specVersion: head.manifest.specVersion, contentSha256: head.manifest.contentSha256, fileId: head.fileId, revisionId: head.revisionId, syncedAt: new Date().toISOString() });
}

export function buildManifest(dir, { name, by = 'unknown', now = () => new Date().toISOString(), base = null } = {}) {
  validateReviewState(dir);
  const files = bundlePaths(dir).map((p) => { const buf = fs.readFileSync(path.join(dir, p)); return { path: p, sha256: sha(buf), bytes: buf.length }; });
  if (!files.some((f) => f.path === 'spec.json')) throw new Error('This project has no spec.json, so there is nothing to bundle.');
  const m = { schema: 1, name, files };
  return { ...m, contentSha256: sha(JSON.stringify(content(m))), specVersion: specVersion(fs.readFileSync(path.join(dir, 'spec.json'), 'utf8')), savedBy: by, savedAt: now(), base };
}

/** Upload the files Drive does not have yet, each verified by reading it back. Additive: no teammate sees a change. */
export async function pushBlobs({ dir, name, store, files = null }) {
  const list = files || buildManifest(dir, { name }).files, have = await store.has(name);
  let uploaded = 0;
  for (const f of list) {
    const local = fs.readFileSync(path.join(dir, f.path));
    if (local.length !== f.bytes || sha(local) !== f.sha256) throw new Error('A project file changed while it was being uploaded.');
    if (!have.has(blobName(f))) { await store.putBlob(name, blobName(f), path.join(dir, f.path)); have.add(blobName(f)); uploaded++; }
    const remote = await store.readBlob(name, blobName(f));
    if (remote.length !== f.bytes || sha(remote) !== f.sha256) throw new Error(`Google Drive holds different bytes for ${f.path} than this Mac sent.`);
  }
  return { uploaded, skipped: list.length - uploaded };
}

/** -> { ok: true, uploaded, skipped, contentSha256, fileId, revisionId, previousRevisionId } | { ok: true, unchanged } | { ok: false, conflict?, theirs?, error } */
export async function uploadBundle(args) {
  if (!args.store?.withWriter) throw new Error('A designated single-publisher write guard is required.');
  return args.store.withWriter(() => uploadBundleLocked(args));
}
async function uploadBundleLocked({ dir, name, store, by, force = false, expectedHead, now }) {
  const state = readBundleState(dir), head = await store.head(name);
  if (head && !validManifest(head.manifest, name)) return { ok: false, error: 'The project on Google Drive failed its own check. Nothing was uploaded.' };
  if (force && expectedHead !== (head?.manifest.contentSha256 || null)) return { ok: false, conflict: true, theirs: who(head?.manifest), error: 'The project on Google Drive changed after you reviewed it. Nothing was uploaded.' };
  const manifest = buildManifest(dir, { name, by, now, base: head?.manifest.contentSha256 || null });
  if (head?.manifest.contentSha256 === manifest.contentSha256) { markSynced(dir, head); return { ok: true, unchanged: true, contentSha256: manifest.contentSha256, fileId: head.fileId, revisionId: head.revisionId }; }
  if (head && !force && head.manifest.contentSha256 !== state?.contentSha256) {
    return { ok: false, conflict: true, theirs: who(head.manifest), error: `${who(head.manifest).savedBy} saved a different version of this video${when(head.manifest)}. Nothing was uploaded. Open their version (yours is kept as a copy), or publish yours over theirs.` };
  }
  const { uploaded, skipped } = await pushBlobs({ dir, name, store, files: manifest.files });
  const latest = await store.head(name);
  if ((latest?.manifest.contentSha256 || null) !== (head?.manifest.contentSha256 || null) || (latest?.revisionId || null) !== (head?.revisionId || null)) return { ok: false, conflict: true, error: 'The project on Google Drive changed during the upload. The new files stay there, but the project was not replaced.' };
  const put = await store.putManifest(name, manifest, { fileId: head?.fileId || null });
  const after = await store.head(name);
  if (after?.manifest.contentSha256 !== manifest.contentSha256) return { ok: false, conflict: true, theirs: who(after?.manifest), error: 'Someone else saved this video at the same moment, so it is not certain whose version is current.' };
  markSynced(dir, after);
  return { ok: true, uploaded, skipped, contentSha256: manifest.contentSha256, fileId: put.fileId, revisionId: put.revisionId, previousRevisionId: put.previousRevisionId || null };
}

/** Every asset path in the spec is inside this bundle (or is the repo's shared music bed). */
export function validateBundleSpec(spec, name, manifest) {
  const prefix = `out/_motion/${name}/`, paths = new Set(manifest.files.map((f) => f.path));
  if (!spec || spec.name !== name || spec.version !== 2 || spec.engine !== 'motion' || !Array.isArray(spec.scenes)) throw new Error('The bundled spec is not a Motion project this Studio can open.');
  const check = (value, required = false) => {
    if (!value) { if (required) throw new Error('A required asset is missing from the bundle.'); return; }
    if (typeof value !== 'string' || !value.startsWith(prefix + 'assets/') || !paths.has(value.slice(prefix.length))) throw new Error('The bundled spec names a file outside the bundle.');
  };
  for (const scene of spec.scenes) { check(scene.image, scene.type === 'step'); check(scene.audio); }
  if (spec.music && spec.music !== SHARED_MUSIC) check(spec.music);
  for (const value of [...(spec.bumpers?.pre || []), ...(spec.bumpers?.post || [])]) check(value, true);
}
export function validateBundleScript(spec, script, name, manifest) {
  if (!script || script.name !== name || !Array.isArray(script.steps)) throw new Error('The bundled script is not this video\'s script.');
  const captured = new Set(spec.scenes.filter((s) => s.type === 'step' && s.source !== 'drawn').map((s) => s.id));
  const byScene = new Map();
  for (const step of script.steps) {
    if (!step.motionSceneId) continue;
    if (byScene.has(step.motionSceneId)) throw new Error('The bundled script maps one slide twice.');
    byScene.set(step.motionSceneId, step);
    if (!captured.has(step.motionSceneId)) continue;                     // a drawn slide's step has no capture
    if (typeof step.motionCapture !== 'string' || !step.motionCapture.startsWith('assets/captures/') || step.motionCapture.split('/').includes('..') || !manifest.files.some((f) => f.path === step.motionCapture)) throw new Error(`The bundled script's original screenshot for ${step.motionSceneId} is missing or unsafe.`);
  }
  for (const id of captured) if (!byScene.has(id)) throw new Error(`The bundled script has no step for slide ${id}.`);
  return true;
}

const installMembers = (name) => [...BUNDLE_FILES.filter((f) => f !== 'spec.json'), 'assets', 'history', `${name}.motion.mp4`, 'origin.json', STATE, 'article-review.json', 'spec.json'];
/** Explicit local recovery of an interrupted install (POST/startup only, never from GET). */
export function recoverBundleInstall({ dir, name }) {
  const file = path.join(dir, 'bundle-install.json');
  if (!fs.existsSync(file)) return { recovered: false };
  const journal = JSON.parse(fs.readFileSync(file, 'utf8'));
  const allowed = new Set(installMembers(name));
  if (journal.schema !== 1 || !Array.isArray(journal.moved) || !Array.isArray(journal.installed) || [...journal.moved, ...journal.installed].some((v) => !allowed.has(v)) || typeof journal.backup !== 'string' || !journal.backup.startsWith(`${dir}.install-backup-`) || path.dirname(journal.backup) !== path.dirname(dir)) throw new Error('The record of an interrupted download is invalid; it needs a manual check.');
  if (journal.status !== 'complete') {
    for (const member of [...journal.installed].reverse()) fs.rmSync(path.join(dir, member), { recursive: true, force: true });
    for (const member of [...journal.moved].reverse()) { const backup = path.join(journal.backup, member); if (fs.existsSync(backup)) fs.renameSync(backup, path.join(dir, member)); }
  }
  fs.rmSync(file, { force: true });
  return { recovered: true, backup: journal.backup, status: journal.status };
}

/** -> { ok: true, installed, keptMineAt, savedBy, savedAt, specVersion } | { ok: true, upToDate } | { ok: false, missing?, conflict?, error } */
export async function downloadBundle({ dir, name, store, keepMine = false, conflictsDir = null }) {
  if (fs.existsSync(path.join(dir, 'bundle-install.json'))) recoverBundleInstall({ dir, name });
  const head = await store.head(name);
  if (!head) return { ok: false, missing: true, error: 'This video has no project on Google Drive yet, so it can be opened for editing only on the Mac that made it.' };
  if (!validManifest(head.manifest, name)) return { ok: false, error: 'The project on Google Drive is not a bundle this Studio understands (its manifest failed its own check). Nothing was installed.' };
  const state = readBundleState(dir), exists = fs.existsSync(path.join(dir, 'spec.json')), mine = exists ? buildManifest(dir, { name }).contentSha256 : null;
  const info = { ...who(head.manifest), fileId: head.fileId, revisionId: head.revisionId };
  if (mine === head.manifest.contentSha256) { markSynced(dir, head); return { ok: true, upToDate: true, ...info }; }
  const localChanged = exists && mine !== state?.contentSha256;
  if (localChanged && state?.contentSha256 === head.manifest.contentSha256) return { ok: true, upToDate: true, localAhead: true, ...info };
  if (localChanged && !keepMine) return { ok: false, conflict: true, theirs: who(head.manifest), error: `${info.savedBy} saved a different version of this video${when(head.manifest)}, and this Mac has edits of its own. Nothing was replaced. Open their version and keep yours as a copy, or publish yours over theirs.` };
  const stage = `${dir}.incoming-${crypto.randomBytes(4).toString('hex')}`;
  try {
    for (const f of head.manifest.files) {
      const dest = path.join(stage, f.path), local = path.join(dir, f.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (fs.existsSync(local) && !fs.lstatSync(local).isSymbolicLink() && fs.statSync(local).isFile() && sha(fs.readFileSync(local)) === f.sha256) fs.copyFileSync(local, dest);
      else await store.getBlob(name, blobName(f), dest);
      if (fs.statSync(dest).size !== f.bytes || sha(fs.readFileSync(dest)) !== f.sha256) throw new Error(`${f.path} did not arrive intact from Google Drive (its SHA-256 does not match the manifest). Nothing was installed.`);
    }
    const stagedSpec = JSON.parse(fs.readFileSync(path.join(stage, 'spec.json'), 'utf8'));
    validateBundleSpec(stagedSpec, name, head.manifest);
    validateBundleScript(stagedSpec, JSON.parse(fs.readFileSync(path.join(stage, 'script.json'), 'utf8')), name, head.manifest);
    validateReviewState(stage);
    const remote = await store.head(name);
    const localNow = fs.existsSync(path.join(dir, 'spec.json')) ? buildManifest(dir, { name }).contentSha256 : null;
    if (remote?.revisionId !== head.revisionId || remote?.manifest.contentSha256 !== head.manifest.contentSha256 || localNow !== mine) throw new Error('The project changed during the download. Nothing was installed.');
    const backup = `${dir}.install-backup-${crypto.randomBytes(6).toString('hex')}`;
    const members = installMembers(name);
    const moved = [], installed = [];
    fs.mkdirSync(backup, { recursive: true }); fs.mkdirSync(dir, { recursive: true });
    const installFile = path.join(dir, 'bundle-install.json');
    const saveInstall = (status) => writeDurableJson(installFile, { schema: 1, status, stage, backup, members, moved, installed });
    saveInstall('installing');
    try {
      for (const member of members) {
        const cur = path.join(dir, member);
        if (fs.existsSync(cur)) { moved.push(member); saveInstall('installing'); fs.renameSync(cur, path.join(backup, member)); }
      }
      // spec.json last: a project exists once it has a spec.
      for (const member of [...BUNDLE_FILES.filter((f) => f !== 'spec.json'), 'assets', 'history', 'spec.json']) {
        const src = path.join(stage, member);
        if (fs.existsSync(src)) { installed.push(member); saveInstall('installing'); fs.renameSync(src, path.join(dir, member)); }
      }
      markSynced(dir, head); saveInstall('complete');
    } catch (error) {
      for (const member of [...installed].reverse()) fs.rmSync(path.join(dir, member), { recursive: true, force: true });
      for (const member of [...moved].reverse()) if (fs.existsSync(path.join(backup, member))) fs.renameSync(path.join(backup, member), path.join(dir, member));
      saveInstall('rolled_back'); throw error;
    }
    let keptMineAt = null;
    if (localChanged) {
      keptMineAt = path.join(conflictsDir || path.join(path.dirname(dir), '_conflicts'), `${name}-${crypto.randomUUID()}`);
      fs.mkdirSync(path.dirname(keptMineAt), { recursive: true }); fs.renameSync(backup, keptMineAt);
    } else fs.rmSync(backup, { recursive: true, force: true });
    fs.rmSync(installFile, { force: true });
    return { ok: true, installed: head.manifest.files.length, keptMineAt, ...info };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

/**
 * M4's bundle adapter (tools/motion-open.mjs deps.bundle): { info(name), download(name, stageDir), base(name, dir) }.
 * info: the published bundle's version and who saved it, or null when there is none (or Drive is not set up on this
 * Mac); a Drive error throws (M4 then refuses instead of converting an old classic copy). download installs into an
 * empty stage folder M4 then renames into place; a false result throws its sentence.
 */
export function createMotionBundleAdapter({ store, configured = () => true }) {
  return {
    async info(name) {
      if (!configured()) return null;
      const head = await store.head(name);
      if (!head) return null;
      if (!validManifest(head.manifest, name)) throw new Error('the project on Google Drive failed its own check');
      return { specVersion: head.manifest.specVersion, contentSha256: head.manifest.contentSha256, publishedBy: head.manifest.savedBy || 'A teammate', publishedAt: head.manifest.savedAt || null, revisionId: head.revisionId };
    },
    async download(name, stageDir) {
      if (fs.existsSync(path.join(stageDir, 'spec.json'))) throw new Error('The download folder is not empty. Nothing was installed.');
      const r = await downloadBundle({ dir: stageDir, name, store });
      if (!r.ok) throw new Error(r.error || 'The project could not be downloaded. Nothing was installed.');
      return r;
    },
    base(name, dir) {
      const s = readBundleState(dir);
      return s?.specVersion ? { specVersion: s.specVersion, contentSha256: s.contentSha256 || null } : null;
    },
  };
}
