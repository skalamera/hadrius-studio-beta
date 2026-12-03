"""M7 P9: voice the certified same-intent narration lines of a Motion drift repair, in the video's own voice, or refuse.

    echo '<request json>' | .venv/bin/python -m renderer.motion_voice_drift

Request (built by tools/drift/motion-narration.mjs from the FROZEN published inputs, never from a job/caller):
  {"voice": "el:<id>",            the published spec's voice (never a default voice)
   "dir": "<staging dir>",        takes are written to <dir>/takes/<sceneId>-<cache name>.mp3
   "lines": [{"id", "text"}],     the approved new lines
   "reference": [{"id", "text", "audio"}],   every unchanged spoken line with its frozen published take
   "maxCharacters": N,            the confirmed ElevenLabs allowance for this repair (0 = no paid voicing)
   "journal": "<file>", "operationId": "<id>", "recordingId": "<id>"}
Prints one JSON line {"ok": true, "voice", "model", "takes": [...], "spent", "creditsBefore"} or
{"ok": false, "code": <MotionHold code>, "error", "spent", "uncertain"} (exit 2).

Order (nothing is spent before every check passed):
  1. the voice is an ElevenLabs voice and EVERY frozen published take is the TTS cache name of its own text in that
     voice and the current tts.py model (so the model and voice are proven from the published audio, not assumed);
  2. lines already in the TTS cache in that voice cost nothing; the rest is `need` characters;
  3. need > maxCharacters -> motion_voice_allowance_exceeded; need > 0 and the balance unreadable or below need ->
     motion_voice_credits_unavailable ("make it fail if there are no credits");
  4. each paid line goes through renderer.motion_build.journaled_provider (durable pending -> committed/uncertain entry
     per call, balance re-read before each call, an earlier unresolved charge refuses) with NARRATION_STRICT=1, so
     ElevenLabs alone may speak; a failure after a charge is motion_voice_spend_unresolved and the journal keeps it.
"""
import json
import os
import shutil
import sys
from pathlib import Path

from . import motion_voice as mv
from . import take_provider as tp

CACHE = mv.CACHE


class VoiceHold(RuntimeError):
    def __init__(self, code, message, spent=0, uncertain=False):
        super().__init__(message)
        self.code, self.spent, self.uncertain = code, spent, uncertain


def _unresolved(journal, run):
    try:
        doc = json.loads(Path(journal).read_text())
    except FileNotFoundError:
        return False
    except (ValueError, OSError):
        return True
    return any(not isinstance(e, dict) or e.get('status') != 'committed' for e in doc.get('entries') or [])


def voice_for_drift(req, *, provide=tp.provide_take, credits=None, cache=CACHE, journaled=None):
    voice = req.get('voice')
    try:
        vid = tp.voice_id(voice)
    except tp.TakeRejected:
        raise VoiceHold('motion_voice_unproven', f'the published video\'s voice is {voice!r}; only an ElevenLabs voice (el:<id>) can be voiced again') from None
    model = tp.default_model()
    lines = [{'id': str(l['id']), 'text': str(l.get('text') or '').strip()} for l in req.get('lines') or []]
    if not lines or any(not l['text'] for l in lines) or len({l['id'] for l in lines}) != len(lines):
        raise VoiceHold('motion_narration_mapping_invalid', 'every changed slide needs exactly one non-empty new line')
    reference = list(req.get('reference') or [])
    if not reference:
        raise VoiceHold('motion_voice_unproven', 'no unchanged published take proves which voice and model this video uses')
    wrong = [r['id'] for r in reference if mv.take_name(r) != tp.cache_name(r['text'], vid, model)]
    if wrong:
        raise VoiceHold('motion_voice_unproven', f"the published takes for {', '.join(wrong)} were not made in {voice} with {model}; "
                        'a new take would not be in the voice the video already uses')
    missing = [r['id'] for r in reference if not mv._is_take(r.get('audio'))]
    if missing:
        raise VoiceHold('motion_voice_unproven', f"the published takes for {', '.join(missing)} are missing")
    cap = req.get('maxCharacters')
    if type(cap) is not int or cap < 0:
        raise VoiceHold('motion_voice_allowance_exceeded', 'no ElevenLabs allowance was confirmed for this repair')
    run, journal = req.get('operationId'), req.get('journal')
    if not (isinstance(run, str) and run and isinstance(journal, str) and journal):
        raise VoiceHold('motion_voice_spend_unresolved', 'the request has no operation id or spend journal')
    if _unresolved(journal, run):
        raise VoiceHold('motion_voice_spend_unresolved', 'an earlier narration charge for this video could not be confirmed; resolve the spend journal first', uncertain=True)
    normalize = tp.tts_port()['normalize']
    hits = {}
    for l in lines:
        p = Path(cache) / tp.cache_name(l['text'], vid, model)
        if p.is_file() and not p.is_symlink() and p.stat().st_size > 0:
            hits[l['id']] = p
    need = sum(len(normalize(l['text'])) for l in lines if l['id'] not in hits)
    if need > cap:
        raise VoiceHold('motion_voice_allowance_exceeded', f'voicing the new narration needs {need} ElevenLabs characters, but {cap} were confirmed. Nothing was voiced.')
    left = None
    if need:
        if credits is None:
            from . import motion_build as mb
            credits = mb.patient_credits(mv.elevenlabs_credits)
        try:
            left = credits()
        except mv.Refused as e:
            raise VoiceHold('motion_voice_credits_unavailable', f'{e}. Nothing was voiced.') from None
        if type(left) is not int:
            raise VoiceHold('motion_voice_credits_unavailable', 'the ElevenLabs balance could not be read, so nothing was voiced.')
        if left < need:
            raise VoiceHold('motion_voice_credits_unavailable', f'ElevenLabs has {left} characters left and the new narration needs {need}. Nothing was voiced.')
    if journaled is None:
        from . import motion_build as mb
        journaled = mb.journaled_provider
    paid = journaled(provide, file=journal, recording_id=str(req.get('recordingId') or 'motion-drift'), build_id=run, credits=credits,
                     progress=lambda _m: None) if need else None
    out_dir = Path(req['dir'])
    takes, spent, pending = [], 0, None
    before = os.environ.get('NARRATION_STRICT')
    os.environ['NARRATION_STRICT'] = '1'
    try:
        for l in lines:
            hit = hits.get(l['id'])
            if hit:
                dest = out_dir / 'takes' / f"{l['id']}-{hit.name}"
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(hit, dest)
                takes.append({'id': l['id'], 'path': str(dest), 'sha256': tp.sha256_file(dest), 'cached': True, 'characters': 0, 'operationId': None})
                continue
            amount = len(normalize(l['text']))
            if spent + amount > cap:
                raise VoiceHold('motion_voice_allowance_exceeded', f"voicing {l['id']} would go past the {cap} confirmed characters. No further lines were voiced.", spent)
            pending = l['id']
            rec = paid(l['text'], voice, str(out_dir), tag=l['id'])
            pending = None
            used = int(rec.get('characters') or 0)
            spent += used
            if used < 0 or spent > cap:
                raise VoiceHold('motion_voice_spend_unresolved', 'the take provider went past the confirmed number of characters. No further lines were voiced.', spent)
            p = Path(rec['path'])
            if p.name != f"{l['id']}-{tp.cache_name(l['text'], vid, model)}" or not mv._is_take(p):
                raise VoiceHold('motion_voice_unproven', f"the take for {l['id']} is not a take of its text in {voice}", spent)
            takes.append({'id': l['id'], 'path': str(p), 'sha256': tp.sha256_file(p), 'cached': bool(rec.get('cached')), 'characters': used,
                          'operationId': rec.get('operationId')})
    except VoiceHold as e:
        e.spent = max(e.spent, spent)
        e.uncertain = e.uncertain or _unresolved(journal, run)
        raise
    except Exception as error:   # TakeRejected, Refused from the journal, anything: say what was spent, never guess
        message = str(error)
        if isinstance(error, tp.TakeRejected):
            d = error.detail if isinstance(error.detail, dict) else {}
            message = f"ElevenLabs could not voice {pending} in {voice}: {d.get('stderr_tail') or d.get('reason') or error.code}"
        uncertain = _unresolved(journal, run)
        code = 'motion_voice_spend_unresolved' if (spent or uncertain) else 'motion_voice_credits_unavailable'
        raise VoiceHold(code, f'{message}. No further lines were voiced.', spent, uncertain) from None
    finally:
        if before is None:
            os.environ.pop('NARRATION_STRICT', None)
        else:
            os.environ['NARRATION_STRICT'] = before
    return {'voice': voice, 'model': model, 'takes': takes, 'spent': spent, 'need': need, 'creditsBefore': left}


def main():
    try:
        out = voice_for_drift(json.load(sys.stdin))
    except VoiceHold as e:
        print(json.dumps({'ok': False, 'code': e.code, 'error': str(e), 'spent': e.spent, 'uncertain': e.uncertain}))
        return 2
    except Exception as e:
        print(json.dumps({'ok': False, 'code': 'motion_voice_spend_unresolved', 'error': f'the voicing stopped ({type(e).__name__}: {str(e)[:300]})', 'spent': 0, 'uncertain': True}))
        return 2
    print(json.dumps({'ok': True, **out}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
