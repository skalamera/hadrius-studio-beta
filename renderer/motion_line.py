"""Motion review: voice ONE edited narration line in the project's own voice, or refuse. Nothing else may speak.

    echo '{"voice": "el:<id>", "dir": "<project>/assets", "line": {"id": "s03", "text": "..."},
           "reference": [{"id", "text", "audio"}], "journal": "<project>/voice-journal.json",
           "operationId": "<uuid>", "dry": true}' | .venv/bin/python -m renderer.motion_line

Called by tools/motion-review.mjs (POST /motion/:id/voice/:sceneId) twice per line: once with dry=true for the exact
character count, then with dry=false and maxCharacters set to that count. Prints one JSON line:
{"ok": true, ...} or {"ok": false, "error": "..."} (exit 2).

The rules are renderer.motion_voice.revoice's (strict original voice proven from the takes already in the video, the
balance read before any uncached character) plus:
  - requireBalance: an unreadable balance refuses (it is read patiently: motion_build.patient_credits, 4 tries);
  - every paid call goes through motion_build.journaled_provider on the project's own journal (<project>/voice-journal
    .json), keyed by the review's operationId: a durable 'pending' intent before the call, then 'committed' with its
    characters or 'uncertain'. An uncertain entry blocks the next paid line in this project until it is reconciled.
A take already in the TTS cache costs nothing and never touches the journal.
"""
import json
import os
import re
import sys
import time

from . import motion_build as mb
from . import motion_voice as mv
from . import take_provider as tp

Refused = mv.Refused
SCENE = re.compile(r'^s\d+$')
OPERATION = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$', re.I)


def voice_line(req, *, provide=tp.provide_take, credits=mv.elevenlabs_credits, cache=mv.CACHE, wait=time.sleep):
    line = req.get('line') or {}
    sid, text = line.get('id'), str(line.get('text') or '').strip()
    if not (isinstance(sid, str) and SCENE.match(sid)) or not text:
        raise Refused('the line to voice is missing or empty. Nothing was voiced.')
    op, journal = req.get('operationId'), req.get('journal')
    if not (isinstance(op, str) and OPERATION.match(op)) or not (isinstance(journal, str) and journal):
        raise Refused('the request has no operation id or spend journal. Nothing was voiced.')
    read = mb.patient_credits(credits, wait=wait)
    base = {'voice': req.get('voice'), 'dir': req.get('dir'), 'lines': [{'id': sid, 'text': text}],
            'reference': req.get('reference') or [], 'requireBalance': True}
    if req.get('dry'):
        return mv.revoice({**base, 'dry': True}, provide=provide, credits=read, cache=cache)
    cap = req.get('maxCharacters')
    if type(cap) is not int or cap < 0:
        raise Refused('the line has no confirmed character count. Nothing was voiced.')
    paid = mb.journaled_provider(provide, file=journal, recording_id='motion-review', build_id=op, credits=read,
                                 progress=lambda _m: None)
    out = mv.revoice({**base, 'maxCharacters': cap}, provide=paid, credits=read, cache=cache)
    take = out['takes'][0]
    return {'voice': out['voice'], 'model': out['model'], 'creditsBefore': out['creditsBefore'],
            'take': {'id': take['id'], 'path': take['path'], 'cached': bool(take['cached']), 'characters': int(take['characters'])}}


def main():
    req = json.load(sys.stdin)
    os.environ['NARRATION_VOICE'] = str(req.get('voice') or '')   # before anything imports tts.py
    os.environ['NARRATION_STRICT'] = '1'
    try:
        out = voice_line(req)
    except Refused as e:
        print(json.dumps({'ok': False, 'error': str(e)}))
        return 2
    except tp.TakeRejected as e:
        print(json.dumps({'ok': False, 'error': f'{e.code}: {e.detail}'}))
        return 2
    except Exception as e:   # one JSON line even for an unexpected failure; the caller then reads the journal
        print(json.dumps({'ok': False, 'error': f'the line could not be voiced ({type(e).__name__}: {str(e)[:300]})'}))
        return 2
    print(json.dumps({'ok': True, **out}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
