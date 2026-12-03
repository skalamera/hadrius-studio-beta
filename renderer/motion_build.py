"""Motion: the files of a draft project, made from a recording with no classic render.

    echo '{"dir": "<project folder>", "recordingDir": "out/_recordings/<id>", "voice": "el:<id>", "language": "en",
           "module": "Marketing", "captionsFromNarration": false, "steps": [{"id": "s01", ...script step...}]}' \
        | .venv/bin/python -m renderer.motion_build

Called by tools/motion-build.mjs. Everything is made by code the classic render already trusts:
  - slides: each step's capture is copied to <dir>/assets/slides/<id>.png, its recorded box is scaled into screenshot
    pixels (renderer.fx_draw.from_recording_slide, the tested port of renderer/from-recording.mjs) and the copy is padded
    to 16:9 with the box shifted by assemble.py's own fit_slide_to_frame (renderer.fx_draw.load);
  - cards: the support card is renderer/title_card.py's generate_support_card_video; the logo card is assemble.py's
    ffmpeg command, restated here and pinned to its source (LOGO_PINS), so a change there stops this build;
  - narration: renderer.motion_voice.revoice voices every line in the chosen ElevenLabs voice (NARRATION_STRICT=1),
    capped at the characters counted here, after the balance is checked. It runs last because it is the only step
    that costs anything: whatever can fail for free has already failed.
Step lengths follow assemble.py's rule (SDUR_RULE) with the constants read from its source.

Every paid ElevenLabs call goes through journaled_provider: a durable 'pending' intent is written to the recording's
spend journal (req['spendFile'], out/_motion/_spend/<recordingId>.json, derived by the caller) before the call, and
'committed' with its characters or 'uncertain' after it. An uncertain charge is never counted as zero and blocks the
next paid attempt for that recording. The balance must be a known integer before every uncached line.

Progress goes to stderr ("[build] phase: ...", "[build] lines 3/9", "[build] spent 57 unresolved 0"). One JSON line
goes to stdout: {"ok": true, ...} or {"ok": false, "error": "..."} (exit 2). After a failure the caller inspects the
journal before it removes <dir>.
"""
import datetime
import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import uuid
from pathlib import Path

from . import audio_rebuild
from . import fx_draw
from . import motion_voice as mv
from . import take_provider as tp

ROOT = Path(__file__).resolve().parent.parent
ASSEMBLE = ROOT / 'renderer' / 'assemble.py'
MUSIC = ROOT / 'assets' / 'music_upbeat.wav'
LOGO_PNG = ROOT / 'assets' / 'academy_logo.png'
CARD_CACHE = ROOT / 'out' / '_cache' / 'motion-cards'
Refused = mv.Refused
RECORDING_ID = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_-]*$')
DRAFT_ID = re.compile(r'^d[0-9a-f]{12}$')

# What this module restates from assemble.py. Every fragment must still be in its source, or nothing is built.
SDUR_RULE = "s['sdur'] = round(max(HOLD_NO_NARR, s['adur'] + PAD_AFTER + XF), 3) if s['audio'] else HOLD_NO_NARR"
LOGO_HOLD = 2.5
LOGO_PINS = (
    'LOGO_HOLD = 2.5',
    'logo_filter = (f"color=white:s={W}x{H}:r={FPS}:d={LOGO_HOLD}[bg];"',
    'f"[0:v]format=rgba,colorkey=0xfdfdfd:0.06:0.08,scale={int(W * 0.72)}:-2[lg];"',
    'f"[bg][lg]overlay=(W-w)/2:(H-h)/2:shortest=1,format=yuv420p[v]")',
    "'ffmpeg', '-y', '-loop', '1', '-framerate', str(FPS), '-i', str(LOGO_PNG),",
    "'-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',",
    "'-filter_complex', logo_filter,",
    "'-map', '[v]', '-map', '1:a', '-t', str(LOGO_HOLD),",
    "'-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-c:a', 'aac', '-b:a', '192k', str(logo_clip)",
)


def say(line):
    print(f'[build] {line}', file=sys.stderr, flush=True)


def classic_rules(source=ASSEMBLE):
    """Fail closed unless assemble.py still times steps and makes the logo card the way this module restates."""
    text = Path(source).read_text()
    for pin in (SDUR_RULE, *LOGO_PINS):
        if pin not in text:
            raise ValueError('assemble_source_changed:' + pin[:60])


def require_elevenlabs(voice):
    try:
        return tp.voice_id(voice)
    except tp.TakeRejected:
        raise Refused(f'the voice is {voice!r}, and a Motion video is narrated by an ElevenLabs voice (el:<id>) only') from None


# ---------- the spend journal (Task 6.1) ----------

def durable_json(file, value):
    file = Path(file)
    file.parent.mkdir(parents=True, exist_ok=True)
    part = file.with_name(file.name + '.' + uuid.uuid4().hex + '.tmp')
    try:
        with part.open('x') as f:
            json.dump(value, f, indent=1)
            f.flush()
            os.fsync(f.fileno())
        os.replace(part, file)
        fd = os.open(file.parent, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    finally:
        if part.exists():
            part.unlink()


BALANCE_RETRY_DELAYS = (1, 2, 4)   # seconds between the 4 tries of one balance read


def patient_credits(credits, *, wait=time.sleep):
    """A balance read that survives one slow or rate-limited answer: up to 4 tries, 1, 2 and 4 s apart.

    Returns the int balance, or None when no try produced one. A Refused (no key on this Mac) is final and not retried.
    The ElevenLabs read (tts.elevenlabs_credits_left) gives up after 5 s and turns every error into None, so without
    this a single hiccup stopped a build halfway (seen on the first real draft build, 2026-12-01)."""
    def read():
        for attempt in range(len(BALANCE_RETRY_DELAYS) + 1):
            if attempt:
                wait(BALANCE_RETRY_DELAYS[attempt - 1])
            try:
                left = credits()
            except mv.Refused:
                raise
            except Exception:
                left = None
            if type(left) is int:
                return left
        return None
    return read


def journaled_provider(provide, *, file, recording_id, build_id, credits, now=None, progress=say):
    """Persist pending -> committed/uncertain per strict provider invocation; never guess an unknown charge."""
    file = Path(file)
    stamp = now or (lambda: datetime.datetime.now(datetime.timezone.utc).isoformat())

    def emit(doc):
        current = [e for e in doc['entries'] if e.get('buildId') == build_id]
        spent = sum(e['characters'] for e in current if e.get('status') == 'committed')
        unresolved = sum(e.get('status') != 'committed' for e in current)
        progress(f'spent {spent} unresolved {unresolved}')

    # The balance is read before every line. If a read fails mid-run (ElevenLabs' balance endpoint is slow and can
    # time out several times in a row, seen 2026-12-02 on a whole-video re-voice), the last balance THIS run read,
    # minus what this run has since spent, is used instead: it can only overstate what is left, never invent credits,
    # and ElevenLabs itself still refuses a line it has no characters for. With no earlier read the run still stops.
    seen = {'left': None, 'spent': 0}

    def balance():
        left = credits()
        if type(left) is int:
            seen.update(left=left, spent=0)
            return left
        if seen['left'] is not None:
            progress('the ElevenLabs balance did not answer; using the last balance read minus what this run spent')
            return seen['left'] - seen['spent']
        return None

    def call(text, voice, job_dir, *, tag):
        file.parent.mkdir(parents=True, exist_ok=True)
        with file.with_suffix('.lock').open('a+') as lock:
            try:
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise Refused('another build is voicing this recording. Nothing more was voiced.') from None
            if file.exists():
                try:
                    doc = json.loads(file.read_text())
                except (ValueError, OSError):
                    raise Refused('the narration spend journal could not be read. Nothing more was voiced.') from None
            else:
                doc = {'version': 1, 'recordingId': recording_id, 'entries': []}
            if not isinstance(doc, dict) or doc.get('recordingId') != recording_id or not isinstance(doc.get('entries'), list):
                raise Refused('the narration spend journal belongs to another recording. Nothing more was voiced.')
            if any(not isinstance(e, dict) or e.get('status') != 'committed' for e in doc['entries']):
                raise Refused('an earlier narration charge could not be confirmed. Resolve it before building again.')
            expected = len(tp.tts_port()['normalize'](text.strip()))
            left = balance()
            if type(left) is not int:
                raise Refused('the ElevenLabs balance could not be read, even after retrying. Nothing more was voiced.')
            if left < expected:
                raise Refused(f'ElevenLabs has {left} characters left and the next line needs {expected}. Nothing more was voiced.')
            entry = {'operationId': uuid.uuid4().hex, 'status': 'pending', 'buildId': build_id,
                     'at': stamp(), 'by': 'build', 'sceneId': tag, 'voice': voice, 'model': tp.default_model(),
                     'expectedCharacters': expected, 'characters': None, 'cached': False}
            doc['entries'].append(entry)
            durable_json(file, doc)  # if this fails, the provider has not been called
            emit(doc)
            try:
                rec = provide(text, voice, job_dir, tag=tag)
            except BaseException:
                entry['status'] = 'uncertain'
                durable_json(file, doc)  # if this write fails, the already-durable pending intent remains
                emit(doc)
                raise
            chars = rec.get('characters') if isinstance(rec, dict) else None
            if type(chars) is not int or chars < 0 or chars > expected:
                entry['status'] = 'uncertain'
                durable_json(file, doc)
                emit(doc)
                raise Refused('the narration charge did not match its preflight. The draft was not made.')
            entry.update(status='committed', characters=chars, cached=bool(rec.get('cached')))
            seen['spent'] += chars
            durable_json(file, doc)
            emit(doc)
            return {**rec, 'operationId': entry['operationId']}
    return call


# ---------- slides ----------

def png_size(path, number):
    from PIL import Image
    try:
        with Image.open(path) as im:
            if im.format != 'PNG':
                raise ValueError(im.format)
            return im.size
    except Exception:
        raise Refused(f'the screenshot for step {number} could not be read. Record that step again.') from None


def drawn_source(project_dir, rel, number):
    """A drawn screen's PNG, named by the Node builder (never a panel or request path): assets/drawn/<sha256>.png inside
    the draft folder, a real file, no symlink."""
    if not (isinstance(rel, str) and re.fullmatch(r'assets/drawn/[0-9a-f]{64}\.png', rel)):
        raise Refused(f'the drawn screen for step {number} is not one Studio made. Nothing was voiced.')
    root = Path(project_dir).resolve()
    src = root / rel
    if src.is_symlink() or not src.is_file() or src.stat().st_size == 0 or root not in src.resolve().parents:
        raise Refused(f'the drawn screen for step {number} is missing. Nothing was voiced.')
    return src


def fit_slides(steps, recording_dir, drawer, *, captions_from_narration=False, progress=say, drawn_sources=None, project_dir=None):
    """One fitted 16:9 screenshot per step in <assets>/slides/<id>.png, with the box the classic render would draw.
    drawn_sources (M5 Task 12): {slide id: 'assets/drawn/<sha>.png'} for proven drawn screens; fitted exactly like a capture."""
    assets, fit, slides = drawer.ns['out'], drawer.ns['fit_slide_to_frame'], []
    drawn_sources = drawn_sources or {}
    (assets / 'slides').mkdir(parents=True, exist_ok=True)
    for n, raw in enumerate(steps, 1):
        step = {**raw, 'index': raw.get('index', n - 1)}
        number = int(step['index']) + 1
        target = step.get('target')
        if isinstance(target, dict) and not isinstance(target.get('hint', {}), dict):
            step['target'] = {k: v for k, v in target.items() if k != 'hint'}   # the port expects hint to be an object
        if step['id'] in drawn_sources:
            src = drawn_source(project_dir, drawn_sources[step['id']], number)
        else:
            src = Path(recording_dir) / Path(step['media']['pre']).name
            if src.is_symlink() or not src.is_file() or src.stat().st_size == 0:
                raise Refused(f'the screenshot for step {number} is not on this Mac. Record that step again.')
        s = fx_draw.from_recording_slide(step, n, png_size(src, number), captions_from_narration)
        s['file'] = f"{step['id']}.png"
        shutil.copyfile(src, assets / 'slides' / s['file'])
        fit(s)   # pads the copy to 16:9 and shifts the box, exactly as assemble does
        slides.append({'id': step['id'], 'image': f"assets/slides/{s['file']}", 'target': s['target'], 'viewport': s['viewport'],
                       'narration': s['narration'], 'caption': s['caption'], 'route': s.get('route') or '', 'action': s.get('action')})
        progress(f'slides {n}/{len(steps)}')
    return slides


# ---------- narration ----------

def plan_narration(lines, vid, model, cache):
    """(characters ElevenLabs will charge, ids it has to voice): a line already in the TTS cache is free."""
    normalize = tp.tts_port()['normalize']
    need, new = 0, []
    for l in lines:
        hit = Path(cache) / tp.cache_name(l['text'], vid, model)
        if not (hit.is_file() and hit.stat().st_size > 0):
            need += len(normalize(l['text']))
            new.append(l['id'])
    return need, new


def voice_slides(slides, voice, assets, rules, *, provide=tp.provide_take, credits=mv.elevenlabs_credits, cache=mv.CACHE,
                 duration=audio_rebuild.ffprobe_duration, progress=say, max_characters=None):
    """Voice every narrated slide into <assets>/takes/ and set each slide's audio, audioDur and dur."""
    vid, model = require_elevenlabs(voice), tp.default_model()
    lines = [{'id': s['id'], 'text': s['narration'].strip()} for s in slides if (s.get('narration') or '').strip()]
    need, new = plan_narration(lines, vid, model, cache)
    if max_characters is not None:   # an explicit cap is a ceiling for this build, never raised to fit the narration
        if type(max_characters) is not int or max_characters < 0:
            raise Refused('the character cap for this build is not a whole number. Nothing was voiced.')
        if need > max_characters:
            raise Refused(f"this video's narration needs {need} ElevenLabs characters, but only {max_characters} were allowed. Nothing was voiced.")
    left = None
    if need:
        left = credits()
        if type(left) is not int or left < 0:
            raise Refused('the ElevenLabs balance could not be checked. Nothing was voiced.')
        if left < need:
            raise Refused(f"ElevenLabs has {left} characters left and this video's narration needs {need}. Nothing was voiced.")
    progress(f'need {need}' + ('' if left is None else f' left {left}'))
    done, operations = [], {}

    def counted(text, v, job_dir, *, tag):
        rec = provide(text, v, job_dir, tag=tag)
        operations[tag] = rec.get('operationId')
        done.append(tag)
        progress(f'lines {len(done)}/{len(new)}')
        return rec

    takes = {}
    if lines:   # the count above is the cap: revoice refuses rather than voice a character more
        out = mv.revoice({'voice': voice, 'dir': str(assets), 'lines': lines, 'reference': [], 'maxCharacters': need},
                         provide=counted, credits=lambda: left, cache=cache)
        takes = {t['id']: t for t in out['takes']}
    hold, tail = rules['HOLD_NO_NARR'], rules['PAD_AFTER'] + rules['XF']
    for s in slides:
        t = takes.get(s['id'])
        adur = duration(t['path']) if t else 0
        s['audio'] = str(Path(t['path']).relative_to(Path(assets).parent)) if t else None
        s['audioDur'] = round(adur, 3) if t else 0
        s['dur'] = round(max(hold, adur + tail), 3) if t else hold
        s['narration'] = (s.get('narration') or '').strip()
        s['characters'] = int(t['characters']) if t else 0
        s['cached'] = bool(t['cached']) if t else False
        s['operationId'] = operations.get(s['id'])   # None for a direct cache hit: nothing was paid
    return {'model': model, 'creditsBefore': left, 'characters': sum(s['characters'] for s in slides)}


# ---------- cards ----------

def stamp(*paths):
    return '|'.join(f'{p.name}:{p.stat().st_size}:{int(p.stat().st_mtime)}' for p in paths if p.exists())


def cached_card(dest, key_parts, make, cache=CARD_CACHE):
    """A card is the same on every video in a language and takes seconds to draw: keep it, keyed on what makes it."""
    key = hashlib.sha256('\x00'.join(map(str, key_parts)).encode()).hexdigest()[:32]
    dest, hit = Path(dest), Path(cache) / f'{key}.mp4'
    dest.parent.mkdir(parents=True, exist_ok=True)
    if hit.is_file() and hit.stat().st_size > 0:
        shutil.copyfile(hit, dest)
        os.utime(hit)
        return True
    make()
    if not (dest.is_file() and dest.stat().st_size > 0):
        raise Refused(f'{dest.name} could not be made')
    hit.parent.mkdir(parents=True, exist_ok=True)
    part = hit.with_suffix('.part')
    shutil.copyfile(dest, part)
    part.replace(hit)
    return False


def logo_command(dest, rules):
    """assemble.py's logo card command (LOGO_PINS), with its W, H and FPS."""
    W, H, FPS = rules['W'], rules['H'], rules['FPS']
    logo_filter = (f"color=white:s={W}x{H}:r={FPS}:d={LOGO_HOLD}[bg];"
                   f"[0:v]format=rgba,colorkey=0xfdfdfd:0.06:0.08,scale={int(W * 0.72)}:-2[lg];"
                   f"[bg][lg]overlay=(W-w)/2:(H-h)/2:shortest=1,format=yuv420p[v]")
    return ['ffmpeg', '-y', '-loop', '1', '-framerate', str(FPS), '-i', str(LOGO_PNG),
            '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
            '-filter_complex', logo_filter,
            '-map', '[v]', '-map', '1:a', '-t', str(LOGO_HOLD),
            '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-c:a', 'aac', '-b:a', '192k', str(dest)]


def make_cards(assets, language, rules, *, run=subprocess.run, support=None, cache=CARD_CACHE):
    """<assets>/cards/logo_card.mp4 and support_card.mp4, as the classic render makes them."""
    cards = Path(assets) / 'cards'
    logo, sup = cards / 'logo_card.mp4', cards / 'support_card.mp4'
    if not LOGO_PNG.exists():
        raise Refused('assets/academy_logo.png is missing, so the logo card could not be made')
    cmd = logo_command(logo, rules)
    cached_card(logo, ['logo', stamp(LOGO_PNG), cmd[cmd.index('-filter_complex') + 1]], lambda: run(cmd, check=True, capture_output=True), cache)
    if support is None:
        from . import title_card
        support = title_card.generate_support_card_video
    code = hashlib.sha256((ROOT / 'renderer' / 'title_card.py').read_bytes()).hexdigest()
    fonts = [ROOT / 'assets' / 'fonts' / f'Satoshi-{w}.otf' for w in ('Bold', 'Medium')]
    cached_card(sup, ['support', code, stamp(MUSIC, *fonts), language],
                lambda: support(sup, music_path=MUSIC if MUSIC.exists() else None, language=language), cache)
    return {'logo': 'assets/cards/logo_card.mp4', 'support': 'assets/cards/support_card.mp4'}


def module_label(module, language):
    """The badge above the title as title_card.py words it in this language ('' = the Hadrius Academy badge)."""
    if not module or str(module).strip().lower() == 'other':
        return ''
    from . import title_card
    return title_card.localize_module(str(module).strip(), language)


def voice_filter(voice):
    """The treble lift assemble applies to this voice at mix time (renderer/tts.py voice_filter)."""
    os.environ['NARRATION_VOICE'] = voice   # tts.py reads its voice once, when it is first imported
    sys.path.insert(0, str(ROOT / 'renderer'))
    import tts
    if tts.ELEVEN_VOICE != tp.voice_id(voice):
        raise Refused('the narration settings were loaded for another voice. Build this video again.')
    return tts.voice_filter('el')


# ---------- the whole build ----------

def build(req, *, provide=tp.provide_take, credits=mv.elevenlabs_credits, cache=mv.CACHE, duration=audio_rebuild.ffprobe_duration,
          filter_for=voice_filter, run=subprocess.run, support=None, card_cache=CARD_CACHE, progress=say, wait=time.sleep):
    voice, language = req.get('voice'), (req.get('language') or 'en').strip().lower()
    require_elevenlabs(voice)
    steps = req.get('steps') or []
    if not steps:
        raise Refused('the recording has no captured steps')
    spend_file, recording_id, build_id = req.get('spendFile'), req.get('recordingId'), req.get('buildId')
    if not (isinstance(spend_file, str) and spend_file and isinstance(recording_id, str) and RECORDING_ID.match(recording_id)
            and isinstance(build_id, str) and DRAFT_ID.match(build_id)):
        raise Refused('the build request has no spend journal, recording id or build id. Nothing was voiced.')
    max_characters = req.get('maxCharacters')
    assets = Path(req['dir']) / 'assets'
    Path(req['dir']).mkdir(parents=True, exist_ok=True)
    (Path(req['dir']) / 'worker.json').write_text(json.dumps({'pid': os.getpid()}))   # the caller's recovery checks this
    try:
        classic_rules()
        drawer = fx_draw.load(out_dir=assets, tmp_dir=assets / '_tmp', needs_drawn_highlight=True)
    except ValueError as e:
        raise Refused(f'the classic renderer changed ({e}), and this build copies its rules. Update renderer/motion_build.py first. Nothing was voiced.') from None
    rules = drawer.constants
    try:
        progress('phase: Fitting screenshots')
        drawn = req.get('drawnSources') or {}
        if not isinstance(drawn, dict) or any(k not in {s.get('id') for s in steps} for k in drawn):
            raise Refused('the build request names a drawn screen that is not one of its slides. Nothing was voiced.')
        slides = fit_slides(steps, req['recordingDir'], drawer, captions_from_narration=bool(req.get('captionsFromNarration')), progress=progress,
                            drawn_sources=drawn, project_dir=req['dir'])
    finally:
        shutil.rmtree(assets / '_tmp', ignore_errors=True)
    progress('phase: Making the logo and support cards')
    cards = make_cards(assets, language, rules, run=run, support=support, cache=card_cache)
    chosen_filter = filter_for(voice) if any((s.get('narration') or '').strip() for s in slides) else ''
    label = module_label(req.get('module'), language)
    progress('phase: Voicing narration')
    credits = patient_credits(credits, wait=wait)
    paid = journaled_provider(provide, file=spend_file, recording_id=recording_id, build_id=build_id, credits=credits, progress=progress)
    spent = voice_slides(slides, voice, assets, rules, provide=paid, credits=credits, cache=cache, duration=duration, progress=progress,
                         max_characters=max_characters)
    return {'voice': voice, 'model': spent['model'], 'voiceFilter': chosen_filter,
            'creditsBefore': spent['creditsBefore'], 'characters': spent['characters'], 'moduleLabel': label,
            'slides': slides, 'cards': cards}


def main():
    req = json.load(sys.stdin)
    os.environ['NARRATION_VOICE'] = str(req.get('voice') or '')   # before anything imports tts.py
    try:
        out = build(req)
    except Refused as e:
        print(json.dumps({'ok': False, 'error': str(e)}))
        return 2
    except tp.TakeRejected as e:
        print(json.dumps({'ok': False, 'error': f'{e.code}: {e.detail}'}))
        return 2
    except Exception as e:   # one JSON line even for an unexpected failure; the caller then reads the journal
        print(json.dumps({'ok': False, 'error': f'the build stopped ({type(e).__name__}: {str(e)[:300]})'}))
        return 2
    print(json.dumps({'ok': True, **out}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
