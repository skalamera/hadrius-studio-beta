// M7 phase C synthetic world shared by the Motion automation / approval / publish / promotion / e2e tests: one weekly
// batch (a classic video + the Motion fixture "Demo") with the injected classic stages, and an M6 publisher over the
// SAME fixture repo with fake Drive / Pylon / library / bundle store and the real M1 studio + M3 review. No network.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { join, dirname } from 'node:path';
import { selectWeeklyJobs, selectionMarker } from '../../tools/drift/ui-selection.mjs';
import { sha256File } from '../../tools/drift/publish.mjs';
import { digest } from '../../tools/drift/contracts.mjs';
import { confirmedRelease } from './release-fixture.mjs';
import { makeRepairRepo, fakeDeps } from './motion-repair-fakes.mjs';
import { NAME } from './motion-fixture.mjs';
import { prepareSubmissions } from '../../tools/drift/weekly-submit.mjs';

export const write = (p, v) => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v)); };
export const read = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
export const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
export const md5 = (b) => crypto.createHash('md5').update(b).digest('hex');

/** One batch: a classic video and the Motion "Demo" (s01 = script step index 1 changed in the live UI). */
export function motionBatch(t, { motionActions = [{ index: 0, action: 'replace_screenshot' }], extraMotion = {}, editLocal = null, article = null } = {}) {
  const fx = makeRepairRepo({ replayable: true, article });
  t?.after?.(() => fs.rmSync(fx.repo, { recursive: true, force: true }));
  const root = fx.repo, scripts = {}, jobs = [];
  const classic = { name: 'Classic-video', recording: { id: 'fixture-0' }, steps: [{ index: 0, action: 'navigate', url: 'https://app.hadrius.com/rules?company_id=1150', narration: 'Open the Rules page.', media: { pre: 's.png' } }] };
  write(join(root, 'scripts', 'Classic-video.script.json'), classic); scripts['Classic-video'] = classic;
  if (editLocal) { const f = join(root, 'scripts', `${NAME}.script.json`); write(f, editLocal(read(f))); }
  scripts[NAME] = read(join(root, 'scripts', `${NAME}.script.json`));
  const ev = (name, i, bytes) => { const recorded = join(root, 'evidence', `${name}-${i}-old.png`), today = join(root, 'evidence', `${name}-${i}-new.png`); write(recorded, 'recorded'); write(today, bytes); return { recorded, today }; };
  const changed = (i, url, narration, evidence) => ({ index: i, action: 'navigate', verdict: 'slide_update', reasons: [{ code: 'ui_changed', verdict: 'slide_update' }], uiContext: { route: url, slideText: narration }, uiReleaseEvidence: confirmedRelease(), evidence });
  jobs.push({ name: 'Classic-video', status: 'ok', scriptPath: join(root, 'scripts', 'Classic-video.script.json'), scriptHash: digest(classic), verdict: 'slide_update', complete: true,
    steps: [changed(0, classic.steps[0].url, classic.steps[0].narration, ev('Classic-video', 0, 'classic current'))] });
  const ds = scripts[NAME].steps;
  jobs.push({ name: NAME, status: 'ok', scriptPath: join(root, 'scripts', `${NAME}.script.json`), scriptHash: digest(scripts[NAME]), verdict: 'slide_update', complete: false,
    steps: [changed(0, ds[0].url, 'Line s01.', ev(NAME, 0, 'new-capture-s01')),
      { index: 1, action: 'click', verdict: 'unchanged', reasons: [], evidence: ev(NAME, 1, 'same') },
      { index: 2, action: 'view', verdict: 'drawn_not_checked', label: 'drawn, not checked', checked: false, reasons: [{ verdict: 'drawn_not_checked', code: 'drawn_not_checked' }], evidence: { recorded: null, today: null } }], ...extraMotion });
  const selection = selectWeeklyJobs(jobs, { readScript: (n) => scripts[n] });
  const out = join(root, 'weekly-out'); fs.mkdirSync(out);
  const names = jobs.map((j) => j.name);
  const summary = { names, videos: names.map((name) => ({ name })), finishedAt: '2026-11-02T00:00:00Z', uiSelection: selectionMarker(selection) };
  const pairs = selection.review.flagged.flatMap((v) => v.slides.map((s) => `${v.name}#${s.index}`)).sort();
  const calls = { archive: 0, review: 0, classicBaseline: [], classicRender: [], classicQa: 0, route: [] };
  const motionFakes = fakeDeps();
  const deps = {
    archive: async ({ outDir }) => { calls.archive++; for (const j of jobs) write(join(outDir, j.name, 'job.json'), j); write(join(outDir, 'summary.json'), summary);
      write(join(outDir, 'selection-parity.json'), { acceptedPairs: pairs, selectedClaims: selection.review.flagged.map((v) => ({ name: v.name, slides: v.slides.map((s) => ({ index: s.index, changes: s.changes })) })).sort((a, b) => a.name.localeCompare(b.name)) });
      write(join(outDir, 'automation-inputs.json'), { ready: true }); },
    verifyArchive: async () => true,
    flow: () => { throw new Error('not needed'); },
    review: async ({ outDir }) => { calls.review++; const report = { rows: [], counts: { ready: 1 }, budget: { requestedCalls: 0 } }; write(join(outDir, 'report.json'), report); return report; },
    prepare: async ({ outDir }) => { for (const j of jobs) write(join(outDir, j.name, 'job.json'), j);
      return { approvedPairs: pairs, videos: [{ name: 'Classic-video', candidatePath: outDir, repair: { decision: 'auto', actions: [{ index: 0, action: 'replace_screenshot' }], blockers: [] } },
        { name: NAME, candidatePath: null, repair: { decision: 'auto', actions: motionActions, blockers: [] } }] }; },
    route: ({ job, selection: s, renderError, baselineError }) => { calls.route.push(job.name); return { status: renderError || baselineError ? 'setup_required' : s?.status === 'selected' ? 'automatic_repair' : 'no_change' }; },
    baseline: async ({ name }) => { calls.classicBaseline.push(name); const directory = join(root, 'classic-baseline', name); write(join(directory, 'baseline-manifest.json'), { testFixture: true }); return { directory, sourceSnapshot: { buildDir: join(directory, 'source/_build') } }; },
    render: async ({ outDir, name }) => { calls.classicRender.push(name); fs.mkdirSync(join(outDir, 'repair'), { recursive: true }); const candidate = join(outDir, 'repair/candidate.mp4'); fs.writeFileSync(candidate, `classic ${name}`);
      write(join(outDir, 'repair/verification.json'), { injected: true, candidate, candidate_sha256: sha256File(candidate) }); return { candidate, sha256: sha256File(candidate), verification: join(outDir, 'repair/verification.json') }; },
    certify: async () => { calls.classicQa++; return { ok: true, kind: 'injected-unit-test-certificate' }; },
    sharedScript: (n) => (n === NAME ? structuredClone(fx.shared) : null),
    motion: { renderDeps: motionFakes },
  };
  return { fx, root, jobs, selection, summary, out, calls, deps, motionFakes, settings: { stateRoot: join(root, '.drift-cache', 'automation'), binary: '/injected/model', motionDrift: true } };
}
export const runBatch = async (b, over = {}) => (await import('../../tools/drift/automation.mjs')).runRepairAutomation({ jobs: b.jobs, summary: b.summary, outDir: b.out, repo: b.root,
  selection: b.selection, settings: { ...b.settings, ...(over.settings || {}) }, deps: { ...b.deps, ...(over.deps || {}) } });

/**
 * The M6 side over the same fixture repo: Drive file at the baseline revision, the shared library record, an article
 * when asked, the real M1 studio and M3 review, and createMotionPublisher with fakes. Counts every outside call.
 */
export async function publisherWorld(b) {
  const { createMotionStudio } = await import('../../tools/motion-studio.mjs');
  const { createMotionReview } = await import('../../tools/motion-review.mjs');
  const { createMotionPublisher } = await import('../../tools/motion-publish.mjs');
  const { memoryStore } = await import('../motion-publish-fakes.mjs');
  const { fakePylon } = await import('./publish-fakes.mjs');
  const root = b.root, fx = b.fx, calls = { driveUploads: 0, libraryPuts: 0, pylonUpdates: 0, bundles: 0 };
  const baseline = read(join(fx.projectDir, 'baseline.json'));
  const files = new Map(); let seq = 0;
  const put = (id, content) => { const f = files.get(id) || { id, name: `${NAME}.mp4`, trashed: false, perms: [{ id: 'P1', type: 'anyone', role: 'reader' }], revisions: [] };
    f.revisions.push({ id: `rev-${++seq}`, content: Buffer.from(content), keepForever: false }); files.set(id, f); return f; };
  put(baseline.drive.fileId, fs.readFileSync(fx.mp4Path));                    // rev-1 == baseline.drive.revisionId
  const meta = (f) => ({ id: f.id, name: f.name, md5Checksum: md5(f.revisions.at(-1).content), headRevisionId: f.revisions.at(-1).id, trashed: f.trashed, webViewLink: `https://drive.google.com/file/d/${f.id}/view` });
  const drive = {
    uploadContent: async (id, file) => { calls.driveUploads++; put(id, fs.readFileSync(file)); return meta(files.get(id)); },
    listPermissions: async (id) => files.get(id).perms.map((p) => ({ ...p })),
    viewUrl: (id) => `https://drive.google.com/file/d/${id}/view`,
    getFile: async (id) => { if (!files.has(id)) throw new Error('drive 404'); return meta(files.get(id)); },
    getRevision: async (id, r) => { const x = files.get(id).revisions.find((v) => v.id === r); return x ? { id: r, keepForever: x.keepForever } : null; },
    setKeepForever: async (id, r, keep) => { files.get(id).revisions.find((v) => v.id === r).keepForever = keep; },
    downloadRevision: async (id, r, dest) => { fs.writeFileSync(dest, files.get(id).revisions.find((v) => v.id === r).content); return dest; },
  };
  const shared = structuredClone(fx.shared);
  const lib = new Map([[NAME, shared]]);
  const library = { get: async (n) => (lib.has(n) ? { script: structuredClone(lib.get(n)) } : null), put: async (s) => { calls.libraryPuts++; lib.set(s.name, structuredClone(s)); }, remove: async (n) => { lib.delete(n); } };
  const basePylon = fakePylon(b.pylonOpts || {});
  const pylon = { ...basePylon, updateBody: async (id, body) => { calls.pylonUpdates++; return basePylon.updateBody.call(basePylon, id, body); } };
  const store = memoryStore();
  const studio = createMotionStudio({ REPO_ROOT: root });
  const review = createMotionReview({ studio, REPO_ROOT: root });
  const publisher = createMotionPublisher({ REPO_ROOT: root, studio, reviewService: review, store, whoami: 'drift-test', drive, pylon, library, trashFile: async () => {},
    uploadVideo: async () => { throw new Error('a certified drift publish never creates a Drive file'); },
    scriptPath: (n) => path.join(root, 'scripts', `${n}.script.json`), resolveModule: async () => 'Testing', formatTitle: (s) => s, sheet: null });
  const motion = { repo: root, publisher, studio, readShared: async (n) => (lib.has(n) ? structuredClone(lib.get(n)) : null), drive, pylon, projectState: (n) => review.snapshot(n) };
  return { files, drive, lib, library, pylon, store, studio, review, publisher, motion, calls, baseline, put, meta };
}

/** The NEXT weekly run of the same batch: fresh detection over today's local scripts in which nothing changed. */
export function nextRun(b, tag = 'next') {
  const scripts = Object.fromEntries(b.jobs.map((j) => [j.name, read(join(b.root, 'scripts', `${j.name}.script.json`))]));
  const jobs = b.jobs.map((j) => ({ name: j.name, status: 'ok', scriptPath: j.scriptPath, scriptHash: digest(scripts[j.name]), verdict: 'unchanged', complete: true,
    steps: scripts[j.name].steps.map((st) => (st.drawn ? { index: st.index, action: st.action, verdict: 'drawn_not_checked', label: 'drawn, not checked', checked: false, reasons: [{ verdict: 'drawn_not_checked', code: 'drawn_not_checked' }], evidence: { recorded: null, today: null } }
      : { index: st.index, action: st.action, verdict: 'unchanged', reasons: [], evidence: { recorded: null, today: null } })) }));
  const selection = selectWeeklyJobs(jobs, { readScript: (n) => scripts[n] });
  const out = join(b.root, `weekly-${tag}`); fs.mkdirSync(out);
  const names = jobs.map((j) => j.name);
  return { ...b, jobs, selection, out, summary: { names, videos: names.map((name) => ({ name })), finishedAt: '2026-11-09T00:00:00Z', uiSelection: selectionMarker(selection) } };
}

/** Real producer output -> real submitter -> a service-shaped job (JSON round trip, as the drift service echoes it). */
export async function certifiedJob(t, opts = {}) {
  const b = motionBatch(t, opts.batch);
  if (opts.motionDeps) b.deps.motion = { ...b.deps.motion, ...opts.motionDeps };
  if (opts.pylon) b.pylonOpts = opts.pylon;                  // the fake Pylon article of the M6 side (fakePylon options)
  if (opts.before) await opts.before(b);
  const report = await runBatch(b);
  const runDir = join(b.root, 'run');
  for (const j of b.jobs) write(join(runDir, j.name, 'job.json'), j);
  const summary = { ...b.summary, automation: { status: 'finished', report: join(b.out, 'automation-report.json') } };
  write(join(runDir, 'summary.json'), summary);
  const readJson = (p) => { try { return read(p); } catch { return null; } };
  const rows = prepareSubmissions({ summary, runDir, includeAutomaticRepairs: true, io: { readJson, readScript: (n) => readJson(join(b.root, 'scripts', `${n}.script.json`)), readAssembly: () => null } });
  const row = rows.find((r) => r.name === NAME);
  const w = await publisherWorld(b);
  const job = row.payload ? { id: crypto.randomUUID(), status: 'approved', version: 3, created_at: '2026-12-03T10:00:00Z', ...JSON.parse(JSON.stringify(row.payload)) } : null;
  return { b, w, report, rows, row, job };
}
/** The drift service fake: echoes the stored job record (as the real service does) with the new status. */
export function fakeJobsService(record = null) {
  const notes = [], progress = [];
  return { notes, progress, jobs: { note: async ({ note }) => { notes.push(note); }, progress: async (p) => { progress.push(p); return { job: record ? { ...JSON.parse(JSON.stringify(record)), status: p.status } : null }; }, get: async () => ({ job: record }) } };
}
export const execDeps = (x, svc, extra = {}) => ({ jobs: svc.jobs, whoami: 'tester', stateRoot: join(x.b.root, '.drift-cache', 'exec'), repo: x.b.root, motion: x.w.motion, exclusions: { rules: [] },
  readScriptForExclusion: () => null, getTargets: async () => { throw new Error('classic getTargets must not be called for a Motion job'); }, ...extra });

