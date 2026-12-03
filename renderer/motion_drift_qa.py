"""M7 P9: the narration half of a Motion drift certificate (audio + candidate-bound offline ASR). Local only.

    echo '<request json>' | .venv/bin/python -m renderer.motion_drift_qa audio
    echo '<request json>' | .venv/bin/python -m renderer.motion_drift_qa transcript

Prints one JSON line: {"ok": true, ...report} or {"ok": false, "code": <MotionHold code>, "detail": ...} (exit 2).
No TTS, model download, network, Drive, Pylon or service call. Reads files; writes only under request['out'].

AUDIO (certify_motion_audio). A narration repair changes the soundtrack, so it can never be "identical to the
published one". What CAN be exact is proven exactly, nothing uses a similarity floor:
  1. Mix reproduction, control style. `reproduce_audio` rebuilds the frozen renderer's own mix (tools/motion-render.mjs
     section 3: narration takes loudness-normalised and laid at each scene's voiceAt over the ducked music bed; section
     4: the bumper cross-fades), pinned to that renderer's exact source lines (MIX_PINS; any other renderer is
     unmeasured -> hold). It must reproduce the PUBLISHED video's decoded PCM bit for bit from the published timeline
     and inputs before it is trusted, and then the CANDIDATE's decoded PCM bit for bit from the candidate timeline.
     So the candidate soundtrack is exactly the renderer's function of the certified timeline, takes and music.
  2. Stems. The same graph's two inputs to the final mix are rendered separately for both timelines:
       music bed: same file (sha256), laid from 0 exactly as the published one: equal sample for sample up to the
       earlier of the two fade-outs (the fade-out follows the video's new length, by the renderer's own rule);
       voice stem: every unchanged line's segment equal sample for sample at its derived offset (0 before the first
       changed line, the exact retime shift after it), silence included; each changed line's segment holds sound.
  3. Takes. Every unchanged scene keeps the byte-identical published take; each changed take has the same format
     (codec, rate, channels, sample format, bit rate) as the video's other takes and an integrated loudness within
     TAKE_LOUDNESS_TOLERANCE_LU of theirs (different words cannot be equal; the renderer normalises every take to
     -16 LUFS anyway).
TRANSCRIPT (certify_motion_transcript): candidate-bound offline ASR (renderer.drift_update.transcribe, small.en,
HF_HUB_OFFLINE) of the candidate MP4; every spoken line heard in its (shifted) slot with recall >= 0.8, and no word
that only the replaced line had is heard anywhere. Tests and the dry run inject a transcriber; a missing model holds.
"""
from __future__ import annotations

import hashlib
import json
import math
import subprocess
import sys
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path
from typing import NoReturn

RATE = 48000
FRAME_BYTES = 8                      # stereo f32le
VOICE_LUFS, BUMPER_XF = -16, 0.65
TAKE_LOUDNESS_TOLERANCE_LU = 2.0     # changed take vs the video's other takes (explicit profile value, P9.5)
RECALL_MIN = 0.8                     # the classic offline narration certifier's English threshold

# The frozen renderer's audio graph, character for character. Reproduction is only valid for a renderer whose source
# contains every one of these lines; anything else is an unmeasured mix (hold), never "close enough".
MIX_PINS = (
    "const VOICE_LUFS = -16, BUMPER_XF = 0.65;",
    "const voiceEq = spec.voiceFilter ? `${spec.voiceFilter},` : '';",
    "const d = Math.round(s.voiceAt * 1000);",
    "filt.push(`[${idx}:a]aresample=48000,${voiceEq}loudnorm=I=${VOICE_LUFS}:TP=-1.5:LRA=11,aresample=48000,adelay=${d}|${d},aresample=async=1:first_pts=0[a${idx}]`);",
    "if (voice.length) filt.push(`${voice.join('')}amix=inputs=${voice.length}:duration=longest:normalize=0,apad=whole_dur=${total.toFixed(3)}[vox]`);",
    "inputs.push('-stream_loop', '-1', '-i', abs(spec.music));",
    "filt.push(`[${idx}:a]aresample=48000,atrim=0:${total.toFixed(3)},afade=t=in:d=2,afade=t=out:st=${Math.max(total - 3, 0).toFixed(3)}:d=3,volume=-5dB[mus]`);",
    "filt.push('[vox]asplit=2[voxm][voxsc]', '[mus][voxsc]sidechaincompress=threshold=0.05:ratio=2:attack=40:release=600:makeup=1[musd]');",
    "filt.push(`${mix.join('')}amix=inputs=${mix.length}:duration=longest:normalize=0,atrim=0:${total.toFixed(3)},alimiter=limit=0.95[aout]`);",
    "await run('ffmpeg', ['-y', '-v', 'error', ...inputs, '-filter_complex', filt.join(';'), '-map', '0:v', '-map', '[aout]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-t', total.toFixed(3), body]);",
    "const clips = [...bumpers.pre.map(abs), body, ...bumpers.post.map(abs)];",
    "f.push(hasAudio[i] ? `[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=0:${durs[i].toFixed(3)}[a${i}]` : `anullsrc=r=48000:cl=stereo,atrim=0:${durs[i].toFixed(3)}[a${i}]`);",
    "`${a}[a${i}]acrossfade=d=${BUMPER_XF}:c1=tri:c2=tri[xa${i}]`",
    "'-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', final]);",
    "const frames = Math.ceil(timeline.total * fps);",
)


class MotionHoldError(ValueError):
    def __init__(self, code, detail=''):
        super().__init__(f'{code}: {detail}' if detail else code)
        self.code, self.detail = code, detail


def hold(code, detail='') -> NoReturn:
    raise MotionHoldError(code, detail)


def sha256_file(p):
    h = hashlib.sha256()
    with open(p, 'rb') as f:
        for block in iter(lambda: f.read(1 << 20), b''):
            h.update(block)
    return h.hexdigest()


def js_fixed3(x):
    """JavaScript Number.prototype.toFixed(3): the exact binary value rounded half up."""
    return str(Decimal(float(x)).quantize(Decimal('0.001'), rounding=ROUND_HALF_UP))


def js_round(x):
    """JavaScript Math.round."""
    return math.floor(float(x) + 0.5)


def check_mix_profile(renderer_source):
    missing = [p for p in MIX_PINS if p not in renderer_source]
    if missing:
        hold('motion_narration_audio_unproved', f'the frozen renderer\'s mix is not the measured one ({len(missing)} pinned line(s) differ)')
    return hashlib.sha256('\n'.join(MIX_PINS).encode()).hexdigest()


def _run(argv, runner=subprocess.run):
    res = runner([str(a) for a in argv], capture_output=True, check=False)
    if res.returncode != 0:
        err = res.stderr.decode('utf8', 'replace') if isinstance(res.stderr, bytes) else str(res.stderr)
        hold('motion_narration_audio_unproved', f'{argv[0]} exited {res.returncode}: {err.strip()[-300:]}')
    return res.stdout


def ffprobe_duration(path, runner=subprocess.run):
    out = _run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path], runner)
    return float(out.decode().strip())


def has_audio(path, runner=subprocess.run):
    out = _run(['ffprobe', '-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', path], runner)
    return 'audio' in out.decode()


def _abs(root, p):
    p = Path(p)
    return p if p.is_absolute() else Path(root) / p


def body_graph(timeline, spec, root, *, stems=False):
    """(inputs, filters, maps) of the renderer's section 3, input 0 being the silent picture (or nothing for stems)."""
    total = float(timeline['total'])
    voice_eq = f"{spec['voiceFilter']}," if spec.get('voiceFilter') else ''
    inputs, filt, voice = [], [], []
    idx = 1
    for s in timeline['scenes']:
        if not s.get('audio'):
            continue
        d = js_round(s['voiceAt'] * 1000)
        inputs += ['-i', _abs(root, s['audio'])]
        filt.append(f'[{idx}:a]aresample=48000,{voice_eq}loudnorm=I={VOICE_LUFS}:TP=-1.5:LRA=11,aresample=48000,adelay={d}|{d},aresample=async=1:first_pts=0[a{idx}]')
        voice.append(f'[a{idx}]')
        idx += 1
    mix = []
    if voice:
        filt.append(f"{''.join(voice)}amix=inputs={len(voice)}:duration=longest:normalize=0,apad=whole_dur={js_fixed3(total)}[vox]")
    if spec.get('music'):
        inputs += ['-stream_loop', '-1', '-i', _abs(root, spec['music'])]
        filt.append(f'[{idx}:a]aresample=48000,atrim=0:{js_fixed3(total)},afade=t=in:d=2,afade=t=out:st={js_fixed3(max(total - 3, 0))}:d=3,volume=-5dB[mus]')
        if voice and not stems:
            filt += ['[vox]asplit=2[voxm][voxsc]', '[mus][voxsc]sidechaincompress=threshold=0.05:ratio=2:attack=40:release=600:makeup=1[musd]']
            mix += ['[voxm]', '[musd]']
        elif not stems:
            mix.append('[mus]')
    elif voice and not stems:
        mix.append('[vox]')
    if not stems and mix:
        filt.append(f"{''.join(mix)}amix=inputs={len(mix)}:duration=longest:normalize=0,atrim=0:{js_fixed3(total)},alimiter=limit=0.95[aout]")
    return inputs, filt, bool(voice), bool(spec.get('music'))


def silent_picture(frames, fps, dest, runner=subprocess.run):
    """A stand-in for the renderer's silent body picture with the same frame count and rate: section 3 copies the
    picture and section 4 only reads the body's container duration from it, which the decoded comparison then proves."""
    _run(['ffmpeg', '-y', '-v', 'error', '-f', 'lavfi', '-i', f'color=c=black:s=64x64:r={fps}', '-frames:v', frames,
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '15', '-r', fps, dest], runner)
    return dest


def reproduce_audio(timeline, spec, root, work, *, bumpers=True, runner=subprocess.run):
    """The renderer's soundtrack for `timeline`, as an audio-only file (sections 3 + 4)."""
    work = Path(work)
    work.mkdir(parents=True, exist_ok=False)
    fps = int(timeline.get('fps') or spec.get('fps') or 30)
    total = float(timeline['total'])
    frames = math.ceil(total * fps)
    silent = silent_picture(frames, fps, work / 'video.mp4', runner)
    inputs, filt, _v, _m = body_graph(timeline, spec, root)
    body = work / 'body.mp4'
    if filt:
        _run(['ffmpeg', '-y', '-v', 'error', '-i', silent, *inputs, '-filter_complex', ';'.join(filt), '-map', '0:v', '-map', '[aout]', '-c:v', 'copy',
              '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-t', js_fixed3(total), body], runner)
    else:
        _run(['ffmpeg', '-y', '-v', 'error', '-i', silent, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-map', '0:v', '-map', '1:a', '-c:v', 'copy',
              '-c:a', 'aac', '-shortest', body], runner)
    pre = [_abs(root, p) for p in (spec.get('bumpers') or {}).get('pre') or []] if bumpers else []
    post = [_abs(root, p) for p in (spec.get('bumpers') or {}).get('post') or []] if bumpers else []
    clips = [*pre, body, *post]
    final = work / 'soundtrack.m4a'
    if len(clips) == 1:
        _run(['ffmpeg', '-y', '-v', 'error', '-i', body, '-map', '0:a', '-c', 'copy', final], runner)
        return final
    durs = [ffprobe_duration(c, runner) for c in clips]
    audio = [has_audio(c, runner) for c in clips]
    inp, f = [], []
    for i, c in enumerate(clips):
        inp += ['-i', c]
        f.append(f'[{i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=0:{js_fixed3(durs[i])}[a{i}]' if audio[i]
                 else f'anullsrc=r=48000:cl=stereo,atrim=0:{js_fixed3(durs[i])}[a{i}]')
    a = '[a0]'
    for i in range(1, len(clips)):
        f.append(f'{a}[a{i}]acrossfade=d={BUMPER_XF}:c1=tri:c2=tri[xa{i}]')
        a = f'[xa{i}]'
    _run(['ffmpeg', '-y', '-v', 'error', *inp, '-filter_complex', ';'.join(f), '-map', a, '-c:a', 'aac', '-b:a', '192k', '-ar', '48000',
          '-movflags', '+faststart', final], runner)
    return final


def stems(timeline, spec, root, work, runner=subprocess.run):
    """The voice bus ([vox], mono for mono takes) and the music bed ([mus]) of the renderer's graph, as raw 48 kHz
    f32le files, both written as stereo (-ac 2) so every comparison uses one sample layout. Only equality is read."""
    work = Path(work)
    work.mkdir(parents=True, exist_ok=False)
    inputs, filt, has_voice, has_music = body_graph(timeline, spec, root, stems=True)
    argv = ['ffmpeg', '-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', *inputs, '-filter_complex', ';'.join(filt)]
    out = {}
    if has_voice:
        argv += ['-map', '[vox]', '-ac', '2', '-ar', '48000', '-c:a', 'pcm_f32le', '-f', 'f32le', work / 'vox.f32']
        out['vox'] = work / 'vox.f32'
    if has_music:
        argv += ['-map', '[mus]', '-ac', '2', '-ar', '48000', '-c:a', 'pcm_f32le', '-f', 'f32le', work / 'mus.f32']
        out['mus'] = work / 'mus.f32'
    if out:
        _run(argv, runner)
    return {k: v.read_bytes() for k, v in out.items()}


def decode_pcm(path, runner=subprocess.run):
    """Decoded PCM of the (single) audio stream: native 48 kHz stereo f32le, unresampled."""
    return _run(['ffmpeg', '-v', 'error', '-i', path, '-map', '0:a:0', '-vn', '-c:a', 'pcm_f32le', '-f', 'f32le', '-'], runner)


def take_format(path, runner=subprocess.run):
    j = json.loads(_run(['ffprobe', '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name,sample_rate,channels,sample_fmt,bit_rate',
                         '-of', 'json', path], runner))
    s = j['streams'][0]
    return {k: s.get(k) for k in ('codec_name', 'sample_rate', 'channels', 'sample_fmt', 'bit_rate')}


def take_loudness(path, runner=subprocess.run):
    res = runner(['ffmpeg', '-v', 'info', '-nostats', '-i', str(path), '-af', 'ebur128=framelog=quiet', '-f', 'null', '-'], capture_output=True, check=False)
    text = res.stderr.decode('utf8', 'replace') if isinstance(res.stderr, bytes) else str(res.stderr)
    val = None
    for line in text.splitlines():
        line = line.strip()
        if line.startswith('I:') and 'LUFS' in line:
            val = float(line.split()[1])
    if res.returncode != 0 or val is None:
        hold('motion_take_format_mismatch', f'the loudness of {Path(path).name} could not be measured')
    return val


def _silent(buf):
    return not buf.strip(b'\x00')


def _spoken(timeline):
    return [s for s in timeline['scenes'] if s.get('audio')]


def certify_motion_audio(req, *, runner=subprocess.run, pcm=None):
    """req: {out, mixProfileSource, base:{timeline, spec, root, mp4}, next:{timeline, spec, root, mp4}, changed:[sceneId],
    shift:{sceneId: seconds} (derived by the caller from both frozen timelines), takes:{published:{sceneId:sha256}}}.
    Returns the report; any unproven part raises MotionHoldError."""
    pcm = pcm or (lambda p: decode_pcm(p, runner))
    out = Path(req['out'])
    out.mkdir(parents=True, exist_ok=False)
    base, nxt, changed = req['base'], req['next'], set(req['changed'])
    # M7 extension C: a STRUCTURE repair (slides added / cut / moved / drawn) has its own scene sets: `removed` scenes
    # exist only in the published timeline, added scenes only in the candidate (each spoken added scene is `changed`,
    # i.e. carries a new take); every other spoken scene keeps its byte-identical take and its exact voice segment.
    structure = req.get('structure') is True
    removed = set(req.get('removed') or [])
    if not changed and not structure:
        hold('motion_noop', 'no changed narration')
    profile = check_mix_profile(req['mixProfileSource'])
    report = {'schema': 1, 'kind': 'motion-structure-audio' if structure else 'motion-narration-audio', 'mixProfileSha256': profile, 'changed': sorted(changed)}
    if structure:
        report['removed'] = sorted(removed)
    # ---- 3. takes (cheap, first) ----
    bs, ns = {s['id']: s for s in base['timeline']['scenes']}, {s['id']: s for s in nxt['timeline']['scenes']}
    if structure:
        added = set(ns) - set(bs)
        if set(bs) - set(ns) != removed:
            hold('motion_structure_unproved', 'the scenes missing from the candidate are not exactly the cut slides')
        if any(ns[a].get('audio') and a not in changed for a in added):
            hold('motion_structure_unproved', 'an added slide speaks a take that is not one of the new takes')
    elif list(bs) != list(ns):
        hold('motion_retime_scope_unproved', 'the candidate does not have the published scenes in the published order')
    takes = []
    for sid, b in bs.items():
        if sid in removed:
            continue
        n = ns[sid]
        if sid in changed:
            if not b.get('audio') or not n.get('audio'):
                hold('motion_narration_mapping_invalid', f'slide {sid}: a narration repair must replace a spoken line with a spoken line')
            continue
        if (b.get('audio') or None) != (n.get('audio') or None):
            hold('motion_narration_audio_unproved', f'slide {sid}: an unchanged scene points at another take')
        if n.get('audio'):
            got = sha256_file(_abs(nxt['root'], n['audio']))
            want = req['takes']['published'].get(sid)
            if got != want or sha256_file(_abs(base['root'], b['audio'])) != want:
                hold('motion_narration_audio_unproved', f'slide {sid}: the take is not byte-identical to the published take')
            takes.append({'scene': sid, 'sha256': got, 'identical': True})
    report['unchangedTakes'] = takes
    neighbours = [_abs(base['root'], s['audio']) for s in _spoken(base['timeline']) if s['id'] not in changed and s['id'] not in removed] \
        or ([_abs(base['root'], s['audio']) for s in _spoken(base['timeline'])] if structure else [])
    if not neighbours:
        hold('motion_take_format_mismatch', 'no unchanged take to compare the new take with')
    fmts = {json.dumps(take_format(p, runner), sort_keys=True) for p in neighbours}
    loud = [take_loudness(p, runner) for p in neighbours]
    report['neighbourTakes'] = {'formats': [json.loads(x) for x in sorted(fmts)], 'loudness': [round(x, 2) for x in loud]}
    report['changedTakes'] = []
    for sid in sorted(changed):
        if not ns.get(sid, {}).get('audio'):
            hold('motion_narration_mapping_invalid', f'slide {sid}: a changed line has no take in the candidate')
        p = _abs(nxt['root'], ns[sid]['audio'])
        fmt = take_format(p, runner)
        if len(fmts) != 1 or json.dumps(fmt, sort_keys=True) not in fmts:
            hold('motion_take_format_mismatch', f'slide {sid}: the new take is {fmt}, the video\'s other takes are {sorted(fmts)}')
        lu = take_loudness(p, runner)
        if not (min(loud) - TAKE_LOUDNESS_TOLERANCE_LU <= lu <= max(loud) + TAKE_LOUDNESS_TOLERANCE_LU):
            hold('motion_take_format_mismatch', f'slide {sid}: the new take is {lu:.1f} LUFS, the others {min(loud):.1f}..{max(loud):.1f}')
        report['changedTakes'].append({'scene': sid, 'sha256': sha256_file(p), 'format': fmt, 'loudness': round(lu, 2)})
    # ---- 1. control-style reproduction: published, then candidate ----
    rep = {}
    for key, side in (('published', base), ('candidate', nxt)):
        track = reproduce_audio(side['timeline'], side['spec'], side['root'], out / f'reproduce-{key}', runner=runner)
        got, want = pcm(track), pcm(side['mp4'])
        rep[key] = {'samples': len(want) // FRAME_BYTES, 'reproducedSha256': hashlib.sha256(got).hexdigest(), 'decodedSha256': hashlib.sha256(want).hexdigest(),
                    'equal': got == want}
        if got != want:
            what = 'the published video' if key == 'published' else 'the candidate video'
            hold('motion_narration_audio_unproved', f"re-making the soundtrack from its inputs did not reproduce {what}'s sound exactly "
                 f'({len(got) // FRAME_BYTES} vs {len(want) // FRAME_BYTES} samples)')
    report['reproduction'] = rep
    # ---- 2. stems ----
    st_b = stems(base['timeline'], base['spec'], base['root'], out / 'stems-published', runner)
    st_n = stems(nxt['timeline'], nxt['spec'], nxt['root'], out / 'stems-candidate', runner)
    if (base['spec'].get('music') or None) != (nxt['spec'].get('music') or None):
        hold('motion_narration_audio_unproved', 'the candidate names another music bed')
    if base['spec'].get('music'):
        if sha256_file(_abs(base['root'], base['spec']['music'])) != sha256_file(_abs(nxt['root'], nxt['spec']['music'])):
            hold('motion_narration_audio_unproved', 'the music file differs from the published one')
        fade = min(max(float(base['timeline']['total']) - 3, 0), max(float(nxt['timeline']['total']) - 3, 0))
        k = math.floor(fade * RATE) * FRAME_BYTES
        if k <= 0 or st_b['mus'][:k] != st_n['mus'][:k]:
            hold('motion_narration_audio_unproved', 'the music bed is not laid exactly as in the published video')
        report['music'] = {'sha256': sha256_file(_abs(nxt['root'], nxt['spec']['music'])), 'equalSamples': k // FRAME_BYTES, 'fadeOutFollowsLength': True}
    if structure:
        report['voice'] = voice_stem_check_structure(st_b.get('vox', b''), st_n.get('vox', b''), base['timeline'], nxt['timeline'], changed, removed)
    else:
        report['voice'] = voice_stem_check(st_b.get('vox', b''), st_n.get('vox', b''), base['timeline'], nxt['timeline'], changed, req['shift'])
    (out / 'audio-report.json').write_text(json.dumps(report, indent=1) + '\n')
    return report


def voice_stem_check(vb, vn, tb, tn, changed, shift):
    """Every unchanged line's segment of the voice bus equal at its derived offset; changed segments carry sound."""
    def offset(t, sid):
        s = next(x for x in t['scenes'] if x['id'] == sid)
        return js_round(s['voiceAt'] * 1000) * RATE // 1000
    sb, sn = _spoken(tb), _spoken(tn)
    if [s['id'] for s in sb] != [s['id'] for s in sn]:
        hold('motion_narration_mapping_invalid', 'spoken scenes differ (a line was added or removed)')
    nb, nn = len(vb) // FRAME_BYTES, len(vn) // FRAME_BYTES
    rows = []
    ids = [s['id'] for s in sb]
    bounds_b = [offset(tb, i) for i in ids] + [nb]
    bounds_n = [offset(tn, i) for i in ids] + [nn]
    # Before the first line: silence in both, same length.
    if bounds_b[0] != bounds_n[0] or vb[:bounds_b[0] * FRAME_BYTES] != vn[:bounds_n[0] * FRAME_BYTES]:
        hold('motion_narration_audio_unproved', 'the voice track before the first line differs')
    for k, sid in enumerate(ids):
        a_b, e_b, a_n, e_n = bounds_b[k], bounds_b[k + 1], bounds_n[k], bounds_n[k + 1]
        seg_b, seg_n = vb[a_b * FRAME_BYTES:e_b * FRAME_BYTES], vn[a_n * FRAME_BYTES:e_n * FRAME_BYTES]
        if sid in changed:
            if _silent(seg_n):
                hold('motion_narration_audio_unproved', f'slide {sid}: the new line is silent in the voice track')
            rows.append({'scene': sid, 'changed': True, 'start': a_n, 'samples': e_n - a_n})
            continue
        want = js_round(float(shift.get(sid, 0)) * 1000) * RATE // 1000
        if a_n - a_b != want:
            hold('motion_retime_scope_unproved', f'slide {sid}: its line starts {(a_n - a_b) / RATE:.3f}s from the published position, expected {want / RATE:.3f}s')
        # A segment ends where the next line starts; a changed neighbour ends it where its own (new) line begins.
        n = min(e_b - a_b, e_n - a_n)
        nxt_changed = k + 1 < len(ids) and ids[k + 1] in changed
        if not nxt_changed and (e_b - a_b) != (e_n - a_n):
            hold('motion_retime_scope_unproved', f'slide {sid}: the gap after its line changed ({e_b - a_b} vs {e_n - a_n} samples)')
        if seg_b[:n * FRAME_BYTES] != seg_n[:n * FRAME_BYTES]:
            hold('motion_narration_audio_unproved', f'slide {sid}: its narration in the voice track is not identical to the published one at the shifted position')
        if _silent(seg_b[:n * FRAME_BYTES]):
            hold('motion_narration_audio_unproved', f'slide {sid}: its line is missing from the voice track')
        rows.append({'scene': sid, 'changed': False, 'publishedStart': a_b, 'candidateStart': a_n, 'equalSamples': n})
    return {'samplesPublished': nb, 'samplesCandidate': nn, 'segments': rows}


def voice_stem_check_structure(vb, vn, tb, tn, changed, removed):
    """Structure repair: every spoken scene present on both sides with its unchanged take has its voice-bus segment equal
    sample for sample, each at its OWN position on its side (positions come from the frozen player timelines the
    picture certificate derived). A segment runs from the line's start to the next line on that side (the shorter of
    the two); a neighbour that changed, was added, cut or moved can only shorten it, never excuse a difference. Removed
    lines are absent from the candidate stem; new lines carry sound."""
    def offset(s):
        return js_round(s['voiceAt'] * 1000) * RATE // 1000
    sb, sn = _spoken(tb), _spoken(tn)
    nb, nn = len(vb) // FRAME_BYTES, len(vn) // FRAME_BYTES
    def bounds(spoken, total):
        out = {}
        for k, s in enumerate(spoken):
            out[s['id']] = (offset(s), offset(spoken[k + 1]) if k + 1 < len(spoken) else total)
        return out
    bb, bn = bounds(sb, nb), bounds(sn, nn)
    for label, buf, spoken in (('published', vb, sb), ('candidate', vn, sn)):
        first = offset(spoken[0]) if spoken else len(buf) // FRAME_BYTES
        if not _silent(buf[:first * FRAME_BYTES]):
            hold('motion_narration_audio_unproved', f'the {label} voice track is not silent before its first line')
    rows = []
    for sid, (a_n, e_n) in bn.items():
        seg_n = vn[a_n * FRAME_BYTES:e_n * FRAME_BYTES]
        if sid in changed:
            if _silent(seg_n):
                hold('motion_narration_audio_unproved', f'slide {sid}: the new line is silent in the voice track')
            rows.append({'scene': sid, 'changed': True, 'start': a_n, 'samples': e_n - a_n})
            continue
        if sid not in bb:
            hold('motion_structure_unproved', f'slide {sid}: a spoken line of the candidate is neither published nor new')
        a_b, e_b = bb[sid]
        n = min(e_b - a_b, e_n - a_n)
        seg_b = vb[a_b * FRAME_BYTES:(a_b + n) * FRAME_BYTES]
        if n <= 0 or seg_b != vn[a_n * FRAME_BYTES:(a_n + n) * FRAME_BYTES]:
            hold('motion_narration_audio_unproved', f'slide {sid}: its narration in the voice track is not identical to the published one at its new position')
        if _silent(seg_b):
            hold('motion_narration_audio_unproved', f'slide {sid}: its line is missing from the voice track')
        rows.append({'scene': sid, 'changed': False, 'publishedStart': a_b, 'candidateStart': a_n, 'equalSamples': n})
    for sid in removed:
        if sid in bn:
            hold('motion_structure_unproved', f'slide {sid} was cut but its line is still in the candidate')
    return {'samplesPublished': nb, 'samplesCandidate': nn, 'segments': rows, 'removed': sorted(removed)}


# ------------------------------------------------------------------------------------------------ transcript
def certify_motion_transcript(req, *, transcriber=None):
    """req: {out, candidate, candidateSha256, certificateSha256?, lines:[{id, text, start, end}], changed:[{sceneId, old, new}]}
    with line windows in FINAL-video seconds (voiceAt + content offset). Candidate-bound: hashed before and after."""
    from .drift_update import transcript_check, _tokens
    if transcriber is None:
        from .drift_update import transcribe as transcriber
    out = Path(req['out'])
    out.mkdir(parents=True, exist_ok=False)
    cand = Path(req['candidate'])
    before = sha256_file(cand)
    if before != req['candidateSha256']:
        hold('motion_certificate_evidence_missing', 'the candidate is not the certified candidate')
    if not req.get('changed') and req.get('structure') is not True:
        hold('motion_noop', 'no changed narration')
    try:
        segments = transcriber(cand, out / 'segments')
    except MotionHoldError:
        raise
    except Exception as e:   # missing cached model / python / ASR failure: a hold, never a download or a service
        hold('motion_asr_unavailable', f'offline speech recognition could not run: {str(e)[:200]}')
    if not isinstance(segments, list) or any(not isinstance(s, dict) or not isinstance(s.get('text'), str) or not isinstance(s.get('words'), list) for s in segments):
        hold('motion_asr_unavailable', 'the speech recognizer returned no usable segments')
    for s in segments:
        for w in s['words']:
            if (not isinstance(w, dict) or not isinstance(w.get('w'), str) or any(type(w.get(k)) not in (int, float) or not math.isfinite(w[k]) for k in ('s', 'e'))
                    or w['s'] < 0 or w['e'] < w['s']):
                hold('motion_asr_unavailable', 'the speech recognizer returned invalid word timings')
    lines = [(l['id'], l['text'], float(l['start']) - 0.3, float(l['end']) + 0.6) for l in req['lines']]
    if not lines or any(not _tokens(t) for _, t, _a, _b in lines):
        hold('motion_narration_mapping_invalid', 'a spoken line has no words')
    checked = transcript_check(segments, lines)
    heard = {t for s in segments for w in s['words'] for t in _tokens(w['w'])} | {t for s in segments for t in _tokens(s['text'])}
    current = {t for l in req['lines'] for t in _tokens(l['text'])}
    replaced = {}
    for c in req.get('changed') or []:
        distinguishing = set(_tokens(c['old'])) - current
        replaced[c['sceneId']] = {'old': c['old'], 'new': c['new'], 'distinguishing_words': sorted(distinguishing),
                                  'distinguishing_words_heard': sorted(distinguishing & heard)}
    low = sorted(k for k, v in checked.items() if v['recall'] < RECALL_MIN)
    old_heard = sorted(k for k, v in replaced.items() if v['distinguishing_words_heard'])
    if sha256_file(cand) != before:
        hold('motion_certificate_evidence_missing', 'the candidate changed during transcription')
    report = {'schema': 1, 'kind': 'motion-structure-transcript' if req.get('structure') is True else 'motion-narration-transcript', 'model': 'faster-whisper small.en (int8, cpu, offline)', 'candidate': str(cand),
              'candidate_sha256': before, 'lines': checked, 'replaced': replaced, 'text': ' '.join(s['text'].strip() for s in segments),
              'ok': not low and not old_heard, 'lowRecall': low, 'oldWordsHeard': old_heard, 'threshold': RECALL_MIN}
    body = json.dumps(report, indent=1) + '\n'
    (out / 'transcript-report.json').write_text(body)
    report['sha256'] = hashlib.sha256(body.encode()).hexdigest()
    if old_heard:
        hold('motion_transcript_failed', f"words only the old narration had were heard in slide {', '.join(old_heard)}: "
             + '; '.join(', '.join(replaced[k]['distinguishing_words_heard']) for k in old_heard))
    if low:
        hold('motion_transcript_failed', f"the narration of slide {', '.join(low)} was not heard clearly enough (recall below {RECALL_MIN})")
    return report


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    mode = argv[0] if argv else ''
    try:
        req = json.load(sys.stdin)
        if mode == 'audio':
            out = certify_motion_audio(req)
        elif mode == 'transcript':
            out = certify_motion_transcript(req)
        else:
            print(json.dumps({'ok': False, 'code': 'motion_result_invalid', 'detail': f'unknown mode {mode!r}'}))
            return 2
    except MotionHoldError as e:
        print(json.dumps({'ok': False, 'code': e.code, 'detail': e.detail}))
        return 2
    print(json.dumps({'ok': True, **out}))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
