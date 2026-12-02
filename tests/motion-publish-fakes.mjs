// In-memory stand-ins for M6 tests (no network): the Drive folder a Motion bundle lives in (googleDriveMotionStore).
import fs from 'node:fs';

export function memoryStore({ canWrite = () => true } = {}) {
  const folders = new Map();                     // name -> { blobs: Map<name, Buffer>, revisions: [manifest text], trashed, puts }
  const at = (name) => { if (!folders.has(name)) folders.set(name, { blobs: new Map(), revisions: [], trashed: false, puts: 0 }); return folders.get(name); };
  const write = () => { if (!canWrite()) throw new Error('This Mac is not the Motion publisher.'); };
  let tail = Promise.resolve();
  const store = {
    folders, reads: 0, writes: 0,
    async withWriter(fn) { write(); const previous = tail; let release; tail = new Promise((r) => { release = r; }); await previous; try { return await fn(); } finally { release(); } },
    async head(name) { store.reads++; const f = folders.get(name); return !f || !f.revisions.length || f.trashed ? null : { fileId: `M-${name}`, revisionId: `r${f.revisions.length}`, manifest: JSON.parse(f.revisions.at(-1)) }; },
    async has(name) { return new Set(folders.get(name)?.blobs.keys() || []); },
    async putBlob(name, blob, file) { write(); store.writes++; at(name).blobs.set(blob, fs.readFileSync(file)); at(name).puts++; },
    async readBlob(name, blob) { const b = folders.get(name)?.blobs.get(blob); if (!b) throw new Error('Bundle blob is missing.'); return Buffer.from(b); },
    async getBlob(name, blob, dest) { const b = folders.get(name)?.blobs.get(blob); if (!b) throw new Error(`missing ${blob}`); fs.writeFileSync(dest, b); },
    async putManifest(name, manifest) {
      write(); store.writes++;
      const f = at(name), previousRevisionId = f.revisions.length && !f.trashed ? `r${f.revisions.length}` : null;
      f.revisions.push(JSON.stringify(manifest)); f.trashed = false;
      return { fileId: `M-${name}`, revisionId: `r${f.revisions.length}`, previousRevisionId };
    },
    async restoreManifest(name, { revisionId }) { write(); store.writes++; const f = at(name); if (!revisionId) f.trashed = true; else f.revisions.push(f.revisions[Number(revisionId.slice(1)) - 1]); },
  };
  return store;
}
