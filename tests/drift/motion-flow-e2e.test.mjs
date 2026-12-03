// M7 extension D end to end (synthetic): drift's captures (run + retry) show a NEW dialog after the first slide's click;
// the flow detector proposes an added slide, the classic review path (fake author + verifier answers) writes its line,
// ext C repairs and certifies the structure, the job is approved, published through M6 and promoted, and the NEXT weekly
// run sees no change even though the new step replays with a recording time of its neighbour + 1 ms (the replay
// preflight accepts the certified structure-repaired script, bound by the promoted baseline's journal + release).
// Every outside dependency is a counted fake; no Chromium, ffmpeg, Python, TTS, model, Drive, Pylon, library or Slack.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { join } from 'node:path';
import { motionBatch, runBatch, nextRun, publisherWorld, read, write, fakeJobsService, execDeps } from './motion-world.mjs';
import { fakeTimeline } from './motion-repair-fakes.mjs';
import { NAME } from './motion-fixture.mjs';
import { prepareSubmissions } from '../../tools/drift/weekly-submit.mjs';
import { executeJob } from '../../tools/drift/executor.mjs';
import { PLAYER_HANDOFF_PINS } from '../../tools/drift/motion-narration.mjs';
import { rendererIdentity, assetHashes, readMotionBaseline } from '../../tools/motion-publish.mjs';
import { sharedFingerprint } from '../../tools/motion-script.mjs';
import { selectWeeklyJobs, selectionMarker } from '../../tools/drift/ui-selection.mjs';
import { digest } from '../../tools/drift/contracts.mjs';
import { resolvePublishedSnapshot } from '../../tools/drift/motion-inputs.mjs';
import { preflightMotionReplay } from '../../tools/drift/motion-detection.mjs';
import { certifiedStructure } from '../../tools/drift/motion-automation.mjs';
import { FLOW_FACTS_SCHEMA, createAddedStepReviewer } from '../../tools/drift/motion-flow.mjs';
import { MotionHold } from '../../tools/drift/motion-contracts.mjs';

const APP = 'https://app.hadrius.com', RULES = `${APP}/rules?company_id=1150`;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const LINE = 'Pick a filter preset, then click Continue to rules.';

/** The structure part of the fake renderer world (voice, player timeline, lossless frames, audio QA, ASR). */
function structureFakes(base) {
  const calls = Object.assign(base.calls, { voice: [], audioQa: [], transcript: [] });
  return Object.assign(base, {
    duration: async (file) => (file.includes(`${path.sep}takes${path.sep}`) ? 2.5 : 1.65),
    voice: async ({ request }) => { calls.voice.push(request);
      const takes = request.lines.map((l) => { const p = join(request.dir, 'takes', `${l.id}-el-${sha(l.text).slice(0, 32)}.mp3`); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, `mp3:${l.text}`);
        return { id: l.id, path: p, sha256: sha(fs.readFileSync(p)), cached: false, characters: l.text.length, operationId: `op-${l.id}` }; });
      return { ok: true, voice: request.voice, model: 'eleven_multilingual_v2', takes, spent: takes.reduce((n, t) => n + t.characters, 0) }; },
    timeline: async ({ spec }) => fakeTimeline(spec),
    capture: async ({ spec, root, tasks }) => { const tl = fakeTimeline(spec), out = new Map();
      for (const [a, b] of tasks) for (let f = a; f < b; f++) { const k = tl.scenes.findLastIndex((s) => s.start <= f / 30 + 1e-9), s = spec.scenes[k];
        const img = s.type === 'step' ? sha(fs.readFileSync(join(root, s.image))) : 'title';
        out.set(f, sha(`${s.id}|${img}|${s.narration || ''}|${f - Math.round(tl.scenes[k].start * 30)}`)); }
      return out; },
    audioQa: async ({ request }) => { calls.audioQa.push(request); fs.mkdirSync(request.out, { recursive: true });
      return { mixProfileSha256: sha('mix'), reproduction: { published: { equal: true }, candidate: { equal: true } }, music: { equalSamples: 1 }, voice: { segments: [] }, unchangedTakes: [], changedTakes: request.changed.map((s) => ({ scene: s })), neighbourTakes: {} }; },
    transcript: async ({ request }) => { calls.transcript.push(request); fs.mkdirSync(request.out, { recursive: true }); const body = JSON.stringify({ ok: true }) + '\n';
      fs.writeFileSync(join(request.out, 'transcript-report.json'), body); return { ok: true, sha256: sha(body), lines: Object.fromEntries(request.lines.map((l) => [l.id, { recall: 1 }])), replaced: {}, threshold: 0.8 }; },
  });
}

/** The published Demo, with slide s01 a click ('Open filters') on /rules and the player hand-off pins; frozen again. */
function republish(b) {
  const fx = b.fx, prefix = `out/_motion/${NAME}/`, snapProject = join(fx.snap, prefix);
  const player = `// fake player\n${PLAYER_HANDOFF_PINS.join('\n')}\n`;
  for (const root of [fx.repo, fx.snap]) write(join(root, 'renderer', 'motion', 'player.html'), player);
  const script = read(join(fx.projectDir, 'script.json')), spec = read(join(fx.projectDir, 'spec.json'));
  script.steps[0] = { ...script.steps[0], action: 'click', target: { name: 'Open filters', role: 'button', hint: { bbox: { x: 5, y: 5, w: 80, h: 24 }, viewport: { w: 1600, h: 900 } } } };
  for (const dir of [fx.projectDir, snapProject]) fs.writeFileSync(join(dir, 'script.json'), JSON.stringify(script, null, 1));
  fx.shared.steps = script.steps;
  const base = read(join(fx.projectDir, 'baseline.json'));
  base.assets = assetHashes(fx.snap, spec, script, snapProject); base.script.fingerprint = sharedFingerprint(fx.shared); base.renderer.sha256 = rendererIdentity(fx.snap);
  fs.writeFileSync(join(fx.projectDir, 'baseline.json'), JSON.stringify(base, null, 1));
  const local = { ...script, engine: undefined };
  write(join(b.root, 'scripts', `${NAME}.script.json`), JSON.stringify(local, null, 1));
  const j = b.jobs.find((x) => x.name === NAME); j.scriptHash = digest(read(join(b.root, 'scripts', `${NAME}.script.json`)));
  b.selection = selectWeeklyJobs(b.jobs, { readScript: (n) => read(join(b.root, 'scripts', `${n}.script.json`)) });
  b.summary = { ...b.summary, uiSelection: selectionMarker(b.selection) };
  return script;
}

/** Two captures (the run and its retry) agreeing: after 'Open filters' a "Filter presets" dialog with ONE link back to /rules. */
function flowEvidence(b) {
  const dir = join(b.root, 'weekly-out', 'Demo'), atts = [];
  for (const tag of ['capture', 'capture-confirm']) {
    const runDir = join(dir, tag); fs.mkdirSync(runDir, { recursive: true });
    const shot = join(runDir, 'step-00-after.png'); fs.writeFileSync(shot, 'today: Filter presets dialog');
    atts.push({ schema: FLOW_FACTS_SCHEMA, runDir, status: 'captured', viewport: { w: 1600, h: 900 }, deviceScaleFactor: 1, steps: [
      { index: 0, action: 'click', url: RULES, reached: true, error: null, targetStatus: 'resolved', guard: null, landedKind: null, landedUrl: RULES, httpStatus: 200, finalUrl: RULES, redirected: false, navEntry: 'present', navLabel: 'Rules',
        afterClick: { url: RULES, path: '/rules', title: 'Rules', dialog: { title: 'Filter presets' }, screenshot: shot, sha256: sha(fs.readFileSync(shot)), bridgeCount: 1,
          bridge: { name: 'Continue to rules', role: 'link', href: RULES, bbox: { x: 600, y: 500, w: 160, h: 36 }, mutating: false, reason: 'read_only_click' }, reachedNext: true, afterBridgeUrl: RULES, visibleText: 'Filter presets\nContinue to rules' } },
      { index: 1, action: 'click', url: RULES, reached: true, error: null, targetStatus: 'resolved', guard: null, landedKind: null, landedUrl: null, httpStatus: null, finalUrl: RULES, redirected: null, navEntry: 'present', navLabel: 'Rules', afterClick: null }] });
  }
  return { schema: 1, attempts: atts };
}
/** The review adapter answered by fakes: an author and a separate verifier agreeing on the line. */
function fakeReview(calls) {
  return async ({ prompt, validateAnswer, beforeRun }) => {
    await beforeRun?.(); calls.push(prompt);
    const verify = /INDEPENDENT VERIFICATION/.test(prompt), d = /Echo bindingDigest exactly: ([a-f0-9]{64})/.exec(prompt)[1];
    const raw = { bindingDigest: d, narration: { status: 'new', suggestedNarration: LINE, accurate: true, reason: 'visible', evidence: 'Filter presets dialog, Continue to rules link' } };
    validateAnswer(raw);
    return { raw, provider: 'codex-cli', model: 'gpt-6.1-sol', effort: 'medium', key: verify ? 'verifier-1' : 'author-1', cached: false };
  };
}

test('e2e ext D: capture + retry -> added slide -> reviewed line -> certified structure repair -> approve -> publish -> promote -> next run no_change', async (t) => {
  const b = motionBatch(t, { motionActions: [] });
  const script = republish(b);
  b.jobs.find((j) => j.name === NAME).motionFlow = flowEvidence(b);
  structureFakes(b.motionFakes);
  const reviewCalls = [];
  b.deps.motion = { ...b.deps.motion, voiceCharacters: 200, addedStepReview: createAddedStepReviewer({ runReview: fakeReview(reviewCalls), outputDir: join(b.root, 'review-cache') }) };
  // 1. weekly automation: the Motion video is repaired from drift's own flow comparison
  const report = await runBatch(b);
  const row = report.rows.find((r) => r.name === NAME);
  assert.equal(row.status, 'automatically_repaired', JSON.stringify(row));
  assert.match(row.flow.evidence[0], /a new "Filter presets" dialog before \/rules; on 2 captures the one link "Continue to rules"/);
  assert.equal(reviewCalls.length, 2, 'author + independent verifier');
  assert.deepEqual(b.motionFakes.calls.voice[0].lines, [{ id: 's04', text: LINE }]);
  const rel = read(row.result.release);
  assert.equal(rel.narration.mode, 'structure');
  assert.deepEqual(rel.narration.structure.order, ['s01', 's04', 's02', 's03']);
  const cand = read(join(row.result.projectDir, 'script.json'));
  const s04 = cand.steps.find((s) => s.motionSceneId === 's04');
  assert.equal(read(join(row.result.projectDir, 'spec.json')).scenes.find((s) => s.id === 's04').stepId, s04.media.pre, 'the new captured slide is tied to its step (M6 publishes it)');
  assert.deepEqual([s04.ts, cand.steps.find((s) => s.motionSceneId === 's02').ts], [script.steps[0].ts + 1, 2], 'the new step replays at its neighbour + 1 ms = the next step\'s own time');
  // 2. submitted as a strict Motion job, approved and executed: published through M6, promoted once
  const runDir = join(b.root, 'run');
  for (const j of b.jobs) write(join(runDir, j.name, 'job.json'), j);
  const summary = { ...b.summary, automation: { status: 'finished', report: join(b.out, 'automation-report.json') } };
  write(join(runDir, 'summary.json'), summary);
  const readJson = (p) => { try { return read(p); } catch { return null; } };
  const sub = prepareSubmissions({ summary, runDir, includeAutomaticRepairs: true, io: { readJson, readScript: (n) => readJson(join(b.root, 'scripts', `${n}.script.json`)), readAssembly: () => null } }).find((r) => r.name === NAME);
  assert.equal(sub.decision, 'post', JSON.stringify(sub.reason ?? sub));
  const w = await publisherWorld(b);
  const job = { id: crypto.randomUUID(), status: 'approved', version: 3, created_at: '2026-12-03T10:00:00Z', ...JSON.parse(JSON.stringify(sub.payload)) };
  const pub = await executeJob(job, execDeps({ b, w }, fakeJobsService(job)));
  assert.equal(pub.status, 'published', JSON.stringify(pub)); assert.equal(pub.promotion.status, 'promoted', JSON.stringify(pub.promotion));
  const promoted = readMotionBaseline(b.root, NAME);
  // 3. the promoted script would hold the old preflight (s02 replays after s04, recorded "later" by 0 ms) ...
  const snap = await resolvePublishedSnapshot({ repo: b.root, name: NAME });
  assert.equal(snap.baseline.publishId, promoted.publishId);
  assert.throws(() => preflightMotionReplay({ baselineSpec: snap.spec, baselineScript: snap.script, script: snap.script }), (e) => e instanceof MotionHold && e.code === 'motion_replay_prerequisite_unverified');
  // ... but the certified structure (journal release sha -> retained release -> this baseline's video and order) is accepted
  assert.deepEqual([...certifiedStructure({ repo: b.root, stateRoot: b.settings.stateRoot, name: NAME, snap })], ['s04']);
  const renders = b.motionFakes.calls.render.length;
  const next = nextRun(b, 'after-structure-publish');
  const r2 = await runBatch(next, { deps: { sharedScript: async (n) => (n === NAME ? structuredClone(w.lib.get(NAME)) : null) } });
  const m2 = r2.rows.find((r) => r.name === NAME);
  assert.deepEqual([m2.status, m2.engine], ['no_change', 'motion'], JSON.stringify(m2));
  assert.equal(b.motionFakes.calls.render.length, renders, 'no render on the next run');
  // a tampered retained release no longer binds: the next run holds again (never silently accepted)
  fs.appendFileSync(row.result.release, ' ');
  assert.equal(certifiedStructure({ repo: b.root, stateRoot: b.settings.stateRoot, name: NAME, snap }), null);
  const r3 = await runBatch(nextRun(b, 'after-tamper'), { deps: { sharedScript: async (n) => (n === NAME ? structuredClone(w.lib.get(NAME)) : null) } });
  assert.equal(r3.rows.find((r) => r.name === NAME).reason, 'motion_replay_prerequisite_unverified');
  assert.equal(r2.posts + r3.posts, 0);
});
