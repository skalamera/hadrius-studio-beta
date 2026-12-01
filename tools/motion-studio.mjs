// Hadrius Studio Motion: bridge endpoints under /motion, and the per-project gate every Motion writer shares.
// Owns out/_motion/<name>/spec.json, serves the live preview, and runs tools/motion-render.mjs.
// Requests carry wording, numbers and boxes; every file this module reads or serves comes from the saved spec.
//
// The gate (main plan §10.1 item 3): reserve(id, kind) hands out an unforgeable in-process reservation, one per
// project at a time; persistSpec writes only under the live reservation for that project. For a version 2 project
// the review service (M3) is the only writer, so this module's spec-edit route refuses it, and a render never
// voices an edited line of it (the review voices lines; the render waits for a stable revision).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { buildSpecForVideo, adoptAssets, validateSpecEdit, specVersion, narrationEdits } from './motion-spec.mjs';
import { buildPageSpec, playerHtml } from './motion-page.mjs';

const FONT = /^Satoshi-(Regular|Medium|Bold)\.otf$/;
const SAFE_NAME = /^[\w.-]+$/;
const safeName = (name) => typeof name === 'string' && SAFE_NAME.test(name) && !name.startsWith('.');
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const readBody = (req) => new Promise((resolve, reject) => {
  let data = '';
  req.on('data', (c) => { data += c; if (data.length > 2e6) { reject(new Error('request too large')); req.destroy(); } });
  req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('invalid JSON')); } });
  req.on('error', reject);
});
function sendFile(req, res, file, type) {
  if (!fs.existsSync(file)) return send(res, 404, { ok: false, error: 'not found' });
  const size = fs.statSync(file).size, range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  const head = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
  if (range && (range[1] || range[2])) {
    const start = range[1] ? parseInt(range[1], 10) : 0, end = range[2] ? Math.min(parseInt(range[2], 10), size - 1) : size - 1;
    res.writeHead(206, { ...head, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...head, 'Content-Length': size });
  return fs.createReadStream(file).pipe(res);
}

export const parseProgress = (line) => { const m = /\[motion\] (\d+)\/(\d+) frames$/.exec(line.trim()); return m ? { done: Number(m[1]), total: Number(m[2]) } : null; };
const isV2 = (spec) => Number(spec?.version) >= 2;

// Can this rendered video become a Motion version, and if not, why (in words the panel shows as they are).
export function videoStatus(root, name) {
  const dir = path.join(root, 'out', name);
  let asm, rep = {};
  try { asm = JSON.parse(fs.readFileSync(path.join(dir, 'assembly.json'), 'utf8')); } catch { return null; }
  try { rep = JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8')); } catch { /* optional */ }
  const slides = asm.slides || [];
  const clips = slides.filter((s) => /\.mp4$/i.test(String(s.file || ''))).length;
  const noImage = slides.filter((s) => !fs.existsSync(path.join(dir, 'slides', String(s.file || '')))).length;
  const noTake = slides.filter((s) => (s.narration || '').trim() && !(s.audio && fs.existsSync(path.resolve(root, s.audio)))).length;
  const reason = clips ? `${clips} of its slides are video clips, which Motion cannot animate yet.`
    : rep.no_title || rep.no_captions ? 'It was rendered without a title card or captions, and Motion always adds both.'
    : noImage ? `${noImage} of its screenshots are no longer on this Mac.`
    : noTake ? `${noTake} of its narration lines have no audio on this Mac.`
    : null;
  return { name, title: rep.title || name.replace(/-/g, ' '), module: rep.module || '', steps: slides.length, eligible: !reason, reason };
}

function pythonVoiceCheck(root) {
  return (request) => new Promise((resolve) => {
    const venv = path.join(root, '.venv', 'bin', 'python');
    const py = spawn(fs.existsSync(venv) ? venv : 'python3', ['-m', 'renderer.motion_voice'], { cwd: root });
    let out = '', err = '';
    py.stdout.on('data', (d) => { out += d; });
    py.stderr.on('data', (d) => { err += d; });
    py.on('error', (e) => resolve({ ok: false, error: e.message }));
    py.on('close', () => { try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch { resolve({ ok: false, error: err.trim().split('\n').pop() || 'The narration check returned nothing.' }); } });
    py.stdin.end(JSON.stringify(request));
  });
}

export function createMotionStudio(deps) {
  const { REPO_ROOT, enabled = () => true, classicRenderRunning = () => false, buildSpecFor = buildSpecForVideo, adopt = adoptAssets, exec } = deps;
  const voiceCheck = deps.voiceCheck || pythonVoiceCheck(REPO_ROOT);
  const spawnRender = deps.spawnRender || ((file, maxCharacters) => spawn(process.execPath, [path.join(REPO_ROOT, 'tools', 'motion-render.mjs'), file, '--max-characters', String(maxCharacters)], { cwd: REPO_ROOT }));
  const dirOf = (name) => path.join(REPO_ROOT, 'out', '_motion', name);
  const specFile = (name) => path.join(dirOf(name), 'spec.json');
  const abs = (p) => (path.isAbsolute(p) ? p : path.resolve(REPO_ROOT, p));
  const inside = (p) => { const r = path.relative(REPO_ROOT, p); return !r.startsWith('..') && !path.isAbsolute(r); };
  const read = (name) => { if (!safeName(name)) return null; try { const text = fs.readFileSync(specFile(name), 'utf8'); return { text, spec: JSON.parse(text), version: specVersion(text) }; } catch { return null; } };

  // ---- the per-project gate ----
  const holders = new Map();   // name -> live reservation object
  function reserve(name, kind) {
    if (!safeName(name)) throw Object.assign(new Error('That is not a video name Studio uses.'), { code: 'BAD_NAME' });
    const cur = holders.get(name);
    if (cur) throw Object.assign(new Error(`This video is busy (${cur.owner}). Try again when that finishes.`), { code: 'BUSY', held: cur.owner });
    const r = Object.freeze({ id: name, owner: String(kind), release: () => { if (holders.get(name) === r) holders.delete(name); } });
    holders.set(name, r);
    return r;
  }
  const held = (name) => holders.get(name)?.owner ?? null;
  const live = (r) => !!r && holders.get(r.id) === r;
  // Atomic low-level spec write. Only the live reservation for the project may call it; returns the new version.
  function persistSpec(reservation, spec) {
    if (!live(reservation)) throw new Error('This write has no live reservation for the video, so nothing was written.');
    const text = JSON.stringify(spec, null, 1), p = specFile(reservation.id);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(`${p}.tmp`, text); fs.renameSync(`${p}.tmp`, p);
    return specVersion(text);
  }
  const withReservation = (name, kind, fn) => { const r = reserve(name, kind); try { return fn(r); } finally { r.release(); } };

  const renderInfo = (name, version) => {
    try {
      if (!fs.existsSync(path.join(dirOf(name), `${name}.motion.mp4`))) return null;
      const r = JSON.parse(fs.readFileSync(path.join(dirOf(name), 'render.json'), 'utf8'));
      return { ...r, stale: r.specVersion !== version };
    } catch { return null; }
  };
  const statusCache = new Map();
  const status = (name) => {
    let stamp = 0;
    try { stamp = fs.statSync(path.join(REPO_ROOT, 'out', name, 'assembly.json')).mtimeMs; } catch { return null; }
    const hit = statusCache.get(name);
    if (hit && hit.stamp === stamp) return hit.value;
    const value = videoStatus(REPO_ROOT, name);
    statusCache.set(name, { stamp, value });
    return value;
  };

  // ---- one render at a time, holding its project's reservation until it ends ----
  let job = { name: null, status: 'idle' }, child = null;
  const publicJob = (name) => (name && job.name !== name ? { name, status: 'idle' } : { name: job.name, status: job.status, phase: job.phase || null, frames: job.frames || null, startedAt: job.startedAt || null, finishedAt: job.finishedAt || null, error: job.error || null });
  const rendering = () => job.status === 'rendering';

  function start(reservation, maxCharacters) {
    const name = reservation.id;
    job = { name, status: 'rendering', phase: 'Starting', frames: null, startedAt: Date.now(), finishedAt: null, error: null, log: [] };
    try { child = spawnRender(specFile(name), maxCharacters); } catch (e) { reservation.release(); job.status = 'failed'; job.error = String(e?.message || e); throw e; }
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => {
      for (const line of String(d).split('\n').filter(Boolean)) {
        job.log = [...job.log, line].slice(-20);
        const frames = parseProgress(line), phase = /\[motion\] phase: (.+)/.exec(line);
        if (frames) job.frames = frames;
        if (phase) job.phase = phase[1].trim();
      }
    });
    child.on('close', (code) => {
      child = null; job.finishedAt = Date.now(); reservation.release();
      if (job.status === 'cancelled') return;
      if (code === 0) { job.status = 'done'; job.phase = 'Done'; return; }
      job.status = 'failed';
      job.error = job.log.filter((l) => !l.startsWith('[motion]')).pop() || `The render stopped (exit ${code}).`;
    });
  }

  async function handle(req, res, u) {
    try {
      if (!enabled()) return send(res, 200, { ok: true, enabled: false, items: [] });
      const parts = u.pathname.replace(/\/+$/, '').split('/').slice(2).map((p) => decodeURIComponent(p));
      if (req.method === 'GET' && !parts.length) {
        const items = fs.readdirSync(path.join(REPO_ROOT, 'out')).filter((d) => !d.startsWith('_') && safeName(d)).map(status).filter(Boolean)
          .map((v) => { const cur = read(v.name); return { ...v, hasSpec: !!cur, render: cur ? renderInfo(v.name, cur.version) : null }; });
        return send(res, 200, { ok: true, enabled: true, items, job: publicJob() });
      }
      if (req.method === 'GET' && parts[0] === 'fonts') {
        if (parts.length !== 2 || !FONT.test(parts[1])) return send(res, 404, { ok: false, error: 'not found' });
        return sendFile(req, res, path.join(REPO_ROOT, 'assets', 'fonts', parts[1]), 'font/otf');
      }
      const [name, action = '', arg = ''] = parts;
      const video = safeName(name) ? status(name) : null;
      if (!video) return send(res, 404, { ok: false, error: 'No rendered video with that name on this Mac.' });
      const busyError = (e) => { if (e?.code !== 'BUSY') return false; send(res, 409, { ok: false, busy: e.held, error: e.message }); return true; };
      const cur = read(name);

      if (req.method === 'GET' && !action) return send(res, 200, { ok: true, video, spec: cur?.spec || null, version: cur?.version || null, held: held(name), render: cur ? renderInfo(name, cur.version) : null, job: publicJob(name) });

      if (req.method === 'POST' && !action) {
        if (!video.eligible) return send(res, 409, { ok: false, error: video.reason });
        const b = await readBody(req);
        if (cur && !b.rebuild) return send(res, 200, { ok: true, version: cur.version, created: false });
        if (cur && isV2(cur.spec)) return send(res, 409, { ok: false, error: 'This video is edited in the review, so it cannot be rebuilt from its old render here.' });
        const spec = buildSpecFor(name);
        if (!spec) return send(res, 404, { ok: false, error: 'This video has not been rendered on this Mac.' });
        try {
          return withReservation(name, 'create', (r) => {
            fs.mkdirSync(dirOf(name), { recursive: true });
            if (cur) fs.writeFileSync(path.join(dirOf(name), 'spec.before-rebuild.json'), cur.text);
            return send(res, 200, { ok: true, version: persistSpec(r, adopt(spec, dirOf(name))), created: true });
          });
        } catch (e) { if (!busyError(e)) throw e; return undefined; }
      }
      if (!cur) return send(res, 404, { ok: false, error: 'There is no Motion version of this video yet.' });

      if (req.method === 'POST' && action === 'spec') {
        if (isV2(cur.spec)) return send(res, 409, { ok: false, error: 'This video is edited in the review. Nothing was saved here.' });
        const b = await readBody(req);
        try {
          return withReservation(name, 'edit', (r) => {
            const now = read(name);   // re-read under the reservation: the version check and the write see the same file
            if (b.version !== now?.version) return send(res, 409, { ok: false, conflict: true, error: 'This video was changed somewhere else. Reload it to see the latest version.' });
            const v = validateSpecEdit(now.spec, b.spec);
            if (!v.ok) return send(res, 400, { ok: false, error: v.error });
            return send(res, 200, { ok: true, version: persistSpec(r, v.spec) });
          });
        } catch (e) { if (!busyError(e)) throw e; return undefined; }
      }
      if (req.method === 'GET' && action === 'preview') {
        const base = `/motion/${encodeURIComponent(name)}`;
        const page = await buildPageSpec(cur.spec, { abs, imageUrl: (s) => `${base}/img/${s.id}`, ...(exec ? { exec } : {}) });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(playerHtml(fs.readFileSync(path.join(REPO_ROOT, 'renderer', 'motion', 'player.html'), 'utf8'), page, '/motion'));
      }
      if (req.method === 'GET' && (action === 'img' || action === 'take')) {
        const scene = cur.spec.scenes.find((s) => s.id === arg), ref = scene && (action === 'img' ? scene.image : scene.audio);
        if (!ref || !inside(abs(ref))) return send(res, 404, { ok: false, error: 'not found' });
        return sendFile(req, res, abs(ref), action === 'img' ? 'image/png' : 'audio/mpeg');
      }
      if (req.method === 'GET' && action === 'video.mp4') return sendFile(req, res, path.join(dirOf(name), `${name}.motion.mp4`), 'video/mp4');

      const edits = narrationEdits(cur.spec);
      const unvoiced = isV2(cur.spec) && (edits.revoice.length || edits.drop.length);
      const check = () => voiceCheck({ voice: cur.spec.voice, dir: dirOf(name), lines: edits.revoice, reference: edits.reference, dry: true });
      if (req.method === 'GET' && action === 'narration') {
        if (isV2(cur.spec)) return send(res, 200, { ok: true, editable: false, reason: 'Lines of this video are voiced in the review.', voice: cur.spec.voice || null, lines: edits.revoice.map((l) => l.id), dropped: edits.drop, characters: 0, creditsLeft: null });
        const c = await check(), lines = edits.revoice.map((l) => l.id);
        return send(res, 200, c.ok ? { ok: true, editable: true, voice: cur.spec.voice, lines, dropped: edits.drop, characters: c.need, creditsLeft: c.creditsLeft ?? null }
          : { ok: true, editable: false, reason: c.error, voice: cur.spec.voice || null, lines, dropped: edits.drop, characters: 0, creditsLeft: null });
      }
      if (req.method === 'POST' && action === 'render') {
        if (rendering()) return send(res, 409, { ok: false, error: `A Motion render of ${job.name} is already running.` });
        if (classicRenderRunning()) return send(res, 409, { ok: false, error: 'Studio is rendering another video. Try again when it finishes.' });
        const b = await readBody(req);
        if (b.version !== cur.version) return send(res, 409, { ok: false, conflict: true, error: 'This video was changed after you opened it. Reload it and try again.' });
        if (unvoiced) return send(res, 409, { ok: false, error: 'Some edited lines of this video have not been voiced in the review yet, so nothing was rendered.' });
        let need = 0;
        if (!isV2(cur.spec) && edits.revoice.length) {
          const c = await check();
          if (!c.ok) return send(res, 400, { ok: false, error: c.error });
          need = c.need;
          if (b.confirmCharacters !== need) return send(res, 400, { ok: false, error: `This render voices ${edits.revoice.length} edited line(s) again and uses ${need} ElevenLabs characters. Confirm that number to continue.` });
        }
        let r;
        try { r = reserve(name, 'render'); } catch (e) { if (!busyError(e)) throw e; return undefined; }
        if (read(name)?.version !== cur.version) { r.release(); return send(res, 409, { ok: false, conflict: true, error: 'This video was changed after you opened it. Reload it and try again.' }); }
        start(r, need);
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && action === 'cancel') {
        if (rendering() && job.name === name && child) { job.status = 'cancelled'; job.phase = 'Cancelled'; child.kill('SIGTERM'); }
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { ok: false, error: 'not found' });
    } catch (e) {
      return send(res, 500, { ok: false, error: String(e?.message || e) });
    }
  }
  return { handle, reserve, held, persistSpec, read, dirOf, rendering };
}
