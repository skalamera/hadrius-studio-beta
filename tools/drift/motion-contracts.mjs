// M7 P0: strict cross-stage contracts for drift repair of published Motion videos.
//
// Import-safe: no I/O at import time, no process, network, model or service calls. Every validator is an explicit
// allowlist with required fields and throws a named MotionHold; there is no "return true on unknown" path. A hold is an
// operational stop (evidence pending / setup required), never a human re-record verdict and never `no_change`.
//
// Shapes are the M7 plan's sections 3.3 (job + retained automatic result, release.json) and 3.4 (certificate).
// Nothing here is wired into the weekly automation yet (P7); classic drift never imports this module.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const MOTION_HOLD_CODES = Object.freeze([
  // shape / binding
  'motion_missing_field', 'motion_unknown_field', 'motion_invalid_field', 'motion_invalid_hash', 'motion_invalid_spec_version',
  'motion_unsafe_path', 'motion_symlink_forbidden', 'motion_caller_scope_forbidden', 'motion_job_binding_mismatch',
  'motion_input_manifest_incomplete',
  // engine dispatch (P0.3 / P2)
  'motion_engine_unbound', 'motion_engine_mismatch', 'motion_unknown_engine', 'motion_library_unavailable',
  // language
  'motion_localized_baseline_mapping_required', 'motion_language_unsupported',
  // certificate
  'motion_certificate_evidence_missing', 'motion_certificate_inconsistent',
  // published inputs (P2)
  'motion_baseline_missing', 'motion_baseline_invalid', 'motion_baseline_stale', 'motion_live_record_mismatch',
  'motion_published_inputs_missing', 'motion_input_hash_mismatch', 'motion_renderer_changed', 'motion_scene_mapping_invalid',
  'motion_script_fingerprint_drift', 'motion_output_exists',
  // probe / control (P1)
  'motion_probe_revoice_required', 'motion_probe_render_failed', 'motion_probe_evidence_invalid', 'motion_probe_not_repeatable',
  'motion_control_not_baseline', 'motion_render_source_changed', 'motion_policy_unapproved', 'motion_profile_mismatch',
  // detection / replay (P3)
  'motion_replay_prerequisite_unverified', 'motion_structure_mismatch', 'motion_drawn_change_unproved',
  // patch / M2 geometry (P4)
  'motion_patch_invalid', 'motion_invalid_geometry_changes', 'motion_capture_geometry_unverified', 'motion_geometry_mapping_conflict',
  'motion_candidate_spec_tampered', 'motion_noop',
  // scope (P5)
  'motion_trace_invalid', 'motion_scope_expansion_required', 'motion_scope_out_of_bounds', 'motion_no_protected_frames',
  'motion_encoder_guard_unmeasured', 'motion_retime_scope_unproved',
  // certificate gate (P6)
  'motion_frame_coverage_missing', 'motion_frame_or_timing_evidence_invalid', 'motion_duplicate_frame_evidence',
  'motion_protected_frame_changed', 'motion_soundtrack_changed_or_unproved', 'motion_floor_unapproved', 'motion_candidate_not_adopted',
  'motion_workers_unpinned',
  // weekly wiring / approval / publish / promotion (P7-P11, phase C)
  'motion_narration_repair_unsupported', 'motion_target_move_unsupported', 'motion_capture_missing', 'motion_article_state_unavailable',
  'motion_release_invalid', 'motion_release_stale', 'motion_project_edited', 'motion_preview_unbound', 'motion_drift_disabled',
  'motion_publish_failed', 'motion_promotion_failed', 'motion_result_invalid',
  // M7 extension A: Pylon article binding (visual-only video src + approved narration text replacements)
  'motion_article_mismatch', 'motion_article_shape', 'motion_article_text_ambiguous', 'motion_article_changed',
  // M7 extension B (P9): same-intent narration repair (voice, retime, scene-aligned certificate, offline ASR)
  'motion_narration_review_unverified', 'motion_narration_mapping_invalid', 'motion_voice_unproven', 'motion_voice_credits_unavailable',
  'motion_voice_allowance_exceeded', 'motion_voice_spend_unresolved', 'motion_narration_audio_unproved', 'motion_take_format_mismatch',
  'motion_transcript_failed', 'motion_asr_unavailable', 'motion_candidate_not_reproducible',
  // M7 extension C: drawn unreachable screens, added/removed/reordered slides, features removed from the app
  'motion_feature_removed', 'motion_unreachable_unconfirmed', 'motion_draw_limit', 'motion_draw_failed', 'motion_structure_unproved',
  'motion_added_step_unreviewed',
]);
/** Owner decision 2026-12-03: every probe/control/candidate render uses exactly this many workers (2 workers differed). */
export const MOTION_WORKERS = 4;
const CODES = new Set(MOTION_HOLD_CODES);

/** Every failure is an operational hold: retryable once the evidence/setup exists, never a human re-record verdict. */
export class MotionHold extends Error {
  constructor(code, detail = null, cause = undefined) {
    if (!CODES.has(code)) throw new TypeError(`unknown Motion hold code: ${code}`);
    super(`${code}${detail ? `: ${detail}` : ''}`, cause === undefined ? undefined : {cause});
    this.name = 'MotionHold'; this.code = code; this.detail = detail;
    this.status = 'operational_hold'; this.humanRequired = false; this.retryable = true;
  }
}
export const hold = (code, detail) => { throw new MotionHold(code, detail); };
const check = (ok, code, detail) => { if (!ok) hold(code, detail); };

export const SHA256 = /^[a-f0-9]{64}$/;
export const MD5 = /^[a-f0-9]{32}$/;
export const SPEC_VERSION = /^[a-f0-9]{16}$/;
export const MOTION_NAME = /^[A-Za-z0-9][\w.-]*$/;
export const SUPPORTED_LANGUAGES = Object.freeze(['en']);
export const MOTION_POLICIES = Object.freeze(['exact']);            // owner decision 2026-12-03; similarity is not approved
/** Keys a caller may never supply anywhere in a Motion job/release/certificate: scope is derived, not requested. */
export const FORBIDDEN_SCOPE_KEYS = Object.freeze(['dirtyRanges', 'dirtyFrames', 'excludeFrames', 'excludedFrames', 'excludeScenes',
  'allowedScenes', 'allowedFrames', 'exclusions', 'mask', 'masks', 'ignoreFrames', 'ignoreRegions', 'skipFrames', 'protectedOverride']);

export const canon = (value) => JSON.stringify(value, (key, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
export const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export function assertSha256(v, field) { check(typeof v === 'string' && SHA256.test(v), 'motion_invalid_hash', field); return v; }
export function assertSpecVersion(v, field = 'specVersion') { check(typeof v === 'string' && SPEC_VERSION.test(v), 'motion_invalid_spec_version', field); return v; }
export function assertMotionName(v, field = 'name') {
  check(typeof v === 'string' && MOTION_NAME.test(v) && !v.includes('..') && !/^d[0-9a-f]{12}$/.test(v)
    && !['open', 'drafts', 'chat', 'fonts'].includes(v), 'motion_invalid_field', field);
  return v;
}

/** Exactly these keys: every `required` present, nothing outside `required`+`optional`. */
export function strictKeys(obj, required, optional = [], where = 'object') {
  check(isObj(obj), 'motion_invalid_field', where);
  for (const k of required) check(Object.hasOwn(obj, k) && obj[k] !== undefined, 'motion_missing_field', `${where}.${k}`);
  const allowed = new Set([...required, ...optional]);
  for (const k of Object.keys(obj)) {
    check(!FORBIDDEN_SCOPE_KEYS.includes(k), 'motion_caller_scope_forbidden', `${where}.${k}`);
    check(allowed.has(k), 'motion_unknown_field', `${where}.${k}`);
  }
  return obj;
}

/** Deep scan: no caller-selected exclusions at any depth (including service-added envelopes we do not own). */
export function assertNoCallerScope(value, where = 'value', seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) { value.forEach((x, i) => assertNoCallerScope(x, `${where}[${i}]`, seen)); return; }
  for (const [k, v] of Object.entries(value)) {
    check(!FORBIDDEN_SCOPE_KEYS.includes(k), 'motion_caller_scope_forbidden', `${where}.${k}`);
    assertNoCallerScope(v, `${where}.${k}`, seen);
  }
}

export function assertLanguage(lang, where = 'language') {
  if (lang === 'es') hold('motion_localized_baseline_mapping_required', where);
  check(SUPPORTED_LANGUAGES.includes(lang), 'motion_language_unsupported', `${where}=${String(lang)}`);
  return lang;
}

/** A safe relative path inside its own manifest root (POSIX, no traversal, no dot segments, no hidden files). */
export function assertSafeRelative(rel, where = 'path') {
  check(typeof rel === 'string' && rel.length > 0 && !path.isAbsolute(rel) && !rel.includes('\\') && !rel.includes('\0')
    && rel.split('/').every((s) => s && s !== '.' && s !== '..' && !s.startsWith('.')), 'motion_unsafe_path', `${where}=${String(rel).slice(0, 160)}`);
  return rel;
}

/**
 * An absolute retained path: normalized, regular file (or directory when `dir`), no symlink anywhere on the path, and
 * contained in one of `roots` when given. `io` is injectable for tests (defaults to node:fs).
 */
export function assertRetainedPath(p, { where = 'path', dir = false, roots = null, io = fs, exists = true } = {}) {
  check(typeof p === 'string' && path.isAbsolute(p) && path.normalize(p) === p && !p.includes('\0') && !p.endsWith(path.sep), 'motion_unsafe_path', `${where} must be an absolute normalized path`);
  if (roots) check(roots.some((r) => p.startsWith(path.resolve(r) + path.sep)), 'motion_unsafe_path', `${where} is outside the retained roots`);
  if (!exists) return p;
  let st;
  try { st = io.lstatSync(p); } catch { hold('motion_unsafe_path', `${where} does not exist`); }
  check(!st.isSymbolicLink(), 'motion_symlink_forbidden', where);
  check(dir ? st.isDirectory() : st.isFile(), 'motion_unsafe_path', `${where} is not a regular ${dir ? 'directory' : 'file'}`);
  let real;
  try { real = io.realpathSync(p); } catch { hold('motion_unsafe_path', where); }
  check(real === p, 'motion_symlink_forbidden', `${where} resolves through a link`);
  return p;
}

// -------------------------------------------------------------------------------------------- job (plan 3.3)
const AUTOMATIC_RESULT_PATHS = ['candidate', 'verification', 'automaticQa', 'release'];
const AUTOMATIC_RESULT_DIRS = ['baselineDir', 'projectDir'];
const AUTOMATIC_RESULT_HASHES = ['sha256', 'baselineSha256', 'releaseSha256', 'profileSha256'];

export function validateMotionAutomaticResult(r, { checkFiles = false, io = fs, roots = null } = {}) {
  strictKeys(r, ['engine', ...AUTOMATIC_RESULT_PATHS, ...AUTOMATIC_RESULT_DIRS, ...AUTOMATIC_RESULT_HASHES], [], 'automaticResult');
  check(r.engine === 'motion', 'motion_unknown_engine', `automaticResult.engine=${String(r.engine)}`);
  for (const k of AUTOMATIC_RESULT_HASHES) assertSha256(r[k], `automaticResult.${k}`);
  for (const k of AUTOMATIC_RESULT_PATHS) assertRetainedPath(r[k], { where: `automaticResult.${k}`, io, roots, exists: checkFiles });
  for (const k of AUTOMATIC_RESULT_DIRS) assertRetainedPath(r[k], { where: `automaticResult.${k}`, io, roots, exists: checkFiles, dir: true });
  check(path.extname(r.candidate) === '.mp4', 'motion_invalid_field', 'automaticResult.candidate must be an .mp4');
  return r;
}

/** A complete Motion `auto_update` job. Service envelope keys are tolerated at the top level only; Motion objects are strict. */
export function validateMotionJob(job, opts = {}) {
  check(isObj(job), 'motion_invalid_field', 'job');
  assertNoCallerScope(job, 'job');
  check(job.kind === 'auto_update', 'motion_invalid_field', `job.kind=${String(job.kind)}`);
  assertMotionName(job.video_name, 'job.video_name');
  check(isObj(job.details), 'motion_missing_field', 'job.details');
  const { preview, execution } = job.details;
  strictKeys(preview, ['path', 'sha256', 'verification', 'releaseSha256'], [], 'details.preview');
  strictKeys(execution, ['schema', 'engine', 'scriptName', 'automaticResult'], [], 'details.execution');
  check(execution.schema === 1, 'motion_invalid_field', 'details.execution.schema');
  if (execution.engine === undefined || execution.engine === null) hold('motion_engine_unbound', 'details.execution.engine');
  check(execution.engine === 'motion', 'motion_unknown_engine', `details.execution.engine=${String(execution.engine)}`);
  const r = validateMotionAutomaticResult(execution.automaticResult, opts);
  assertSha256(preview.sha256, 'details.preview.sha256'); assertSha256(preview.releaseSha256, 'details.preview.releaseSha256');
  assertRetainedPath(preview.path, { where: 'details.preview.path', io: opts.io || fs, roots: opts.roots || null, exists: !!opts.checkFiles });
  assertRetainedPath(preview.verification, { where: 'details.preview.verification', io: opts.io || fs, roots: opts.roots || null, exists: !!opts.checkFiles });
  // One artifact, one release, one name, everywhere it is named.
  check(execution.scriptName === job.video_name, 'motion_job_binding_mismatch', 'scriptName != video_name');
  check(preview.path === r.candidate, 'motion_job_binding_mismatch', 'preview.path != automaticResult.candidate');
  check(preview.sha256 === r.sha256, 'motion_job_binding_mismatch', 'preview.sha256 != automaticResult.sha256');
  check(preview.verification === r.verification, 'motion_job_binding_mismatch', 'preview.verification != automaticResult.verification');
  check(preview.releaseSha256 === r.releaseSha256, 'motion_job_binding_mismatch', 'preview.releaseSha256 != automaticResult.releaseSha256');
  return job;
}

// -------------------------------------------------------------------------------------------- release.json (3.3)
const ROLE = ['spec', 'script', 'take', 'capture', 'original-capture', 'drawn', 'drawn-original', 'card', 'music'];
function assetEntries(list, where) {
  check(Array.isArray(list) && list.length > 0, 'motion_input_manifest_incomplete', where);
  const seen = new Set();
  for (const [i, a] of list.entries()) {
    strictKeys(a, ['path', 'sha256', 'bytes', 'role'], ['scene', 'shared'], `${where}[${i}]`);
    assertSafeRelative(a.path, `${where}[${i}].path`); assertSha256(a.sha256, `${where}[${i}].sha256`);
    check(Number.isSafeInteger(a.bytes) && a.bytes >= 0, 'motion_invalid_field', `${where}[${i}].bytes`);
    check(ROLE.includes(a.role), 'motion_invalid_field', `${where}[${i}].role`);
    check(!seen.has(a.path), 'motion_invalid_field', `${where} duplicates ${a.path}`); seen.add(a.path);
  }
  return list;
}

export function validateMotionRelease(rel) {
  assertNoCallerScope(rel, 'release');
  strictKeys(rel, ['schema', 'engine', 'name', 'language', 'output', 'module', 'baselineSha256', 'inputHash', 'selectionInputHash',
    'preparationHash', 'sharedFingerprint', 'localScriptSha256', 'proposedScriptSha256', 'spec', 'assets', 'profileSha256',
    'candidateSha256', 'drive', 'pylon', 'narration'], [], 'release');
  check(rel.schema === 1, 'motion_invalid_field', 'release.schema');
  check(rel.engine === 'motion', rel.engine == null ? 'motion_engine_unbound' : 'motion_unknown_engine', 'release.engine');
  assertMotionName(rel.name, 'release.name');
  assertLanguage(rel.language, 'release.language');
  check(['video', 'video+article'].includes(rel.output), 'motion_invalid_field', 'release.output');
  check(typeof rel.module === 'string' && rel.module.length > 0, 'motion_invalid_field', 'release.module');
  for (const k of ['baselineSha256', 'inputHash', 'selectionInputHash', 'preparationHash', 'sharedFingerprint', 'localScriptSha256',
    'proposedScriptSha256', 'profileSha256', 'candidateSha256']) assertSha256(rel[k], `release.${k}`);
  strictKeys(rel.spec, ['sha256', 'version'], [], 'release.spec');
  assertSha256(rel.spec.sha256, 'release.spec.sha256'); assertSpecVersion(rel.spec.version, 'release.spec.version');
  check(rel.spec.sha256.slice(0, 16) === rel.spec.version, 'motion_job_binding_mismatch', 'release.spec.version is not its sha256 prefix');
  const assets = assetEntries(rel.assets, 'release.assets');
  check(assets.some((a) => a.role === 'take') || assets.some((a) => a.role === 'capture'), 'motion_input_manifest_incomplete', 'release.assets has no slide or take');
  strictKeys(rel.drive, ['fileId', 'baseRevisionId', 'baseMd5'], [], 'release.drive');
  check(typeof rel.drive.fileId === 'string' && /^[\w-]{10,}$/.test(rel.drive.fileId), 'motion_invalid_field', 'release.drive.fileId');
  check(typeof rel.drive.baseRevisionId === 'string' && rel.drive.baseRevisionId.length > 0, 'motion_invalid_field', 'release.drive.baseRevisionId');
  check(MD5.test(rel.drive.baseMd5 || ''), 'motion_invalid_hash', 'release.drive.baseMd5');
  if (rel.pylon !== null) {
    strictKeys(rel.pylon, ['articleId', 'baseBodySha256', 'published', 'pendingReview', 'patchSha256'], ['mode', 'textChanges'], 'release.pylon');
    check(typeof rel.pylon.articleId === 'string' && rel.pylon.articleId.length > 0, 'motion_invalid_field', 'release.pylon.articleId');
    assertSha256(rel.pylon.baseBodySha256, 'release.pylon.baseBodySha256'); assertSha256(rel.pylon.patchSha256, 'release.pylon.patchSha256');
    check(typeof rel.pylon.published === 'boolean' && typeof rel.pylon.pendingReview === 'boolean', 'motion_invalid_field', 'release.pylon state');
  } else check(rel.output === 'video', 'motion_job_binding_mismatch', 'release.pylon is null but output includes an article');
  check(isObj(rel.narration), 'motion_missing_field', 'release.narration');
  if (rel.narration.mode === 'visual-only') strictKeys(rel.narration, ['mode'], [], 'release.narration');
  else if (rel.narration.mode === 'structure') validateStructureNarration(rel.narration);
  else if (rel.narration.mode === 'same-intent') {
    strictKeys(rel.narration, ['mode', 'changes'], ['textReplacements'], 'release.narration');
    check(Array.isArray(rel.narration.changes) && rel.narration.changes.length > 0, 'motion_missing_field', 'release.narration.changes');
    for (const [i, c] of rel.narration.changes.entries()) {
      strictKeys(c, ['sceneId', 'oldSha256', 'newSha256', 'proofSha256'], [], `release.narration.changes[${i}]`);
      check(/^s\d+$/.test(c.sceneId), 'motion_invalid_field', `release.narration.changes[${i}].sceneId`);
      for (const k of ['oldSha256', 'newSha256', 'proofSha256']) assertSha256(c[k], `release.narration.changes[${i}].${k}`);
      check(c.oldSha256 !== c.newSha256, 'motion_invalid_field', `release.narration.changes[${i}] does not change the text`);
    }
  } else hold('motion_invalid_field', 'release.narration.mode');
  validateReleaseArticleText(rel);
  return rel;
}

// -------------------------------------------------------------------------------------------- structure (M7 ext C)
// A structure repair (slides drawn / added / cut / moved) binds, in release.narration:
//   { mode:'structure', changes:[{sceneId, oldSha256, newSha256, proofSha256}],   article-text edits per slide (old/new
//                                                                                  text hashes; '' = no text, e.g. a cut line)
//     structure:{ ops:[{op, sceneId, ...}], drawn:[sceneId], order:[sceneId] },     the certified plan
//     textReplacements?:[{sceneId, old, new}] }                                     new may be '' (a cut line)
export const STRUCTURE_OPS = Object.freeze(['draw', 'insert', 'remove', 'move', 'retime']);
const EMPTY_SHA = sha256(Buffer.from('', 'utf8'));
function validateStructureNarration(n) {
  strictKeys(n, ['mode', 'changes', 'structure'], ['textReplacements'], 'release.narration');
  check(Array.isArray(n.changes), 'motion_missing_field', 'release.narration.changes');
  const ids = new Set();
  for (const [i, c] of n.changes.entries()) {
    strictKeys(c, ['sceneId', 'oldSha256', 'newSha256', 'proofSha256'], [], `release.narration.changes[${i}]`);
    check(/^s\d+$/.test(c.sceneId) && !ids.has(c.sceneId), 'motion_invalid_field', `release.narration.changes[${i}].sceneId`); ids.add(c.sceneId);
    for (const k of ['oldSha256', 'newSha256', 'proofSha256']) assertSha256(c[k], `release.narration.changes[${i}].${k}`);
    check(c.oldSha256 !== c.newSha256 && c.oldSha256 !== EMPTY_SHA, 'motion_invalid_field', `release.narration.changes[${i}] does not change existing text`);
  }
  strictKeys(n.structure, ['ops', 'drawn', 'order'], [], 'release.narration.structure');
  check(Array.isArray(n.structure.ops) && n.structure.ops.length > 0, 'motion_missing_field', 'release.narration.structure.ops');
  for (const [i, o] of n.structure.ops.entries()) {
    check(isObj(o) && STRUCTURE_OPS.includes(o.op) && /^s\d+$/.test(o.sceneId || ''), 'motion_invalid_field', `release.narration.structure.ops[${i}]`);
  }
  check(Array.isArray(n.structure.drawn) && n.structure.drawn.every((s) => /^s\d+$/.test(s)), 'motion_invalid_field', 'release.narration.structure.drawn');
  check(Array.isArray(n.structure.order) && n.structure.order.length > 0 && new Set(n.structure.order).size === n.structure.order.length
    && n.structure.order.every((s) => /^s\d+$/.test(s)), 'motion_invalid_field', 'release.narration.structure.order');
}

// -------------------------------------------------------------------------------------------- article text (M7 ext A)
// Shared with the narration repair (P9): a certified narration repair exposes, in its release, the exact narration TEXT it
// replaced, so the Pylon article can get the same words (and nothing else):
//   release.narration = { mode:'same-intent', changes:[{sceneId, oldSha256, newSha256, proofSha256}],
//                         textReplacements?:[{sceneId, old, new}] }   old/new: the scene's plain narration text,
//                         sha256(utf8 old) === change.oldSha256 and sha256(utf8 new) === change.newSha256 (same sceneId).
// The render step hands the same list to the automation as renderResult.narration.textReplacements (before certify).
// The article binding (motion-article.mjs) then applies each one ONLY where the article body contains the HTML text form
// of `old` exactly once (zero: article text unchanged there; more than once: hold), and records it in
//   release.pylon.textChanges = [{sceneId, at, old, new}]   at: offset in the base body; old/new: the exact HTML bytes.
// A visual-only release never carries article text changes.
/** Text -> the bytes it has inside an HTML text node (what the article must contain verbatim). */
export const articleTextForm = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export function validateNarrationTextReplacements(list, where = 'textReplacements', { allowRemoval = false } = {}) {
  check(Array.isArray(list), 'motion_invalid_field', where);
  const seen = new Set();
  for (const [i, r] of list.entries()) {
    strictKeys(r, ['sceneId', 'old', 'new'], [], `${where}[${i}]`);
    check(typeof r.sceneId === 'string' && /^s\d+$/.test(r.sceneId), 'motion_invalid_field', `${where}[${i}].sceneId`);
    // A structure repair may remove a cut slide's sentence from the article (new = ''); a narration repair never does.
    check(typeof r.old === 'string' && r.old.trim().length > 0 && typeof r.new === 'string' && (r.new.trim().length > 0 || (allowRemoval && r.new === '')), 'motion_invalid_field', `${where}[${i}] text`);
    check(r.old !== r.new, 'motion_invalid_field', `${where}[${i}] does not change the text`);
    check(!seen.has(r.sceneId), 'motion_invalid_field', `${where} repeats ${r.sceneId}`); seen.add(r.sceneId);
  }
  return list;
}
function validateReleaseArticleText(rel) {
  const reps = rel.narration.textReplacements;
  if (reps !== undefined) {
    validateNarrationTextReplacements(reps, 'release.narration.textReplacements', { allowRemoval: rel.narration.mode === 'structure' });
    for (const r of reps) {
      const c = rel.narration.changes.find((x) => x.sceneId === r.sceneId);
      check(c && sha256(Buffer.from(r.old, 'utf8')) === c.oldSha256 && sha256(Buffer.from(r.new, 'utf8')) === c.newSha256, 'motion_job_binding_mismatch',
        `release.narration.textReplacements ${r.sceneId} is not the certified narration change`);
    }
  }
  const p = rel.pylon;
  if (!p) return;
  if (p.mode !== undefined) check(['video_src', 'drive_link'].includes(p.mode), 'motion_invalid_field', 'release.pylon.mode');
  if (p.textChanges === undefined) return;
  check(Array.isArray(p.textChanges), 'motion_invalid_field', 'release.pylon.textChanges');
  check(!p.textChanges.length || rel.narration.mode !== 'visual-only', 'motion_job_binding_mismatch', 'a visual-only release changes article text');
  let end = -1;
  for (const [i, t] of p.textChanges.entries()) {
    strictKeys(t, ['sceneId', 'at', 'old', 'new'], [], `release.pylon.textChanges[${i}]`);
    check(Number.isSafeInteger(t.at) && t.at > end, 'motion_invalid_field', `release.pylon.textChanges[${i}].at`);
    const r = (reps || []).find((x) => x.sceneId === t.sceneId);
    check(r && t.old === articleTextForm(r.old) && t.new === articleTextForm(r.new), 'motion_job_binding_mismatch', `release.pylon.textChanges[${i}] is not an approved narration replacement`);
    end = t.at + t.old.length - 1;
  }
}
/** The approval binds the release.json BYTES, not a re-serialization. */
export const releaseSha256 = (bytes) => { check(Buffer.isBuffer(bytes) || typeof bytes === 'string', 'motion_invalid_field', 'release bytes'); return sha256(bytes); };

// -------------------------------------------------------------------------------------------- certificate (3.4)
const CERT_KEYS = ['schema', 'kind', 'engine', 'ok', 'dry_run', 'noop', 'source_unchanged', 'candidate', 'candidate_sha256', 'candidate_script',
  'baseline_sha256', 'release_sha256', 'profile_sha256', 'inputs', 'scope', 'control', 'video', 'audio', 'transcript'];
const EVIDENCE_FILE = (f, where) => {
  strictKeys(f, ['path', 'sha256', 'bytes'], [], where);
  assertSafeRelative(f.path, `${where}.path`); assertSha256(f.sha256, `${where}.sha256`);
  check(Number.isSafeInteger(f.bytes) && f.bytes > 0, 'motion_invalid_field', `${where}.bytes`);
};
const runs = (list, where) => {
  check(Array.isArray(list), 'motion_certificate_evidence_missing', where);
  let last = -1;
  for (const r of list) {
    check(Array.isArray(r) && r.length === 2 && Number.isSafeInteger(r[0]) && Number.isSafeInteger(r[1]) && r[0] >= 0 && r[0] < r[1] && r[0] > last,
      'motion_certificate_inconsistent', `${where} must be sorted disjoint half-open integer runs`);
    last = r[1];
  }
  return list.reduce((n, [a, b]) => n + b - a, 0);
};

/**
 * The structural certificate gate. `ok:true` alone never certifies: every evidence section must be complete and agree.
 * (P6 rederives these numbers from decoded evidence files; this validator only guarantees nothing load-bearing is absent.)
 */
export function validateMotionCertificate(cert, { mode = 'visual-only' } = {}) {
  assertNoCallerScope(cert, 'certificate');
  strictKeys(cert, CERT_KEYS, ['evidence', 'sources'], 'certificate');
  check(cert.schema === 1 && cert.kind === 'motion-drift-certificate', 'motion_invalid_field', 'certificate.kind');
  check(cert.engine === 'motion', cert.engine == null ? 'motion_engine_unbound' : 'motion_unknown_engine', 'certificate.engine');
  check(cert.ok === true, 'motion_certificate_inconsistent', 'certificate.ok is not true');
  check(cert.dry_run === false && cert.noop === false && cert.source_unchanged === true, 'motion_certificate_inconsistent', 'dry_run/noop/source_unchanged');
  for (const k of ['candidate_sha256', 'baseline_sha256', 'release_sha256', 'profile_sha256']) assertSha256(cert[k], `certificate.${k}`);
  for (const k of ['candidate', 'candidate_script']) assertRetainedPath(cert[k], { where: `certificate.${k}`, exists: false });
  check(isObj(cert.inputs) && SHA256.test(cert.inputs.inputHash || '') && Array.isArray(cert.inputs.files) && cert.inputs.files.length > 0,
    'motion_certificate_evidence_missing', 'certificate.inputs');
  // scope: derived, exhaustive, nonempty protected set
  check(isObj(cert.scope), 'motion_certificate_evidence_missing', 'certificate.scope');
  const total = cert.scope.frames;
  check(Number.isSafeInteger(total) && total > 0, 'motion_certificate_evidence_missing', 'certificate.scope.frames');
  const nDirty = runs(cert.scope.dirty, 'certificate.scope.dirty'), nProt = runs(cert.scope.protected, 'certificate.scope.protected');
  check(nProt > 0, 'motion_certificate_inconsistent', 'no protected frames');
  check(nDirty + nProt === total, 'motion_certificate_inconsistent', 'scope does not cover every frame exactly once');
  check(SHA256.test(cert.scope.policyHash || ''), 'motion_certificate_evidence_missing', 'certificate.scope.policyHash');
  // control: baseline reproduction under the approved policy
  check(isObj(cert.control), 'motion_certificate_evidence_missing', 'certificate.control');
  check(MOTION_POLICIES.includes(cert.control.policy), 'motion_policy_unapproved', `certificate.control.policy=${String(cert.control.policy)}`);
  // A narration (P9) or structure (ext C) repair changes the length: its control is compared over the PUBLISHED video's frames.
  const controlTotal = mode === 'visual-only' ? total : cert.control.framesCompared;
  check(Number.isSafeInteger(controlTotal) && controlTotal > 0, 'motion_control_not_baseline', 'certificate.control.framesCompared');
  check(cert.control.framesCompared === controlTotal && cert.control.framesEqual === controlTotal && cert.control.timestampsEqual === true
    && cert.control.audioEqual === true, 'motion_control_not_baseline', 'certificate.control');
  // Owner decisions 2026-12-03: pinned worker count; a changed renderer on this Mac is requalified by this exact control,
  // and both identities are recorded.
  check(cert.control.workers === MOTION_WORKERS, 'motion_workers_unpinned', `certificate.control.workers=${String(cert.control.workers)}`);
  check(isObj(cert.control.renderer) && SHA256.test(cert.control.renderer.published || '')
    && (cert.control.renderer.current === null || SHA256.test(cert.control.renderer.current || ''))
    && cert.control.renderer.changed === (cert.control.renderer.current !== cert.control.renderer.published), 'motion_certificate_evidence_missing', 'certificate.control.renderer');
  // video: complete coverage, every protected frame compared
  check(isObj(cert.video), 'motion_certificate_evidence_missing', 'certificate.video');
  check(cert.video.frames === total && cert.video.protectedCompared === nProt && cert.video.protectedMismatches === 0 && cert.video.ptsEqual === true,
    'motion_certificate_inconsistent', 'certificate.video');
  // audio: visual-only requires the full soundtrack identity; narration never claims it
  check(isObj(cert.audio), 'motion_certificate_evidence_missing', 'certificate.audio');
  if (mode === 'visual-only') {
    for (const k of ['packetPayloadEqual', 'packetTimingEqual', 'primingEqual', 'pcmEqual', 'complete']) check(cert.audio[k] === true, 'motion_certificate_inconsistent', `certificate.audio.${k}`);
    check(cert.transcript === null, 'motion_certificate_inconsistent', 'visual-only certificate carries a transcript');
  } else {
    check(cert.audio.soundtrackIdentical !== true, 'motion_certificate_inconsistent', 'narration repair claims an identical soundtrack');
    check(isObj(cert.transcript) && SHA256.test(cert.transcript.sha256 || ''), 'motion_certificate_evidence_missing', 'certificate.transcript');
  }
  if (cert.evidence !== undefined) {
    check(Array.isArray(cert.evidence) && cert.evidence.length > 0, 'motion_certificate_evidence_missing', 'certificate.evidence');
    cert.evidence.forEach((f, i) => EVIDENCE_FILE(f, `certificate.evidence[${i}]`));
  }
  return cert;
}

// -------------------------------------------------------------------------------------------- input manifest
export const INPUT_ROLES = Object.freeze(['baseline', 'live', 'published-mp4', 'spec', 'script', 'renderer', 'font', 'music', 'take', 'capture',
  'original-capture', 'drawn', 'drawn-original', 'card', 'project']);
export const REQUIRED_INPUT_ROLES = Object.freeze(['baseline', 'live', 'published-mp4', 'spec', 'script', 'renderer', 'font']);
export function validateInputManifest(m) {
  assertNoCallerScope(m, 'inputs');
  strictKeys(m, ['schema', 'engine', 'name', 'baselineSha256', 'files'], ['environment'], 'inputs');
  check(m.schema === 1 && m.engine === 'motion', 'motion_invalid_field', 'inputs.schema/engine');
  assertMotionName(m.name, 'inputs.name'); assertSha256(m.baselineSha256, 'inputs.baselineSha256');
  check(Array.isArray(m.files) && m.files.length > 0, 'motion_input_manifest_incomplete', 'inputs.files');
  const seen = new Set();
  for (const [i, f] of m.files.entries()) {
    strictKeys(f, ['path', 'role', 'sha256', 'bytes'], ['source', 'scene', 'shared'], `inputs.files[${i}]`);
    assertSafeRelative(f.path, `inputs.files[${i}].path`); assertSha256(f.sha256, `inputs.files[${i}].sha256`);
    check(INPUT_ROLES.includes(f.role), 'motion_invalid_field', `inputs.files[${i}].role`);
    check(Number.isSafeInteger(f.bytes) && f.bytes >= 0, 'motion_invalid_field', `inputs.files[${i}].bytes`);
    check(!seen.has(f.path), 'motion_invalid_field', `inputs.files duplicates ${f.path}`); seen.add(f.path);
  }
  for (const role of REQUIRED_INPUT_ROLES) check(m.files.some((f) => f.role === role), 'motion_input_manifest_incomplete', `no ${role} input`);
  return m;
}
export const inputHash = (manifest) => sha256(canon(validateInputManifest(manifest)));

// -------------------------------------------------------------------------------------------- engine agreement (P0.3)
/**
 * The engine named by every artifact must agree. `shared` is the fresh library script (authoritative), `baseline` the
 * M6 baseline.json, `spec` the frozen spec, `job` an optional Motion job. Returns 'motion' or 'classic'.
 * A shared script that carries a Motion publication stamp without `engine:'motion'` is unbound, never classic.
 */
export function assertEngineAgreement({ shared, baseline = null, spec = null, job = null }) {
  if (shared === undefined || shared === null) hold('motion_library_unavailable', 'no fresh shared script');
  check(isObj(shared), 'motion_invalid_field', 'shared script');
  const sharedEngine = shared.engine ?? null;
  if (sharedEngine !== null && !['motion', 'classic'].includes(sharedEngine)) hold('motion_unknown_engine', `shared.engine=${String(sharedEngine)}`);
  if (sharedEngine !== 'motion' && shared.motionPublish) hold('motion_engine_unbound', 'shared script has a Motion publication but no engine');
  const jobEngine = job ? (job.details?.execution?.engine ?? null) : undefined;
  if (sharedEngine !== 'motion') {
    // Classic is only classic when nothing else claims Motion.
    if (baseline && baseline.engine === 'motion' && baseline.status === 'live') hold('motion_engine_mismatch', 'local Motion baseline is live but the shared script is not Motion');
    if (jobEngine === 'motion') hold('motion_engine_mismatch', 'Motion job for a non-Motion shared script');
    return 'classic';
  }
  if (!baseline) hold('motion_baseline_missing', 'shared script is Motion but this Mac has no Motion baseline');
  check(baseline.engine === 'motion', 'motion_engine_mismatch', `baseline.engine=${String(baseline.engine)}`);
  if (spec) check(spec.engine === 'motion', spec.engine == null ? 'motion_engine_unbound' : 'motion_engine_mismatch', `spec.engine=${String(spec.engine)}`);
  if (job) {
    if (jobEngine === null) hold('motion_engine_unbound', 'job has no engine');
    check(jobEngine === 'motion', 'motion_engine_mismatch', `job engine=${String(jobEngine)}`);
  }
  return 'motion';
}
