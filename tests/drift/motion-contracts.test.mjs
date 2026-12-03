// M7 P0: synthetic fixtures only. No real baseline, render, service, model or network is touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MotionHold, MOTION_HOLD_CODES, validateMotionJob, validateMotionRelease, validateMotionCertificate, validateInputManifest,
  assertEngineAgreement, assertRetainedPath, inputHash, releaseSha256, sha256, FORBIDDEN_SCOPE_KEYS,
} from '../../tools/drift/motion-contracts.mjs';

const H = (c) => c.repeat(64);
const clone = (v) => structuredClone(v);
const holds = (fn, code) => assert.throws(fn, (e) => e instanceof MotionHold && e.code === code && e.humanRequired === false, `expected ${code}`);

function retained() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'motion-contracts-')));
  const files = {};
  for (const f of ['candidate.mp4', 'verification.json', 'automatic-qa.json', 'release.json']) { files[f] = path.join(root, f); fs.writeFileSync(files[f], f); }
  for (const d of ['baseline', 'project']) { files[d] = path.join(root, d); fs.mkdirSync(files[d]); }
  return { root, files };
}
function validJob(fx) {
  const r = { engine: 'motion', candidate: fx.files['candidate.mp4'], sha256: H('a'), verification: fx.files['verification.json'],
    automaticQa: fx.files['automatic-qa.json'], baselineDir: fx.files.baseline, baselineSha256: H('b'), projectDir: fx.files.project,
    release: fx.files['release.json'], releaseSha256: H('c'), profileSha256: H('d') };
  return { id: 'job-1', status: 'pending', kind: 'auto_update', video_name: 'Demo',
    details: { preview: { path: r.candidate, sha256: r.sha256, verification: r.verification, releaseSha256: r.releaseSha256 },
      execution: { schema: 1, engine: 'motion', scriptName: 'Demo', automaticResult: r } } };
}

test('every hold code is named and a hold is operational, never a human re-record verdict', () => {
  const e = new MotionHold('motion_engine_unbound', 'x');
  assert.equal(e.status, 'operational_hold'); assert.equal(e.humanRequired, false); assert.equal(e.retryable, true);
  assert.throws(() => new MotionHold('looks_fine'), TypeError);
  assert.equal(new Set(MOTION_HOLD_CODES).size, MOTION_HOLD_CODES.length);
});

test('a minimal synthetic Motion job validates, with files checked on disk', () => {
  const fx = retained();
  assert.equal(validateMotionJob(validJob(fx), { checkFiles: true, roots: [fx.root] }).video_name, 'Demo');
});

test('deleting any load-bearing job field holds', () => {
  const fx = retained();
  const paths = [['kind'], ['video_name'], ['details'], ['details', 'preview'], ['details', 'execution'],
    ...['path', 'sha256', 'verification', 'releaseSha256'].map((k) => ['details', 'preview', k]),
    ...['schema', 'engine', 'scriptName', 'automaticResult'].map((k) => ['details', 'execution', k]),
    ...Object.keys(validJob(fx).details.execution.automaticResult).map((k) => ['details', 'execution', 'automaticResult', k])];
  for (const p of paths) {
    const job = validJob(fx); let at = job;
    for (const k of p.slice(0, -1)) at = at[k];
    delete at[p.at(-1)];
    assert.throws(() => validateMotionJob(job, { checkFiles: true }), MotionHold, p.join('.'));
  }
});

test('caller scope, unknown fields, corrupt hashes, mismatched bindings and unknown engines hold', () => {
  const fx = retained();
  for (const k of FORBIDDEN_SCOPE_KEYS) {
    const job = validJob(fx); job.details.execution.automaticResult[k] = [[0, 10]];
    holds(() => validateMotionJob(job), 'motion_caller_scope_forbidden');
    const deep = validJob(fx); deep.meta = { nested: [{ [k]: true }] };
    holds(() => validateMotionJob(deep), 'motion_caller_scope_forbidden');
  }
  let job = validJob(fx); job.details.execution.automaticResult.extra = 1; holds(() => validateMotionJob(job), 'motion_unknown_field');
  job = validJob(fx); job.details.preview.sha256 = 'A'.repeat(64); holds(() => validateMotionJob(job), 'motion_invalid_hash');
  job = validJob(fx); job.details.execution.automaticResult.profileSha256 = H('a').slice(1); holds(() => validateMotionJob(job), 'motion_invalid_hash');
  job = validJob(fx); job.details.preview.sha256 = H('e'); holds(() => validateMotionJob(job), 'motion_job_binding_mismatch');
  job = validJob(fx); job.details.preview.releaseSha256 = H('e'); holds(() => validateMotionJob(job), 'motion_job_binding_mismatch');
  job = validJob(fx); job.details.execution.scriptName = 'Other'; holds(() => validateMotionJob(job), 'motion_job_binding_mismatch');
  job = validJob(fx); job.details.execution.engine = 'classic'; holds(() => validateMotionJob(job), 'motion_unknown_engine');
  job = validJob(fx); job.details.execution.engine = null; holds(() => validateMotionJob(job), 'motion_engine_unbound');
  job = validJob(fx); job.details.execution.automaticResult.engine = 'remotion'; holds(() => validateMotionJob(job), 'motion_unknown_engine');
  job = validJob(fx); job.kind = 'motion_update'; holds(() => validateMotionJob(job), 'motion_invalid_field');
  job = validJob(fx); job.video_name = '../etc'; holds(() => validateMotionJob(job), 'motion_invalid_field');
  job = validJob(fx); job.details.execution.automaticResult.candidate = 'relative/candidate.mp4'; job.details.preview.path = 'relative/candidate.mp4';
  holds(() => validateMotionJob(job), 'motion_unsafe_path');
  job = validJob(fx); job.details.execution.automaticResult.release = fx.root + '/../x/release.json'; holds(() => validateMotionJob(job), 'motion_unsafe_path');
});

test('a symlinked or missing retained file holds before anything reads it', () => {
  const fx = retained();
  const link = path.join(fx.root, 'link.mp4'); fs.symlinkSync(fx.files['candidate.mp4'], link);
  holds(() => assertRetainedPath(link), 'motion_symlink_forbidden');
  const dirLink = path.join(fx.root, 'via'); fs.symlinkSync(fx.root, dirLink);
  holds(() => assertRetainedPath(path.join(dirLink, 'candidate.mp4')), 'motion_symlink_forbidden');
  let job = validJob(fx); job.details.execution.automaticResult.candidate = link; job.details.preview.path = link;
  holds(() => validateMotionJob(job, { checkFiles: true }), 'motion_symlink_forbidden');
  job = validJob(fx); fs.rmSync(fx.files['automatic-qa.json']); holds(() => validateMotionJob(job, { checkFiles: true }), 'motion_unsafe_path');
  job = validJob(fx); holds(() => validateMotionJob(job, { roots: ['/nowhere'] }), 'motion_unsafe_path');
});

function validRelease() {
  return { schema: 1, engine: 'motion', name: 'Demo', language: 'en', output: 'video+article', module: 'Testing program',
    baselineSha256: H('1'), inputHash: H('2'), selectionInputHash: H('3'), preparationHash: H('4'), sharedFingerprint: H('5'),
    localScriptSha256: H('6'), proposedScriptSha256: H('7'), spec: { sha256: '0123456789abcdef' + H('8').slice(16), version: '0123456789abcdef' },
    assets: [{ path: 'out/_motion/Demo/assets/slides/s02.png', sha256: H('9'), bytes: 10, role: 'capture', scene: 's02' },
      { path: 'out/_motion/Demo/assets/takes/s02.mp3', sha256: H('a'), bytes: 10, role: 'take', scene: 's02' }],
    profileSha256: H('b'), candidateSha256: H('c'), drive: { fileId: '17pWdNaOwP1WyYhp9sgk', baseRevisionId: 'rev1', baseMd5: 'f'.repeat(32) },
    pylon: { articleId: 'a1', baseBodySha256: H('d'), published: true, pendingReview: false, patchSha256: H('e') },
    narration: { mode: 'visual-only' } };
}

test('release.json: strict, English only, Spanish is an explicit localized hold; approval binds bytes', () => {
  assert.equal(validateMotionRelease(validRelease()).name, 'Demo');
  for (const k of Object.keys(validRelease())) { const r = validRelease(); delete r[k]; holds(() => validateMotionRelease(r), 'motion_missing_field'); }
  let r = validRelease(); r.language = 'es'; holds(() => validateMotionRelease(r), 'motion_localized_baseline_mapping_required');
  r = validRelease(); r.language = 'fr'; holds(() => validateMotionRelease(r), 'motion_language_unsupported');
  r = validRelease(); r.engine = undefined; delete r.engine; holds(() => validateMotionRelease(r), 'motion_missing_field');
  r = validRelease(); r.engine = 'classic'; holds(() => validateMotionRelease(r), 'motion_unknown_engine');
  r = validRelease(); r.spec.version = 'ffffffffffffffff'; holds(() => validateMotionRelease(r), 'motion_job_binding_mismatch');
  r = validRelease(); r.assets[0].path = '../x.png'; holds(() => validateMotionRelease(r), 'motion_unsafe_path');
  r = validRelease(); r.assets.push(clone(r.assets[0])); holds(() => validateMotionRelease(r), 'motion_invalid_field');
  r = validRelease(); r.pylon = null; holds(() => validateMotionRelease(r), 'motion_job_binding_mismatch');
  r = validRelease(); r.pylon = null; r.output = 'video'; assert.ok(validateMotionRelease(r));
  r = validRelease(); r.narration = { mode: 'same-intent', changes: [] }; holds(() => validateMotionRelease(r), 'motion_missing_field');
  r = validRelease(); r.narration = { mode: 'same-intent', changes: [{ sceneId: 's02', oldSha256: H('1'), newSha256: H('1'), proofSha256: H('2') }] };
  holds(() => validateMotionRelease(r), 'motion_invalid_field');
  r = validRelease(); r.excludeFrames = [1]; holds(() => validateMotionRelease(r), 'motion_caller_scope_forbidden');
  const bytes = Buffer.from(JSON.stringify(validRelease()));
  assert.equal(releaseSha256(bytes), sha256(bytes));
  assert.notEqual(releaseSha256(Buffer.from(JSON.stringify(validRelease(), null, 1))), releaseSha256(bytes));
});

function validCert() {
  return { schema: 1, kind: 'motion-drift-certificate', engine: 'motion', ok: true, dry_run: false, noop: false, source_unchanged: true,
    candidate: '/retained/candidate.mp4', candidate_sha256: H('a'), candidate_script: '/retained/script.json', baseline_sha256: H('b'),
    release_sha256: H('c'), profile_sha256: H('d'), inputs: { inputHash: H('e'), files: [{ path: 'spec.json' }] },
    scope: { frames: 100, dirty: [[10, 20]], protected: [[0, 10], [20, 100]], policyHash: H('f') },
    control: { policy: 'exact', framesCompared: 100, framesEqual: 100, timestampsEqual: true, audioEqual: true, workers: 4, renderer: { published: H('a'), current: H('a'), changed: false } },
    video: { frames: 100, protectedCompared: 90, protectedMismatches: 0, ptsEqual: true },
    audio: { packetPayloadEqual: true, packetTimingEqual: true, primingEqual: true, pcmEqual: true, complete: true }, transcript: null };
}

test('certificate: ok:true alone never certifies; every section must be complete and consistent', () => {
  assert.ok(validateMotionCertificate(validCert()));
  for (const k of ['inputs', 'scope', 'control', 'video', 'audio']) { const c = validCert(); delete c[k]; holds(() => validateMotionCertificate(c), 'motion_missing_field'); }
  const bare = { ok: true }; assert.throws(() => validateMotionCertificate(bare), MotionHold);
  let c = validCert(); c.scope.protected = []; c.scope.dirty = [[0, 100]]; holds(() => validateMotionCertificate(c), 'motion_certificate_inconsistent');
  c = validCert(); c.scope.dirty = [[10, 25]]; holds(() => validateMotionCertificate(c), 'motion_certificate_inconsistent');
  c = validCert(); c.scope.dirty = [[20, 10]]; holds(() => validateMotionCertificate(c), 'motion_certificate_inconsistent');
  c = validCert(); c.control.policy = 'similarity'; holds(() => validateMotionCertificate(c), 'motion_policy_unapproved');
  c = validCert(); c.control.framesEqual = 99; holds(() => validateMotionCertificate(c), 'motion_control_not_baseline');
  c = validCert(); c.video.protectedCompared = 89; holds(() => validateMotionCertificate(c), 'motion_certificate_inconsistent');
  c = validCert(); c.audio.pcmEqual = 'yes'; holds(() => validateMotionCertificate(c), 'motion_certificate_inconsistent');
  c = validCert(); c.noop = true; holds(() => validateMotionCertificate(c), 'motion_certificate_inconsistent');
  c = validCert(); c.ok = false; holds(() => validateMotionCertificate(c), 'motion_certificate_inconsistent');
  c = validCert(); c.control.workers = 2; holds(() => validateMotionCertificate(c), 'motion_workers_unpinned');
  c = validCert(); delete c.control.renderer; holds(() => validateMotionCertificate(c), 'motion_certificate_evidence_missing');
  c = validCert(); c.control.renderer.current = H('9'); holds(() => validateMotionCertificate(c), 'motion_certificate_evidence_missing');
  c = validCert(); c.control.renderer.current = H('9'); c.control.renderer.changed = true; assert.ok(validateMotionCertificate(c), 'a changed renderer requalified by the exact control is recorded, not held');
  c = validCert(); c.scope.excludeFrames = [[0, 1]]; holds(() => validateMotionCertificate(c), 'motion_caller_scope_forbidden');
  c = validCert(); c.audio = { soundtrackIdentical: true }; c.transcript = { sha256: H('1') };
  holds(() => validateMotionCertificate(c, { mode: 'narration' }), 'motion_certificate_inconsistent');
});

test('input manifest: complete required roles, safe relative paths, stable hash', () => {
  const m = { schema: 1, engine: 'motion', name: 'Demo', baselineSha256: H('1'),
    files: ['baseline', 'live', 'published-mp4', 'spec', 'script', 'renderer', 'font'].map((role, i) => ({ path: `f${i}`, role, sha256: H(String(i)), bytes: i })) };
  assert.match(inputHash(m), /^[a-f0-9]{64}$/);
  const shuffled = { ...m, files: m.files }; assert.equal(inputHash(shuffled), inputHash(clone(m)));
  for (const role of ['baseline', 'published-mp4', 'renderer', 'font']) {
    const x = clone(m); x.files = x.files.filter((f) => f.role !== role); holds(() => validateInputManifest(x), 'motion_input_manifest_incomplete');
  }
  let x = clone(m); x.files[0].path = '/abs'; holds(() => validateInputManifest(x), 'motion_unsafe_path');
  x = clone(m); x.files[0].role = 'whatever'; holds(() => validateInputManifest(x), 'motion_invalid_field');
});

test('engine agreement: shared script is authoritative; unbound Motion is never classic', () => {
  const baseline = { engine: 'motion', status: 'live' };
  assert.equal(assertEngineAgreement({ shared: { engine: 'motion', motionPublish: {} }, baseline, spec: { engine: 'motion' } }), 'motion');
  assert.equal(assertEngineAgreement({ shared: { name: 'x' } }), 'classic');
  assert.equal(assertEngineAgreement({ shared: { engine: 'classic' } }), 'classic');
  holds(() => assertEngineAgreement({ shared: { motionPublish: { publishId: 'p' } } }), 'motion_engine_unbound');
  holds(() => assertEngineAgreement({ shared: null }), 'motion_library_unavailable');
  holds(() => assertEngineAgreement({ shared: { engine: 'remotion' } }), 'motion_unknown_engine');
  holds(() => assertEngineAgreement({ shared: { engine: 'classic' }, baseline }), 'motion_engine_mismatch');
  holds(() => assertEngineAgreement({ shared: { engine: 'motion' } }), 'motion_baseline_missing');
  holds(() => assertEngineAgreement({ shared: { engine: 'motion' }, baseline, spec: {} }), 'motion_engine_unbound');
  holds(() => assertEngineAgreement({ shared: { engine: 'motion' }, baseline, spec: { engine: 'classic' } }), 'motion_engine_mismatch');
  holds(() => assertEngineAgreement({ shared: { engine: 'motion' }, baseline, job: { details: { execution: {} } } }), 'motion_engine_unbound');
  holds(() => assertEngineAgreement({ shared: { engine: 'classic' }, job: { details: { execution: { engine: 'motion' } } } }), 'motion_engine_mismatch');
});
