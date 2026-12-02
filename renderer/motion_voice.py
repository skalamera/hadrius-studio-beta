"""Motion: voice edited narration lines again in the voice the video's other lines already use, or refuse.

    echo '{"voice": "el:<id>", "dir": "out/_motion/<name>", "lines": [{"id", "text"}],
           "reference": [{"id", "text", "audio"}]}' | .venv/bin/python -m renderer.motion_voice

Called by tools/motion-render.mjs before any frame is drawn, with the scenes whose narration no longer matches
their take (`lines`) and the scenes that are staying as they are (`reference`). Prints one JSON line:
{"ok": true, "takes": [...]} or {"ok": false, "error": "..."} (exit 2).

Refuses, before spending a character, unless:
  - the spec's voice is an ElevenLabs voice (el:<id>);
  - every line that is staying was made with that voice: its take's file name is the TTS cache name of its own
    text in that voice (renderer.take_provider.cache_name). The spec's voice is checked against the audio that is
    actually in the video, not trusted;
  - the ElevenLabs plan has enough characters left for all the edited lines that are not already in the TTS cache.

Each new take then comes from renderer.take_provider.provide_take (the production TTS path, ElevenLabs only) with
NARRATION_STRICT=1, so a line ElevenLabs cannot say stops the render instead of being said in another voice.
Takes are copied into <dir>/takes/, so a re-voiced line does not depend on the TTS cache's 60-day pruning.
"""
import json
import os
import shutil
import sys
from pathlib import Path

from . import take_provider as tp

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / 'out' / '_cache' / 'tts'


class Refused(RuntimeError):
    spent = 0           # whole-video voicing: confirmed characters already used when it stopped
    uncertain = False   # whole-video voicing: a charge the journal could not confirm


def elevenlabs_credits():
    """Characters left on the ElevenLabs plan (None = the balance could not be read)."""
    sys.path.insert(0, str(ROOT / 'renderer'))
    import tts
    if not tts.ELEVEN_KEY:
        raise Refused('there is no ELEVENLABS_API_KEY in .env on this machine')
    return tts.elevenlabs_credits_left()


def take_name(ref):
    """The TTS cache name a scene's take was made under (a re-voiced take is stored as <scene id>-<cache name>)."""
    name = Path(ref['audio']).name
    return name[len(ref['id']) + 1:] if name.startswith(f"{ref['id']}-") else name


def revoice(req, *, provide=tp.provide_take, credits=elevenlabs_credits, cache=CACHE):
    voice = req.get('voice')
    try:
        vid = tp.voice_id(voice)
    except tp.TakeRejected:
        raise Refused(f"the spec's voice is {voice!r}; only an ElevenLabs voice (el:<id>) can be voiced again") from None
    model = tp.default_model()
    lines = [{'id': l['id'], 'text': str(l.get('text') or '').strip()} for l in req.get('lines') or []]
    empty = [l['id'] for l in lines if not l['text']]
    if empty:
        raise Refused(f"no narration text for {', '.join(empty)}")

    wrong = [r['id'] for r in req.get('reference') or [] if take_name(r) != tp.cache_name(r['text'], vid, model)]
    if wrong:
        raise Refused(f"the spec says this video is narrated by {voice}, but the takes for {', '.join(wrong)} were not made "
                      f"with that voice ({model}); a new take would put a different voice next to them")

    normalize = tp.tts_port()['normalize']
    hits = {}
    for l in lines:
        p = Path(cache) / tp.cache_name(l['text'], vid, model)
        if p.is_file() and p.stat().st_size > 0:
            hits[l['id']] = p
    need = sum(len(normalize(l['text'])) for l in lines if l['id'] not in hits)
    left = None
    if need:
        left = credits()
        # The review's one-line voicing (tools/motion-review.mjs) never spends against a balance it could not read.
        if req.get('requireBalance') and type(left) is not int:
            raise Refused('the ElevenLabs balance could not be checked. Nothing was voiced.')
        if left is not None and left < need:
            raise Refused(f'ElevenLabs has {left} characters left and the edited narration needs {need}. Nothing was voiced.')

    cap = req.get('maxCharacters')
    if cap is not None and need > int(cap):
        raise Refused(f'the edited narration needs {need} ElevenLabs characters, but only {int(cap)} were confirmed. Nothing was voiced.')
    if req.get('dry'):
        return {'voice': voice, 'model': model, 'dry': True, 'need': need, 'cached': sorted(hits), 'creditsLeft': left}

    out_dir = Path(req['dir'])
    takes = []
    strict_before = os.environ.get('NARRATION_STRICT')
    os.environ['NARRATION_STRICT'] = '1'   # only this voice may speak: tts.py fails instead of trying the next provider
    try:
        for l in lines:
            hit = hits.get(l['id'])
            if hit:
                dest = out_dir / 'takes' / f"{l['id']}-{hit.name}"
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(hit, dest)
                takes.append({'id': l['id'], 'path': str(dest), 'cached': True, 'characters': 0})
                continue
            try:
                rec = provide(l['text'], voice, out_dir, tag=l['id'])
            except tp.TakeRejected as e:
                d = e.detail if isinstance(e.detail, dict) else {}
                raise Refused(f"ElevenLabs could not voice {l['id']} in {voice}: {d.get('stderr_tail') or d.get('reason') or e.code}") from None
            takes.append({'id': l['id'], 'path': rec['path'], 'cached': bool(rec['cached']), 'characters': rec['characters']})
    finally:
        if strict_before is None:
            os.environ.pop('NARRATION_STRICT', None)
        else:
            os.environ['NARRATION_STRICT'] = strict_before
    return {'voice': voice, 'model': model, 'creditsBefore': left, 'takes': takes}


# ---------- M4: voice the whole video again, in a voice the user picks ----------
#
#   mode 'price'  : what voicing every line costs in each of req['voices']; spends and writes nothing.
#   mode 'whole'  : every line in req['voice'] under the confirmed cap req['maxCharacters'], each paid call journaled
#                   (renderer.motion_build.journaled_provider, the project's voice-journal.json keyed by operationId).
#   mode 'verify' : read-only proof that each take is a take of its own text in that voice and model, and playable.
# Stricter than a line edit: an unreadable balance refuses, the confirmed number is a hard cap checked before every
# paid call, only ElevenLabs speaks (NARRATION_STRICT=1), and no other voice is ever substituted.

def voice_filter_for(voice_id):
    """The mix-time filter assemble.py applies to this ElevenLabs voice ('' for none): the spec's new voiceFilter."""
    sys.path.insert(0, str(ROOT / 'renderer'))
    import tts
    before = tts.ELEVEN_VOICE
    tts.ELEVEN_VOICE = voice_id
    try:
        return tts.voice_filter('el')
    finally:
        tts.ELEVEN_VOICE = before


def narrated(req):
    """Every spoken line: [{'id', 'text', 'audio'}], audio being the take it has now (or None)."""
    out = []
    for l in req.get('lines') or []:
        text = str(l.get('text') or '').strip()
        if text:
            out.append({'id': str(l['id']), 'text': text, 'audio': l.get('audio') or None})
    return out


def _is_take(path):
    p = Path(path) if path else None
    return bool(p) and p.is_file() and not p.is_symlink() and p.stat().st_size > 0


def price_whole_video(req, *, credits=elevenlabs_credits, cache=CACHE):
    """What voicing every line in each of req['voices'] would cost. Spends nothing and writes nothing.

    Per voice: `kept` are lines whose present take already is a take of that text in that voice (proved by its cache
    name, as in revoice), `cached` are lines the TTS cache already holds in that voice, and `characters` is what the
    rest costs. Voices that are not ElevenLabs are left out. With req['balance'] False (the lock check) the balance is
    never read."""
    model = tp.default_model()
    normalize = tp.tts_port()['normalize']
    lines = narrated(req)
    voices = []
    for voice in req.get('voices') or []:
        try:
            vid = tp.voice_id(voice)
        except tp.TakeRejected:
            continue
        kept, cached, need = [], [], 0
        for l in lines:
            want = tp.cache_name(l['text'], vid, model)
            hit = Path(cache) / want
            if l['audio'] and take_name(l) == want and _is_take(l['audio']):
                kept.append(l['id'])
            elif hit.is_file() and hit.stat().st_size > 0:
                cached.append(l['id'])
            else:
                need += len(normalize(l['text']))
        voices.append({'voice': voice, 'characters': need, 'kept': kept, 'cached': cached})
    left, problem = None, None
    if req.get('balance', True) and any(v['characters'] for v in voices):
        try:
            left = credits()
        except Refused as e:
            problem = str(e)
        if left is not None and type(left) is not int:
            left = None
        if left is None and problem is None:
            problem = 'The ElevenLabs balance could not be read, even after retrying.'
    return {'model': model, 'lines': len(lines), 'voices': voices, 'creditsLeft': left, 'problem': problem}


def whole_video(req, *, provide=tp.provide_take, credits=elevenlabs_credits, cache=CACHE, filter_for=voice_filter_for, say=None):
    """Every line in req['voice'], or a Refused that says what was spent (`spent`) and whether a charge is unknown
    (`uncertain`). Writes only new take files under <dir>/takes/ and the spend journal; never a spec."""
    from . import motion_build as mb   # motion_build imports this module; import it here, not at the top
    voice, run, journal = req.get('voice'), req.get('operationId'), req.get('journal')
    try:
        vid = tp.voice_id(voice)
    except tp.TakeRejected:
        raise Refused(f'{voice!r} is not an ElevenLabs voice (el:<id>). Nothing was voiced.') from None
    if not (isinstance(run, str) and run and isinstance(journal, str) and journal):
        raise Refused('the request has no operation id or spend journal. Nothing was voiced.')
    priced = price_whole_video({**req, 'voices': [voice], 'balance': False}, credits=credits, cache=cache)
    plan, model = priced['voices'][0], priced['model']
    need, cap = plan['characters'], req.get('maxCharacters')
    if type(cap) is not int or cap < 0 or need > cap:
        shown = cap if type(cap) is int else 0
        raise Refused(f'voicing this video in {voice} needs {need} ElevenLabs characters, but {shown} were confirmed. Nothing was voiced.')
    left = None
    if need:
        left = credits()
        if type(left) is not int:
            raise Refused('the ElevenLabs balance could not be read, even after retrying, so this video was not voiced again. Nothing was voiced.')
        if left < need:
            raise Refused(f'ElevenLabs has {left} characters left and voicing this video needs {need}. Nothing was voiced.')
    normalize = tp.tts_port()['normalize']
    paid = mb.journaled_provider(provide, file=journal, recording_id='motion-review', build_id=run, credits=credits,
                                 progress=lambda _m: None)
    takes, kept, spent, done = [], [], 0, 0
    todo = narrated(req)
    total = sum(l['id'] not in plan['kept'] and l['id'] not in plan['cached'] for l in todo)
    before = os.environ.get('NARRATION_STRICT')
    pending = None
    os.environ['NARRATION_STRICT'] = '1'
    try:
        for line in todo:
            want = tp.cache_name(line['text'], vid, model)
            if line['audio'] and take_name(line) == want and _is_take(line['audio']):
                kept.append(line['id'])
                continue
            hit = Path(cache) / want
            if hit.is_file() and hit.stat().st_size > 0:
                dest = Path(req['dir']) / 'takes' / f"{line['id']}-{want}"
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(hit, dest)
                takes.append({'id': line['id'], 'path': str(dest), 'cached': True, 'characters': 0})
                continue
            # Recheck before EACH paid request: a cache take pruned after the price cannot grow spend past the cap.
            amount = len(normalize(line['text']))
            if spent + amount > cap:
                raise Refused(f"the narration of {line['id']} was no longer in the TTS cache and voicing it would go past the "
                              f'{cap} confirmed characters. No further lines were voiced.')
            pending = line['id']
            rec = paid(line['text'], voice, req['dir'], tag=line['id'])
            pending = None
            used = int(rec.get('characters') or 0)
            spent += used
            if used < 0 or spent > cap:
                raise Refused('the take provider went past the confirmed number of characters. No further lines were voiced.')
            done += 1
            if say:
                say(f"[voice] {done}/{total} {line['id']} {used}")
            takes.append({'id': line['id'], 'path': rec['path'], 'cached': bool(rec.get('cached')), 'characters': used,
                          'operationId': rec.get('operationId')})
        return {'voice': voice, 'model': model, 'creditsBefore': left, 'takes': takes, 'kept': kept, 'spent': spent,
                'voiceFilter': filter_for(vid) if todo else ''}
    except Exception as error:
        message = str(error)
        if isinstance(error, tp.TakeRejected):
            detail = error.detail if isinstance(error.detail, dict) else {}
            message = f"ElevenLabs could not voice {pending} in {voice}: {detail.get('stderr_tail') or detail.get('reason') or error.code}. No further lines were voiced."
        refused = error if isinstance(error, Refused) else Refused(message)
        refused.spent = spent
        refused.uncertain = _unconfirmed(journal, run)   # the journal, not the exception, says whether a charge is unknown
        raise refused from None
    finally:
        if before is None:
            os.environ.pop('NARRATION_STRICT', None)
        else:
            os.environ['NARRATION_STRICT'] = before


def _unconfirmed(journal, run):
    try:
        doc = json.loads(Path(journal).read_text())
    except FileNotFoundError:
        return False
    except (ValueError, OSError):
        return True
    return any(isinstance(e, dict) and e.get('buildId') == run and e.get('status') != 'committed' for e in doc.get('entries') or [])


def verify_whole_takes(req, *, probe=None):
    """Read-only proof that every take names its own text in the requested voice and model, and is playable."""
    probe = probe or tp._probe_audio
    try:
        vid = tp.voice_id(req.get('voice'))
    except tp.TakeRejected:
        raise Refused(f"{req.get('voice')!r} is not an ElevenLabs voice. The new voice was not installed.") from None
    model = tp.default_model()
    if req.get('model') != model:
        raise Refused('the voice model changed while the video was being voiced. The new voice was not installed.')
    checked = []
    for line in narrated(req):
        if not _is_take(line['audio']):
            raise Refused(f"the take for {line['id']} is missing or empty. The new voice was not installed.")
        if take_name(line) != tp.cache_name(line['text'], vid, model):
            raise Refused(f"the take for {line['id']} does not match its voice and text. The new voice was not installed.")
        try:
            info = probe(Path(line['audio']))
        except Exception as error:
            raise Refused(f"the take for {line['id']} could not be read ({error}). The new voice was not installed.") from None
        duration = float(info.get('duration') or 0)
        if not duration > 0:
            raise Refused(f"the take for {line['id']} has no usable length. The new voice was not installed.")
        checked.append({'id': line['id'], 'duration': duration})
    return {'voice': req['voice'], 'model': model, 'checked': checked}


def main():
    req = None
    try:
        req = json.load(sys.stdin)
        mode = req.get('mode')
        if mode in ('price', 'whole'):
            from . import motion_build as mb
            read = mb.patient_credits(elevenlabs_credits)   # 4 tries; an unreadable balance is None, never a number
            if mode == 'price':
                out = price_whole_video(req, credits=read)
            else:
                out = whole_video(req, credits=read, say=lambda line: print(line, file=sys.stderr, flush=True))
        elif mode == 'verify':
            out = verify_whole_takes(req)
        else:
            out = revoice(req)
    except Refused as e:
        print(json.dumps({'ok': False, 'error': str(e), 'spent': getattr(e, 'spent', 0), 'uncertain': getattr(e, 'uncertain', False)}))
        return 2
    except tp.TakeRejected as e:
        print(json.dumps({'ok': False, 'error': f'{e.code}: {e.detail}'}))
        return 2
    except Exception as e:   # one JSON line even for an unexpected failure; the caller then reads the journal
        unknown = bool(isinstance(req, dict) and req.get('mode') == 'whole')
        print(json.dumps({'ok': False, 'error': f'the voicing stopped ({type(e).__name__}: {str(e)[:300]})', 'uncertain': unknown}))
        return 2
    print(json.dumps({'ok': True, **out}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
