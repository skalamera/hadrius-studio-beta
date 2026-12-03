// M7 extension C (2): added / removed / reordered slides are repaired automatically and certified scene-aligned.
// Pure functions + the synthetic world (fake renderer/decoder/page/timeline/lossless capture/voice/audio QA/ASR; no
// Chromium, ffmpeg, Python, ElevenLabs, model or network). A passing synthetic run is not a real render acceptance.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { structureFromFlow, movedOffLcs, validateStructurePlan, buildStructureSpec, buildStructureScript, deriveStructureMap, structureTextEdits, newSceneDur, newLineProofOk } from '../../tools/drift/motion-structure.mjs';
import { renderMotionRepair } from '../../tools/drift/motion-render-repairs.mjs';
import { certifyMotionResult } from '../../tools/drift/motion-qa.mjs';
import { MotionHold, validateMotionRelease, validateMotionCertificate, sha256 } from '../../tools/drift/motion-contracts.mjs';
import { motionArticlePatch, articleChangeText } from '../../tools/drift/motion-article.mjs';
import { PLAYER_HANDOFF_PINS, cameraHandoffRule } from '../../tools/drift/motion-narration.mjs';
import { motionStructurePlan } from '../../tools/drift/motion-automation.mjs';
import { resolvePublishedSnapshot, sceneMap } from '../../tools/drift/motion-inputs.mjs';
import { statTree, diffTrees } from '../../tools/drift/motion-probe.mjs';
import { rendererIdentity } from '../../tools/motion-publish.mjs';
import { makeRepairRepo, fakeDeps, fakeTimeline } from './motion-repair-fakes.mjs';
import { NAME } from './motion-fixture.mjs';

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const isHold = (code) => (e) => e instanceof MotionHold && e.code === code;
const H = cameraHandoffRule(PLAYER_HANDOFF_PINS.join('\n'), { scenes: [] });
const proofFor = (text) => ({ review: { narration: { status: 'new', suggestedNarration: text } }, verification: { narration: { text, preservesIntent: true } } });

// ------------------------------------------------------------------------------------------- a player-shaped timeline
/** Exactly the frozen player's reflow (renderer/motion/player.html): scenes overlap by the crossfade. */
function playerTimeline(spec) {
  const XF = spec.crossfade ?? 0.6;
  let t = 0;
  const scenes = spec.scenes.map((s, k) => {
    const start = t, end = t + s.dur, out = k < spec.scenes.length - 1 ? end - XF : end;
    t = out;
    return { id: s.id, type: s.type, start, end, out, voiceAt: s.audio ? start + (k ? XF : 0.15) : null, audio: s.audio || null, audioDur: s.audioDur || 0, transition: k ? 'soft' : 'none', transitionDur: k ? 0.5 : 0 };
  });
  return { total: scenes.at(-1).end, fps: 30, scenes };
}
/** Compliance-calendar-shaped spec: a title and slides with millisecond durations (not on any frame grid). */
function realSpec(durs = [5.011, 6.033, 1.9, 4.176, 6.312, 4.547, 1.9, 4.594, 4.176, 4.454, 5.755, 4.919]) {
  return { name: 'Demo', language: 'en', fps: 30, crossfade: 0.6, captions: 'narration', voice: 'el:v',
    scenes: [{ id: 'title', type: 'title', dur: 3.4 }, ...durs.map((d, i) => { const id = `s${String(i + 1).padStart(2, '0')}`;
      return { id, type: 'step', action: 'click', dur: d, narration: d > 2 ? `Line ${id}.` : '', audioText: d > 2 ? `Line ${id}.` : '', audio: d > 2 ? `out/_motion/Demo/assets/takes/${id}.mp3` : null,
        audioDur: d > 2 ? Math.round((d - 1.9) * 1000) / 1000 : 0, image: `out/_motion/Demo/assets/slides/${id}.png`, target: { x: 1, y: 1, width: 9, height: 9 }, source: 'capture', overlays: [] }; })] };
}
function realSnap(spec = realSpec()) {
  const script = { name: 'Demo', steps: spec.scenes.filter((s) => s.type === 'step').map((s, i) => ({ index: i, action: 'click', url: 'https://app.hadrius.com/x', route: '/x', ts: 10 + i,
    target: { name: `T${s.id}`, role: 'button' }, capture: true, media: { pre: `step_${s.id}.png` }, motionCapture: `assets/captures/step_${s.id}.png`, motionSceneId: s.id, narration: s.narration })) };
  return { name: 'Demo', spec, script, scenes: sceneMap(spec, script), snapshotRoot: '/nonexistent' };
}
const ids = (n) => Array.from({ length: n }, (_, i) => `s${String(i + 1).padStart(2, '0')}`);

// ------------------------------------------------------------------------------------------- flow comparison
test('flow comparison -> ops: a cut slide, a new step (anchored after its predecessor), a moved slide (off the LCS)', () => {
  const published = ids(6);
  assert.deepEqual(structureFromFlow({ published, flow: published.filter((x) => x !== 's03').map((sceneId) => ({ sceneId })) }), { order: ['s01', 's02', 's04', 's05', 's06'], remove: ['s03'], insert: [], moved: [] });
  const r = structureFromFlow({ published, flow: [{ sceneId: 's01' }, { sceneId: 's02' }, { new: true, step: { action: 'click' } }, { sceneId: 's03' }, { sceneId: 's04' }, { sceneId: 's05' }, { sceneId: 's06' }] });
  assert.deepEqual(r.insert, [{ step: { action: 'click' }, after: 's02' }]);
  assert.deepEqual(movedOffLcs(published, ['s01', 's02', 's04', 's03', 's05', 's06']).length, 1);
  assert.throws(() => structureFromFlow({ published, flow: [{ sceneId: 's01' }, { sceneId: 's01' }] }), isHold('motion_structure_unproved'));
});

// ------------------------------------------------------------------------------------------- timing rule
test('cut: the slide after the cut is lengthened by < 0.1 s so every later slide moves by whole 0.1 s steps', () => {
  const snap = realSnap();
  const p = validateStructurePlan({ snap, plan: { remove: ['s09'] } });
  const b = buildStructureSpec({ baseSpec: snap.spec, name: 'Demo', plan: p, rows: {} });
  assert.deepEqual(b.timing.retimed, [{ sceneId: 's10', addedMs: 76 }]);
  assert.deepEqual(b.ops, [{ op: 'remove', sceneId: 's09' }, { op: 'retime', sceneId: 's10', addedMs: 76 }]);
  assert.equal(b.spec.scenes.find((s) => s.id === 's10').dur, 4.53);
  const map = deriveStructureMap({ base: playerTimeline(snap.spec), next: playerTimeline(b.spec), changed: ['s10'], handoff: H });
  assert.deepEqual(map.removed, ['s09']);
  assert.equal(map.shiftFrames.s11, -105); assert.equal(map.shiftFrames.s12, -105); assert.equal(map.shiftFrames.s08, 0);
  assert.ok(map.handed.includes('s11'), 'the slide after the retimed one re-runs its hand-off');
  assert.ok(map.protectedFrames > 0 && map.runs.length >= 2);
});

test('insert: the new slide lasts its take + 1.9 s rounded UP to 0.1 s; nothing else is lengthened; later slides shift whole frames', () => {
  assert.equal(newSceneDur(2.611), 4.6); assert.equal(newSceneDur(0), 1.9); assert.equal(newSceneDur(3.1), 5);
  const snap = realSnap();
  const p = validateStructurePlan({ snap, plan: { insert: [{ after: 's04', step: { action: 'click', url: 'https://app.hadrius.com/x', target: { name: 'New', role: 'button' } }, capture: null, reason: 'unreachable new step', narration: null }] } });
  assert.equal(p.insert[0].sceneId, 's13');
  assert.deepEqual(p.order.slice(3, 6), ['s04', 's13', 's05']);
  const b = buildStructureSpec({ baseSpec: snap.spec, name: 'Demo', plan: p, rows: { s13: { image: 'out/_motion/Demo/assets/slides/s13-x.png', target: null } },
    drawnMeta: { s13: { html: '<p/>', reason: 'r', references: [], label: 'Drawn, not captured', image: 'out/_motion/Demo/assets/drawn/x.png' } } });
  assert.deepEqual(b.timing.retimed, []); assert.deepEqual(b.timing.moved, []);
  const s13 = b.spec.scenes.find((s) => s.id === 's13');
  assert.equal(s13.dur, 1.9); assert.equal(s13.source, 'drawn'); assert.equal(s13.audio, null);
  const map = deriveStructureMap({ base: playerTimeline(snap.spec), next: playerTimeline(b.spec), changed: ['s13'], handoff: H });
  assert.deepEqual(map.added, ['s13']); assert.equal(map.shiftFrames.s05, 39); assert.equal(map.shiftFrames.s04, 0);
});

test('reorder: a slide landing on whole frames is compared at its new place; one landing off the frame grid is a changed (moved) slide', () => {
  const snap = realSnap();
  const order = ids(12); [order[6], order[7]] = [order[7], order[6]];       // s07 <-> s08
  const p = validateStructurePlan({ snap, plan: { order } });
  assert.deepEqual(p.moved, ['s07']);
  const b = buildStructureSpec({ baseSpec: snap.spec, name: 'Demo', plan: p, rows: {} });
  assert.deepEqual(b.timing.moved, [{ sceneId: 's07', shiftMs: 3994 }]);
  const map = deriveStructureMap({ base: playerTimeline(snap.spec), next: playerTimeline(b.spec), changed: [], handoff: H });
  assert.deepEqual(map.moved, ['s07']);
  assert.equal(map.shiftFrames.s08, -39, 's08 moved earlier by 1.3 s and is proven at its new place');
  assert.equal(map.shiftFrames.s09, 0);
  assert.ok(map.handed.includes('s08') && map.handed.includes('s09'));
});

test('structure map holds: a new slide that is not "changed", an unchanged slide whose own timing changed, an unmapped frame', () => {
  const snap = realSnap();
  const p = validateStructurePlan({ snap, plan: { remove: ['s09'] } });
  const b = buildStructureSpec({ baseSpec: snap.spec, name: 'Demo', plan: p, rows: {} });
  // The lengthened slide lands off the frame grid, so the map itself treats it as changed (never compared as unchanged).
  assert.deepEqual(deriveStructureMap({ base: playerTimeline(snap.spec), next: playerTimeline(b.spec), changed: [], handoff: H }).moved, ['s10']);
  const longer = structuredClone(snap.spec); longer.scenes.find((s) => s.id === 's11').dur += 0.3;       // own timing changed, on the grid
  assert.throws(() => deriveStructureMap({ base: playerTimeline(snap.spec), next: playerTimeline(longer), changed: [], handoff: H }), isHold('motion_structure_unproved'), 's11 lengthened but claimed unchanged');
  const extra = structuredClone(snap.spec); extra.scenes.push({ ...extra.scenes.at(-1), id: 's99' });
  assert.throws(() => deriveStructureMap({ base: playerTimeline(snap.spec), next: playerTimeline(extra), changed: [], handoff: H }), isHold('motion_structure_unproved'));
  assert.throws(() => deriveStructureMap({ base: playerTimeline(snap.spec), next: playerTimeline(snap.spec), changed: [], handoff: null }), isHold('motion_structure_unproved'));
});

test('plan validation holds before any render: unknown/duplicate cut, a new line without the review proof, a non-reordering order, too many drawn', () => {
  const snap = realSnap();
  assert.throws(() => validateStructurePlan({ snap, plan: {} }), isHold('motion_noop'));
  assert.throws(() => validateStructurePlan({ snap, plan: { remove: ['s99'] } }), isHold('motion_structure_unproved'));
  assert.throws(() => validateStructurePlan({ snap, plan: { remove: ['s02', 's02'] } }), isHold('motion_structure_unproved'));
  assert.throws(() => validateStructurePlan({ snap, plan: { order: ids(11) } }), isHold('motion_structure_unproved'));
  assert.throws(() => validateStructurePlan({ snap, plan: { insert: [{ after: 's01', step: { action: 'click' }, reason: 'x', narration: { text: 'Hello.', proof: { review: {} } } }] } }), isHold('motion_added_step_unreviewed'));
  assert.ok(newLineProofOk(proofFor('Hello.'), 'Hello.')); assert.ok(!newLineProofOk(proofFor('Hello.'), 'Other.'));
  assert.throws(() => validateStructurePlan({ snap, plan: { insert: Array.from({ length: 7 }, (_, i) => ({ after: 's01', sceneId: `s${50 + i}`, step: { action: 'view' }, reason: 'gone' })) } }), isHold('motion_draw_limit'));
  assert.throws(() => validateStructurePlan({ snap, plan: { remove: ['s02'], dirtyFrames: [[1, 2]] } }), isHold('motion_caller_scope_forbidden'));
});

test('script: cut steps gone, new step in place (inert when drawn), moved steps moved, renumbered in slide order', () => {
  const snap = realSnap(realSpec([4, 4, 4, 4]));
  const p = validateStructurePlan({ snap, plan: { remove: ['s02'], insert: [{ after: 's03', step: { action: 'click', url: 'https://app.hadrius.com/y', route: '/y', target: { name: 'Go', role: 'link' } }, reason: 'not reachable' }], order: ['s01', 's04', 's03', 's05'] } });
  const sc = buildStructureScript({ baseScript: snap.script, plan: p });
  assert.deepEqual(sc.steps.map((s) => s.motionSceneId), ['s01', 's04', 's03', 's05']);
  assert.deepEqual(sc.steps.map((s) => s.index), [0, 1, 2, 3]);
  const n = sc.steps[3];
  assert.equal(n.drawn, true); assert.equal(n.capture, false); assert.equal(n.ts, snap.script.steps[2].ts + 1);
});

// ------------------------------------------------------------------------------------------- article text
const BODY = '<h1>Demo</h1>\n<p>Line s01. Line s02.</p>\n<video src="https://assets.usepylon.com/old.mp4" class="kb-video" controls="true"></video>\n<p>Line s03. Line s04.</p>';
const article = (body = BODY) => ({ id: 'ART1', is_published: true, current_published_content_html: body, current_draft_content_html: body, approval_info: null });
test('article: a cut slide\'s sentence is removed and a new line follows the previous sentence, both only where verbatim; moves are listed', () => {
  const snap = realSnap(realSpec([4, 4, 4, 4]));
  const p = validateStructurePlan({ snap, plan: { remove: ['s02'], insert: [{ after: 's03', step: { action: 'click' }, reason: 'x', narration: { text: 'A new line.', proof: proofFor('A new line.') } }], order: ['s01', 's04', 's03', 's05'] } });
  const cand = buildStructureSpec({ baseSpec: snap.spec, name: 'Demo', plan: p, rows: { s05: { image: 'i', target: null } }, takes: { s05: { audio: 'a', audioDur: 2 } },
    drawnMeta: { s05: { html: '', reason: '', references: [], label: 'Drawn, not captured', image: 'd' } } }).spec;
  const t = structureTextEdits({ baseSpec: snap.spec, candSpec: cand, plan: p });
  assert.deepEqual(t.replacements, [{ sceneId: 's02', old: 'Line s02.', new: '' }, { sceneId: 's05', old: 'Line s03.', new: 'Line s03. A new line.' }]);
  assert.match(t.notes.join(' '), /s0[34] moved in the video; the article's sentences are not reordered/);
  assert.throws(() => motionArticlePatch(article(), 'drive-file-0123456789', { textReplacements: t.replacements }), isHold('motion_invalid_field'), 'removal needs the structure mode');
  const b = motionArticlePatch(article(), 'drive-file-0123456789', { textReplacements: t.replacements, allowRemoval: true });
  assert.equal(b.textChanges.length, 2);
  assert.match(b.templateBody, /<p>Line s01\. <\/p>/); assert.match(b.templateBody, /Line s03\. A new line\. Line s04\./);
  const text = articleChangeText({ pylon: { published: true, textChanges: b.textChanges, mode: 'video_src' }, narration: { textReplacements: t.replacements } });
  assert.match(text, /slide s02 \(cut\): − "Line s02\."/);
});

test('release: structure mode binds ops/drawn/order and the article edits (a cut line may become ""), nothing else', () => {
  const H64 = (c) => c.repeat(64);
  const reps = [{ sceneId: 's02', old: 'Line s02.', new: '' }];
  const rel = { schema: 1, engine: 'motion', name: 'Demo', language: 'en', output: 'video', module: 'M', baselineSha256: H64('a'), inputHash: H64('b'), selectionInputHash: H64('c'), preparationHash: H64('d'),
    sharedFingerprint: H64('e'), localScriptSha256: H64('f'), proposedScriptSha256: H64('1'), spec: { sha256: H64('2'), version: H64('2').slice(0, 16) },
    assets: [{ path: 'out/_motion/Demo/assets/takes/s01.mp3', sha256: H64('3'), bytes: 1, role: 'take' }], profileSha256: H64('4'), candidateSha256: H64('5'),
    drive: { fileId: 'drive-file-0123456789', baseRevisionId: 'r1', baseMd5: '0'.repeat(32) }, pylon: null,
    narration: { mode: 'structure', changes: [{ sceneId: 's02', oldSha256: sha256(Buffer.from('Line s02.')), newSha256: sha256(Buffer.from('')), proofSha256: H64('6') }],
      structure: { ops: [{ op: 'remove', sceneId: 's02' }], drawn: [], order: ['s01', 's03'] }, textReplacements: reps } };
  assert.equal(validateMotionRelease(structuredClone(rel)).narration.mode, 'structure');
  const bad = structuredClone(rel); bad.narration.textReplacements[0].new = 'tampered';
  assert.throws(() => validateMotionRelease(bad), isHold('motion_job_binding_mismatch'));
  const noOps = structuredClone(rel); noOps.narration.structure.ops = [];
  assert.throws(() => validateMotionRelease(noOps), isHold('motion_missing_field'));
  const sameIntent = structuredClone(rel); sameIntent.narration.mode = 'same-intent'; delete sameIntent.narration.structure;
  assert.throws(() => validateMotionRelease(sameIntent), isHold('motion_invalid_field'), 'a narration repair never removes text');
});

// ------------------------------------------------------------------------------------------- end to end (synthetic)
function structureRepo() {
  const fx = makeRepairRepo();
  const player = `// fake player\n${PLAYER_HANDOFF_PINS.join('\n')}\n`;
  for (const root of [fx.repo, fx.snap]) fs.writeFileSync(path.join(root, 'renderer', 'motion', 'player.html'), player);
  const file = path.join(fx.projectDir, 'baseline.json'), b = JSON.parse(fs.readFileSync(file, 'utf8'));
  b.renderer.sha256 = rendererIdentity(fx.snap); fs.writeFileSync(file, JSON.stringify(b, null, 1));
  return { ...fx, baseline: b };
}
function structureDeps({ captureTamper = null, takeSeconds = 2.5 } = {}) {
  const base = fakeDeps();
  const calls = { ...base.calls, voice: [], audioQa: [], transcript: [], capture: 0 };
  return { ...base, calls,
    duration: async (file) => (file.includes(`${path.sep}takes${path.sep}`) ? takeSeconds : 1.65),
    voice: async ({ request }) => {
      calls.voice.push(request);
      const takes = request.lines.map((l) => { const p = path.join(request.dir, 'takes', `${l.id}-el-${sha(l.text).slice(0, 32)}.mp3`); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, `mp3:${l.text}`);
        return { id: l.id, path: p, sha256: sha(fs.readFileSync(p)), cached: false, characters: l.text.length, operationId: `op-${l.id}` }; });
      return { ok: true, voice: request.voice, model: 'eleven_multilingual_v2', takes, spent: takes.reduce((n, t) => n + t.characters, 0) };
    },
    timeline: async ({ spec }) => fakeTimeline(spec),
    capture: async ({ spec, root, tasks }) => {
      calls.capture++;
      const tl = fakeTimeline(spec), out = new Map();
      for (const [a, b] of tasks) for (let f = a; f < b; f++) {
        const k = tl.scenes.findLastIndex((s) => s.start <= f / 30 + 1e-9), s = spec.scenes[k];
        const img = s.type === 'step' ? sha(fs.readFileSync(path.join(root, s.image))) : 'title';
        out.set(f, sha(`${s.id}|${img}|${s.narration || ''}|${f - Math.round(tl.scenes[k].start * 30)}${captureTamper && captureTamper(root, s.id) ? '|tampered' : ''}`));
      }
      return out;
    },
    audioQa: async ({ request }) => { calls.audioQa.push(request); fs.mkdirSync(request.out, { recursive: true });
      return { mixProfileSha256: sha('mix'), reproduction: { published: { equal: true }, candidate: { equal: true } }, music: { equalSamples: 1 }, voice: { segments: [] }, unchangedTakes: [], changedTakes: request.changed.map((s) => ({ scene: s })), neighbourTakes: {} }; },
    transcript: async ({ request }) => { calls.transcript.push(request); fs.mkdirSync(request.out, { recursive: true }); const body = JSON.stringify({ ok: true }) + '\n';
      fs.writeFileSync(path.join(request.out, 'transcript-report.json'), body); return { ok: true, sha256: sha(body), lines: Object.fromEntries(request.lines.map((l) => [l.id, { recall: 1 }])), replaced: {}, threshold: 0.8 }; },
  };
}
const outOf = (fx, tag) => path.join(path.dirname(fx.repo), `${path.basename(fx.repo)}-${tag}`);

test('cut + certify (synthetic): s01 removed, s02 moves by whole frames and is proven at its new place; the cut line is checked as not heard', async () => {
  const fx = structureRepo(), deps = structureDeps(), out = outOf(fx, 'cut');
  const before = statTree(fx.repo);
  const r = await renderMotionRepair({ repo: fx.repo, name: NAME, changes: [], out, structure: { remove: ['s01'] } }, deps);
  assert.equal(r.status, 'rendered', r.holdDetail);
  assert.deepEqual(r.ops, [{ op: 'remove', sceneId: 's01' }]);
  assert.equal(deps.calls.voice.length, 0, 'nothing voiced');
  const cert = await certifyMotionResult({ repo: fx.repo, name: NAME, out }, deps);
  validateMotionCertificate(cert, { mode: 'structure' });
  assert.deepEqual(cert.video.structure.removed, ['s01']);
  assert.equal(cert.scope.policy.shiftFrames.s02, -90);
  assert.ok(cert.video.losslessSceneAligned.compared > 0);
  assert.deepEqual(deps.calls.audioQa[0].removed, ['s01']); assert.equal(deps.calls.audioQa[0].structure, true);
  assert.deepEqual(deps.calls.transcript[0].changed, [{ sceneId: 's01', old: 'Line s01.', new: '' }]);
  assert.deepEqual(diffTrees(before, statTree(fx.repo)).filter((p) => !p.startsWith('.')), [], 'the published project was only read');
});

test('insert + certify (synthetic): a new captured slide with a reviewed line voiced in the published voice; later slides shift', async () => {
  const fx = structureRepo(), deps = structureDeps(), out = outOf(fx, 'insert');
  const capDir = outOf(fx, 'today'); fs.mkdirSync(capDir); const cap = path.join(capDir, 'new-step.png'); fs.writeFileSync(cap, 'today-new-step');
  const text = 'Next, we open the new review panel.';
  const plan = { insert: [{ after: 's01', step: { action: 'click', url: 'https://app.hadrius.com/rules', target: { name: 'Review', role: 'button' } },
    capture: { path: cap, sha256: sha(Buffer.from('today-new-step')), bbox: { x: 5, y: 5, w: 40, h: 20 }, viewport: { w: 1600, h: 900 } }, narration: { text, proof: proofFor(text) } }] };
  const r = await renderMotionRepair({ repo: fx.repo, name: NAME, changes: [], out, structure: plan, voiceCharacters: 100 }, deps);
  assert.equal(r.status, 'rendered', r.holdDetail);
  assert.equal(deps.calls.voice.length, 1);
  assert.equal(deps.calls.voice[0].voice, 'Elena'); assert.equal(deps.calls.voice[0].maxCharacters, 100);
  assert.deepEqual(deps.calls.voice[0].lines, [{ id: 's04', text }]);
  const spec = JSON.parse(fs.readFileSync(path.join(out, 'roots', 'candidate', 'out', '_motion', NAME, 'spec.json'), 'utf8'));
  assert.deepEqual(spec.scenes.map((s) => s.id), ['title', 's01', 's04', 's02', 's03']);
  assert.equal(spec.scenes[2].dur, newSceneDur(2.5));
  const cert = await certifyMotionResult({ repo: fx.repo, name: NAME, out }, deps);
  assert.deepEqual(cert.video.structure.added, ['s04']);
  assert.equal(cert.scope.policy.shiftFrames.s02, Math.round(newSceneDur(2.5) * 30));
  assert.deepEqual(deps.calls.audioQa[0].changed, ['s04']);
  assert.equal(cert.audio.elevenLabsCharacters, text.length);
});

test('reorder + certify (synthetic); tampered candidate spec and a changed unchanged-slide frame both fail', async () => {
  const fx = structureRepo(), deps = structureDeps(), out = outOf(fx, 'reorder');
  const r = await renderMotionRepair({ repo: fx.repo, name: NAME, changes: [], out, structure: { order: ['s02', 's01', 's03'] } }, deps);
  assert.equal(r.status, 'rendered', r.holdDetail);
  const cert = await certifyMotionResult({ repo: fx.repo, name: NAME, out }, deps);
  assert.ok(cert.video.structure.ops.some((o) => o.op === 'move'));
  // a frame of an unchanged slide drawn differently at its new place
  const out2 = outOf(fx, 'reorder2');
  await renderMotionRepair({ repo: fx.repo, name: NAME, changes: [], out: out2, structure: { order: ['s02', 's01', 's03'] } }, deps);
  await assert.rejects(certifyMotionResult({ repo: fx.repo, name: NAME, out: out2 }, structureDeps({ captureTamper: (root, id) => root.endsWith('candidate') && id === 's03' })), isHold('motion_protected_frame_changed'));
  // a candidate spec that changes more than the approved structure
  const out3 = outOf(fx, 'reorder3');
  await renderMotionRepair({ repo: fx.repo, name: NAME, changes: [], out: out3, structure: { order: ['s02', 's01', 's03'] } }, deps);
  const specFile = path.join(out3, 'roots', 'candidate', 'out', '_motion', NAME, 'spec.json'), spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
  spec.scenes[1].caption = 'sneaky'; fs.writeFileSync(specFile, JSON.stringify(spec, null, 1));
  const rep = JSON.parse(fs.readFileSync(path.join(out3, 'repair.json'), 'utf8')); rep.candidate.specSha256 = sha(fs.readFileSync(specFile)); fs.writeFileSync(path.join(out3, 'repair.json'), JSON.stringify(rep));
  await assert.rejects(certifyMotionResult({ repo: fx.repo, name: NAME, out: out3 }, deps), isHold('motion_candidate_spec_tampered'));
});

test('a structure repair holds before anything is drawn/voiced/rendered when the plan is unproven; a narration rewrite alongside holds', async () => {
  const fx = structureRepo(), deps = structureDeps();
  const r = await renderMotionRepair({ repo: fx.repo, name: NAME, changes: [], out: outOf(fx, 'bad'), structure: { remove: ['s01', 's02', 's03'] } }, deps);
  assert.equal(r.status, 'held'); assert.equal(r.holdCode, 'motion_structure_unproved', 'every slide cut');
  assert.equal(deps.calls.render.length, 0);
  await assert.rejects(renderMotionRepair({ repo: fx.repo, name: NAME, changes: [], out: outOf(fx, 'bad2'), structure: { remove: ['s01'] }, narration: [{ sceneId: 's02' }] }, deps), isHold('motion_structure_unproved'));
});

test('automation: unreachable slides + a prepared flow comparison become one structure plan; a removed feature holds', async () => {
  const fx = structureRepo();
  const snap = await resolvePublishedSnapshot({ repo: fx.repo, name: NAME });
  assert.equal(await motionStructurePlan({ snap, job: { steps: [] }, video: null }), null, 'nothing to do');
  const flow = { flow: [{ sceneId: 's02' }, { sceneId: 's01' }, { sceneId: 's03' }] };
  const p = await motionStructurePlan({ snap, job: { steps: [] }, video: { repair: { structure: flow } } });
  assert.deepEqual(p.plan, { order: ['s02', 's01', 's03'] });
  const job = { steps: [{ index: 1, verdict: 'unverified', reasons: [{ code: 'target_unverified', detail: 'x' }], httpStatus: 404 }] };
  const front = { commit: 'c'.repeat(40), paths: [], recordedPaths: ['apps/hadrius-app/pages/rules.tsx'], labelInSource: () => false };
  const step = snap.script.steps.find((s) => s.index === 1);
  step.url = 'https://app.hadrius.com/rules'; step.route = '/rules';
  await assert.rejects(motionStructurePlan({ snap, job, video: null, frontend: front }), isHold('motion_feature_removed'));
  await assert.rejects(motionStructurePlan({ snap, job, video: null, frontend: async () => front }), isHold('motion_feature_removed'), 'evidence read lazily');
  await assert.rejects(motionStructurePlan({ snap, job, video: null, frontend: async () => null }), isHold('motion_unreachable_unconfirmed'), 'no source evidence: hold, never draw');
  const present = { ...front, paths: ['apps/hadrius-app/pages/rules.tsx'] };
  const job2 = { steps: [{ index: 1, verdict: 'unverified', reasons: [{ code: 'not_captured', detail: 'timeout:step' }] }] };
  assert.deepEqual((await motionStructurePlan({ snap, job: job2, video: null, frontend: present })).plan.draw.map((d) => d.sceneId), [step.motionSceneId], 'unreachable: drawn');
});
