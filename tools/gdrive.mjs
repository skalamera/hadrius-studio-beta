// Hadrius Studio — thin client for the Google Drive v3 REST API, used to mirror every rendered
// walkthrough video into the "Hadrius Academy" folder in My Drive (module subfolder matching the
// workflow's module, same grouping as PYLON_MODULE_COLLECTION_MAP) as a shareable "Anyone with the
// link" viewer copy, alongside the Pylon KB article. Same .env pattern as PYLON_API_TOKEN /
// STUDIO_SHARED_SECRET — see tools/ai-bridge.mjs's loadDotEnv().
//
// Auth is a standard OAuth "installed app" refresh token (not a service account — a personal Drive
// upload needs a real user identity, and a service account's own Drive is a separate, unrelated
// storage quota). One-time setup to obtain GOOGLE_REFRESH_TOKEN is documented in README/setup.sh.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Read lazily (not as top-level consts) — these are per-user secrets with no safe default, unlike
// pylon.mjs's IDs which fall back to hardcoded values. A top-level read would run at import time,
// before ai-bridge.mjs's loadDotEnv() has populated process.env from .env.
function creds() {
  return {
    clientId: (process.env.GOOGLE_CLIENT_ID || '').trim(),
    clientSecret: (process.env.GOOGLE_CLIENT_SECRET || '').trim(),
    refreshToken: (process.env.GOOGLE_REFRESH_TOKEN || '').trim(),
    // Optional override — when unset, uploads route into the Hadrius Academy folder's per-module
    // subfolder (googleDriveFolderForModule below) instead.
    folderId: (process.env.GOOGLE_DRIVE_FOLDER_ID || '').trim(),
  };
}

export function googleDriveConfigured() {
  const c = creds();
  return !!(c.clientId && c.clientSecret && c.refreshToken);
}

// The "Hadrius Academy" folder in My Drive (https://drive.google.com/drive/folders/1MlLinwFLBprG3Ybz8JAHhuL0V_VubTJr),
// with one subfolder per workflow module — same six modules (plus "Other") as
// PYLON_MODULE_COLLECTION_MAP in pylon.mjs, just a Drive folder id instead of a Pylon collection
// id. Hardcoded rather than env-configured, same call as that map: these are fixed destinations
// for this one folder tree, not something a install-specific .env should override.
export const HADRIUS_ACADEMY_FOLDER_ID = '1MlLinwFLBprG3Ybz8JAHhuL0V_VubTJr';
const MODULE_FOLDER_IDS = {
  'testing program': '1O2il8Fis3R7JncdY3MYqfkyDMIxtKol4',
  'people oversight': '1yAMHz8inOU_iaFtxv8vH5VeKg7Cu592-',
  'branches': '1jUnGi4BmsRYzvq68lxgdU1h-G2CMHXt3',
  'communications': '1n-mseLIM0HVxOrxPOxjlwaWTnkJoFdNd',
  'marketing': '1-4ZUTzlx1Cftm0VOCIFTKvjZCVqVBRAn',
  'account surveillance': '1sQFEs6yJhK8HXzbNjKZNak3PzcVX3JEX',
  'platform': '1ZYo7KnomZSgli3Y6IyUa0LjbiNLgb0DT',
  'employee training': '1czN7xjjMy4CoWoNnf1L0W6bSsDmrAGfj',
  'other': '1b8s4ZCWh1jimRiWjFpVh-rzNRdlLNfKK',
};
/** The right module subfolder under the Hadrius Academy folder, or "Other" if unrecognized. */
export function googleDriveFolderForModule(module) {
  const m = String(module || '').trim().toLowerCase();
  return MODULE_FOLDER_IDS[m] || MODULE_FOLDER_IDS.other;
}

const GOOGLE_DRIVE_SETUP_HINT = 'Google Drive isn\'t connected. See the "Google Drive" section in README.md for the one-time OAuth setup (GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET/GOOGLE_REFRESH_TOKEN in .env), then restart the bridge.';

let driveState = { connected: null, checkedAt: 0, detail: null };
/** Live check for the panel's header status dot — same shape/caching pattern as
 * checkClaudeAuth/checkCodebaseMcp in ai-bridge.mjs. Actually exchanges the refresh token rather
 * than just checking presence, so a revoked/expired token shows as disconnected, not falsely OK. */
export async function checkGoogleDrive({ maxAgeMs = 60000 } = {}) {
  if (Date.now() - driveState.checkedAt < maxAgeMs) return driveState;
  if (!googleDriveConfigured()) {
    driveState = { connected: false, checkedAt: Date.now(), detail: GOOGLE_DRIVE_SETUP_HINT };
    return driveState;
  }
  try {
    cachedToken = null; // force a real refresh-token exchange, not a cached access token
    await getAccessToken();
    driveState = { connected: true, checkedAt: Date.now(), detail: null };
  } catch (e) {
    driveState = { connected: false, checkedAt: Date.now(), detail: `Google Drive token refresh failed: ${String(e?.message || e).slice(0, 160)} — the refresh token may have been revoked; redo the OAuth setup in README.md.` };
  }
  return driveState;
}

let cachedToken = null; // { accessToken, expiresAt }
/** Forget the cached check and access token (after the Connectors modal saves a new GOOGLE_REFRESH_TOKEN). */
export function resetGoogleDriveState() { driveState = { connected: null, checkedAt: 0, detail: null }; cachedToken = null; }

async function getAccessToken() {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 30_000) return cachedToken.accessToken;
  const { clientId, clientSecret, refreshToken } = creds();
  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(`Google token refresh failed: ${data.error_description || data.error || resp.status}`);
  cachedToken = { accessToken: data.access_token, expiresAt: Date.now() + (data.expires_in || 3600) * 1000 };
  return cachedToken.accessToken;
}

/** fetch() with the Drive OAuth bearer added. Used by tools/drift/publish.mjs's Drive client (revisions,
 *  in-place media upload, permission read-back), which must never go through googleDriveUploadVideo:
 *  that helper falls back to name matching and re-asserts "anyone" sharing. */
export async function googleDriveAuthorizedFetch(url, init = {}) {
  if (!googleDriveConfigured()) throw new Error('Google Drive is not configured');
  const token = await getAccessToken();
  return fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: 'Bearer ' + token } });
}

/** Google Sheets API v4 call with the Drive OAuth token (the drive scope covers Sheets). */
export async function googleSheetsApi(pathAndQuery, { method = 'GET', body } = {}) {
  if (!googleDriveConfigured()) throw new Error('Google Drive is not configured');
  const resp = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${pathAndQuery}`, {
    method,
    headers: { Authorization: `Bearer ${await getAccessToken()}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(`Sheets API HTTP ${resp.status}: ${(data.error?.message || '').split('. ')[0]}`);
  return data;
}

/** One tab of a Google Sheet as CSV text, read with the same Drive OAuth token (drive scope). */
export async function googleSheetCsv(spreadsheetId, gid) {
  if (!googleDriveConfigured()) throw new Error('Google Drive is not configured (GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET/GOOGLE_REFRESH_TOKEN missing from .env)');
  const url = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=csv&gid=${gid}`;
  for (let attempt = 0; ; attempt++) {
    const resp = await fetch(url, { headers: { Authorization: `Bearer ${await getAccessToken()}` } });
    if (resp.ok) return resp.text();
    // Google rate-limits rapid exports of several tabs (429); back off and retry a few times.
    if (resp.status === 429 && attempt < 4) { await new Promise((r) => setTimeout(r, 3000 * (attempt + 1))); continue; }
    throw new Error(`Sheet export failed for gid ${gid}: HTTP ${resp.status}`);
  }
}

/**
 * Upload a local video file to Drive, share it "Anyone with the link" as a viewer, and return the
 * shareable link.
 *
 * Re-renders REPLACE the existing Drive file's content in place (a new revision of the same file)
 * instead of creating a new file, so the file id and share link never change. That link is what's
 * embedded in the Circle training modules — keeping it stable is what makes an updated render show
 * up in Circle automatically. The existing file is found by `existingId` (the driveVideoId saved on
 * the script) first, then by exact filename in the module folder, for scripts whose saved id was
 * lost. Only when neither finds a live file is a new one created, in the Hadrius Academy folder's
 * subfolder for `module` (or the explicit GOOGLE_DRIVE_FOLDER_ID override, or "Other" if the module
 * isn't recognized).
 *
 * Simple (non-resumable) multipart upload — fine for walkthrough videos, which run well under
 * Drive's ~5GB ceiling for it.
 */
// createOnly (Motion publish, tools/motion-publish.mjs): a new file only. Its preflight found no file to replace, so a
// file with this name appearing since is refused instead of silently replaced. Classic callers never pass it.
export async function googleDriveUploadVideo(filePath, title, module, { existingId, createOnly = false } = {}) {
  if (!googleDriveConfigured()) throw new Error('Google Drive is not configured (GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET/GOOGLE_REFRESH_TOKEN missing from .env)');
  if (createOnly && existingId) throw new Error('createOnly cannot replace an existing file id.');
  const accessToken = await getAccessToken();
  const { folderId: overrideFolderId } = creds();
  const folderId = overrideFolderId || googleDriveFolderForModule(module);
  const fileName = `${title}.mp4`;

  let target = existingId ? await googleDriveGetLiveFile(existingId, accessToken) : null;
  if (!target) target = await googleDriveFindByName(fileName, folderId, accessToken);
  if (createOnly && target) throw new Error('A video with this name appeared on Google Drive after the publish was reviewed. Nothing was replaced.');

  // supportsAllDrives is a no-op for a plain My Drive folder but required for a Shared Drive
  // folder — cheap to always send.
  const url = target
    ? `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(target.id)}?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink`
    : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink';
  // Replacing: leave the file's name/folder alone (the Drive API rejects `parents` on an update, and
  // a rename or move isn't needed to keep the link working). Creating: name it and file it.
  const metadata = target ? {} : { name: fileName, parents: [folderId] };

  const buf = fs.readFileSync(filePath);
  const boundary = `hadrius-studio-${Date.now()}`;
  const preamble = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\nContent-Type: video/mp4\r\n\r\n`
  );
  const epilogue = Buffer.from(`\r\n--${boundary}--`);
  const body = Buffer.concat([preamble, buf, epilogue]);

  const uploadResp = await fetch(url, {
    method: target ? 'PATCH' : 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  });
  const file = await uploadResp.json();
  if (!uploadResp.ok) throw new Error(`Google Drive ${target ? 'update' : 'upload'} failed: ${file.error?.message || uploadResp.status}`);

  // Re-assert link sharing on replace too, in case someone tightened it by hand — a restricted file
  // would silently break every Circle embed pointing at it.
  await googleDriveShareAnyoneReader(file.id, accessToken);
  processedIds.delete(file.id); // new content — Drive has to process it again before it plays
  return {
    id: file.id,
    url: file.webViewLink || `https://drive.google.com/file/d/${file.id}/view?usp=sharing`,
    replaced: !!target,
  };
}

// Drive transcodes a video after every upload — including an in-place replace — and until that's
// done its share link shows "It's taking longer than expected to process this video". That can take
// anywhere from under a minute to 20+ when Drive is busy. videoMediaMetadata only appears once the
// video is actually playable, so it's the signal. A processed id stays processed until this bridge
// uploads new content to it (the upload above clears it), so only pending videos cost an API call.
const processedIds = new Set();

/** { [fileId]: true (playable) | false (still processing) | null (couldn't check) } */
export async function googleDriveProcessingStatus(ids) {
  const out = {};
  const pending = [...new Set(ids)].filter((id) => {
    if (processedIds.has(id)) { out[id] = true; return false; }
    return true;
  });
  if (!pending.length) return out;
  const accessToken = await getAccessToken();
  await Promise.all(pending.map(async (id) => {
    try {
      const r = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?supportsAllDrives=true&fields=videoMediaMetadata`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!r.ok) { out[id] = null; return; }
      const f = await r.json();
      out[id] = !!f.videoMediaMetadata;
      if (out[id]) processedIds.add(id);
    } catch { out[id] = null; }
  }));
  return out;
}

/** Drive file id from a share link like https://drive.google.com/file/d/<id>/view?... */
export function googleDriveIdFromUrl(url) {
  return String(url || '').match(/\/file\/d\/([\w-]+)/)?.[1] || null;
}

/** The file's metadata if it exists and isn't trashed, else null (deleted, trashed, or no access). */
async function googleDriveGetLiveFile(fileId, accessToken) {
  const resp = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=id,trashed,webViewLink`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (resp.status === 404) return null;
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(`Google Drive lookup failed: ${data.error?.message || resp.status}`);
  return data.trashed ? null : data;
}

/**
 * The existing video with exactly this filename in `folderId`, or null. If a video was uploaded
 * more than once (every render created a new file before this replaced in place), picks the OLDEST
 * copy — the first link handed out is the one most likely already embedded in Circle — and warns so
 * the duplicates can be cleaned up.
 */
async function googleDriveFindByName(fileName, folderId, accessToken) {
  const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const q = `name = '${esc(fileName)}' and '${esc(folderId)}' in parents and trashed = false`;
  const params = new URLSearchParams({
    q,
    fields: 'files(id,webViewLink,createdTime)',
    orderBy: 'createdTime',
    pageSize: '10',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });
  const resp = await fetch(`https://www.googleapis.com/drive/v3/files?${params}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(`Google Drive search failed: ${data.error?.message || resp.status}`);
  const files = data.files || [];
  if (files.length > 1) {
    console.warn(`[gdrive] ${files.length} copies of "${fileName}" in folder ${folderId}; updating the oldest (${files[0].id}). Others: ${files.slice(1).map((f) => f.id).join(', ')}`);
  }
  return files[0] || null;
}

async function googleDriveShareAnyoneReader(fileId, accessToken) {
  const resp = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}/permissions?supportsAllDrives=true`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'reader', type: 'anyone' }),
  });
  if (!resp.ok) {
    const data = await resp.json().catch(() => ({}));
    throw new Error(`Google Drive sharing failed: ${data.error?.message || resp.status}`);
  }
}

// ---- Recording screenshots ----
// A saved script carries its narration and captions, but the slides it renders from are PNGs the
// extension captured onto the recorder's own disk (out/_recordings/<recordingId>/). Mirroring them
// into Hadrius Academy/_recordings/<recordingId>/ is what lets a coworker load anyone's shared script
// and render it on their own machine. Files are named by the step's captureId (step_<id>.png), so a
// name already in the folder is the same capture — only missing names are uploaded.
const RECORDINGS_FOLDER_NAME = '_recordings';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const folderIdCache = new Map(); // `${parentId}/${name}` -> folder id

async function driveJson(url, init, what) {
  const resp = await fetch(url, init);
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(`Google Drive ${what} failed: ${data.error?.message || resp.status}`);
  return data;
}

async function findChildFolder(name, parentId, accessToken, { create }) {
  const key = `${parentId}/${name}`;
  if (folderIdCache.has(key)) return folderIdCache.get(key);
  const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const params = new URLSearchParams({
    q: `name = '${esc(name)}' and '${esc(parentId)}' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`,
    fields: 'files(id)', orderBy: 'createdTime', pageSize: '1',
    supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
  });
  const found = (await driveJson(`https://www.googleapis.com/drive/v3/files?${params}`,
    { headers: { Authorization: `Bearer ${accessToken}` } }, 'folder search')).files?.[0];
  let id = found?.id || null;
  if (!id && create) {
    id = (await driveJson('https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id', {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] }),
    }, 'folder create')).id;
  }
  if (id) folderIdCache.set(key, id);
  return id;
}

async function recordingFolder(recordingId, accessToken, { create }) {
  const root = await findChildFolder(RECORDINGS_FOLDER_NAME, HADRIUS_ACADEMY_FOLDER_ID, accessToken, { create });
  return root ? findChildFolder(recordingId, root, accessToken, { create }) : null;
}

async function listFolderFiles(folderId, accessToken) {
  const files = new Map();
  let pageToken;
  do {
    const params = new URLSearchParams({
      q: `'${folderId}' in parents and trashed = false`, fields: 'nextPageToken,files(id,name)',
      pageSize: '1000', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
      ...(pageToken ? { pageToken } : {}),
    });
    const data = await driveJson(`https://www.googleapis.com/drive/v3/files?${params}`,
      { headers: { Authorization: `Bearer ${accessToken}` } }, 'folder listing');
    for (const f of data.files || []) if (!files.has(f.name)) files.set(f.name, f.id);
    pageToken = data.nextPageToken;
  } while (pageToken);
  return files;
}

/** Upload whichever of `fileNames` exist in `localDir` but not yet in Drive. Returns the count sent. */
export async function googleDriveUploadRecording(recordingId, localDir, fileNames) {
  if (!googleDriveConfigured()) return 0;
  const present = fileNames.filter((n) => fs.existsSync(path.join(localDir, n)));
  if (!present.length) return 0;
  const accessToken = await getAccessToken();
  const folderId = await recordingFolder(recordingId, accessToken, { create: true });
  const remote = await listFolderFiles(folderId, accessToken);
  let sent = 0;
  for (const name of present) {
    if (remote.has(name)) continue;
    const boundary = `hadrius-studio-${Date.now()}`;
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, parents: [folderId] })}\r\n--${boundary}\r\nContent-Type: image/png\r\n\r\n`),
      fs.readFileSync(path.join(localDir, name)),
      Buffer.from(`\r\n--${boundary}--`),
    ]);
    await driveJson('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id', {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    }, `upload of ${name}`);
    sent++;
  }
  return sent;
}

/** Download whichever of `fileNames` are missing from `localDir` but present in Drive. Returns the count fetched. */
export async function googleDriveDownloadRecording(recordingId, localDir, fileNames) {
  if (!googleDriveConfigured()) return 0;
  const missing = fileNames.filter((n) => !fs.existsSync(path.join(localDir, n)));
  if (!missing.length) return 0;
  const accessToken = await getAccessToken();
  const folderId = await recordingFolder(recordingId, accessToken, { create: false });
  if (!folderId) return 0;
  const remote = await listFolderFiles(folderId, accessToken);
  fs.mkdirSync(localDir, { recursive: true });
  let got = 0;
  for (const name of missing) {
    const id = remote.get(name);
    if (!id) continue;
    const resp = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`,
      { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!resp.ok) throw new Error(`Google Drive download of ${name} failed: ${resp.status}`);
    const dest = path.join(localDir, name);
    fs.writeFileSync(`${dest}.part`, Buffer.from(await resp.arrayBuffer()));
    fs.renameSync(`${dest}.part`, dest);
    got++;
  }
  return got;
}

// ---- Create ✨ slide decks: the shared "Slide Decks" folder (Hadrius Academy/Slide Decks) ----
// Every finished deck is filed here as up to three files tied together by appProperties
// (hadriusDeck=1, deckId, kind=pptx|pdf|cover). The PowerPoint carries the deck's searchable
// metadata (title, request, module, audience, style, sections) as JSON in its description, so the
// extension's library is ONE folder listing, not a request per deck.
export const SLIDE_DECKS_FOLDER_ID = '1aMR971LkbSTwMn5psY5wKqsCuvPaGjd5';
// Inside it, decks are filed like the panel's Library groups: "Getting Started Guides", then one folder per
// module ("Other" when none); cover thumbnails go to "_covers" so people browsing Drive see only decks.
const DECK_GS_FOLDER = 'Getting Started Guides';
const DECK_COVERS_FOLDER = '_covers';

/** The Slide Decks subfolder a deck file belongs in (same rules as the panel's Library groups). */
export function deckFolderName(meta = {}, kind = 'pdf') {
  if (kind === 'cover') return DECK_COVERS_FOLDER;
  if (/getting\s+started/i.test(`${meta.title || ''} ${meta.request || ''}`)) return DECK_GS_FOLDER;
  // stored module names vary in case ("People oversight"): title-case so they share one folder
  return String(meta.module || 'Other').trim().toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) || 'Other';
}

/** Subfolders of Slide Decks: [{ id, name }]. */
async function deckSubfolders(accessToken) {
  const params = new URLSearchParams({
    q: `'${SLIDE_DECKS_FOLDER_ID}' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`,
    pageSize: '1000', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true', fields: 'files(id,name,createdTime)', orderBy: 'createdTime',
  });
  return (await driveJson(`https://www.googleapis.com/drive/v3/files?${params}`,
    { headers: { Authorization: `Bearer ${accessToken}` } }, 'deck folder listing')).files || [];
}

/** Id of the named Slide Decks subfolder, created on first use (the oldest wins if two exist). */
const deckFolderId = (accessToken, name) => findChildFolder(name, SLIDE_DECKS_FOLDER_ID, accessToken, { create: true });

/** Move a file into folderId (same id, so its links keep working). */
async function moveDriveFile(accessToken, file, folderId) {
  const from = (file.parents || []).filter((x) => x !== folderId);
  if ((file.parents || []).includes(folderId) && !from.length) return;
  const params = new URLSearchParams({ addParents: folderId, supportsAllDrives: 'true', fields: 'id,parents' });
  if (from.length) params.set('removeParents', from.join(','));
  await driveJson(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?${params}`,
    { method: 'PATCH', headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' }, body: '{}' }, 'deck file move');
}

/** File every deck already in Slide Decks into its group subfolder. dry: report only. Returns [{name, from, to}]. */
export async function googleDriveOrganizeDecks({ dry = false } = {}) {
  const accessToken = await getAccessToken();
  const files = await googleDriveListDeckFiles();
  const meta = new Map();
  for (const f of files) if (f.appProperties?.kind === 'pptx') { try { meta.set(f.appProperties.deckId, JSON.parse(f.description || '{}')); } catch { /* no metadata */ } }
  const names = new Map((await deckSubfolders(accessToken)).map((f) => [f.id, f.name]));
  const moves = [];
  for (const f of files) {
    const to = deckFolderName(meta.get(f.appProperties?.deckId) || {}, f.appProperties?.kind);
    const from = (f.parents || []).map((x) => (x === SLIDE_DECKS_FOLDER_ID ? '(top level)' : names.get(x) || x)).join(', ');
    if (from === to) continue;
    moves.push({ name: f.name, from, to });
    if (!dry) await moveDriveFile(accessToken, f, await deckFolderId(accessToken, to));
  }
  return moves;
}

async function resumableUpload(accessToken, metadata, filePath, mime, fileId) {
  const size = fs.statSync(filePath).size;
  // With fileId the upload replaces that file's content (files.update), so its link and sharing stay the same.
  const url = fileId
    ? `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=resumable&supportsAllDrives=true&fields=id,webViewLink`
    : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,webViewLink';
  const start = await fetch(url, {
    method: fileId ? 'PATCH' : 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': mime, 'X-Upload-Content-Length': String(size) },
    body: JSON.stringify(metadata),
  });
  if (!start.ok) { const d = await start.json().catch(() => ({})); throw new Error(`Google Drive upload start failed: ${d.error?.message || start.status}`); }
  const location = start.headers.get('location');
  const put = await fetch(location, { method: 'PUT', headers: { 'Content-Type': mime, 'Content-Length': String(size) }, body: fs.readFileSync(filePath) });
  const file = await put.json().catch(() => ({}));
  if (!put.ok) throw new Error(`Google Drive upload of ${path.basename(filePath)} failed: ${file.error?.message || put.status}`);
  return file;
}

/** Upload a finished deck. files: [{ path, kind: 'pptx'|'pdf'|'cover' }]. A rebuild of the same deckId updates
 *  the earlier upload's files in place, so links people already shared keep opening the current version. */
export async function googleDriveUploadDeck(deckId, files, meta) {
  if (!googleDriveConfigured()) throw new Error('Google Drive is not connected on this machine');
  const accessToken = await getAccessToken();
  const existing = await googleDriveListDeckFiles({ deckId });
  const out = {};
  const kept = new Set();
  const MIME = { pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', pdf: 'application/pdf', cover: 'image/png' };
  for (const f of files) {
    if (!f?.path || !fs.existsSync(f.path)) continue;
    const folderId = await deckFolderId(accessToken, deckFolderName(meta, f.kind));
    const metadata = {
      name: f.kind === 'cover' ? `${meta.title} (cover).png` : path.basename(f.path),
      parents: [folderId],
      appProperties: { hadriusDeck: '1', deckId, kind: f.kind },
      ...(f.kind === 'pptx' ? { description: JSON.stringify(meta).slice(0, 20000) } : {}),
    };
    const prev = existing.find((e) => e.appProperties?.kind === f.kind && !kept.has(e.id));
    let file = null;
    if (prev) {
      const { parents, ...update } = metadata;          // parents can't be set by files.update
      file = await resumableUpload(accessToken, update, f.path, MIME[f.kind], prev.id).catch(() => null);
      // a rebuild can change the deck's group (module, title): move the same file, keeping its link
      if (file?.id) await moveDriveFile(accessToken, prev, folderId).catch(() => {});
    }
    if (!file?.id) file = await resumableUpload(accessToken, metadata, f.path, MIME[f.kind]);
    kept.add(file.id);
    out[f.kind] = { id: file.id, url: file.webViewLink || `https://drive.google.com/file/d/${file.id}/view` };
  }
  // Drop whatever is left of the previous upload of this deck, but only once the new files are in.
  for (const old of existing) {
    if (kept.has(old.id)) continue;
    await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(old.id)}?supportsAllDrives=true`, { method: 'DELETE', headers: { Authorization: `Bearer ${accessToken}` } }).catch(() => {});
  }
  return out;
}

/** Every deck file in the Slide Decks folder and its group subfolders (optionally one deck's). */
export async function googleDriveListDeckFiles({ deckId } = {}) {
  if (!googleDriveConfigured()) throw new Error('Google Drive is not connected on this machine');
  const accessToken = await getAccessToken();
  const files = [];
  let pageToken;
  const folders = [SLIDE_DECKS_FOLDER_ID, ...(await deckSubfolders(accessToken)).map((f) => f.id)];
  const q = `(${folders.map((id) => `'${id}' in parents`).join(' or ')}) and trashed = false and appProperties has { key='hadriusDeck' and value='1' }`
    + (deckId ? ` and appProperties has { key='deckId' and value='${String(deckId).replace(/[^\w-]/g, '')}' }` : '');
  do {
    const params = new URLSearchParams({
      q, pageSize: '1000', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
      fields: 'nextPageToken,files(id,name,mimeType,size,createdTime,modifiedTime,description,appProperties,webViewLink,parents,owners(displayName,emailAddress),lastModifyingUser(displayName))',
      ...(pageToken ? { pageToken } : {}),
    });
    const resp = await fetch(`https://www.googleapis.com/drive/v3/files?${params}`, { headers: { Authorization: `Bearer ${accessToken}` } });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(`Google Drive listing failed: ${data.error?.message || resp.status}`);
    files.push(...(data.files || []));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return files;
}

/** Stream a Drive file's bytes (fetch Response) — the bridge pipes it to the panel. */
export async function googleDriveFetchFile(fileId) {
  const accessToken = await getAccessToken();
  const resp = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!resp.ok) throw new Error(`Google Drive download failed: ${resp.status}`);
  return resp;
}

/** Delete one deck's files from the shared folder. */
export async function googleDriveDeleteDeck(deckId) {
  const accessToken = await getAccessToken();
  const files = await googleDriveListDeckFiles({ deckId });
  for (const f of files) {
    const r = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(f.id)}?supportsAllDrives=true`, { method: 'DELETE', headers: { Authorization: `Bearer ${accessToken}` } });
    if (!r.ok && r.status !== 404) throw new Error(`Google Drive delete failed: ${r.status}`);
  }
  return files.length;
}

// ---- Motion publish (tools/motion-publish.mjs) ----
/** The video a publish titled `title` in `module` would replace by name, or null. Read-only (the same lookup
 *  googleDriveUploadVideo does). */
export async function googleDriveFindVideo(title, module) {
  if (!googleDriveConfigured()) return null;
  return googleDriveFindByName(`${title}.mp4`, creds().folderId || googleDriveFolderForModule(module), await getAccessToken());
}

/** Move a file to the Drive trash (restorable for 30 days): the undo of a publish that created the file. Read back. */
export async function googleDriveTrashFile(fileId, { authorizedFetch = googleDriveAuthorizedFetch } = {}) {
  const r = await authorizedFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=id,trashed`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.trashed) throw new Error(`Google Drive could not move the file to the trash: ${d.error?.message || r.status}`);
  return d;
}

// ---- Motion project bundles (tools/motion-bundle.mjs): Hadrius Academy/_motion/<name>/ ----
// One folder per video: files named <sha256><ext> that are only ever added, plus manifest.json, replaced in place (each
// earlier revision pinned keepForever first, so an earlier version can be made current again). Reads never create
// anything; every write checks canWrite (the designated publisher Mac). authorizedFetch is injectable for tests.
const MOTION_FOLDER_NAME = '_motion';
const MOTION_MIME = { '.png': 'image/png', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.wav': 'audio/wav', '.json': 'application/json' };
export function googleDriveMotionStore({ canWrite = () => false, authorizedFetch = googleDriveAuthorizedFetch, rootFolderId = HADRIUS_ACADEMY_FOLDER_ID, now = () => Date.now() } = {}) {
  const api = 'https://www.googleapis.com/drive/v3/files', up = 'https://www.googleapis.com/upload/drive/v3/files';
  const guard = () => { if (!canWrite()) throw new Error('This Mac is not the Motion publisher, so nothing was written to Google Drive.'); };
  const call = async (url, init, what) => { const r = await authorizedFetch(url, init); const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(`Google Drive ${what} failed: ${d.error?.message || r.status}`); return d; };
  const bytes = async (url, what) => { const r = await authorizedFetch(url, {}); if (!r.ok) throw new Error(`Google Drive ${what} failed: ${r.status}`); return Buffer.from(await r.arrayBuffer()); };
  const quote = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const list = async (query) => {
    const files = []; let pageToken;
    do {
      const params = new URLSearchParams({ q: query, fields: 'nextPageToken,files(id,name)', pageSize: '1000', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true', ...(pageToken ? { pageToken } : {}) });
      const page = await call(`${api}?${params}`, {}, 'Motion folder listing');
      files.push(...(page.files || [])); pageToken = page.nextPageToken;
    } while (pageToken);
    return files;
  };
  const uniqueFolder = async (name, parent, create) => {
    const matches = await list(`name = '${quote(name)}' and '${quote(parent)}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`);
    if (matches.length > 1) throw new Error('Google Drive has two Motion folders with the same name; they need a manual check.');
    if (matches.length) return matches[0].id;
    if (!create) return null;
    guard();
    return (await call(`${api}?supportsAllDrives=true&fields=id`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, parents: [parent], mimeType: 'application/vnd.google-apps.folder' }) }, 'Motion folder create')).id;
  };
  const folder = async (name, create) => { const root = await uniqueFolder(MOTION_FOLDER_NAME, rootFolderId, create); return root ? uniqueFolder(name, root, create) : null; };
  const seen = new Map();
  const names = async (name, fresh = false) => {
    const hit = seen.get(name);
    if (!fresh && hit && now() - hit.at < 30000) return hit.files;
    const id = await folder(name, false), files = new Map();
    for (const f of id ? await list(`'${quote(id)}' in parents and trashed = false`) : []) { if (files.has(f.name)) throw new Error('Google Drive has two Motion files with the same name; they need a manual check.'); files.set(f.name, f.id); }
    seen.set(name, { at: now(), files });
    return files;
  };
  const md5 = (buf) => crypto.createHash('md5').update(buf).digest('hex');
  const create = async (name, fileName, buf, mime) => {
    guard();
    const boundary = `hadrius-studio-${crypto.randomBytes(8).toString('hex')}`, parent = await folder(name, true);
    const body = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name: fileName, parents: [parent] })}\r\n--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`), buf, Buffer.from(`\r\n--${boundary}--`)]);
    const made = await call(`${up}?uploadType=multipart&supportsAllDrives=true&fields=id,md5Checksum,headRevisionId`, { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body }, `upload of ${fileName}`);
    seen.delete(name);
    if (made.md5Checksum !== md5(buf)) throw new Error(`Google Drive stored ${fileName} with different bytes than were sent.`);
    return made;
  };
  const replace = (fileId, buf, what) => { guard(); return call(`${up}/${encodeURIComponent(fileId)}?uploadType=media&supportsAllDrives=true&fields=id,headRevisionId,md5Checksum`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: buf }, what); };
  let writerTail = Promise.resolve();
  return {
    async withWriter(fn) {
      guard();
      const previous = writerTail; let release; writerTail = new Promise((r) => { release = r; });
      await previous; try { return await fn(); } finally { release(); }
    },
    async head(name) {
      const id = (await names(name, true)).get('manifest.json');
      if (!id) return null;
      const meta = await call(`${api}/${encodeURIComponent(id)}?supportsAllDrives=true&fields=id,headRevisionId,trashed`, {}, 'manifest lookup');
      if (meta.trashed) return null;
      let manifest;
      try { manifest = JSON.parse((await bytes(`${api}/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`, 'manifest download')).toString('utf8')); } catch (e) { if (/failed/.test(e.message)) throw e; throw new Error('The Motion manifest on Google Drive is not valid JSON.'); }
      const after = await call(`${api}/${encodeURIComponent(id)}?supportsAllDrives=true&fields=id,headRevisionId,trashed`, {}, 'manifest snapshot readback');
      if (after.trashed || after.headRevisionId !== meta.headRevisionId) throw new Error('The Motion manifest changed while it was being read; try again.');
      return { fileId: id, revisionId: meta.headRevisionId, manifest };
    },
    async has(name) { return new Set((await names(name, true)).keys()); },
    async putBlob(name, blob, filePath) { await create(name, blob, fs.readFileSync(filePath), MOTION_MIME[path.extname(blob)] || 'application/octet-stream'); },
    async readBlob(name, blob) { const id = (await names(name)).get(blob); if (!id) throw new Error('A bundle file is missing on Google Drive.'); return bytes(`${api}/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`, 'blob download'); },
    async getBlob(name, blob, dest) {
      const id = (await names(name)).get(blob);
      if (!id) throw new Error(`The project on Google Drive is missing one of its files (${blob}).`);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(`${dest}.part`, await bytes(`${api}/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`, `download of ${blob}`));
      fs.renameSync(`${dest}.part`, dest);
    },
    async putManifest(name, manifest, { fileId = null } = {}) {
      guard();
      const buf = Buffer.from(JSON.stringify(manifest, null, 1));
      if (!fileId) { const made = await create(name, 'manifest.json', buf, 'application/json'); return { fileId: made.id, revisionId: made.headRevisionId, previousRevisionId: null }; }
      const before = await call(`${api}/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=headRevisionId`, {}, 'manifest lookup');
      await call(`${api}/${encodeURIComponent(fileId)}/revisions/${encodeURIComponent(before.headRevisionId)}?fields=id,keepForever`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keepForever: true }) }, 'manifest revision keep');
      const after = await replace(fileId, buf, 'manifest update');
      if (after.md5Checksum && after.md5Checksum !== md5(buf)) throw new Error('Google Drive stored the manifest with different bytes than were sent.');
      seen.delete(name);
      return { fileId, revisionId: after.headRevisionId, previousRevisionId: before.headRevisionId };
    },
    async restoreManifest(name, { fileId, revisionId }) {
      guard();
      seen.delete(name);
      if (!revisionId) {
        const d = await call(`${api}/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=id,trashed`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) }, 'manifest trash');
        if (!d.trashed) throw new Error('Google Drive did not move the manifest to the trash.');
        return d;
      }
      return replace(fileId, await bytes(`${api}/${encodeURIComponent(fileId)}/revisions/${encodeURIComponent(revisionId)}?alt=media`, 'manifest revision download'), 'manifest restore');
    },
  };
}
