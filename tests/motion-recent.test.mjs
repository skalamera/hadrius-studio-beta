// Library "Recent videos" and Created / Updated columns: GET /motion/recent and GET /motion/times (tools/motion-recent.mjs)
// over a temp repo: drafts, saved projects, classic scripts recorded here / mirrored / downloaded, internal folders and
// unreadable entries; ordering by the last recording OR edit; the limit; the flag; who; and that a GET writes nothing.
// The bridge wiring is source-pinned (the bridge is never imported).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createMotionRecent, recentItems, videoTimes, motionEntry, clampLimit, lastActivity } from '../tools/motion-recent.mjs';

const REAL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = Date.now(), MIN = 60e3, HOUR = 3600e3, DAY = 864e5;
const at = (ms) => new Date(ms).toISOString();
const DRAFT = 'd0123456789ab';

function put(root, rel, value, mtime) {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, typeof value === 'string' ? value : JSON.stringify(value));
  if (mtime != null) fs.utimesSync(f, new Date(mtime), new Date(mtime));
}
const spec = (title, module) => ({ version: 2, engine: 'motion', module, scenes: [{ id: 'title', type: 'title', title }] });
function project(root, rel, { title, module = 'Marketing', recordedAt, mtime, recId = null, extra = {} }) {
  put(root, `${rel}/spec.json`, spec(title, module), mtime);
  put(root, `${rel}/script.json`, { name: path.basename(rel), title, module, createdAt: at(recordedAt), recording: { id: recId || crypto.randomUUID(), recordedAt: at(recordedAt) }, ...extra }, mtime);
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-recent-'));
  // a draft recorded a minute ago, its recording folder made here now (during the recording)
  const draftRec = crypto.randomUUID();
  fs.mkdirSync(path.join(root, 'out/_recordings', draftRec), { recursive: true });
  project(root, `out/_motion/_drafts/${DRAFT}`, { title: 'Fresh draft', recordedAt: NOW - MIN, mtime: NOW - MIN + 2000, recId: draftRec });
  // recorded 3 days ago, edited by ben an hour ago (review receipt + review.json at that time)
  project(root, 'out/_motion/Saved-Old', { title: 'Saved old', module: 'Branches', recordedAt: NOW - 3 * DAY, mtime: NOW - 3 * DAY });
  put(root, 'out/_motion/Saved-Old/review.json', { schema: 1, revision: 1, history: [], operations: { a: { kind: 'edit', status: 'done', at: at(NOW - HOUR), by: 'ben' } } }, NOW - HOUR);
  // recorded two hours ago, saved ten seconds later, never edited since (folder not from here: no recording folder)
  project(root, 'out/_motion/Saved-Fresh', { title: 'Saved fresh', recordedAt: NOW - 2 * HOUR, mtime: NOW - 2 * HOUR + 10e3 });
  // recorded 5 days ago, published by carol ten minutes ago
  project(root, 'out/_motion/Published', { title: 'Published one', recordedAt: NOW - 5 * DAY, mtime: NOW - 5 * DAY, extra: { pylonArticleId: 'art-1' } });
  put(root, 'out/_motion/Published/baseline.json', { schema: 1, engine: 'motion', status: 'live', publishedAt: at(NOW - 10 * MIN), publishedBy: 'carol' });
  // classic: recorded here two minutes ago (recording folder made now), saved 20 s later
  const hereRec = crypto.randomUUID();
  fs.mkdirSync(path.join(root, 'out/_recordings', hereRec), { recursive: true });
  put(root, 'scripts/Classic-Here.script.json', { name: 'Classic-Here', title: 'Classic here', module: 'Testing program', createdAt: at(NOW - 2 * MIN), updatedAt: at(NOW - 2 * MIN + 20e3), recording: { id: hereRec, recordedAt: at(NOW - 2 * MIN) } });
  // classic mirrored from a teammate: no recording folder on this Mac
  put(root, 'scripts/Classic-Mirror.script.json', { name: 'Classic-Mirror', title: 'Classic mirror', createdAt: at(NOW - 40 * DAY), updatedAt: at(NOW - 30 * MIN), recording: { id: crypto.randomUUID(), recordedAt: at(NOW - 30 * MIN) } });
  // classic whose recording was downloaded long after it was made (folder born now, recorded 30 days ago)
  const dlRec = crypto.randomUUID();
  fs.mkdirSync(path.join(root, 'out/_recordings', dlRec), { recursive: true });
  put(root, 'scripts/Classic-Downloaded.script.json', { name: 'Classic-Downloaded', title: 'Classic downloaded', createdAt: at(NOW - 30 * DAY), recording: { id: dlRec, recordedAt: at(NOW - 30 * DAY) } });
  // a classic script with the name of a Motion project: the Motion project stands for it
  put(root, 'scripts/Saved-Old.script.json', { name: 'Saved-Old', title: 'Saved old (classic copy)', createdAt: at(NOW), recording: { id: draftRec, recordedAt: at(NOW) } });
  // internal folders, unreadable and non-project entries: never listed
  for (const d of ['_chats', '_spend', '_repeat-x', '_revoice-test', '_operations', '_incoming', '_receipts', '_replaced', '.hidden']) project(root, `out/_motion/${d}`, { title: d, recordedAt: NOW, mtime: NOW });
  put(root, 'out/_motion/Broken/spec.json', '{not json'); put(root, 'out/_motion/Broken/script.json', '{nope');
  put(root, 'out/_motion/Staging-Only/script.json', { title: 'no spec yet', recording: { recordedAt: at(NOW) } });
  put(root, 'out/_motion/A-File', 'not a folder');
  project(root, 'out/_motion/_drafts/dNOTADRAFT', { title: 'bad id', recordedAt: NOW, mtime: NOW });
  put(root, 'scripts/garbage.script.json', '{{{');
  put(root, 'scripts/_internal.script.json', { name: '_internal', recording: { id: hereRec, recordedAt: at(NOW) } });
  return root;
}

function snapshot(root) {
  const out = {};
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name), st = fs.statSync(p);
    out[path.relative(root, p)] = e.isDirectory() ? `dir ${st.mtimeMs}` : `${st.size} ${st.mtimeMs} ${crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')}`;
    if (e.isDirectory()) walk(p); } };
  walk(root);
  return out;
}

async function serve(t, root, on = true) {
  const r = createMotionRecent({ REPO_ROOT: root, enabled: () => on, whoami: 'stephen' });
  const server = http.createServer((req, res) => { const u = new URL(req.url, 'http://x'); if (r.owns(u)) return r.handle(req, res, u); res.writeHead(404); res.end('{}'); });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => new Promise((ok) => server.close(ok)));
  return async (p, method = 'GET') => { const res = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { method }); return { status: res.status, body: await res.json() }; };
}

test('GET /motion/recent: drafts, saved and classic recorded here, newest recording OR edit first, with who and what happened', async (t) => {
  const root = fixture(); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const get = await serve(t, root);
  const r = await get('/motion/recent');
  assert.equal(r.status, 200); assert.equal(r.body.ok, true); assert.equal(r.body.enabled, true); assert.equal(r.body.me, 'stephen');
  const rows = r.body.items.map((i) => [i.id, i.kind, i.lastActivity, i.lastActivityBy]);
  assert.deepEqual(rows, [
    [DRAFT, 'draft', 'recorded', 'stephen'],            // recorded a minute ago, here
    ['Classic-Here', 'classic', 'recorded', 'stephen'], // recorded here 2 minutes ago (its save 20 s later is part of it)
    ['Published', 'saved', 'published', 'carol'],       // recorded 5 days ago, published 10 minutes ago (the last change)
    ['Saved-Old', 'saved', 'edited', 'ben'],            // recorded 3 days ago, edited an hour ago: above a 2-hour-old recording
    ['Saved-Fresh', 'saved', 'recorded', null],         // recorded 2 hours ago; no recording folder here, so nobody named
  ]);
  const by = Object.fromEntries(r.body.items.map((i) => [i.id, i]));
  assert.deepEqual(by[DRAFT], { id: DRAFT, kind: 'draft', engine: 'motion', title: 'Fresh draft', module: 'Marketing', recordedAt: at(NOW - MIN), createdAt: at(NOW - MIN),
    updatedAt: by[DRAFT].updatedAt, recordedBy: 'stephen', recordedByThisMac: true, createdBy: 'stephen', updatedBy: null, published: false, open: { editor: DRAFT },
    lastActivity: 'recorded', lastActivityAt: at(NOW - MIN), lastActivityBy: 'stephen' });
  assert.equal(by['Classic-Here'].engine, 'classic'); assert.equal(by['Classic-Here'].published, null); assert.deepEqual(by['Classic-Here'].open, { editor: 'Classic-Here' });
  assert.equal(by.Published.published, true); assert.equal(by.Published.lastActivityAt, at(NOW - 10 * MIN));
  assert.equal(by['Saved-Old'].title, 'Saved old'); assert.equal(by['Saved-Old'].module, 'Branches'); assert.equal(by['Saved-Old'].published, false);
  assert.equal(by['Saved-Old'].recordedAt, at(NOW - 3 * DAY)); assert.ok(Math.abs(Date.parse(by['Saved-Old'].lastActivityAt) - (NOW - HOUR)) < 1000);
  assert.equal(by['Saved-Fresh'].recordedBy, null); assert.equal(by['Saved-Fresh'].recordedByThisMac, false);
  const ids = r.body.items.map((i) => i.id).join(' ');
  for (const never of ['Classic-Mirror', 'Classic-Downloaded', '_chats', '_spend', '_repeat-x', '_revoice-test', '_operations', 'Broken', 'Staging-Only', 'A-File', 'dNOTADRAFT', '_internal', 'garbage']) assert.ok(!ids.includes(never), never);
});

test('limit: default 5, clamped to 1..20, nonsense is the default', async (t) => {
  const root = fixture(); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const get = await serve(t, root);
  assert.deepEqual((await get('/motion/recent?limit=2')).body.items.map((i) => i.id), [DRAFT, 'Classic-Here']);
  assert.equal((await get('/motion/recent?limit=0')).body.items.length, 1);
  assert.equal((await get('/motion/recent?limit=99')).body.items.length, 5);   // only 5 qualify
  assert.equal((await get('/motion/recent?limit=abc')).body.items.length, 5);
  assert.deepEqual([clampLimit(undefined), clampLimit(null), clampLimit(''), clampLimit('3'), clampLimit('0'), clampLimit('-4'), clampLimit('50'), clampLimit('2.5'), clampLimit('x')], [5, 5, 5, 3, 1, 1, 20, 5, 5]);
  // more than 5 qualify: the limit cuts, newest first
  for (let i = 0; i < 25; i++) project(root, `out/_motion/Extra-${String(i).padStart(2, '0')}`, { title: `Extra ${i}`, recordedAt: NOW - 30 * DAY - i * MIN, mtime: NOW - 30 * DAY - i * MIN });
  assert.equal((await get('/motion/recent')).body.items.length, 5);
  const twenty = (await get('/motion/recent?limit=20')).body.items;
  assert.equal(twenty.length, 20);
  assert.ok(twenty.every((x, i) => !i || Date.parse(twenty[i - 1].lastActivityAt) >= Date.parse(x.lastActivityAt)));
});

test('edit vs record: the later of the two orders the list and names the row; a save right after recording is not an edit', () => {
  assert.deepEqual(lastActivity({ recordedAt: at(NOW - HOUR), updatedAt: at(NOW - HOUR + 30e3), recordedBy: 'a', updatedBy: 'b' }), { lastActivity: 'recorded', lastActivityAt: at(NOW - HOUR), lastActivityBy: 'a' });
  assert.deepEqual(lastActivity({ recordedAt: at(NOW - HOUR), updatedAt: at(NOW - HOUR + 2 * MIN), recordedBy: 'a', updatedBy: 'b' }), { lastActivity: 'edited', lastActivityAt: at(NOW - HOUR + 2 * MIN), lastActivityBy: 'b' });
  assert.deepEqual(lastActivity({ recordedAt: null, updatedAt: at(NOW) }), { lastActivity: 'edited', lastActivityAt: at(NOW), lastActivityBy: null });
  assert.deepEqual(lastActivity({ recordedAt: null, updatedAt: null }), { lastActivity: null, lastActivityAt: null, lastActivityBy: null });
  // re-editing an old recording moves it to the top
  const root = fixture();
  try {
    put(root, 'out/_motion/Saved-Fresh/review.json', { schema: 1, revision: 2, history: [], operations: { z: { kind: 'edit', status: 'done', at: at(NOW), by: 'dana' } } }, NOW);
    const top = recentItems(root, { whoami: 'stephen' })[0];
    assert.deepEqual([top.id, top.lastActivity, top.lastActivityBy], ['Saved-Fresh', 'edited', 'dana']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('published: a publish (new or in place) that is the last change reads published; a later edit or an unpublish reads edited', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-recent-pub-'));
  try {
    // like a real publish in place: the linked save at T, the publish starts 13 s later and finishes (baseline.json) 85 s later
    const T = NOW - HOUR, dir = path.join(root, 'out/_motion/Lesson');
    project(root, 'out/_motion/Lesson', { title: 'Lesson', recordedAt: T - 20 * MIN, mtime: T });
    put(root, 'out/_motion/Lesson/review.json', { schema: 1, revision: 3, history: [], operations: { s: { kind: 'save', status: 'done', at: at(T), by: 'stephen' } } }, T);
    put(root, 'out/_motion/Lesson/render.json', { renderedAt: at(T - 20e3) }, T);
    put(root, 'out/_motion/Lesson/replaces.json', { schema: 1, name: 'Lesson' }, T);
    put(root, 'out/_motion/Lesson/baseline.json', { schema: 1, engine: 'motion', status: 'live', publishedAt: at(T + 13e3), publishedBy: 'stephen', drive: { fileId: 'same' } }, T + 98e3);
    let row = recentItems(root, { whoami: 'stephen' })[0];
    assert.deepEqual([row.id, row.lastActivity, row.lastActivityAt, row.lastActivityBy], ['Lesson', 'published', at(T + 13e3), 'stephen']);
    assert.equal('publishedLast' in row, false, 'an internal field never reaches the route');
    // an edit after the publish: edited
    put(root, 'out/_motion/Lesson/review.json', { schema: 1, revision: 4, history: [], operations: { e: { kind: 'edit', status: 'done', at: at(T + 10 * MIN), by: 'ben' } } }, T + 10 * MIN);
    row = recentItems(root, { whoami: 'stephen' })[0];
    assert.deepEqual([row.lastActivity, row.lastActivityBy], ['edited', 'ben']);
    // unpublished (no live baseline): never published
    put(root, 'out/_motion/Lesson/review.json', { schema: 1, revision: 3, history: [], operations: {} }, T);
    put(root, 'out/_motion/Lesson/baseline.json', { schema: 1, engine: 'motion', status: 'unpublished', publishedAt: at(T + 13e3), publishedBy: 'stephen' }, T + 98e3);
    assert.equal(recentItems(root, { whoami: 'stephen' })[0].lastActivity, 'edited');
    assert.equal(motionEntry(root, dir, 'Lesson', 'saved', {}).published, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('who: an editor is named only when their change is the last one; a later render (no name) leaves Updated by unknown', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-recent-who-'));
  try {
    project(root, 'out/_motion/V', { title: 'V', recordedAt: NOW - DAY, mtime: NOW - 2 * HOUR });
    put(root, 'out/_motion/V/review.json', { schema: 1, operations: { a: { kind: 'edit', at: at(NOW - 2 * HOUR), by: 'ben' }, b: { kind: 'edit', at: at(NOW - 3 * HOUR) } } }, NOW - 2 * HOUR);
    const dir = path.join(root, 'out/_motion/V');
    assert.equal(motionEntry(root, dir, 'V', 'saved', { whoami: 'me' }).updatedBy, 'ben');
    put(root, 'out/_motion/V/render.json', { renderedAt: at(NOW - HOUR) });
    const e = motionEntry(root, dir, 'V', 'saved', { whoami: 'me' });
    assert.equal(e.updatedAt, at(NOW - HOUR)); assert.equal(e.updatedBy, null);
    put(root, 'out/_motion/V/open.json', { how: 'converted', at: at(NOW - HOUR + 1000), by: 'erin' });
    assert.equal(motionEntry(root, dir, 'V', 'saved', { whoami: 'me' }).updatedBy, 'erin');
    // 'unknown' (the bridge's fallback name) is never shown as a person
    put(root, 'out/_motion/V/open.json', { how: 'converted', at: at(NOW - HOUR + 1000), by: 'unknown' });
    assert.equal(motionEntry(root, dir, 'V', 'saved', { whoami: 'me' }).updatedBy, null);
    // no recording folder here and no recording.by: recorded by nobody known, even with whoami
    assert.equal(motionEntry(root, dir, 'V', 'saved', { whoami: 'me' }).recordedBy, null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('GET /motion/times: created / updated / who for saved Motion projects and every local classic script', async (t) => {
  const root = fixture(); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const get = await serve(t, root);
  const r = await get('/motion/times');
  assert.equal(r.status, 200); assert.equal(r.body.enabled, true);
  const it = r.body.items;
  assert.deepEqual(Object.keys(it).sort(), ['Classic-Downloaded', 'Classic-Here', 'Classic-Mirror', 'Published', 'Saved-Fresh', 'Saved-Old']);
  assert.equal(it['Saved-Old'].kind, 'saved'); assert.equal(it['Saved-Old'].createdAt, at(NOW - 3 * DAY)); assert.equal(it['Saved-Old'].updatedBy, 'ben');
  assert.equal(it.Published.updatedAt, at(NOW - 10 * MIN)); assert.equal(it.Published.updatedBy, 'carol');
  assert.deepEqual(it['Classic-Mirror'], { kind: 'classic', createdAt: at(NOW - 40 * DAY), updatedAt: at(NOW - 30 * MIN), recordedAt: null, createdBy: null, updatedBy: null, recordedBy: null, recordedByThisMac: false });
  assert.equal(it['Classic-Here'].recordedBy, 'stephen'); assert.equal(it['Classic-Here'].recordedByThisMac, true); assert.equal(it['Classic-Here'].createdBy, 'stephen');
  assert.equal(it['Classic-Downloaded'].recordedAt, null); assert.equal(it['Classic-Downloaded'].recordedBy, null);
  assert.deepEqual(videoTimes(root, { whoami: 'stephen' }), it);
});

test('flag off: enabled false and nothing listed; only GET is served', async (t) => {
  const root = fixture(); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const off = await serve(t, root, false);
  assert.deepEqual((await off('/motion/recent')).body, { ok: true, enabled: false, items: [] });
  assert.deepEqual((await off('/motion/times')).body, { ok: true, enabled: false, items: {} });
  const on = await serve(t, root, true);
  for (const m of ['POST', 'DELETE']) { const r = await on('/motion/recent', m); assert.equal(r.status, 405); assert.equal(r.body.ok, false); }
  const r = createMotionRecent({ REPO_ROOT: root, enabled: () => true });
  assert.equal(r.owns(new URL('http://x/motion/recent')), true); assert.equal(r.owns(new URL('http://x/motion/times')), true);
  assert.equal(r.owns(new URL('http://x/motion/open')), false); assert.equal(r.owns(new URL('http://x/motion/recent-video')), false);
});

test('a GET writes nothing: every file and folder is byte-identical (and no new ones) after many reads', async (t) => {
  const root = fixture(); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const get = await serve(t, root);
  const before = snapshot(root);
  for (const p of ['/motion/recent', '/motion/recent?limit=20', '/motion/times', '/motion/recent?limit=1']) assert.equal((await get(p)).status, 200);
  recentItems(root, { limit: 20, whoami: 'x' }); videoTimes(root);
  assert.deepEqual(snapshot(root), before);
});

test('source-pinned: the module never writes, and the bridge mounts it first under /motion behind KBS_STUDIO_V2 with whoami', () => {
  const mod = fs.readFileSync(path.join(REAL, 'tools/motion-recent.mjs'), 'utf8');
  assert.doesNotMatch(mod, /\b(writeFile|writeFileSync|mkdir|mkdirSync|rmSync|rm\(|renameSync|appendFile|utimes|copyFile|unlink|spawn|exec|fetch\()/);
  assert.doesNotMatch(mod, /ffprobe\s*\(|child_process/);
  const bridge = fs.readFileSync(path.join(REAL, 'tools/ai-bridge.mjs'), 'utf8');
  assert.match(bridge, /^import \{ createMotionRecent \} from '\.\/motion-recent\.mjs';$/m);
  assert.match(bridge, /const motionRecent = createMotionRecent\(\{ REPO_ROOT, enabled: studioV2On, whoami: WHOAMI \}\);/);
  const block = bridge.slice(bridge.indexOf("if (u.pathname === '/motion' || u.pathname.startsWith('/motion/')) {"));
  const iRecent = block.indexOf('if (motionRecent.owns(u)) return motionRecent.handle(req, res, u);'), iChat = block.indexOf('if (motionChat.owns(u))');
  assert.ok(iRecent > 0 && iRecent < iChat, 'mounted before every other /motion handler');
  // the review receipts name this Mac's user; /pylon/articles carries the article's and the library's times
  assert.match(bridge, /createMotionReview\(\{\s*studio: motionStudio, REPO_ROOT, enabled: studioV2On, whoami: WHOAMI,/);
  assert.match(bridge, /createdAt: article\.created_at \|\| null, editedAt: article\.last_edited_at \|\| null, libraryUpdatedAt: linked\?\.libraryUpdatedAt \|\| null, libraryUpdatedBy: linked\?\.libraryUpdatedBy \|\| null,/);
  assert.match(bridge, /libraryUpdated\.set\(sName, \{ at: item\.updated_at, by: item\.updated_by \|\| null \}\)/);
  const pkg = JSON.parse(fs.readFileSync(path.join(REAL, 'package.json'), 'utf8'));
  assert.match(pkg.scripts.check, /node --check tools\/motion-recent\.mjs/);
});

test('M8 release: Motion Studio is on unless KBS_STUDIO_V2 is 0/false/off/no', () => {
  const bridge = fs.readFileSync(new URL('../tools/ai-bridge.mjs', import.meta.url), 'utf8');
  assert.match(bridge, /const studioV2On = \(\) => !\/\^\(0\|false\|off\|no\)\$\/i\.test\(String\(repoEnv\('KBS_STUDIO_V2'\) \?\? ''\)\.trim\(\)\);/);
  assert.doesNotMatch(bridge, /repoEnv\('KBS_STUDIO_V2'\) === '1'/);
});
