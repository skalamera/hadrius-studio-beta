// M7 P9: automatic Motion narration repair (same-intent rewrite, voiced in the video's own voice, retimed, separately
// certified). Synthetic world only: fake renderer/decoder/page/timeline/lossless capture/voice/audio QA/ASR. No Chromium,
// ffmpeg, Python, ElevenLabs, model, ASR or network. A passing synthetic run is not a real voice/ASR acceptance.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { renderMotionRepair } from '../../tools/drift/motion-render-repairs.mjs';
import { certifyMotionResult } from '../../tools/drift/motion-qa.mjs';
import { MotionHold, validateMotionCertificate, validateMotionRelease } from '../../tools/drift/motion-contracts.mjs';
import { statTree } from '../../tools/drift/motion-probe.mjs';
import { deriveRetime, retimedDuration, decodedPrefixEnd, narrationFromPrepared, validateNarrationChanges, captureTasks, sameIntentProofOk } from '../../tools/drift/motion-narration.mjs';
import { motionChangesFromPrepared } from '../../tools/drift/motion-automation.mjs';
import { resolvePublishedSnapshot } from '../../tools/drift/motion-inputs.mjs';
import { encoderGuardProfile } from '../../tools/drift/motion-scope.mjs';
import { motionHoldMessage } from '../../tools/drift/motion-holds.mjs';
import { rendererIdentity } from '../../tools/motion-publish.mjs';
import { PLAYER_HANDOFF_PINS, cameraHandoffRule } from '../../tools/drift/motion-narration.mjs';
const H = cameraHandoffRule(PLAYER_HANDOFF_PINS.join('\n'), { scenes: [] });
import { makeRepairRepo, fakeDeps, fakeTimeline, recapture } from './motion-repair-fakes.mjs';
import { NAME } from './motion-fixture.mjs';

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const outOf = (fx, tag) => path.join(path.dirname(fx.repo), `${path.basename(fx.repo)}-${tag}`);
const rejectsHold = (p, code) => assert.rejects(p, (e) => e instanceof MotionHold && e.code === code, code);
const proofFor = (text) => ({ review: { narration: { status: 'rewrite', suggestedNarration: text } }, verification: { narration: { text, preservesIntent: true } } });
const NEW = 'Line s01, said again with today\'s words.';
const change = (over = {}) => ({ sceneId: 's01', old: 'Line s01.', new: NEW, proof: proofFor(NEW), ...over });

/** Fakes for the narration-only stages, consistent with motion-repair-fakes' renderer (scenes back to back, no overlap). */
function narrationDeps({ takeSeconds = 2.5, captureTamper = null, audio = null, transcript = null, voice = null, leakBodyFrames = [] } = {}) {
  const base = fakeDeps({ leakBodyFrames });
  const calls = { ...base.calls, voice: [], audioQa: 0, transcript: 0, capture: 0 };
  return {
    ...base, calls,
    duration: async (file) => (file.includes(`${path.sep}takes${path.sep}`) ? takeSeconds : 1.65),
    voice: voice || (async ({ request }) => {
      calls.voice.push(request);
      const takes = request.lines.map((l) => {
        const p = path.join(request.dir, 'takes', `${l.id}-el-${sha(l.text).slice(0, 32)}.mp3`);
        fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, `mp3:${l.text}`);
        return { id: l.id, path: p, sha256: sha(fs.readFileSync(p)), cached: false, characters: l.text.length, operationId: `op-${l.id}` };
      });
      return { ok: true, voice: request.voice, model: 'eleven_multilingual_v2', takes, spent: takes.reduce((n, t) => n + t.characters, 0) };
    }),
    timeline: async ({ spec }) => fakeTimeline(spec),
    capture: async ({ spec, root, tasks }) => {
      calls.capture++;
      const tl = fakeTimeline(spec), out = new Map();
      for (const [a, b] of tasks) for (let f = a; f < b; f++) {
        const k = tl.scenes.findLastIndex((s) => s.start <= f / 30 + 1e-9), s = spec.scenes[k];
        const img = s.type === 'step' ? sha(fs.readFileSync(path.join(root, s.image))) : 'title';
        out.set(f, sha(`${s.id}|${img}|${s.narration || ''}|${f - Math.round(tl.scenes[k].start * 30)}${captureTamper && captureTamper(root, f) ? '|tampered' : ''}`));
      }
      return out;
    },
    audioQa: audio || (async ({ request }) => {
      calls.audioQa++;
      fs.mkdirSync(request.out, { recursive: true });
      return { mixProfileSha256: sha('mix'), reproduction: { published: { equal: true }, candidate: { equal: true } }, music: { equalSamples: 1 }, voice: { segments: [] },
        unchangedTakes: [], changedTakes: request.changed.map((s) => ({ scene: s })), neighbourTakes: {} };
    }),
    transcript: transcript || (async ({ request }) => {
      calls.transcript++;
      fs.mkdirSync(request.out, { recursive: true });
      const body = JSON.stringify({ ok: true, lines: request.lines.length }) + '\n';
      fs.writeFileSync(path.join(request.out, 'transcript-report.json'), body);
      return { ok: true, sha256: sha(body), lines: Object.fromEntries(request.lines.map((l) => [l.id, { recall: 1 }])), replaced: {}, threshold: 0.8 };
    }),
  };
}

/** The fixture's fake player gets the pinned camera hand-off lines (and the baseline its new renderer identity). */
function repairRepo() {
  const fx = makeRepairRepo();
  const player = `// fake player\n${PLAYER_HANDOFF_PINS.join('\n')}\n`;
  for (const root of [fx.repo, fx.snap]) fs.writeFileSync(path.join(root, 'renderer', 'motion', 'player.html'), player);
  const file = path.join(fx.projectDir, 'baseline.json'), b = JSON.parse(fs.readFileSync(file, 'utf8'));
  b.renderer.sha256 = rendererIdentity(fx.snap); fs.writeFileSync(file, JSON.stringify(b, null, 1));
  return { ...fx, baseline: b };
}

async function narrated({ narration = [change()], changes = [], depsOpts = {}, recaptureOpts = null } = {}) {
  const fx = repairRepo(), deps = narrationDeps(depsOpts), out = outOf(fx, 'narration');
  const before = statTree(fx.repo);
  const vis = recaptureOpts ? [recapture(fx, outOf(fx, 'recaptures'), recaptureOpts)] : changes;
  const r = await renderMotionRepair({ repo: fx.repo, name: NAME, changes: vis, narration, out, voiceCharacters: 500 }, deps);
  return { fx, deps, out, r, before };
}

test('same-image narration repair: only the line is voiced, s01 is retimed in whole frames, later slides shift, certificate passes', async () => {
  const { fx, deps, out, r, before } = await narrated();
  assert.equal(r.status, 'rendered', r.holdDetail);
  assert.equal(deps.calls.voice.length, 1);
  const req = deps.calls.voice[0];
  assert.deepEqual(req.lines, [{ id: 's01', text: NEW }]);
  assert.equal(req.voice, fx.spec.voice, 'the published spec voice, never a default');
  assert.deepEqual(req.reference.map((x) => x.id), ['s02', 's03'], 'every unchanged published take proves the voice');
  assert.equal(req.maxCharacters, 500);
  assert.deepEqual(r.timing, [{ sceneId: 's01', dur: [3, 3.5], audioDur: [2, 2.5], shiftSeconds: 0.5, shiftFrames: 15 }]);
  assert.deepEqual(r.narration.textReplacements, [{ sceneId: 's01', old: 'Line s01.', new: NEW }]);
  assert.deepEqual(deps.calls.render.map((c) => c.candidate), [false, true], 'control, then candidate');
  const cert = await certifyMotionResult({ repo: fx.repo, name: NAME, out }, deps);
  assert.equal(validateMotionCertificate(cert, { mode: 'same-intent' }), cert);
  assert.throws(() => validateMotionCertificate(cert), (e) => e instanceof MotionHold, 'a narration certificate never passes as visual-only');
  assert.equal(cert.audio.soundtrackIdentical, false);
  assert.deepEqual(cert.scope.retime.frames, { base: 330, next: 345 });
  assert.equal(cert.scope.policy.shiftFrames.s02, 15); assert.equal(cert.scope.policy.shiftFrames.title, 0);
  assert.ok(cert.video.losslessSceneAligned.compared > 200);
  assert.equal(cert.video.decodedExactPrefix, 32);
  assert.equal(cert.video.reproduction.decodedEqual, true);
  assert.equal(deps.calls.render.length, 3, 'the certifier re-renders the certified project once');
  assert.equal(deps.calls.audioQa, 1); assert.equal(deps.calls.transcript, 1);
  assert.deepEqual(statTree(fx.repo), before, 'the repo (published project included) is untouched');
  const spec = JSON.parse(fs.readFileSync(path.join(out, 'roots', 'candidate', 'out', '_motion', NAME, 'spec.json'), 'utf8'));
  const s01 = spec.scenes.find((s) => s.id === 's01');
  assert.equal(s01.narration, NEW); assert.equal(s01.audioText, NEW); assert.equal(s01.dur, 3.5);
  assert.equal(spec.scenes.find((s) => s.id === 's02').audio, fx.spec.scenes.find((s) => s.id === 's02').audio, 'unchanged take path');
  const costs = JSON.parse(fs.readFileSync(path.join(out, 'roots', 'candidate', 'out', '_motion', NAME, 'costs.json'), 'utf8'));
  assert.deepEqual(costs.entries.map((e) => [e.by, e.sceneId, e.characters, e.operationId]), [['drift', 's01', NEW.length, 'op-s01']]);
});

test('release.json binds the narration change and exposes exact textReplacements for the article', async () => {
  const { fx, deps, out } = await narrated();
  const release = { selectionInputHash: sha('sel'), preparationHash: sha('prep'), sharedFingerprint: sha('fp'), localScriptSha256: sha('local'),
    drive: { fileId: 'drive-file-0123456789', baseRevisionId: 'rev-1', baseMd5: fx.baseline.mp4.md5 }, pylon: null };
  const cert = await certifyMotionResult({ repo: fx.repo, name: NAME, out, release }, deps);
  const bytes = fs.readFileSync(path.join(out, 'certify', 'release.json'));
  assert.equal(sha(bytes), cert.release_sha256);
  const rel = validateMotionRelease(JSON.parse(bytes));
  assert.equal(rel.narration.mode, 'same-intent');
  assert.deepEqual(rel.narration.textReplacements, [{ sceneId: 's01', old: 'Line s01.', new: NEW }]);
  assert.equal(rel.narration.changes[0].newSha256, sha(Buffer.from(NEW)));
  assert.ok(rel.assets.some((a) => a.role === 'take' && a.path.includes('s01-el-')), 'the new take is a released asset');
});

test('combined visual + narration repair in one job', async () => {
  const { fx, deps, out, r } = await narrated({ narration: [change({ sceneId: 's02', old: 'Line s02.', new: 'Line s02, new words.', proof: proofFor('Line s02, new words.') })], recaptureOpts: { sceneId: 's01' } });
  assert.equal(r.status, 'rendered', r.holdDetail);
  assert.equal(r.fit.rows.length, 1);
  const cert = await certifyMotionResult({ repo: fx.repo, name: NAME, out }, deps);
  assert.deepEqual(cert.scope.policy.changed, ['s01', 's02']);
  assert.equal(cert.video.adopted[0].sceneId, 's01');
});

test('holds before any render or spend: no independent proof, wrong line, silent<->spoken, drawn slide, duplicate', async () => {
  for (const [c, code] of [
    [change({ proof: {} }), 'motion_narration_review_unverified'],
    [change({ proof: { review: { narration: { status: 'rewrite', suggestedNarration: NEW } }, verification: { narration: { text: NEW, preservesIntent: false } } } }), 'motion_narration_review_unverified'],
    [change({ old: 'Not what the video says.' }), 'motion_narration_mapping_invalid'],
    [change({ new: '   ', proof: proofFor('   ') }), 'motion_narration_mapping_invalid'],
    [change({ sceneId: 's03', old: 'Line s03.' }), 'motion_drawn_change_unproved'],
    [change({ sceneId: 'title', old: '' }), 'motion_narration_mapping_invalid'],
  ]) {
    const { deps, r } = await narrated({ narration: [c] });
    assert.equal(r.status, 'held'); assert.equal(r.holdCode, code, `${code}: ${r.holdDetail}`);
    assert.equal(deps.calls.render.length, 0, 'nothing rendered'); assert.equal(deps.calls.voice.length, 0, 'nothing voiced');
  }
  const { r } = await narrated({ narration: [change(), change()] });
  assert.equal(r.holdCode, 'motion_narration_mapping_invalid');
  await rejectsHold(narrated({ narration: [change({ dirtyRanges: [[0, 1]] })] }), 'motion_caller_scope_forbidden');
});

test('no credits / no allowance / interrupted spend: held after the control, before any candidate render', async () => {
  for (const code of ['motion_voice_credits_unavailable', 'motion_voice_allowance_exceeded', 'motion_voice_spend_unresolved', 'motion_voice_unproven']) {
    const { deps, r } = await narrated({ depsOpts: { voice: async () => { throw new MotionHold(code, 'fake voice refused'); } } });
    assert.equal(r.status, 'held'); assert.equal(r.holdCode, code);
    assert.deepEqual(deps.calls.render.map((c) => c.candidate), [false], 'only the control rendered');
    assert.match(motionHoldMessage(code), /\w/);
  }
});

test('a voicer that answers in another voice is refused', async () => {
  const { r } = await narrated({ depsOpts: { voice: async ({ request }) => ({ voice: 'el:SomeOtherVoiceId0000', takes: request.lines.map(() => ({})) }) } });
  assert.equal(r.holdCode, 'motion_voice_unproven');
});

test('an unchanged slide drawn differently at its new position fails certification', async () => {
  const { fx, out } = await narrated();
  const deps = narrationDeps({ captureTamper: (root, f) => root.endsWith('candidate') && f === 300 });
  await rejectsHold(certifyMotionResult({ repo: fx.repo, name: NAME, out }, deps), 'motion_protected_frame_changed');
});

test('a candidate MP4 the certified project does not reproduce fails (tampered frame inside the encode)', async () => {
  const { fx, out, r } = await narrated({ depsOpts: { leakBodyFrames: [300] } });
  assert.equal(r.status, 'rendered');
  await rejectsHold(certifyMotionResult({ repo: fx.repo, name: NAME, out }, narrationDeps({ leakBodyFrames: [300] })), 'motion_candidate_not_reproducible');
});

test('audio and transcript holds propagate; old words / low recall / missing ASR model never pass', async () => {
  for (const code of ['motion_narration_audio_unproved', 'motion_take_format_mismatch']) {
    const { fx, out } = await narrated();
    await rejectsHold(certifyMotionResult({ repo: fx.repo, name: NAME, out }, narrationDeps({ audio: async () => { throw new MotionHold(code, 'fake'); } })), code);
  }
  for (const code of ['motion_transcript_failed', 'motion_asr_unavailable']) {
    const { fx, out } = await narrated();
    await rejectsHold(certifyMotionResult({ repo: fx.repo, name: NAME, out }, narrationDeps({ transcript: async () => { throw new MotionHold(code, 'fake'); } })), code);
  }
  const { fx, out } = await narrated();
  await rejectsHold(certifyMotionResult({ repo: fx.repo, name: NAME, out }, narrationDeps({ transcript: async () => ({ ok: true }) })), 'motion_transcript_failed');
});

test('a tampered candidate spec (anything beyond the approved line/take/length) fails', async () => {
  const { fx, out } = await narrated();
  const p = path.join(out, 'roots', 'candidate', 'out', '_motion', NAME, 'spec.json');
  const spec = JSON.parse(fs.readFileSync(p, 'utf8')); spec.scenes.find((s) => s.id === 's02').dur = 3.2;
  fs.writeFileSync(p, JSON.stringify(spec, null, 1));
  await rejectsHold(certifyMotionResult({ repo: fx.repo, name: NAME, out }, narrationDeps()), 'motion_render_source_changed');
});

test('visual-only repairs never enter the narration branch', async () => {
  const fx = repairRepo(), deps = narrationDeps(), out = outOf(fx, 'visual');
  const r = await renderMotionRepair({ repo: fx.repo, name: NAME, changes: [recapture(fx, outOf(fx, 'rc'))], out }, deps);
  assert.equal(r.status, 'rendered'); assert.equal(r.mode, undefined);
  assert.equal(deps.calls.voice.length, 0);
  const cert = await certifyMotionResult({ repo: fx.repo, name: NAME, out }, deps);
  assert.equal(cert.transcript, null); assert.equal(deps.calls.capture, 0); assert.equal(deps.calls.audioQa, 0);
});

// ------------------------------------------------------------------ pure retime map (first / interior / last / nonadjacent)
const TL = (durs, changedAudio = {}) => {
  let t = 0;
  const scenes = durs.map((d, k) => { const s = { id: `s${String(k).padStart(2, '0')}`, type: 'step', start: t, end: t + d, out: t + d - 0.6, voiceAt: t + 0.6, audio: changedAudio[k] || `t${k}.mp3`,
    audioDur: Math.round((d - 1) * 1000) / 1000, transition: 'soft', transitionDur: k ? 0.5 : 0 }; t += d - 0.6; return s; });
  scenes.at(-1).out = scenes.at(-1).end;
  return { total: scenes.at(-1).end, fps: 30, scenes, durs };
};
const withLine = (tl, k, add) => {
  const durs = [...tl.durs]; durs[k] = Math.round((durs[k] + add) * 1000) / 1000;
  const next = TL(durs, { [k]: 'new.mp3' }); next.scenes[k].audioDur = Math.round((tl.scenes[k].audioDur + add) * 1000) / 1000;
  for (const [j, s] of next.scenes.entries()) if (j !== k) { s.audioDur = tl.scenes[j].audioDur; s.audio = tl.scenes[j].audio; }
  return next;
};

test('retime map: longer/shorter first, interior, last and nonadjacent lines move later slides by whole frames', () => {
  const base = TL([4, 5, 3, 6, 4]);
  for (const [k, add] of [[0, 0.3], [2, -0.4], [4, 1.1], [1, 0.1]]) {
    const next = withLine(base, k, add);
    const r = deriveRetime({ base, next, changed: [`s0${k}`], handoff: H });
    assert.ok(Math.abs(r.frames.next - r.frames.base - Math.round(add * 30)) <= 1);
    if (k < 4) assert.ok(r.windows.base.some((w) => w.scene === `s0${k + 1}` && /camera hand-off/.test(w.reason)), 'the next step\'s first camera move is a derived chain window');
    for (let j = 0; j < 5; j++) assert.equal(r.shiftFrames[`s0${j}`], j > k ? Math.round(add * 30) : 0);
    for (const run of r.runs) assert.equal(run.next[0] - run.base[0], run.shiftFrames);
    assert.ok(r.protectedFrames > 0);
  }
  const both = withLine(withLine(base, 1, 0.2), 3, -0.3);
  const r2 = deriveRetime({ base, next: both, changed: ['s01', 's03'], handoff: H });
  assert.equal(r2.shiftFrames.s02, 6); assert.equal(r2.shiftFrames.s04, -3);
});

test('retime map holds: fractional frame, an unchanged slide retimed, a moved slide before the change, reordered scenes', () => {
  const base = TL([4, 5, 3, 6]);
  assert.throws(() => deriveRetime({ base, next: withLine(base, 1, 0.123), changed: ['s01'] , handoff: H }), (e) => e.code === 'motion_retime_scope_unproved');
  const other = withLine(base, 1, 0.3); other.scenes[2].audioDur += 0.1;
  assert.throws(() => deriveRetime({ base, next: other, changed: ['s01'] , handoff: H }), (e) => e.code === 'motion_retime_scope_unproved');
  assert.throws(() => deriveRetime({ base, next: withLine(base, 0, 0.3), changed: ['s01'] , handoff: H }), (e) => e.code === 'motion_retime_scope_unproved');
  const swapped = structuredClone(base); [swapped.scenes[1], swapped.scenes[2]] = [swapped.scenes[2], swapped.scenes[1]];
  assert.throws(() => deriveRetime({ base, next: swapped, changed: ['s01'] , handoff: H }), (e) => e.code === 'motion_retime_scope_unproved');
  assert.throws(() => deriveRetime({ base, next: base, changed: [] }), (e) => e.code === 'motion_noop');
  assert.throws(() => deriveRetime({ base, next: withLine(base, 1, 0.3), changed: ['s01'] }), (e) => e.code === 'motion_retime_scope_unproved', 'no pinned hand-off rule');
  assert.throws(() => cameraHandoffRule('// another player', { scenes: [] }), (e) => e.code === 'motion_retime_scope_unproved');
});

test('retimed length rounds the take difference UP to whole 0.1 s steps; decoded prefix is derived from the pinned encoder', () => {
  assert.deepEqual(retimedDuration({ dur: 6.312, audioDur: 4.412, newAudioDur: 2.647 }), { dur: 4.612, shiftSeconds: -1.7, shiftFrames: -51 });
  assert.deepEqual(retimedDuration({ dur: 4.0, audioDur: 2.0, newAudioDur: 2.01 }), { dur: 4.1, shiftSeconds: 0.1, shiftFrames: 3 });
  assert.throws(() => retimedDuration({ dur: 2.0, audioDur: 1.5, newAudioDur: 0.2 }), (e) => e.code === 'motion_retime_scope_unproved');
  const enc = encoderGuardProfile("'-c:v', 'libx264', '-preset', 'veryfast', '-crf', '15'\n'-c:v', 'libx264', '-preset', 'medium', '-crf', '18'\nconst VOICE_LUFS = -16, BUMPER_XF = 0.65;\nconst per = Math.ceil(frames / n);");
  // real numbers of the Compliance dry run: 1500 -> 1449 body frames, s05 window from 524, worker boundary 375 -> 363
  const p = decodedPrefixEnd({ retime: { fps: 30, frames: { base: 1500, next: 1449 }, changedFrames: { base: [[524, 717]], next: [[524, 666]] } }, encoder: enc, contentOffset: 1.85 });
  assert.deepEqual(p, { bodyFirstAffected: 363, finalEnd: 361 });
  const t = captureTasks([{ base: [10, 20], next: [40, 50], shiftFrames: 30 }], 4);
  assert.deepEqual(t.base.map(([a]) => a + 30), t.next.map(([a]) => a), 'aligned page partitions on both sides');
});

test('prepared selection -> narration changes (joined by motionSceneId); visual changes then allow the narration step', async () => {
  const fx = repairRepo();
  const snap = await resolvePublishedSnapshot({ repo: fx.repo, name: NAME });
  const idx = snap.script.steps.find((s) => s.motionSceneId === 's01').index;
  const review = { narration: { status: 'rewrite', suggestedNarration: NEW } }, verification = { narration: { text: NEW, preservesIntent: true } };
  const repair = { actions: [{ index: idx, action: 'replace_screenshot', newNarration: NEW, narrationChange: { oldText: 'Line s01.', newText: NEW, bindingDigest: 'b' } }] };
  const job = { steps: [{ index: idx, semanticRepair: { review, verification }, evidence: { today: recapture(fx, outOf(fx, 'today')).raw.path } }] };
  const n = narrationFromPrepared({ job, repair, snap });
  assert.deepEqual(n, [{ sceneId: 's01', old: 'Line s01.', new: NEW, proof: { review, verification, bindingDigest: 'b' } }]);
  assert.equal(validateNarrationChanges({ snap, narration: n })[0].sceneId, 's01');
  assert.ok(sameIntentProofOk(n[0].proof, NEW));
  assert.throws(() => motionChangesFromPrepared({ job, repair, snap }), (e) => e.code === 'motion_narration_repair_unsupported');
  assert.equal(motionChangesFromPrepared({ job, repair, snap, allowNarration: true })[0].sceneId, 's01');
  assert.throws(() => narrationFromPrepared({ job, snap, repair: { actions: [{ index: idx, newNarration: NEW, narrationChange: { oldText: 'Line s01.', newText: 'other' } }] } }),
    (e) => e.code === 'motion_narration_review_unverified');
});

/** The prepared job carries the classic narration review's independent proof (semanticRepair) for step 0. */
function withProof(b, text) {
  const prepare = b.deps.prepare;
  b.deps.prepare = async (a) => {
    const r = await prepare(a), f = path.join(a.outDir, NAME, 'job.json'), j = JSON.parse(fs.readFileSync(f, 'utf8'));
    j.steps.find((x) => x.index === 0).semanticRepair = { review: { narration: { status: 'rewrite', suggestedNarration: text } }, verification: { narration: { text, preservesIntent: true } } };
    fs.writeFileSync(f, JSON.stringify(j)); return r;
  };
}

test('weekly automation (flag on): a reviewed narration rewrite is voiced, retimed, certified and retained; the release carries textReplacements; resume reuses it', async (t) => {
  const { motionBatch, runBatch } = await import('./motion-world.mjs');
  const text = 'Line s01, in today\'s words.';
  const b = motionBatch(t, { motionActions: [{ index: 0, action: 'replace_screenshot', newNarration: text, narrationChange: { oldText: 'Line s01.', newText: text, bindingDigest: 'bd' } }] });
  const player = `// fake player\n${PLAYER_HANDOFF_PINS.join('\n')}\n`;
  for (const root of [b.fx.repo, b.fx.snap]) fs.writeFileSync(path.join(root, 'renderer', 'motion', 'player.html'), player);
  const bf = path.join(b.fx.projectDir, 'baseline.json'), bl = JSON.parse(fs.readFileSync(bf, 'utf8'));
  bl.renderer.sha256 = rendererIdentity(b.fx.snap); fs.writeFileSync(bf, JSON.stringify(bl, null, 1));
  withProof(b, text);
  const deps = narrationDeps();
  b.deps.motion = { renderDeps: deps, voiceCharacters: 500 };
  const r = await runBatch(b);
  const m = r.rows.find((x) => x.name === NAME);
  assert.equal(m.status, 'automatically_repaired', JSON.stringify(m));
  const rel = validateMotionRelease(JSON.parse(fs.readFileSync(m.result.release, 'utf8')));
  assert.equal(rel.narration.mode, 'same-intent');
  assert.deepEqual(rel.narration.textReplacements, [{ sceneId: 's01', old: 'Line s01.', new: text }]);
  validateMotionCertificate(JSON.parse(fs.readFileSync(m.result.verification, 'utf8')), { mode: 'same-intent' });
  assert.equal(deps.calls.voice.length, 1); assert.equal(deps.calls.voice[0].maxCharacters, 500);
  assert.equal(deps.calls.voice[0].journal, path.join(b.settings.stateRoot, 'motion-voice', NAME, 'voice-journal.json'), 'one durable spend journal per video');
  assert.deepEqual(b.calls.classicBaseline, ['Classic-video']); assert.equal(r.humanQueue.length, 0); assert.equal(r.posts, 0);
  const { verifyCertifiedMotion } = await import('../../tools/drift/motion-approval.mjs');
  const v = verifyCertifiedMotion(m.result);   // the submit/executor re-verification reads the narration certificate by the release's mode
  assert.equal(v.cert.audio.elevenLabsCharacters, text.length); assert.equal(v.release.narration.mode, 'same-intent');
  const again = (await runBatch(b)).rows.find((x) => x.name === NAME);
  assert.equal(again.reused, true); assert.equal(deps.calls.voice.length, 1, 'resume: nothing voiced again');
});

test('weekly automation: the default allowance is 1500 characters per video; an allowance of 0 still holds and voices nothing', async (t) => {
  const { motionBatch, runBatch } = await import('./motion-world.mjs');
  const text = 'Line s01, in today\'s words.';
  for (const [voiceCharacters, expect] of [[undefined, 1500], [0, 0]]) {
    const b = motionBatch(t, { motionActions: [{ index: 0, action: 'replace_screenshot', newNarration: text, narrationChange: { oldText: 'Line s01.', newText: text } }] });
    withProof(b, text);
    let seen = null;
    const deps = narrationDeps({ voice: async ({ request }) => { seen = request.maxCharacters; throw new MotionHold('motion_voice_allowance_exceeded', `needs 27, ${request.maxCharacters} confirmed`); } });
    b.deps.motion = { renderDeps: deps, ...(voiceCharacters === undefined ? {} : { voiceCharacters }) };
    const m = (await runBatch(b)).rows.find((x) => x.name === NAME);
    assert.equal(seen, expect);
    assert.equal(m.reason, 'motion_voice_allowance_exceeded'); assert.equal(m.status, 'setup_required');
    assert.ok(!/motion_/.test(m.message));
  }
});

test('motionVoiceBudget: defaults 1500 per video / 6000 per run; settings override; bad values fall back', async () => {
  const { motionVoiceBudget } = await import('../../tools/drift/motion-automation.mjs');
  const read = (vals) => (k) => vals[k] ?? '';
  assert.deepEqual(motionVoiceBudget({ read: read({}) }), { perVideo: 1500, perRun: 6000 });
  assert.deepEqual(motionVoiceBudget({ read: read({ KBS_DRIFT_MOTION_VOICE_CHARS_VIDEO: '800', KBS_DRIFT_MOTION_VOICE_CHARS_RUN: '0' }) }), { perVideo: 800, perRun: 0 });
  assert.deepEqual(motionVoiceBudget({ read: read({ KBS_DRIFT_MOTION_VOICE_CHARS_VIDEO: 'lots', KBS_DRIFT_MOTION_VOICE_CHARS_RUN: '-5' }) }), { perVideo: 1500, perRun: 6000 });
  assert.deepEqual(motionVoiceBudget({ perVideo: 200, read: read({ KBS_DRIFT_MOTION_VOICE_CHARS_VIDEO: '800' }) }), { perVideo: 200, perRun: 6000 });
});
