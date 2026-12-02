// M6 Task 7A: googleDriveMotionStore over an injected Drive transport (no network, no credentials).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { googleDriveMotionStore, googleDriveTrashFile } from '../tools/gdrive.mjs';
import { uploadBundle, downloadBundle } from '../tools/motion-bundle.mjs';

const md5 = (b) => crypto.createHash('md5').update(b).digest('hex');
const ROOT = 'ACADEMY';
// A small Drive: files { id, name, parents, mimeType, trashed, revisions: [{ id, bytes, keepForever }] }.
function fakeDrive() {
  const files = new Map(); let seq = 0;
  const calls = [];
  const mk = (meta, bytes = null) => { const id = `F${++seq}`; files.set(id, { id, ...meta, trashed: false, revisions: bytes ? [{ id: `v${++seq}`, bytes, keepForever: false }] : [] }); return files.get(id); };
  const res = (status, body) => ({ ok: status < 300, status, json: async () => body, arrayBuffer: async () => { const b = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); } });
  const head = (f) => f.revisions.at(-1);
  async function fetch(url, init = {}) {
    const u = new URL(url), method = init.method || 'GET';
    calls.push([method, u.pathname + (u.searchParams.get('uploadType') ? `?uploadType=${u.searchParams.get('uploadType')}` : u.searchParams.get('alt') ? '?alt=media' : '')]);
    const m = /^\/(upload\/)?drive\/v3\/files(?:\/([^/]+))?(?:\/revisions\/([^/]+))?$/.exec(u.pathname);
    if (!m) return res(404, { error: { message: 'no route' } });
    const [, upload, id, rev] = m;
    const f = id ? files.get(decodeURIComponent(id)) : null;
    if (id && !f) return res(404, { error: { message: 'File not found' } });
    if (!id && method === 'GET') {
      const q = u.searchParams.get('q');
      let out = [...files.values()].filter((x) => !x.trashed);
      const name = /name = '([^']*)'/.exec(q), parent = /'([^']*)' in parents/.exec(q);
      if (name) out = out.filter((x) => x.name === name[1]);
      if (parent) out = out.filter((x) => x.parents.includes(parent[1]));
      if (/mimeType = 'application\/vnd.google-apps.folder'/.test(q)) out = out.filter((x) => x.mimeType === 'application/vnd.google-apps.folder');
      return res(200, { files: out.map((x) => ({ id: x.id, name: x.name })) });
    }
    if (!id && method === 'POST' && !upload) { const meta = JSON.parse(init.body); return res(200, { id: mk(meta).id }); }
    if (!id && method === 'POST' && upload) {
      const body = Buffer.from(init.body), boundary = /boundary=(.+)$/.exec(init.headers['Content-Type'])[1];
      const text = body.toString('latin1'), first = text.indexOf('\r\n\r\n') + 4, metaEnd = text.indexOf(`\r\n--${boundary}`, first);
      const meta = JSON.parse(text.slice(first, metaEnd)), second = text.indexOf('\r\n\r\n', metaEnd) + 4, end = text.lastIndexOf(`\r\n--${boundary}--`);
      const bytes = body.subarray(second, end), made = mk({ ...meta, mimeType: 'blob' }, Buffer.from(bytes));
      return res(200, { id: made.id, md5Checksum: md5(bytes), headRevisionId: head(made).id });
    }
    if (rev && method === 'PATCH') { const r = f.revisions.find((x) => x.id === decodeURIComponent(rev)); Object.assign(r, JSON.parse(init.body)); return res(200, { id: r.id, keepForever: r.keepForever }); }
    if (rev && u.searchParams.get('alt') === 'media') return res(200, f.revisions.find((x) => x.id === decodeURIComponent(rev)).bytes);
    if (upload && method === 'PATCH') { const bytes = Buffer.from(init.body); f.revisions.push({ id: `v${++seq}`, bytes, keepForever: false }); return res(200, { id: f.id, headRevisionId: head(f).id, md5Checksum: md5(bytes) }); }
    if (method === 'PATCH') { Object.assign(f, JSON.parse(init.body)); return res(200, { id: f.id, trashed: f.trashed }); }
    if (u.searchParams.get('alt') === 'media') return res(200, head(f).bytes);
    return res(200, { id: f.id, headRevisionId: head(f)?.id, trashed: f.trashed });
  }
  const root = mk({ name: 'Hadrius Academy', parents: [], mimeType: 'application/vnd.google-apps.folder' });
  root.id = ROOT; files.delete('F1'); files.set(ROOT, root);
  return { files, calls, fetch, mk, writes: () => calls.filter(([m]) => m !== 'GET') };
}
const P = 'out/_motion/Demo';
function mac(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-gdrive-')), dir = path.join(root, P);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const w = (rel, data) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };
  return { root, dir, w };
}
function fill(m, extra = '') {
  m.w('spec.json', JSON.stringify({ version: 2, engine: 'motion', name: 'Demo', scenes: [{ id: 's01', type: 'step', image: `${P}/assets/slides/s01.png` }], extra }));
  m.w('script.json', JSON.stringify({ name: 'Demo', steps: [{ motionSceneId: 's01', motionCapture: 'assets/captures/a.png' }] }));
  m.w('review.json', JSON.stringify({ schema: 1, revision: 1, nextScene: 2, history: [], operations: {} }));
  m.w('assets/slides/s01.png', 'PNG'); m.w('assets/captures/a.png', 'RAW');
}

test('reading an absent project lists folders only: no folder, file or permission is ever created', async () => {
  const d = fakeDrive(), store = googleDriveMotionStore({ canWrite: () => true, authorizedFetch: d.fetch, rootFolderId: ROOT });
  assert.equal(await store.head('Demo'), null);
  assert.deepEqual([...(await store.has('Demo'))], []);
  assert.deepEqual(d.writes(), []);
});

test('every write checks the publisher guard, including direct putManifest/restoreManifest callers', async (t) => {
  const d = fakeDrive(), store = googleDriveMotionStore({ canWrite: () => false, authorizedFetch: d.fetch, rootFolderId: ROOT }), m = mac(t); fill(m);
  await assert.rejects(() => store.withWriter(async () => 1), /not the Motion publisher/);
  await assert.rejects(() => store.putManifest('Demo', { a: 1 }), /not the Motion publisher/);
  await assert.rejects(() => store.restoreManifest('Demo', { fileId: 'X', revisionId: null }), /not the Motion publisher/);
  await assert.rejects(() => store.putBlob('Demo', 'b.png', path.join(m.dir, 'spec.json')), /not the Motion publisher/);
  assert.deepEqual(d.writes(), []);
});

test('a bundle round-trips through the Drive transport; a manifest replace pins the old revision first; restore re-uploads its bytes to the same id', async (t) => {
  const d = fakeDrive(), store = googleDriveMotionStore({ canWrite: () => true, authorizedFetch: d.fetch, rootFolderId: ROOT });
  const a = mac(t), b = mac(t); fill(a);
  const first = await uploadBundle({ dir: a.dir, name: 'Demo', store, by: 'stephen' });
  assert.equal(first.ok, true, first.error);
  const got = await downloadBundle({ dir: b.dir, name: 'Demo', store });
  assert.equal(got.ok, true, got.error);
  assert.equal(fs.readFileSync(path.join(b.dir, 'assets/captures/a.png'), 'utf8'), 'RAW');
  fill(a, 'v2');
  d.calls.length = 0;
  const second = await uploadBundle({ dir: a.dir, name: 'Demo', store, by: 'stephen' });
  assert.equal(second.ok, true, second.error);
  const keep = d.calls.findIndex(([mm, p]) => mm === 'PATCH' && /\/revisions\//.test(p)), media = d.calls.findIndex(([mm, p]) => mm === 'PATCH' && /uploadType=media/.test(p));
  assert.ok(keep >= 0 && media > keep, JSON.stringify(d.calls));
  const manifestFile = d.files.get(second.fileId);
  assert.equal(manifestFile.revisions[0].keepForever, true);
  d.calls.length = 0;
  await store.restoreManifest('Demo', { fileId: second.fileId, revisionId: second.previousRevisionId });
  assert.deepEqual(d.calls.map(([mm, p]) => [mm, p.replace(/\b(F\d+|v\d+)\b/g, 'X').replace('/drive/X/', '/drive/v3/')]), [['GET', '/drive/v3/files/X/revisions/X?alt=media'], ['PATCH', '/upload/drive/v3/files/X?uploadType=media']]);
  assert.equal((await store.head('Demo')).manifest.contentSha256, first.contentSha256);
  // The first-ever manifest has no earlier revision: its undo moves it to the trash.
  await store.restoreManifest('Demo', { fileId: second.fileId, revisionId: null });
  assert.equal(await store.head('Demo'), null);
});

test('duplicate folders or names, and a manifest that changes during a read, are holds', async () => {
  const d = fakeDrive(), store = googleDriveMotionStore({ canWrite: () => true, authorizedFetch: d.fetch, rootFolderId: ROOT });
  const motion = d.mk({ name: '_motion', parents: [ROOT], mimeType: 'application/vnd.google-apps.folder' });
  d.mk({ name: 'Demo', parents: [motion.id], mimeType: 'application/vnd.google-apps.folder' });
  d.mk({ name: 'Demo', parents: [motion.id], mimeType: 'application/vnd.google-apps.folder' });
  await assert.rejects(() => store.head('Demo'), /two Motion folders/);
  const d2 = fakeDrive(), s2 = googleDriveMotionStore({ canWrite: () => true, authorizedFetch: async (url, init) => {
    const r = await d2.fetch(url, init);
    if (/alt=media/.test(url) && !/revisions/.test(url)) { const man = [...d2.files.values()].find((f) => f.name === 'manifest.json'); man.revisions.push({ id: 'vX', bytes: Buffer.from('{}'), keepForever: false }); }
    return r;
  }, rootFolderId: ROOT });
  const m2 = d2.mk({ name: '_motion', parents: [ROOT], mimeType: 'application/vnd.google-apps.folder' });
  const f2 = d2.mk({ name: 'Demo', parents: [m2.id], mimeType: 'application/vnd.google-apps.folder' });
  d2.mk({ name: 'manifest.json', parents: [f2.id] }, Buffer.from('{"schema":1}'));
  await assert.rejects(() => s2.head('Demo'), /changed while it was being read/);
});

test('trashing a created video is read back', async () => {
  const d = fakeDrive(), f = d.mk({ name: 'Demo.mp4', parents: [ROOT] }, Buffer.from('mp4'));
  assert.deepEqual(await googleDriveTrashFile(f.id, { authorizedFetch: d.fetch }), { id: f.id, trashed: true });
  await assert.rejects(() => googleDriveTrashFile('NOPE', { authorizedFetch: d.fetch }), /could not move the file to the trash/);
});
