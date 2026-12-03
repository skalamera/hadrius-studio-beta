// M7 P2: resolve a published Motion video's engine and its immutable published inputs.
//
// Import-safe and LOCAL-ONLY: no network, Drive, library, model, TTS or render call happens here. The fresh shared
// library script is supplied by the caller (the bridge, which owns provider access); an optional injected
// `fetchPublished` may materialize the exact published MP4 on a Mac that lacks the frozen copy. Nothing in an
// out/_motion project folder is ever written: every copy goes to a NEW caller-owned directory.
//
// Proof source is M6's immutable publish snapshot, never the editable project:
//   out/_motion/<name>/baseline.json                      (exact bytes -> baselineSha256)
//   out/_motion/<name>/drive-live.json                    (must agree with the baseline)
//   out/_motion/<name>/publish/<publishId>/inputs/**       (repo-shaped byte copies of every approved input:
//                                                           renderer files, shared music, spec/script/assets/...)
//   baseline.mp4.file                                     (the frozen published MP4)
// Not wired into the weekly automation yet (P7); classic drift never imports this module.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { MotionHold, hold, canon, sha256, SHA256, MD5, SPEC_VERSION, assertMotionName, assertLanguage, assertEngineAgreement,
  validateInputManifest } from './motion-contracts.mjs';
import { rendererIdentity, assetHashes, MOTION_RENDER_IDENTITY_FILES } from '../motion-publish.mjs';
import { sharedFingerprint } from '../motion-script.mjs';
import { specVersion } from '../motion-spec.mjs';

const check = (ok, code, detail) => { if (!ok) hold(code, detail); };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hashBytes = (b) => crypto.createHash('sha256').update(b).digest('hex');
const md5Bytes = (b) => crypto.createHash('md5').update(b).digest('hex');
/** Environment files the renderer reads that M6's identity does not pin (plan 3.1): fonts via the player's __ASSETS__. */
export const MOTION_FONT_DIR = 'assets/fonts';

function lstatOrNull(p) { try { return fs.lstatSync(p); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }
function regularFile(p, code, detail) {
  const st = lstatOrNull(p);
  check(st, code, detail);
  check(!st.isSymbolicLink(), 'motion_symlink_forbidden', detail);
  check(st.isFile(), code, `${detail} is not a regular file`);
  return p;
}
/** Every regular file under dir (sorted, POSIX-relative); any symlink anywhere is a hold. */
export function walkFiles(dir, { skip = () => false } = {}) {
  const out = [];
  const visit = (abs, rel) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (skip(r, e)) continue;
      check(!e.isSymbolicLink(), 'motion_symlink_forbidden', r);
      if (e.isDirectory()) visit(path.join(abs, e.name), r);
      else if (e.isFile()) out.push(r);
      else hold('motion_unsafe_path', `${r} is not a regular file`);
    }
  };
  visit(dir, '');
  return out;
}
const fileId = (abs) => { const b = fs.readFileSync(abs); return { sha256: hashBytes(b), bytes: b.length }; };

function readBaseline(projectDir, name) {
  const file = path.join(projectDir, 'baseline.json');
  if (!lstatOrNull(file)) hold('motion_baseline_missing', `${name} has no Motion baseline on this Mac`);
  regularFile(file, 'motion_baseline_invalid', 'baseline.json');
  const bytes = fs.readFileSync(file);
  let b;
  try { b = JSON.parse(bytes.toString('utf8')); } catch { hold('motion_baseline_invalid', 'baseline.json is not JSON'); }
  check(b && b.schema === 1, 'motion_baseline_invalid', 'baseline.schema');
  check(b.engine === 'motion', b.engine == null ? 'motion_engine_unbound' : 'motion_engine_mismatch', `baseline.engine=${String(b.engine)}`);
  check(b.name === name, 'motion_baseline_invalid', 'baseline.name');
  check(b.status === 'live', 'motion_baseline_stale', `baseline.status=${String(b.status)}`);
  check(UUID.test(b.publishId || ''), 'motion_baseline_invalid', 'baseline.publishId');
  check(b.spec && SPEC_VERSION.test(b.spec.version || '') && SHA256.test(b.spec.sha256 || '') && b.spec.sha256.startsWith(b.spec.version), 'motion_baseline_invalid', 'baseline.spec');
  check(b.mp4 && SHA256.test(b.mp4.sha256 || '') && MD5.test(b.mp4.md5 || '') && Number.isSafeInteger(b.mp4.bytes), 'motion_baseline_invalid', 'baseline.mp4');
  check(b.renderer && SHA256.test(b.renderer.sha256 || '') && canon(b.renderer.files) === canon(MOTION_RENDER_IDENTITY_FILES), 'motion_baseline_invalid', 'baseline.renderer');
  check(Array.isArray(b.assets) && b.assets.length > 0, 'motion_baseline_invalid', 'baseline.assets');
  check(b.drive && typeof b.drive.fileId === 'string' && b.drive.md5 === b.mp4.md5, 'motion_baseline_invalid', 'baseline.drive');
  check(b.script && SHA256.test(b.script.fingerprint || ''), 'motion_baseline_invalid', 'baseline.script');
  assertLanguage(b.language, 'baseline.language');
  return { file, bytes, sha256: hashBytes(bytes), baseline: b };
}

function readLive(projectDir, b) {
  const file = path.join(projectDir, 'drive-live.json');
  if (!lstatOrNull(file)) hold('motion_live_record_mismatch', 'drive-live.json is missing');
  regularFile(file, 'motion_live_record_mismatch', 'drive-live.json');
  const bytes = fs.readFileSync(file);
  let l;
  try { l = JSON.parse(bytes.toString('utf8')); } catch { hold('motion_live_record_mismatch', 'drive-live.json is not JSON'); }
  const agree = l && l.schema === 1 && l.name === b.name && l.engine === 'motion' && l.jobId === b.publishId && l.originalSha256 === b.mp4.sha256
    && l.publishedSha256 === b.mp4.sha256 && l.driveMd5 === b.mp4.md5 && l.specVersion === b.spec.version && l.driveFileId === b.drive.fileId;
  check(agree, 'motion_live_record_mismatch', 'drive-live.json does not describe the baseline publication');
  return { file, bytes, live: l };
}

/** Explicit {sceneId -> script step} join by motionSceneId; never by array position or filename. */
export function sceneMap(spec, script, assetsByPath = new Map(), name = spec.name) {
  const prefix = `out/_motion/${name}/`;
  const slides = (spec.scenes || []).filter((s) => s.type === 'step');
  const ids = new Set();
  for (const s of spec.scenes || []) { check(typeof s.id === 'string' && !ids.has(s.id), 'motion_scene_mapping_invalid', `duplicate scene id ${s.id}`); ids.add(s.id); }
  const steps = Array.isArray(script?.steps) ? script.steps : hold('motion_scene_mapping_invalid', 'script has no steps');
  const bySceneId = new Map();
  steps.forEach((st, i) => {
    if (st.motionSceneId == null) return;
    check(typeof st.motionSceneId === 'string', 'motion_scene_mapping_invalid', `step ${i} motionSceneId`);
    check(!bySceneId.has(st.motionSceneId), 'motion_scene_mapping_invalid', `scene ${st.motionSceneId} is mapped by two script steps`);
    const scene = slides.find((s) => s.id === st.motionSceneId);
    check(scene, 'motion_scene_mapping_invalid', `script step ${i} maps to unknown scene ${st.motionSceneId}`);
    bySceneId.set(st.motionSceneId, { step: st, scriptIndex: i });
  });
  const rows = [];
  for (const s of slides) {
    const hit = bySceneId.get(s.id);
    if (s.source === 'drawn') {
      if (hit) check(hit.step.capture === false, 'motion_scene_mapping_invalid', `drawn scene ${s.id} maps to a capturable step`);
      rows.push({ sceneId: s.id, source: 'drawn', scriptIndex: hit ? hit.scriptIndex : null, stepIndex: hit ? hit.step.index ?? null : null,
        originalMedia: null, rawSha256: null, fittedImage: s.image, fittedSha256: assetsByPath.get(s.image)?.sha256 ?? null, status: 'drawn_not_checked' });
      continue;
    }
    check(s.source === 'capture', 'motion_scene_mapping_invalid', `scene ${s.id} source=${String(s.source)}`);
    check(hit, 'motion_scene_mapping_invalid', `captured scene ${s.id} has no script step`);
    check(hit.step.capture !== false && typeof hit.step.motionCapture === 'string', 'motion_scene_mapping_invalid', `captured scene ${s.id} has no original capture`);
    rows.push({ sceneId: s.id, source: 'capture', scriptIndex: hit.scriptIndex, stepIndex: hit.step.index ?? null, stepId: s.stepId ?? null,
      originalMedia: hit.step.motionCapture, rawSha256: assetsByPath.get(prefix + hit.step.motionCapture)?.sha256 ?? null,
      replayMedia: hit.step.media?.pre ?? null, fittedImage: s.image, fittedSha256: assetsByPath.get(s.image)?.sha256 ?? null });
  }
  check(bySceneId.size === rows.filter((r) => r.scriptIndex !== null).length, 'motion_scene_mapping_invalid', 'a script step maps to a non-slide scene');
  return rows;
}

/**
 * Verify the published snapshot on this Mac. Reads only; returns everything later stages bind. Holds (never classic,
 * never no_change) on any missing/mismatched evidence.
 */
export async function resolvePublishedSnapshot({ repo, name, fetchPublished = null }) {
  assertMotionName(name);
  const root = fs.realpathSync(repo);
  const projectDir = path.join(root, 'out', '_motion', name);
  const pst = lstatOrNull(projectDir);
  check(pst && pst.isDirectory() && !pst.isSymbolicLink(), 'motion_baseline_missing', `${name} has no Motion project on this Mac`);
  const { file: baselinePath, bytes: baselineBytes, sha256: baselineSha256, baseline } = readBaseline(projectDir, name);
  const { file: livePath, bytes: liveBytes, live } = readLive(projectDir, baseline);

  const snapshotRoot = path.join(projectDir, 'publish', baseline.publishId, 'inputs');
  const sst = lstatOrNull(snapshotRoot);
  check(sst && sst.isDirectory() && !sst.isSymbolicLink(), 'motion_published_inputs_missing', `publish/${baseline.publishId}/inputs is missing`);
  const snapshotFiles = walkFiles(snapshotRoot);
  const prefix = `out/_motion/${name}/`;
  const snapProject = path.join(snapshotRoot, 'out', '_motion', name);
  const specPath = regularFile(path.join(snapProject, 'spec.json'), 'motion_published_inputs_missing', 'frozen spec.json');
  const scriptPath = regularFile(path.join(snapProject, 'script.json'), 'motion_published_inputs_missing', 'frozen script.json');
  const specBytes = fs.readFileSync(specPath);
  check(hashBytes(specBytes) === baseline.spec.sha256 && specVersion(specBytes.toString('utf8')) === baseline.spec.version, 'motion_input_hash_mismatch', 'frozen spec.json is not the published spec');
  const spec = JSON.parse(specBytes.toString('utf8'));
  check(spec.engine === 'motion', spec.engine == null ? 'motion_engine_unbound' : 'motion_engine_mismatch', `spec.engine=${String(spec.engine)}`);
  check(spec.name === name && Number(spec.version) === Number(baseline.spec.schema ?? 2), 'motion_baseline_invalid', 'spec name/schema');
  check(spec.language === baseline.language, 'motion_baseline_invalid', 'spec.language != baseline.language');
  const scriptBytes = fs.readFileSync(scriptPath);
  let script;
  try { script = JSON.parse(scriptBytes.toString('utf8')); } catch { hold('motion_published_inputs_missing', 'frozen script.json is not JSON'); }

  // Renderer: the frozen renderer files must be exactly the published identity.
  let snapIdentity;
  try { snapIdentity = rendererIdentity(snapshotRoot); } catch (e) { hold('motion_published_inputs_missing', e.message); }
  check(snapIdentity === baseline.renderer.sha256, 'motion_input_hash_mismatch', 'frozen renderer files are not the published renderer');
  let currentIdentity = null;
  try { currentIdentity = rendererIdentity(root); } catch { currentIdentity = null; }

  // Every reference the frozen spec/script makes, recomputed independently, must equal the baseline's asset list.
  let computed;
  try { computed = assetHashes(snapshotRoot, spec, script, snapProject); } catch (e) { hold('motion_published_inputs_missing', e.message); }
  const want = new Map(baseline.assets.map((a) => [a.path, a]));
  const got = new Map(computed.map((a) => [a.path, a]));
  for (const [p, a] of want) {
    const g = got.get(p);
    check(g, 'motion_input_manifest_incomplete', `baseline asset ${p} is not referenced by the frozen spec/script`);
    check(g.sha256 === a.sha256 && g.bytes === a.bytes, 'motion_input_hash_mismatch', p);
  }
  for (const p of got.keys()) check(want.has(p), 'motion_input_manifest_incomplete', `frozen spec/script references ${p}, which the baseline does not pin`);
  for (const s of spec.scenes) for (const k of ['image', 'audio']) if (s[k]) check(!path.isAbsolute(s[k]), 'motion_unsafe_path', `${s.id}.${k} is absolute`);

  // The frozen published MP4.
  check(typeof baseline.mp4.file === 'string' && baseline.mp4.file.startsWith(`${prefix}publish/${baseline.publishId}/`) && !baseline.mp4.file.includes('..'),
    'motion_baseline_invalid', 'baseline.mp4.file');
  let mp4Path = path.join(root, baseline.mp4.file);
  if (!lstatOrNull(mp4Path)) {
    if (!fetchPublished) hold('motion_published_inputs_missing', 'the frozen published MP4 is not on this Mac');
    mp4Path = await fetchPublished({ fileId: baseline.drive.fileId, revisionId: baseline.drive.revisionId, md5: baseline.mp4.md5, sha256: baseline.mp4.sha256 });
  }
  regularFile(mp4Path, 'motion_published_inputs_missing', 'published MP4');
  const mp4Bytes = fs.readFileSync(mp4Path);
  check(mp4Bytes.length === baseline.mp4.bytes && hashBytes(mp4Bytes) === baseline.mp4.sha256 && md5Bytes(mp4Bytes) === baseline.mp4.md5,
    'motion_input_hash_mismatch', 'the published MP4 is not the baseline bytes');

  const fontsDir = path.join(root, MOTION_FONT_DIR);
  const fonts = lstatOrNull(fontsDir) ? walkFiles(fontsDir).map((f) => ({ path: `${MOTION_FONT_DIR}/${f}`, ...fileId(path.join(fontsDir, f)) })) : [];
  check(fonts.length > 0, 'motion_published_inputs_missing', 'the renderer fonts are missing on this Mac');

  const assetsByPath = new Map(computed.map((a) => [a.path, a]));
  const scenes = sceneMap(spec, script, assetsByPath, name);
  let localSpecSha = null;
  try { localSpecSha = hashBytes(fs.readFileSync(path.join(projectDir, 'spec.json'))); } catch { /* an absent editable spec is not proof of anything */ }
  return {
    name, repo: root, projectDir, baselinePath, baselineBytes, baselineSha256, baseline, livePath, liveBytes, live,
    snapshotRoot, snapshotFiles, specPath, specBytes, spec, scriptPath, scriptBytes, script, mp4Path,
    assets: computed, fonts, scenes, drawn: scenes.filter((r) => r.source === 'drawn').map((r) => r.sceneId),
    renderer: { baseline: baseline.renderer.sha256, snapshot: snapIdentity, current: currentIdentity, changed: currentIdentity !== baseline.renderer.sha256 },
    localEdited: localSpecSha !== baseline.spec.sha256,
  };
}

/**
 * The engine this video is ACTUALLY published with, from the fresh shared script (authoritative) and the local M6
 * records. Returns 'classic' only when nothing claims Motion; a stale local script never decides it.
 */
export function publishedEngine({ shared, repo, name }) {
  assertMotionName(name);
  let baseline = null;
  const file = path.join(repo, 'out', '_motion', name, 'baseline.json');
  if (lstatOrNull(file)) { try { baseline = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { hold('motion_baseline_invalid', 'baseline.json is not JSON'); } }
  return { engine: assertEngineAgreement({ shared, baseline }), baseline };
}

function copyFileExact(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
}

/**
 * Engine dispatch + immutable input resolution (plan 3.2). Classic returns {engine:'classic',name} and touches nothing.
 * Motion copies the verified snapshot into a NEW `outDir` (repo-shaped render root, exact baseline bytes, original MP4)
 * and writes an input manifest; it never enrolls a classic baseline, renders or publishes.
 */
export async function resolveMotionInputs({ name, repo, shared, outDir, fetchPublished = null }) {
  const { engine, baseline: localBaseline } = publishedEngine({ shared, repo, name });
  if (engine === 'classic') return { engine: 'classic', name };
  check(shared.motionPublish && shared.motionPublish.publishId === localBaseline.publishId, 'motion_baseline_stale',
    'the shared script names a different Motion publication than this Mac\'s baseline');
  check(!shared.driveVideoId || shared.driveVideoId === localBaseline.drive?.fileId, 'motion_baseline_stale', 'shared Drive video differs from the baseline');
  check(sharedFingerprint(shared) === localBaseline.script?.fingerprint, 'motion_script_fingerprint_drift', 'the shared script changed since this publication');
  const snap = await resolvePublishedSnapshot({ repo, name, fetchPublished });
  // Owner decision 2026-12-03 (3): a renderer that changed on this Mac is NOT held outright. The repair renders the
  // FROZEN published renderer files, and the per-job exact control render is the gate: if the control reproduces the
  // published MP4 exactly, the changed environment is acceptable; if it does not, motion_control_not_baseline holds.
  // Both identities travel to the certificate. (The motion_renderer_changed code remains for callers that cannot run a
  // control.)
  const requalification = snap.renderer.changed ? 'exact_control_required' : 'unchanged';

  check(typeof outDir === 'string' && path.isAbsolute(outDir), 'motion_unsafe_path', 'outDir must be absolute');
  check(!lstatOrNull(outDir), 'motion_output_exists', outDir);
  const projectRoot = path.join(snap.repo, 'out', '_motion') + path.sep;
  check(!path.resolve(outDir).startsWith(projectRoot), 'motion_unsafe_path', 'outDir may not be inside a Motion project');
  const baselineDir = path.join(outDir, 'baseline');
  const files = [];
  const add = (rel, role, source, extra = {}) => { const id = fileId(path.join(baselineDir, rel)); files.push({ path: rel, role, ...id, source, ...extra }); };
  fs.mkdirSync(baselineDir, { recursive: true });
  fs.writeFileSync(path.join(baselineDir, 'baseline.json'), snap.baselineBytes, { flag: 'wx' }); add('baseline.json', 'baseline', path.relative(snap.repo, snap.baselinePath));
  fs.writeFileSync(path.join(baselineDir, 'drive-live.json'), snap.liveBytes, { flag: 'wx' }); add('drive-live.json', 'live', path.relative(snap.repo, snap.livePath));
  copyFileExact(snap.mp4Path, path.join(baselineDir, 'original.mp4')); add('original.mp4', 'published-mp4', snap.baseline.mp4.file);
  const prefix = `out/_motion/${name}/`;
  const roleOf = new Map(snap.assets.map((a) => [a.path, a]));
  for (const rel of snap.snapshotFiles) {
    copyFileExact(path.join(snap.snapshotRoot, rel), path.join(baselineDir, 'root', rel));
    const a = roleOf.get(rel);
    const role = a ? a.role : MOTION_RENDER_IDENTITY_FILES.includes(rel) ? 'renderer' : rel === `${prefix}spec.json` ? 'spec' : rel === `${prefix}script.json` ? 'script' : 'project';
    add(`root/${rel}`, role, `publish/${snap.baseline.publishId}/inputs/${rel}`, a?.scene ? { scene: a.scene } : {});
  }
  for (const f of snap.fonts) { copyFileExact(path.join(snap.repo, f.path), path.join(baselineDir, 'root', f.path)); add(`root/${f.path}`, 'font', f.path); }
  const inputManifest = { schema: 1, engine: 'motion', name, baselineSha256: snap.baselineSha256, files,
    environment: { rendererCurrent: snap.renderer.current, rendererPublished: snap.renderer.baseline } };
  validateInputManifest(inputManifest);
  const manifestPath = path.join(outDir, 'inputs.json');
  fs.writeFileSync(manifestPath, JSON.stringify(inputManifest, null, 1) + '\n', { flag: 'wx' });
  const result = {
    engine: 'motion', name, baselineDir, baselineSha256: snap.baselineSha256, baseline: snap.baseline,
    projectDir: path.join(baselineDir, 'root', 'out', '_motion', name), scriptPath: path.join(baselineDir, 'root', prefix, 'script.json'),
    specPath: path.join(baselineDir, 'root', prefix, 'spec.json'), renderRoot: path.join(baselineDir, 'root'),
    originalVideo: path.join(baselineDir, 'original.mp4'), inputManifest: manifestPath, inputHash: sha256(canon(inputManifest)),
    scenes: snap.scenes, drawn: snap.drawn, localEdited: snap.localEdited, renderer: { ...snap.renderer, requalification },
  };
  verifyMotionInputs(result);
  return result;
}

/** Rehash every retained input; any change, addition, removal or link is a hold. */
export function verifyMotionInputs(inputs) {
  check(inputs && inputs.engine === 'motion', 'motion_unknown_engine', 'inputs.engine');
  const bytes = fs.readFileSync(regularFile(inputs.inputManifest, 'motion_published_inputs_missing', 'inputs.json'));
  const m = validateInputManifest(JSON.parse(bytes.toString('utf8')));
  check(sha256(canon(m)) === inputs.inputHash, 'motion_input_hash_mismatch', 'inputs.json changed');
  check(m.baselineSha256 === inputs.baselineSha256, 'motion_input_hash_mismatch', 'baseline hash');
  const listed = new Set(m.files.map((f) => f.path));
  for (const f of m.files) {
    const abs = regularFile(path.join(inputs.baselineDir, f.path), 'motion_published_inputs_missing', f.path);
    const id = fileId(abs);
    check(id.sha256 === f.sha256 && id.bytes === f.bytes, 'motion_input_hash_mismatch', f.path);
  }
  for (const rel of walkFiles(inputs.baselineDir)) check(listed.has(rel), 'motion_input_hash_mismatch', `unlisted file ${rel}`);
  check(hashBytes(fs.readFileSync(path.join(inputs.baselineDir, 'baseline.json'))) === inputs.baselineSha256, 'motion_input_hash_mismatch', 'baseline.json');
  return true;
}

/** Cache key (P2.5): binds every input that may change a result; cross-engine reuse is impossible by construction. */
export function motionCacheKey(parts) {
  const need = ['baselineSha256', 'inputHash', 'selectionHash', 'preparationHash', 'reviewHash', 'repairPlanKey', 'profileSha256', 'qaSourceSha256'];
  for (const k of need) check(SHA256.test(parts?.[k] || ''), 'motion_invalid_hash', `cache key ${k}`);
  check(Object.keys(parts).every((k) => need.includes(k)), 'motion_unknown_field', 'cache key');
  return sha256(canon({ engine: 'motion', ...parts }));
}

export { MotionHold };
