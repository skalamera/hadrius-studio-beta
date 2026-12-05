// Hadrius Studio Motion M4 (Edit tab, bridge side): reopen any saved video in the slide review, and voice a whole video
// again in a voice the user picks.
//
//   GET  /motion/open                  the Motion projects saved on this Mac, and the open job
//   GET  /motion/open?name=<n>[&voice=] what opening this video takes (reads only, changes nothing)
//   POST /motion/open {name,...}       do it: open, convert a classic render here (free), download (M6), rebuild (case d)
//   GET  /motion/:id/revoice-all       per-voice price of voicing every line again, each with a single-use quote
//   POST /motion/:id/revoice-all       do it, after one exact confirmation (strict ElevenLabs, durable spend)
//
// One writer (main plan 10.1 item 3): every spec+script+history change of a version 2 project goes through the M3
// review's transaction under the M1 studio reservation (review.commitHeld / review.noteHeld). Conversion builds a new
// project in a hidden stage and renames it into place (spec last); nothing is ever written to the shared library,
// Drive, Pylon, scripts/ or out/<name>/. Opening never writes anything at all.
// guard(req,res,u) runs before the review/studio handlers: while a project is voiced again every non-GET under
// /motion/:id/ is refused, and while its narration is locked (not provably one ElevenLabs voice) a line is never voiced.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { buildSpecForVideo, adoptAssets, specVersion, narrationEdits, applyTake } from './motion-spec.mjs';
import { stepKey, renderableSteps, normalizeLanguage } from './translation.mjs';
import { recordSpend, DRAFT_ID, draftsDir } from './motion-build.mjs';
import { syncScript, rebaseSpecPaths, ReviewError, applyLineTake } from './motion-review.mjs';

const RESERVED = new Set(['open', 'drafts', 'chat', 'fonts']);   // route words under /motion: never a video name
const EL_VOICE = /^el:[A-Za-z0-9]{20}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TAKE_FILE = /^s\d+-el-[0-9a-f]{16,64}\.mp3$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TAIL = 'Until the whole video is voiced again in one voice, what is said cannot be changed line by line. Captions, timing and highlights can.';
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); return true; };
const readBody = (req) => new Promise((resolve, reject) => {
  let data = '';
  req.on('data', (c) => { data += c; if (data.length > 2e5) { reject(new Error('request too large')); req.destroy(); } });
  req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('invalid JSON')); } });
  req.on('error', reject);
});
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const writeJson = (p, value) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try { fs.writeFileSync(tmp, typeof value === 'string' ? value : JSON.stringify(value, null, 1)); fs.renameSync(tmp, p); } finally { fs.rmSync(tmp, { force: true }); }
};
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const said = (s) => String(s || '').trim();
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
export const fingerprint = (v) => crypto.createHash('sha256').update(JSON.stringify(canon(v))).digest('hex');
const isPng = (file) => { try { const fd = fs.openSync(file, 'r'), b = Buffer.alloc(8); try { fs.readSync(fd, b, 0, 8, 0); } finally { fs.closeSync(fd); } return b.equals(PNG_SIGNATURE); } catch { return false; } };

// ---------------------------------------------------------------------------------------------------------------------
// Why a classic video converts for free, has to be rebuilt from its recording (case d), or cannot become a Motion
// video. Pure and read-only. `reason` is a stable code; `sentence`/`why` are shown in the panel as they are.
export function classifyClassic(root, name, script) {
  const dir = path.join(root, 'out', name);
  const asm = readJson(path.join(dir, 'assembly.json')), rep = readJson(path.join(dir, 'report.json')) || {};
  const cannot = (reason, sentence) => ({ outcome: 'cannot', reason, sentence: `${sentence} It was not opened.` });
  if (!script) return cannot('no_script', 'The saved script of this video could not be read from the shared library or from this Mac.');
  if (rep.no_title || rep.no_captions || script.no_title || script.no_captions) return cannot('no_title', 'This video was made without a title card or captions, and Motion always adds both.');
  const steps = renderableSteps(script);
  const rebuild = (reason, why) => (script.recording?.id && steps.length ? { outcome: 'voice', reason, why }
    : cannot(reason, `${why} Its script has no recorded screenshots to rebuild it from.`));
  const clipsOf = (n) => `${count(n, 'slide')} of this video ${n === 1 ? 'is a video clip' : 'are video clips'}, which Motion cannot animate yet.`;
  const sourceClips = steps.filter((step) => /\.mp4$/i.test(String(step.media?.pre || ''))).length;
  if (sourceClips) return cannot('clips', clipsOf(sourceClips));
  if (!asm) return rebuild('not_rendered', 'This video has not been rendered on this Mac.');
  const slides = Array.isArray(asm.slides) ? asm.slides : [];
  const clips = slides.filter((s) => /\.mp4$/i.test(String(s.file || ''))).length;
  if (clips) return cannot('clips', clipsOf(clips));
  const noImage = slides.filter((s) => !fs.existsSync(path.join(dir, 'slides', String(s.file || '')))).length;
  if (noImage) return rebuild('missing_screenshots', `${count(noImage, 'screenshot')} of the render on this Mac ${noImage === 1 ? 'is' : 'are'} missing.`);
  const noTake = slides.filter((s) => said(s.narration) && !(s.audio && fs.existsSync(path.resolve(root, s.audio)))).length;
  if (noTake) return rebuild('missing_takes', `${count(noTake, 'narration line')} of the render on this Mac ${noTake === 1 ? 'has' : 'have'} no audio any more.`);
  // The render may predate the saved script (a teammate re-recorded or re-worded it). Converting it would bring the
  // older wording back, so it is rebuilt from the script instead.
  const want = steps.map((s) => said(s.narration)), got = slides.map((s) => said(s.narration));
  const captions = steps.map((step) => said((script.captionsFromNarration ? step.narration : step.caption) || step.narration));
  const identityChanged = steps.some((step, i) => slides[i]?.src && stepKey(step) !== slides[i].src);
  const titleChanged = rep.title && script.title && said(rep.title) !== said(script.title);
  if (want.length !== got.length || want.some((text, i) => text !== got[i] || captions[i] !== said(slides[i]?.caption)) || identityChanged || titleChanged) {
    return rebuild('older_than_script', 'The render on this Mac is older than the saved script.');
  }
  try { asVersion2({ scenes: slides.map((s) => ({ id: `s${String(s.slide).padStart(2, '0')}`, type: 'step' })) }, script, asm); }
  catch { return rebuild('unmatched', 'The slides of the render on this Mac cannot be matched one to one with the steps of the saved script.'); }
  const missingCards = ['logo_card.mp4', 'support_card.mp4'].filter((file) => !fs.existsSync(path.join(dir, '_build', file)));
  if (missingCards.length || !fs.existsSync(path.join(root, 'assets', 'music_upbeat.wav'))) return rebuild('missing_cards', 'Some cards or the music this video needs are not on this Mac.');
  return { outcome: 'convert', reason: 'convert' };
}

// Spec version 2 (main plan 9.2) for a converted classic video (or an M1 version 1 project). A scene joins its classic
// slide by number (scene s07 <- slide 7) and the slide joins the script by its screenshot key; each regular script step
// gets motionSceneId (10.1 item 1). Returns new objects; throws when a scene has no unique script step.
export function asVersion2(specIn, scriptIn, assembly) {
  const spec = structuredClone(specIn), script = structuredClone(scriptIn);
  const steps = script.steps || [], slides = assembly?.slides || [];
  spec.version = 2;
  spec.engine = 'motion';
  spec.language = spec.language || normalizeLanguage(script.language);
  spec.output = spec.output || (script.pylonArticleId ? 'video+article' : 'video');
  spec.module = spec.module ?? said(script.module);
  const used = new Set();
  const capturable = (st) => st && st.capture !== false && (st.media?.pre || st.captureId);
  for (const s of spec.scenes) {
    if (s.type !== 'step') continue;
    const n = /^s(\d+)$/.exec(String(s.id)), slide = n ? slides.find((x) => Number(x.slide) === Number(n[1])) : null;
    if (!slide) throw new Error(`scene ${s.id} has no slide in the classic render`);
    // The slide names its script step (assembly `step`); its screenshot must be that step's. A screenshot may be shared
    // by two steps, so the key alone is only used when the slide carries no step number.
    let match = Number.isInteger(slide.step) ? (steps.find((st) => st?.index === slide.step) ?? steps[slide.step]) : null;
    if (match && (!capturable(match) || (slide.src && stepKey(match) !== slide.src))) match = null;
    if (!match) {
      const byKey = steps.filter((st) => capturable(st) && stepKey(st) === slide.src);
      match = slide.src && byKey.length === 1 ? byKey[0] : null;
    }
    if (!match || used.has(match)) throw new Error(`scene ${s.id} has no unique step in the saved script`);
    used.add(match);
    match.motionSceneId = s.id;
    s.stepId ??= stepKey(match);
    s.source ??= 'capture';
    s.overlays ??= [];
  }
  return { spec, script };
}

// Can this video's narration be edited one line at a time? Only when every line that is staying is a take in the
// project's own ElevenLabs voice. `priced` is renderer.motion_voice's price for every voice in the picker; a voice that
// keeps every staying line is the voice the video is really in.
export function narrationState(spec, priced, label = (v) => v) {
  const staying = narrationEdits(spec).reference.map((r) => r.id);
  const covers = (kept) => { const set = new Set(kept); return staying.every((id) => set.has(id)); };
  const voices = priced?.voices || [];
  if (EL_VOICE.test(spec.voice || '') && covers(voices.find((x) => x.voice === spec.voice)?.kept || [])) return { lock: null, detected: staying.length ? spec.voice : null, sentence: '' };
  const detected = staying.length ? voices.find((x) => covers(x.kept))?.voice || null : null;
  const counts = voices.map((x) => [x.voice, x.kept.filter((id) => staying.includes(id)).length]).filter(([, n]) => n);
  const known = new Set(voices.flatMap((x) => x.kept)), unknown = staying.filter((id) => !known.has(id)).length;
  let lock, why;
  if (!spec.voice) {
    lock = 'no_voice';
    why = `This video's script does not say which voice narrates it.${detected ? ` Every line on this Mac is in ${label(detected)}'s voice, so choosing ${label(detected)} costs nothing.` : ''}`;
  } else if (!EL_VOICE.test(spec.voice)) {
    lock = 'not_elevenlabs';
    why = 'This video is narrated by a voice that is not an ElevenLabs voice.';
  } else if (detected) {
    lock = 'other_voice';
    why = `The script says ${label(spec.voice)} narrates this video, but the audio on this Mac is in ${label(detected)}'s voice. The published video may have been voiced again on another Mac.`;
  } else if (counts.length) {
    lock = 'mixed';
    why = `The lines of this video are not all in one voice (${[...counts.map(([v, n]) => `${n} in ${label(v)}'s`), ...(unknown ? [`${unknown} in a voice Studio does not know`] : [])].join(', ')}).`;
  } else {
    lock = 'unknown';
    why = `The script says ${label(spec.voice)} narrates this video, but its audio was not made with that voice or any other voice in the list.`;
  }
  return { lock, detected, sentence: `${why} ${TAIL}` };
}

// Single-use quotes bound to the exact thing that was priced (revision, version, text, voice, model, cache plan, count).
export function createQuoteBook({ now = () => Date.now(), ttl = 10 * 60e3 } = {}) {
  const quotes = new Map();
  return {
    issue(binding) {
      for (const [k, v] of quotes) if (v.expires < now()) quotes.delete(k);
      const token = crypto.randomUUID();
      quotes.set(token, { binding: fingerprint(binding), expires: now() + ttl });
      return token;
    },
    consume(token, binding) {
      if (typeof token !== 'string') return false;
      const saved = quotes.get(token);
      quotes.delete(token);   // single use even when it does not match: a refusal needs a new, deliberate approval
      return !!saved && saved.expires >= now() && saved.binding === fingerprint(binding);
    },
  };
}

// renderer/motion_voice.py as a child (modes price / whole / verify). Progress lines arrive on stderr.
export function pythonVoicer(root, { timeoutMs = 120e3 } = {}) {
  return (request, onLine = () => {}) => new Promise((resolve) => {
    const venv = path.join(root, '.venv', 'bin', 'python');
    const py = spawn(fs.existsSync(venv) ? venv : 'python3', ['-m', 'renderer.motion_voice'], {
      cwd: root, env: { ...process.env, NARRATION_STRICT: '1', ...(request.voice ? { NARRATION_VOICE: String(request.voice) } : {}) },
    });
    let out = '', err = '', tail = '', timer = null;
    // A paid run is never timed out (no Cancel for whole-video voicing: a killed request could be charged unseen).
    if (request.mode !== 'whole') timer = setTimeout(() => py.kill('SIGTERM'), timeoutMs);
    py.stdout.on('data', (d) => { out += d; });
    py.stderr.on('data', (d) => {
      err = (err + d).slice(-4000);
      const parts = (tail + d).split('\n'); tail = parts.pop();
      for (const line of parts.filter(Boolean)) { try { onLine(line); } catch { /* progress only */ } }
    });
    py.stdin.on('error', () => {});
    py.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: e.message, uncertain: request.mode === 'whole' }); });
    py.on('close', () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(out.trim().split('\n').pop())); }
      catch { resolve({ ok: false, uncertain: request.mode === 'whole', error: err.trim().split('\n').filter((l) => !l.startsWith('[voice]')).pop() || 'The voicing step returned nothing.' }); }
    });
    py.stdin.end(JSON.stringify(request));
  });
}

// ---------------------------------------------------------------------------------------------------------------------
export function createMotionOpen(deps) {
  const { REPO_ROOT, studio, review } = deps;
  if (!REPO_ROOT || !studio || !review) throw new Error('createMotionOpen needs REPO_ROOT, the bridge motion studio and the review');
  const enabled = deps.enabled || (() => true);
  const whoami = deps.whoami || 'unknown';
  const getScript = deps.getScript || (async () => null);        // the saved script (library first); throws when unknown
  const voices = deps.voices || (async () => []);                // [{ value: 'el:<id>', label }] the picker, read-only
  const defaultVoice = deps.defaultVoice || null;
  const voicer = deps.voicer || pythonVoicer(REPO_ROOT);
  const fetchRecording = deps.fetchRecording || (async () => 0);
  const rebuild = deps.rebuild || null;                          // case (d) adapter; absent: case (d) is refused
  const bundle = deps.bundle || null;                            // M6 adapter { info(name), download(name, dir), base? }
  const originOf = deps.originOf || null;                        // M6: (sharedScript) -> origin.json record, written once at conversion
  const buildSpecFor = deps.buildSpecFor || ((name, opts) => buildSpecForVideo(name, opts));
  const adopt = deps.adopt || adoptAssets;
  const now = deps.now || (() => new Date().toISOString());
  const uuid = deps.uuid || (() => crypto.randomUUID());
  const quotes = createQuoteBook({ now: deps.nowMs || Date.now, ttl: deps.quoteTtlMs || 10 * 60e3 });
  const motionDir = path.join(REPO_ROOT, 'out', '_motion');
  const abs = (p) => (path.isAbsolute(p) ? p : path.resolve(REPO_ROOT, p));
  const relRepo = (p) => path.relative(REPO_ROOT, p).split(path.sep).join('/');
  const nameOk = (s) => typeof s === 'string' && /^[\w.-]+$/.test(s) && !/^[._]/.test(s) && !RESERVED.has(s) && !DRAFT_ID.test(s) && s.length <= 200;
  const idOk = (s) => typeof s === 'string' && /^[\w.-]+$/.test(s) && !/^[._]/.test(s) && !RESERVED.has(s);
  const savedDir = (name) => path.join(motionDir, name);
  const when = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? 'an earlier date' : d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); };
  const blocked = new Map();   // id -> sentence: recovery or accounting needs attention; every non-GET is refused
  const reserve = (id, kind) => { try { return { r: studio.reserve(id, kind) }; } catch (e) { if (e?.code === 'BUSY') return { busy: e.held || 'another change' }; throw e; } };

  // ---------------------------------------------------------------- opening: one download or rebuild at a time
  let openJob = { name: null, status: 'idle' };
  const openView = () => ({ name: openJob.name, status: openJob.status, phase: openJob.phase || null, done: openJob.done || 0, total: openJob.total || 0, error: openJob.error || null });
  function runOpen(name, phase, reservation, work) {
    const job = openJob = { name, status: 'working', phase, done: 0, total: 0, error: null };
    Promise.resolve().then(() => work(job)).then(() => { job.status = 'done'; job.phase = null; }, (e) => { job.status = 'failed'; job.phase = null; job.error = String(e?.message || e); })
      .finally(() => reservation.release());
    return job;
  }
  const noteOpen = (dir, how, from) => writeJson(path.join(dir, 'open.json'), { how, at: now(), by: whoami, from: from || null });

  function localProject(name) {
    let cur;
    try { cur = studio.readSpec(name); } catch (e) { return { damaged: String(e?.message || e) }; }
    if (!cur) return null;
    const dir = savedDir(name), v2 = Number(cur.spec?.version) >= 2 && fs.existsSync(path.join(dir, 'script.json'));
    return { cur, dir, v2, from: (bundle?.base ? bundle.base(name, dir) : null) ?? readJson(path.join(dir, 'open.json'))?.from ?? null };
  }
  const listVoices = async () => (await voices()).filter((v) => v && EL_VOICE.test(String(v.value || '')));

  // What opening this video would take. Reads only: the panel asks before it acts. With `quote`, a rebuild price is
  // issued a single-use quote (GET); a POST re-prices without issuing one and checks the quote it was given.
  async function look(name, askedVoice, { quote = true } = {}) {
    if (openJob.status === 'working' && openJob.name === name) return { outcome: 'working', job: openView() };
    const failed = ['failed'].includes(openJob.status) && openJob.name === name ? openJob.error : null;
    const local = localProject(name);
    if (local?.damaged) return { outcome: 'cannot', failed, sentence: `${local.damaged} It was not opened.` };
    let published = null, unknown = null;
    if (bundle?.info) { try { published = await bundle.info(name); } catch (e) { unknown = String(e?.message || e); } }
    if (local?.v2) {
      const base = local.from?.specVersion ?? null;
      // Only when both versions are known and differ: an unknown is never treated as "someone overwrote you".
      if (published && base && published.specVersion !== base) return { outcome: 'behind', id: name, base, published, failed, sentence: `${published.publishedBy} published a newer version of this video on ${when(published.publishedAt)}. The copy on this Mac is older.` };
      return { outcome: 'ready', id: name, base, published, failed, sentence: 'The Motion project of this video is on this Mac.' };
    }
    if (!local && unknown) return { outcome: 'cannot', failed, sentence: `Studio could not check whether a teammate already saved a Motion version of this video (${unknown}). It was not opened. Try again in a moment.` };
    if (!local && published) {
      if (!bundle.download) return { outcome: 'cannot', failed, sentence: 'A teammate saved this video as a Motion video, and downloading it is not available in this version of Studio. It was not opened.' };
      return { outcome: 'download', published, failed, sentence: `${published.publishedBy} saved this video as a Motion video on another Mac. Its slides, narration and edits are downloaded to this Mac before it opens.` };
    }
    let script;
    try { script = await getScript(name); }
    catch (e) { return { outcome: 'cannot', failed, sentence: `The saved script of this video could not be read from the shared library (${String(e?.message || e).slice(0, 200)}). It was not opened. Try again in a moment.` }; }
    const asm = readJson(path.join(REPO_ROOT, 'out', name, 'assembly.json'));
    if (local) {
      // An M1 (version 1) project made from this Mac's classic render: upgraded in place, its edits kept.
      if (!script) return { outcome: 'cannot', failed, sentence: 'The saved script of this video could not be read from the shared library or from this Mac, so its earlier Motion version cannot be opened in the review. It was not opened.' };
      if (!asm) return { outcome: 'cannot', failed, sentence: 'This video has an earlier Motion version on this Mac, but its classic render is gone, so its slides cannot be matched to the script. It was not opened.' };
      try { asVersion2(local.cur.spec, script, asm); } catch (e) { return { outcome: 'cannot', failed, sentence: `This video has an earlier Motion version on this Mac that cannot be matched to its saved script (${e.message}). It was not opened.` }; }
      return { outcome: 'convert', upgrade: true, failed, script, sentence: 'This video has an earlier Motion version on this Mac. It is opened in the review with its edits kept, which costs nothing and leaves the published video as it is.' };
    }
    if (!script && !asm) return { outcome: 'missing' };
    // A Motion video saved on another Mac is never rebuilt or converted here: that would drop the teammate's edits.
    if (script?.engine === 'motion') {
      return { outcome: 'cannot', failed, sentence: bundle ? 'This video was saved as a Motion video on another Mac, and its project could not be found in the shared files. It was not opened. Ask whoever saved it to publish it again.'
        : 'Studio could not check whether a teammate already saved a Motion version of this video (sharing Motion projects is not available in this version of Studio). It was not opened.' };
    }
    const c = classifyClassic(REPO_ROOT, name, script);
    if (c.outcome === 'cannot') return { ...c, failed };
    if (c.outcome === 'convert') return { outcome: 'convert', reason: c.reason, failed, script, sentence: 'This video was made with the classic engine. It is converted from the render on this Mac, which costs nothing and leaves the published video as it is.' };
    if (!rebuild) return { outcome: 'cannot', reason: c.reason, failed, sentence: `${c.why} Rebuilding a video from its recording is not available in this version of Studio yet. It was not opened.` };
    if ((script.language || 'en') !== 'en' || /__es$/.test(name)) return { outcome: 'cannot', reason: c.reason, failed, sentence: `${c.why} A Spanish video cannot be rebuilt from its recording here. It was not opened.` };
    const list = await listVoices();
    const voice = [askedVoice, script.voice, defaultVoice].find((v) => list.some((x) => x.value === v)) || list[0]?.value || null;
    if (!voice) return { outcome: 'cannot', reason: c.reason, failed, sentence: `${c.why} There is no ElevenLabs voice to rebuild it in. It was not opened.` };
    let dry;
    try { dry = await rebuild({ name, script, voice, dir: savedDir(name), dry: true }); }
    catch (e) { return { outcome: 'cannot', reason: c.reason, failed, sentence: `${c.why} It cannot be rebuilt from its recording: ${String(e?.message || e)} It was not opened.` }; }
    if (!Number.isSafeInteger(dry?.characters) || dry.characters < 0) return { outcome: 'cannot', reason: c.reason, failed, sentence: `${c.why} Its rebuild could not be priced. It was not opened.` };
    const creditsLeft = Number.isSafeInteger(dry.creditsLeft) ? dry.creditsLeft : null;
    const enough = dry.characters === 0 || (creditsLeft != null && creditsLeft >= dry.characters);
    const binding = { kind: 'rebuild', name, script: fingerprint(script), voice, model: dry.model || null, characters: dry.characters };
    const cost = { characters: dry.characters, lines: dry.lines ?? 0, creditsLeft, enough };
    const left = creditsLeft == null ? (dry.characters ? ' (the balance could not be read)' : '') : ` (${creditsLeft} left)`;
    return { outcome: 'voice', reason: c.reason, failed, script, voice, voices: list.map((v) => ({ value: v.value, label: v.label })), cost, binding, ...(quote ? { quote: quotes.issue(binding) } : {}),
      sentence: `${c.why} It can be rebuilt from its recording, which voices ${count(cost.lines, 'line')} again in the voice you pick and uses ${dry.characters} ElevenLabs characters${left}. The published video stays as it is until you publish the new one.${enough ? '' : ' There are not enough characters left that Studio can confirm, so it cannot be rebuilt now.'}` };
  }

  // Case (c): a stage folder gets the adopted assets, the version 2 spec, the regular script with its scene join, the
  // original captures that are on this Mac, an empty ledger and open.json; it is renamed into place only if the target
  // is still absent. Runs under the project's reservation; changes nothing outside out/_motion/.
  function convert(name, script) {
    const final = savedDir(name), stage = path.join(motionDir, '_incoming', `${name}.${uuid()}`);
    if (fs.existsSync(final)) throw new Error('A Motion project with this name appeared while converting. Nothing was changed.');
    try {
      fs.mkdirSync(stage, { recursive: true });
      const v1 = buildSpecFor(name, { root: REPO_ROOT, script });
      if (!v1) throw new Error('This video has not been rendered on this Mac, so it was not converted.');
      adopt(v1, stage, { root: REPO_ROOT });
      const asm = readJson(path.join(REPO_ROOT, 'out', name, 'assembly.json'));
      let { spec, script: mapped } = asVersion2(v1, script, asm);
      const missing = copyCaptures(stage, mapped);
      spec = rebaseSpecPaths(spec, relRepo(stage), relRepo(final));
      const out = syncScript(spec, mapped);
      out.name = name;
      writeJson(path.join(stage, 'script.json'), out);
      writeJson(path.join(stage, 'costs.json'), { version: 1, provider: 'elevenlabs', characters: 0, entries: [] });
      noteOpen(stage, 'converted', null);
      if (originOf) writeJson(path.join(stage, 'origin.json'), originOf(script));   // what the shared script was when this Mac made the project
      writeJson(path.join(stage, 'spec.json'), spec);                         // a project exists once it has a spec
      if (fs.existsSync(final)) throw new Error('A Motion project with this name appeared while converting. Nothing was changed.');
      fs.renameSync(stage, final);
      return { missingCaptures: missing };
    } catch (e) { fs.rmSync(stage, { recursive: true, force: true }); throw e; }
  }
  // The original, unpadded screenshots (10.1 item 1) are copied in when this Mac still has the recording; a slide whose
  // original is not here keeps working but cannot be copied in the review. Returns how many were missing.
  function copyCaptures(dir, script) {
    const rid = String(script.recording?.id || '').replace(/[^\w-]+/g, '');
    let missing = 0;
    for (const step of script.steps || []) {
      if (!step?.motionSceneId) continue;
      const key = stepKey(step), pre = path.basename(String(step.media?.pre || ''));
      const from = rid && pre ? path.join(REPO_ROOT, 'out', '_recordings', rid, pre) : null, to = path.join(dir, 'assets', 'captures', key);
      if (!/^[A-Za-z0-9_-]+\.png$/.test(key) || !from || !fs.existsSync(from) || fs.lstatSync(from).isSymbolicLink() || !isPng(from)) { delete step.motionCapture; missing++; continue; }
      fs.mkdirSync(path.dirname(to), { recursive: true });
      if (!fs.existsSync(to)) fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
      if (!isPng(to)) throw new Error(`the original screenshot of ${step.motionSceneId} could not be copied safely`);
      step.motionCapture = `assets/captures/${key}`;
    }
    return missing;
  }
  // An M1 version 1 project of this classic video: made version 2 in place under the reservation, edits kept. The
  // version 1 text is kept beside it as spec.before-upgrade.json; spec.json is written last (M1's writer for v1).
  function upgrade(name, script, reservation) {
    const cur = studio.readSpec(name), dir = savedDir(name);
    if (!cur || Number(cur.spec?.version) >= 2) throw new Error('This project changed while it was being opened. Nothing was changed.');
    const asm = readJson(path.join(REPO_ROOT, 'out', name, 'assembly.json'));
    const { spec, script: mapped } = asVersion2(cur.spec, script, asm);
    const missing = copyCaptures(dir, mapped);
    const out = syncScript(spec, mapped);
    out.name = name;
    if (!fs.existsSync(path.join(dir, 'spec.before-upgrade.json'))) writeJson(path.join(dir, 'spec.before-upgrade.json'), cur.text);
    writeJson(path.join(dir, 'script.json'), out);
    if (!fs.existsSync(path.join(dir, 'costs.json'))) writeJson(path.join(dir, 'costs.json'), { version: 1, provider: 'elevenlabs', characters: 0, entries: [] });
    noteOpen(dir, 'upgraded', null);
    if (originOf && !fs.existsSync(path.join(dir, 'origin.json'))) writeJson(path.join(dir, 'origin.json'), originOf(script));
    studio.persistSpec(reservation, spec);
    return { missingCaptures: missing };
  }

  // Case (b) (M6): download into a stage, check it, then put it in place. With `replace`, the copy that was here is set
  // aside under out/_motion/_replaced/ (never deleted) and put back if anything fails.
  function startDownload(name, published, replace, reservation) {
    return runOpen(name, 'Downloading the project', reservation, async () => {
      const final = savedDir(name), stage = path.join(motionDir, '_incoming', `${name}.${uuid()}`);
      let aside = null;
      try {
        await bundle.download(name, stage);
        const spec = readJson(path.join(stage, 'spec.json'));
        if (!spec || Number(spec.version) < 2 || !Array.isArray(spec.scenes) || !readJson(path.join(stage, 'script.json'))) throw new Error('The downloaded project is incomplete, so it was not opened.');
        noteOpen(stage, 'downloaded', published);
        if (replace && fs.existsSync(final)) {
          aside = path.join(motionDir, '_replaced', `${name}.${now().replace(/\D/g, '').slice(0, 14)}.${uuid().slice(0, 8)}`);
          fs.mkdirSync(path.dirname(aside), { recursive: true });
          fs.renameSync(final, aside);
        }
        if (fs.existsSync(final)) throw new Error('A Motion project with this name appeared while downloading. Nothing was changed.');
        fs.renameSync(stage, final);
      } catch (e) {
        fs.rmSync(stage, { recursive: true, force: true });
        if (aside && !fs.existsSync(final)) fs.renameSync(aside, final);
        throw e;
      }
    });
  }

  // Case (d): the screenshots are fetched and checked, and the saved script re-read, before a single character is spent.
  // The adapter builds into a stage of its own and installs only into the absent project folder (E1/F2).
  function startRebuild(name, script, voice, characters, reservation) {
    return runOpen(name, 'Getting the recording', reservation, async (job) => {
      const rdir = path.join(REPO_ROOT, 'out', '_recordings', String(script.recording.id).replace(/[^\w-]+/g, ''));
      try { await fetchRecording(script); } catch { /* the check below names what is still missing */ }
      const missing = [...new Set(renderableSteps(script).map((s) => path.basename(String(s.media?.pre || stepKey(s)))))].filter((f) => !fs.existsSync(path.join(rdir, f))).length;
      if (missing) throw new Error(`${count(missing, 'screenshot')} of its recording ${missing === 1 ? 'is' : 'are'} not on this Mac or in Drive, so the video was not rebuilt. Nothing was voiced.`);
      let fresh;
      try { fresh = await getScript(name); } catch (e) { throw new Error(`The saved script could not be read again (${String(e?.message || e).slice(0, 200)}), so the video was not rebuilt. Nothing was voiced.`); }
      if (!fresh || fingerprint(fresh) !== fingerprint(script)) throw new Error('The saved script changed after the price was shown, so the video was not rebuilt. Nothing was voiced. Open it again to see the new price.');
      if (fs.existsSync(savedDir(name))) throw new Error('A Motion project with this name appeared, so the video was not rebuilt. Nothing was voiced.');
      job.phase = 'Voicing the narration';
      await rebuild({ name, script, voice, dir: savedDir(name), maxCharacters: characters, operationId: uuid(), onProgress: (done, total) => { job.done = done; job.total = total; } });
      try { review.snapshot(name); } catch (e) { throw new Error(`The rebuild finished without a project the review can open (${e.message}).`); }
      noteOpen(savedDir(name), 'rebuilt', null);
    });
  }

  async function handleOpen(req, res, u) {
    const post = req.method === 'POST';
    let b = {};
    if (post) { try { b = await readBody(req); } catch { return send(res, 400, { ok: false, error: 'Nothing was opened: the request is not valid JSON.' }); } }
    if (!post && !u.searchParams.has('name')) {
      const items = [];
      for (const d of fs.existsSync(motionDir) ? fs.readdirSync(motionDir).sort() : []) {
        if (!nameOk(d)) continue;
        try {
          const cur = studio.readSpec(d);
          if (!cur) continue;
          const v2 = Number(cur.spec.version) >= 2 && fs.existsSync(path.join(motionDir, d, 'script.json'));
          items.push({ id: d, title: cur.spec.scenes.find((s) => s.type === 'title')?.title || d.replace(/-/g, ' '), module: cur.spec.module || '', reviewable: v2, specVersion: v2 ? 2 : 1 });
        } catch (e) { items.push({ id: d, title: d.replace(/-/g, ' '), module: '', reviewable: false, damaged: String(e?.message || e) }); }
      }
      return send(res, 200, { ok: true, enabled: true, projects: items.map((i) => i.id), items, job: openView() });
    }
    const name = post ? b.name : u.searchParams.get('name');
    const gone = () => send(res, 404, { ok: false, outcome: 'missing', error: 'There is no saved video with that name.' });
    if (!nameOk(name)) return gone();
    if (!post) {
      const { script, binding, ...seen } = await look(name, u.searchParams.get('voice'));
      if (seen.outcome === 'missing') return gone();
      return send(res, 200, { ok: true, enabled: true, name, ...seen });
    }
    if (openJob.status === 'working' && openJob.name === name) return send(res, 200, { ok: true, name, outcome: 'working', job: openView() });
    // Reserve the name before the first awaited read: two clicks never both convert, download or rebuild.
    const held = reserve(name, 'open');
    if (held.busy) return send(res, 409, { ok: false, error: `Nothing was opened: this video is busy (${held.busy}). Try again when that finishes.` });
    let transferred = false;
    const r = held.r;
    try {
      const seen = await look(name, b.voice, { quote: false });
      if (seen.outcome === 'missing') return gone();
      if (seen.outcome === 'working') return send(res, 200, { ok: true, name, outcome: 'working', job: openView() });
      if (seen.outcome === 'cannot') return send(res, 409, { ok: false, outcome: 'cannot', error: seen.sentence });
      if (seen.outcome === 'ready' || (seen.outcome === 'behind' && b.take === 'mine')) {
        return send(res, 200, { ok: true, outcome: 'opened', id: name, base: seen.base, sentence: seen.outcome === 'behind' ? 'You are working on the copy on this Mac. Publishing it will ask before it replaces the newer published version.' : seen.sentence });
      }
      if (seen.outcome === 'convert') {
        let made;
        try { made = seen.upgrade ? upgrade(name, seen.script, r) : convert(name, seen.script); }
        catch (e) { return send(res, 409, { ok: false, outcome: 'cannot', error: `This video could not be converted (${String(e?.message || e)}). Nothing was changed.` }); }
        const snap = review.snapshot(name);
        const notices = made.missingCaptures ? [`${count(made.missingCaptures, 'original screenshot')} of the recording ${made.missingCaptures === 1 ? 'is' : 'are'} not on this Mac, so ${made.missingCaptures === 1 ? 'that slide' : 'those slides'} cannot be copied in the review.`] : [];
        return send(res, 200, { ok: true, outcome: 'converted', id: name, base: null, version: snap.version, revision: snap.revision, notices,
          sentence: seen.upgrade ? 'This video is now open in the review, with its earlier edits kept. The published video has not changed.' : 'This classic video is now a Motion project on this Mac. The published video has not changed.' });
      }
      if (openJob.status === 'working') return send(res, 409, { ok: false, error: `Studio is still getting ${String(openJob.name).replace(/-/g, ' ')} ready, so this video was not opened. Try again when that finishes.` });
      if (seen.outcome === 'behind') {
        if (b.take !== 'latest') return send(res, 409, { ok: false, outcome: 'behind', published: seen.published, error: `${seen.sentence} Nothing was opened. Choose which copy to work on.` });
        startDownload(name, seen.published, true, r); transferred = true;
      } else if (seen.outcome === 'download') { startDownload(name, seen.published, false, r); transferred = true; }
      else if (seen.outcome === 'voice') {
        const c = seen.cost;
        const confirm = `Rebuilding this video voices ${count(c.lines, 'line')} again and uses ${c.characters} ElevenLabs characters. Confirm that number and the voice to continue. Nothing was voiced.`;
        if (b.voice !== seen.voice || b.confirmCharacters !== c.characters) return send(res, 400, { ok: false, error: confirm });
        if (!quotes.consume(b.quote, seen.binding)) return send(res, 409, { ok: false, conflict: true, error: `The price of rebuilding this video changed or expired. ${confirm}` });
        if (!c.enough) return send(res, 400, { ok: false, error: c.creditsLeft == null ? `The ElevenLabs balance could not be read, even after retrying, and rebuilding this video uses ${c.characters} characters. Nothing was voiced.` : `ElevenLabs has ${c.creditsLeft} characters left and rebuilding this video uses ${c.characters}. Nothing was voiced.` });
        startRebuild(name, seen.script, seen.voice, c.characters, r); transferred = true;
      } else return send(res, 409, { ok: false, outcome: seen.outcome, error: seen.sentence || 'This video cannot be opened. Nothing was changed.' });
      return send(res, 200, { ok: true, name, outcome: 'working', job: openView() });
    } finally { if (!transferred) r.release(); }
  }

  // ---------------------------------------------------------------- voice the whole video again (decision C)
  let voiceJob = { id: null, status: 'idle' };
  const voiceView = (id) => (voiceJob.id === id ? { status: voiceJob.status, voice: voiceJob.voice, done: voiceJob.done, total: voiceJob.total, characters: voiceJob.characters,
    spent: voiceJob.spent, uncertain: !!voiceJob.uncertain, error: voiceJob.error, version: voiceJob.version, revision: voiceJob.revision, operationId: voiceJob.operationId } : { status: 'idle' });
  const voicing = (id) => voiceJob.status === 'voicing' && (!id || voiceJob.id === id);
  const linesOf = (spec) => spec.scenes.filter((s) => s.type === 'step' && said(s.narration)).map((s) => ({ id: s.id, text: said(s.narration), audio: s.audio ? abs(s.audio) : null }));
  const labelIn = (list) => (v) => list.find((x) => x.value === v)?.label || 'a voice that is not in the list';
  const journalFile = (dir) => path.join(dir, 'voice-journal.json');
  function journalOf(dir, operationId) {
    const file = journalFile(dir);
    if (!fs.existsSync(file)) return [];
    try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(j?.entries) ? j.entries.filter((e) => e?.buildId === operationId) : null; } catch { return null; }
  }
  const unresolvedJournal = (dir) => {
    const file = journalFile(dir);
    if (!fs.existsSync(file)) return false;
    try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return !Array.isArray(j?.entries) || j.entries.some((e) => e?.status !== 'committed'); } catch { return true; }
  };
  // Confirmed receipts of one run into costs.json (idempotent by the journal's per-call operation ids), cache copies as
  // zero entries. Returns { characters, uncertain }: an unreadable journal or a pending/uncertain entry is uncertain.
  function settleRun(dir, operationId, out = null) {
    const entries = journalOf(dir, operationId);
    if (entries === null) return { characters: 0, uncertain: true };
    const committed = entries.filter((e) => e.status === 'committed'), open = entries.filter((e) => e.status !== 'committed');
    const at = now();
    const receipts = committed.map((e) => ({ operationId: e.operationId, at: e.at || at, by: 'revoice-all', sceneId: e.sceneId, voice: e.voice, model: e.model, characters: e.characters, cached: !!e.cached }));
    for (const t of out?.takes || []) if (t.cached && t.characters === 0 && typeof t.id === 'string') receipts.push({ operationId: `cache:${operationId}:${t.id}`, at, by: 'revoice-all', sceneId: t.id, voice: out.voice, model: out.model, characters: 0, cached: true });
    if (receipts.length) recordSpend(dir, receipts);
    return { characters: committed.reduce((n, e) => n + (Number.isSafeInteger(e.characters) ? e.characters : 0), 0), uncertain: open.length > 0 };
  }

  async function priceAll(spec, list, { balance = true, only = null } = {}) {
    const want = only || [...new Set([...list.map((v) => v.value), ...(EL_VOICE.test(spec.voice || '') ? [spec.voice] : [])])];
    const p = await voicer({ mode: 'price', voices: want, lines: linesOf(spec), balance });
    if (!p?.ok || !Array.isArray(p.voices)) throw new Error(p?.error || 'The narration could not be checked.');
    return p;
  }
  const bindingOf = (id, snap, voice, model, plan) => ({ kind: 'revoice-all', id, revision: snap.revision, version: snap.version, voice, model,
    lines: linesOf(snap.spec).map((l) => ({ id: l.id, text: l.text, audio: l.audio ? path.basename(l.audio) : null })), characters: plan.characters, kept: plan.kept, cached: plan.cached });

  // The lock (for the guard and the panel): null when line edits may be voiced. Cached per spec version; never reads the
  // balance and never touches the network.
  const lockCache = new Map();
  async function lockOf(id) {
    let snap;
    try { snap = review.snapshot(id); } catch { return null; }
    if (Number(snap.spec?.version) < 2) return null;
    const hit = lockCache.get(id);
    if (hit && hit.version === snap.version && Date.now() - hit.at < 60e3) return hit.value;
    let value;
    try {
      const list = await listVoices(), p = await priceAll(snap.spec, list, { balance: false }), st = narrationState(snap.spec, p, labelIn(list));
      value = st.lock ? st : null;
    } catch (e) {
      value = { lock: 'unknown', detected: null, sentence: `Studio could not check which voice the audio of this video is in (${String(e?.message || e).slice(0, 200)}). ${TAIL}` };
    }
    lockCache.set(id, { version: snap.version, at: Date.now(), value });
    return value;
  }

  function viewOf(id) {
    try { return { v: review.view(id) }; }
    catch (e) { return { status: e instanceof ReviewError ? e.status : e?.statusCode || 409, error: String(e?.message || e) }; }
  }

  async function voiceGet(res, id) {
    const got = viewOf(id);
    if (!got.v) return send(res, got.status === 404 ? 404 : got.status || 404, { ok: false, error: got.error || 'There is no Motion project with that name on this Mac.' });
    const v = got.v;
    if (Number(v.spec?.version) < 2 || !v.script) return send(res, 409, { ok: false, error: 'This video is not edited in the review yet. Open it from the Edit tab first.' });
    const list = await listVoices(), label = labelIn(list);
    let p;
    try { p = await priceAll(v.spec, list); } catch (e) { return send(res, 502, { ok: false, error: `The narration of this video could not be priced: ${e.message}`, job: voiceView(id) }); }
    const st = narrationState(v.spec, p, label);
    const inList = (x) => list.some((y) => y.value === x);
    const suggested = st.lock ? [st.lock === 'no_voice' ? st.detected : v.spec.voice, st.detected, defaultVoice].find(inList) || null : inList(v.spec.voice) ? v.spec.voice : null;
    const offered = list.flatMap((item) => {
      const x = p.voices.find((y) => y.voice === item.value);
      return x ? [{ value: item.value, label: item.label, characters: x.characters, kept: x.kept.length, cached: x.cached.length,
        quote: quotes.issue(bindingOf(id, v, item.value, p.model, x)) }] : [];
    });
    return send(res, 200, { ok: true, enabled: true, id, revision: v.revision, version: v.version,
      current: { voice: v.spec.voice || null, label: v.spec.voice ? label(v.spec.voice) : null }, lock: st.lock, detected: st.detected, sentence: st.sentence, suggested,
      lines: p.lines, voices: offered, creditsLeft: Number.isSafeInteger(p.creditsLeft) ? p.creditsLeft : null, problem: p.problem || null,
      spent: v.costs?.characters ?? 0, uncertain: v.review?.uncertain || [], blocked: blocked.get(id) || null, job: voiceView(id) });
  }

  async function voicePost(req, res, id) {
    let b;
    try { b = await readBody(req); } catch { return send(res, 400, { ok: false, error: 'Nothing was voiced: the request is not valid JSON.' }); }
    if (!b || typeof b !== 'object' || !Number.isSafeInteger(b.revision) || typeof b.version !== 'string' || typeof b.voice !== 'string' || !Number.isSafeInteger(b.confirmCharacters)) {
      return send(res, 400, { ok: false, error: 'Nothing was voiced: the request does not say which version, voice and number of characters it confirms.' });
    }
    if (voicing()) return send(res, 409, { ok: false, error: 'Another video is being voiced again. Nothing was voiced; try again when it finishes.' });
    if (blocked.has(id)) return send(res, 409, { ok: false, error: blocked.get(id) });
    const held = reserve(id, 'revoice-all');
    if (held.busy) return send(res, 409, { ok: false, error: `Nothing was voiced: this video is busy (${held.busy}). Try again when that finishes.` });
    const r = held.r;
    let transferred = false;
    try {
      if (studio.rendering(id)) return send(res, 409, { ok: false, error: 'This video is rendering, so it was not voiced again. Try again when the render finishes.' });
      let snap;
      try { snap = review.snapshot(id); } catch (e) { return send(res, e?.status || 404, { ok: false, error: String(e?.message || e) }); }
      if (Number(snap.spec?.version) < 2) return send(res, 409, { ok: false, error: 'This video is not edited in the review yet. Nothing was voiced.' });
      if (b.revision !== snap.revision || b.version !== snap.version) return send(res, 409, { ok: false, conflict: true, error: 'This video changed after it was priced. Nothing was voiced. Reload it and confirm the new price.' });
      const meta = readJson(path.join(snap.dir, 'review.json'));
      if (Object.values(meta?.operations || {}).some((o) => o?.status === 'uncertain' || (o?.kind === 'revoice-all' && o?.status === 'started')) || unresolvedJournal(snap.dir)) {
        return send(res, 409, { ok: false, error: 'An earlier ElevenLabs charge in this video could not be confirmed, so it was not voiced again. Nothing was voiced.' });
      }
      const list = await listVoices(), pick = list.find((v) => v.value === b.voice);
      if (!pick) return send(res, 400, { ok: false, error: 'Pick one of the ElevenLabs voices in the list. Nothing was voiced.' });
      let p;
      try { p = await priceAll(snap.spec, list, { only: [pick.value] }); } catch (e) { return send(res, 502, { ok: false, error: `The narration could not be priced again: ${e.message}. Nothing was voiced.` }); }
      const plan = p.voices[0];
      if (!plan || plan.voice !== pick.value) return send(res, 400, { ok: false, error: 'The chosen voice could not be priced. Nothing was voiced.' });
      const words = `Voicing this video again in ${pick.label}'s voice uses ${plan.characters} ElevenLabs characters.`;
      const fresh = quotes.consume(b.quote, bindingOf(id, snap, pick.value, p.model, plan));
      if (b.confirmCharacters !== plan.characters || !fresh) return send(res, 409, { ok: false, conflict: true, characters: plan.characters, error: `The voice quote changed or expired. ${words} Review it and confirm again. Nothing was voiced.` });
      if (plan.characters > 0 && !Number.isSafeInteger(p.creditsLeft)) return send(res, 400, { ok: false, error: `The ElevenLabs balance could not be read, even after retrying. ${words} Nothing was voiced.` });
      if (plan.characters > 0 && p.creditsLeft < plan.characters) return send(res, 400, { ok: false, error: `ElevenLabs has ${p.creditsLeft} characters left. ${words} Nothing was voiced.` });
      if (review.snapshot(id).version !== snap.version) return send(res, 409, { ok: false, conflict: true, error: 'This video changed. Nothing was voiced.' });
      const operationId = uuid();
      review.noteHeld(id, { reservation: r, operationId, record: { kind: 'revoice-all', status: 'started', at: now(), voice: pick.value, characters: plan.characters, revision: snap.revision, version: snap.version } });
      startVoicing(id, snap, pick, plan, p, r, operationId); transferred = true;
      return send(res, 200, { ok: true, started: true, operationId, job: voiceView(id) });
    } finally { if (!transferred) r.release(); }
  }

  function startVoicing(id, snap, pick, plan, priced, reservation, operationId) {
    const dir = snap.dir, voice = pick.value;
    const todo = linesOf(snap.spec);
    const job = voiceJob = { id, status: 'voicing', voice, done: 0, total: todo.length - plan.kept.length - plan.cached.length, characters: plan.characters,
      spent: 0, uncertain: false, error: null, version: null, revision: null, operationId };
    const work = async () => {
      let out = null;
      try {
        out = await voicer({ mode: 'whole', voice, dir: path.join(dir, 'assets'), lines: todo, maxCharacters: plan.characters, journal: journalFile(dir), operationId },
          (line) => { const m = /^\[voice\] (\d+)\/\d+ \S+ (\d+)/.exec(line); if (m) job.done = Number(m[1]); });
        // Spend first: whatever happens below, every confirmed charge is in costs.json and an unknown one stays visible.
        const settled = settleRun(dir, operationId, out?.ok ? out : null);
        // The journal, not the worker's word, says whether a charge is unknown (a pending entry is written before each call).
        Object.assign(job, { spent: settled.characters, uncertain: settled.uncertain });
        if (!out?.ok) throw new Error(out?.error || 'The voicing step failed.');
        if (job.uncertain) throw new Error('Some ElevenLabs usage could not be confirmed.');
        if (out.voice !== voice || typeof out.model !== 'string' || out.model !== priced.model) throw new Error('The voice that came back is not the one that was picked.');
        // Every line is either kept (its take already is this voice and text) or has exactly one new take in this project.
        const takesDir = fs.realpathSync(path.join(dir, 'assets', 'takes'));
        const want = new Set(todo.map((l) => l.id)), seen = new Map();
        for (const k of out.kept || []) { if (!want.has(k) || seen.has(k) || !plan.kept.includes(k)) throw new Error('The voicing step kept a line it should not have.'); seen.set(k, todo.find((l) => l.id === k).audio); }
        for (const t of out.takes || []) {
          if (!want.has(t.id) || seen.has(t.id)) throw new Error('The voicing step returned a missing, duplicate or extra line.');
          const file = path.resolve(String(t.path || ''));
          if (!fs.existsSync(file) || fs.lstatSync(file).isSymbolicLink() || path.dirname(fs.realpathSync(file)) !== takesDir || !TAKE_FILE.test(path.basename(file)) || !path.basename(file).startsWith(`${t.id}-`) || !fs.statSync(file).size) {
            throw new Error('A new take is outside this project or empty.');
          }
          seen.set(t.id, file);
        }
        if (seen.size !== want.size) throw new Error('The whole video was not voiced.');
        const proved = todo.map((l) => ({ id: l.id, text: l.text, audio: seen.get(l.id) }));
        const proof = await voicer({ mode: 'verify', voice, model: out.model, lines: proved });
        if (!proof?.ok || !Array.isArray(proof.checked) || proof.checked.length !== proved.length) throw new Error(proof?.error || 'The new takes could not be checked.');
        const durations = new Map(proof.checked.map((c) => [c.id, Number(c.duration)]));
        // The project as it was, kept beside it: Undo does not cross a whole-video voice change.
        const before = review.snapshot(id);
        if (before.revision !== snap.revision || before.version !== snap.version) throw new Error('The video changed while it was being voiced, so the new voice was not put in.');
        writeJson(path.join(dir, 'revoice', operationId, 'before.json'), { revision: before.revision, version: before.version, spec: before.spec, script: before.script });
        writeJson(path.join(dir, 'spec.before-revoice.json'), fs.readFileSync(path.join(dir, 'spec.json'), 'utf8'));
        const committed = review.commitHeld(id, { reservation, revision: snap.revision, version: snap.version, operationId, kind: 'revoice-all', boundary: true, result: { voice, characters: job.spent } }, ({ spec }) => {
          for (const scene of spec.scenes) {
            if (scene.type !== 'step') continue;
            const text = said(scene.narration);
            if (!text) { if (scene.audio) applyTake(scene, null); continue; }
            const file = seen.get(scene.id), d = durations.get(scene.id);
            if (!file || !Number.isFinite(d) || d <= 0) throw new Error(`slide ${scene.id} has no proven take`);
            const audio = relRepo(file);
            if (scene.audio === audio && said(scene.audioText) === text) continue;   // kept as it is
            applyLineTake(scene, { audio, audioDur: d });   // a slide that had no take: its length follows the new one
          }
          spec.voice = voice;
          spec.voiceFilter = typeof out.voiceFilter === 'string' ? out.voiceFilter : '';
          return { spec };
        });
        Object.assign(job, { status: 'done', version: committed.version, revision: committed.revision });
        lockCache.delete(id);
      } catch (error) {
        let settled = { characters: job.spent, uncertain: job.uncertain };
        try { settled = settleRun(dir, operationId, null); } catch (e) { settled = { characters: job.spent, uncertain: true }; blocked.set(id, `The spend record of this video could not be written (${e.message}). Nothing more was changed; check costs.json and voice-journal.json.`); }
        const uncertain = settled.uncertain || job.uncertain;
        const message = `${String(error?.message || error)} The video still has the voice it had.${uncertain ? ' An ElevenLabs charge could not be confirmed; voicing this video again is blocked until it is checked.' : ` ${settled.characters} confirmed characters were used; the takes made so far are kept, so voicing it again does not pay for them twice.`}`;
        try {
          review.noteHeld(id, { reservation, operationId, record: { kind: 'revoice-all', status: uncertain ? 'uncertain' : 'failed', at: now(), voice, characters: settled.characters, error: message, sceneId: null } });
        } catch (e) { blocked.set(id, `The outcome of voicing this video again could not be recorded (${e.message}). Nothing more was changed until Studio restarts.`); }
        Object.assign(job, { status: 'failed', spent: settled.characters, uncertain, error: message });
      } finally {
        reservation.release();
      }
    };
    work().catch((e) => { blocked.set(id, `Voicing this video again stopped unexpectedly (${e.message}). Nothing more was changed until Studio restarts.`); Object.assign(job, { status: 'failed', error: String(e?.message || e) }); });
  }

  // ---------------------------------------------------------------- startup recovery
  // A whole-video voicing that was running when the bridge stopped: its receipt says 'started' and the spec was never
  // committed (the commit writes 'done' in the same transaction). Confirmed charges go to costs.json; a charge the
  // journal cannot confirm stays 'uncertain' (visible, blocks paid lines and Save). No route is reachable before this.
  let recovered = false;
  function recover() {
    if (recovered) return;
    recovered = true;
    const dirs = [];
    for (const base of [motionDir, draftsDir(REPO_ROOT)]) {
      let names = [];
      try { names = fs.readdirSync(base); } catch { continue; }
      for (const n of names) if (base === motionDir ? nameOk(n) : DRAFT_ID.test(n)) dirs.push(n);
    }
    for (const id of dirs) {
      let dir, meta;
      try { dir = studio.dirOf(id); meta = readJson(path.join(dir, 'review.json')); } catch { continue; }
      const started = Object.entries(meta?.operations || {}).filter(([, o]) => o?.kind === 'revoice-all' && o?.status === 'started');
      if (!started.length) continue;
      const held = reserve(id, 'recover');
      if (held.busy) continue;
      try {
        for (const [op, rec] of started) {
          const s = settleRun(dir, op, null);
          review.noteHeld(id, { reservation: held.r, operationId: op, record: { ...rec, status: s.uncertain ? 'uncertain' : 'failed', characters: s.characters,
            error: `Voicing this video again stopped when Studio restarted. The video still has the voice it had.${s.uncertain ? ' An ElevenLabs charge could not be confirmed.' : ` ${s.characters} confirmed characters were used.`}` } });
        }
      } catch (e) { blocked.set(id, `An interrupted whole-video voicing could not be recovered (${e.message}). Nothing more was changed.`); }
      finally { held.r.release(); }
    }
  }

  // ---------------------------------------------------------------- HTTP
  const partsOf = (u) => u.pathname.replace(/\/+$/, '').split('/').slice(2).map((p) => { try { return decodeURIComponent(p); } catch { return '\u0000'; } });
  function owns(u) {
    const parts = partsOf(u);
    return (parts.length === 1 && parts[0] === 'open') || (parts.length === 2 && parts[1] === 'revoice-all');
  }
  async function handle(req, res, u) {
    try {
      if (!enabled()) return send(res, 200, { ok: true, enabled: false });
      recover();
      const parts = partsOf(u), m = req.method;
      if ((m === 'GET' || m === 'POST') && parts.length === 1 && parts[0] === 'open') return await handleOpen(req, res, u);
      if ((m === 'GET' || m === 'POST') && parts.length === 2 && parts[1] === 'revoice-all') {
        if (!idOk(parts[0])) return send(res, 404, { ok: false, error: 'There is no Motion project with that name on this Mac.' });
        return m === 'GET' ? await voiceGet(res, parts[0]) : await voicePost(req, res, parts[0]);
      }
      return send(res, 404, { ok: false, error: 'not found' });
    } catch (e) {
      if (!res.headersSent) send(res, e?.status || e?.statusCode || 500, { ok: false, error: String(e?.message || e) });
      return true;
    }
  }
  // Before the review and studio handlers. Answers (true) only to refuse; otherwise false and the request goes on.
  async function guard(req, res, u) {
    if (!enabled()) return false;
    try { recover(); } catch { /* per-project failures are in `blocked` */ }
    if (req.method === 'GET' || req.method === 'OPTIONS') return false;
    const [id, action, arg] = partsOf(u);
    if (!id || !idOk(id)) return false;
    if (voicing(id)) return send(res, 409, { ok: false, code: 'project_busy', error: 'This video is being voiced again in another voice. Nothing was changed; try again when that finishes.' });
    if (blocked.has(id)) return send(res, 409, { ok: false, code: 'recovery_required', error: blocked.get(id) });
    if (req.method === 'POST' && action === 'voice' && arg) {
      const l = await lockOf(id);
      if (l) return send(res, 409, { ok: false, code: 'voice_locked', lock: l.lock, error: `This line was not voiced. ${l.sentence}` });
    }
    return false;
  }
  const held = (id) => (voicing(id) ? 'revoice-all' : blocked.get(id) || studio.held(id));
  return { handle, guard, owns, held, lockOf, look, recover, voiceJob: (id) => voiceView(id), openJob: openView };
}
