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
    pass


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


def main():
    try:
        out = revoice(json.load(sys.stdin))
    except Refused as e:
        print(json.dumps({'ok': False, 'error': str(e)}))
        return 2
    except tp.TakeRejected as e:
        print(json.dumps({'ok': False, 'error': f'{e.code}: {e.detail}'}))
        return 2
    print(json.dumps({'ok': True, **out}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
