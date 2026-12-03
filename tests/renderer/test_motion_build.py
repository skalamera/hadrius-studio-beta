"""renderer.motion_build: a draft project's slides, takes and cards, made the way the classic render makes them.
Synthetic: small PNGs, a fake take provider, a fake balance and fake card generators (no network, no credits, no
ffmpeg). assemble.py and tts.py are read, never imported."""
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from PIL import Image

from renderer import motion_build as mb
from renderer import motion_voice as mv
from renderer import take_provider as tp

VOICE = 'el:vTckqxNLVCsRq5sZsOrw'
LINE = 'Open the list.'
BOX = {'x': 10, 'y': 20, 'w': 30, 'h': 40}


def name(text):
    return tp.cache_name(text, VOICE[3:], tp.default_model())


def size(path):
    with Image.open(path) as im:
        return im.size


def step(n, narration, size=(400, 300), bbox=None):
    s = {'id': f's{n:02d}', 'index': n - 1, 'action': 'click' if bbox else 'navigate', 'route': '/marketing',
         'media': {'pre': f'step_{n}.png'}, 'narration': narration, 'caption': narration}
    if bbox:   # the recorder measures in CSS pixels; these captures are 2x
        s['target'] = {'role': 'button', 'name': 'Save', 'hint': {'bbox': bbox, 'viewport': {'w': size[0] // 2, 'h': size[1] // 2}}}
    return s


class BuildTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(); self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.rec, self.dir, self.cache, self.cards = (self.root / n for n in ('rec', 'draft', 'tts', 'cards'))
        self.rec.mkdir(); self.cache.mkdir()
        self.spend = self.root / 'spend' / 'rec-1.json'   # the journal lives under this test's temporary root only
        self.calls, self.progress, self.made = [], [], []
        self.addCleanup(os.environ.pop, 'NARRATION_STRICT', None); os.environ.pop('NARRATION_STRICT', None)

    def capture(self, n, size=(400, 300)):
        Image.new('RGB', size, (240, 240, 250)).save(self.rec / f'step_{n}.png')

    def provide(self, text, voice, job_dir, *, tag):
        self.calls.append({'text': text, 'voice': voice, 'tag': tag, 'strict': os.environ.get('NARRATION_STRICT')})
        dest = Path(job_dir) / 'takes' / f'{tag}-{name(text)}'
        dest.parent.mkdir(parents=True, exist_ok=True); dest.write_bytes(b'ID3 take')
        return {'path': str(dest), 'cached': False, 'characters': len(text)}

    def run_ffmpeg(self, cmd, **kw):
        self.made.append(('logo', cmd)); Path(cmd[-1]).write_bytes(b'logo clip')

    def support(self, dest, music_path=None, language='en'):
        self.made.append(('support', language)); Path(dest).write_bytes(b'support clip')

    def no_balance_check(self):
        raise AssertionError('the balance was read for a build that costs nothing')

    def build(self, steps, credits=lambda: 5000, voice=VOICE, language='en', module='Marketing', provide=None, into=None, wait=lambda _: None, **extra):
        req = {'dir': str(into or self.dir), 'recordingDir': str(self.rec), 'voice': voice, 'language': language, 'module': module, 'steps': steps,
               'spendFile': str(self.spend), 'recordingId': 'rec-1', 'buildId': 'd0123456789ab', **extra}
        return mb.build(req, provide=provide or self.provide, credits=credits, cache=self.cache, duration=lambda p: 2.9257, filter_for=lambda v: '',
                        run=self.run_ffmpeg, support=self.support, card_cache=self.cards, progress=self.progress.append, wait=wait)

    def journal(self):
        return json.loads(self.spend.read_text())['entries'] if self.spend.exists() else []

    def test_a_capture_is_fitted_to_16_9_and_its_box_moves_with_it(self):
        self.capture(1); self.capture(2, (320, 180))
        a, b = self.build([step(1, '', bbox=BOX), step(2, '', (320, 180), BOX)], credits=self.no_balance_check)['slides']
        # 400x300 at 2x: the box doubles, the image gains 66 px of its own edge colour on each side, the box moves by 66.
        self.assertEqual((a['image'], a['target'], a['viewport']), ('assets/slides/s01.png', {'x': 86, 'y': 40, 'width': 60, 'height': 80}, {'width': 533, 'height': 300}))
        self.assertEqual(size(self.dir / a['image']), (533, 300))
        self.assertEqual(size(self.rec / 'step_1.png'), (400, 300))   # the recording itself is never changed
        self.assertEqual((b['target'], b['viewport']), ({'x': 20, 'y': 40, 'width': 60, 'height': 80}, {'width': 320, 'height': 180}))
        self.assertEqual((a['audio'], a['dur']), (None, 1.9))

    def test_every_line_is_voiced_in_the_chosen_voice_and_lengths_follow_the_classic_rule(self):
        self.capture(1); self.capture(2)
        out = self.build([step(1, f' {LINE} '), step(2, '')])
        a, b = out['slides']
        self.assertEqual(self.calls, [{'text': LINE, 'voice': VOICE, 'tag': 's01', 'strict': '1'}])
        self.assertEqual((a['audio'], a['audioDur'], a['dur'], a['characters'], a['cached']), (f'assets/takes/s01-{name(LINE)}', 2.926, 4.826, len(LINE), False))
        self.assertTrue((self.dir / a['audio']).is_file())
        self.assertEqual((b['audio'], b['audioDur'], b['dur']), (None, 0, 1.9))
        self.assertEqual((out['voice'], out['characters'], out['creditsBefore']), (VOICE, len(LINE), 5000))
        self.assertNotIn('NARRATION_STRICT', os.environ)

    def test_no_credits_refuses_before_anything_is_voiced(self):
        self.capture(1)
        with self.assertRaises(mv.Refused) as e:
            self.build([step(1, LINE)], credits=lambda: 3)
        self.assertIn(f"ElevenLabs has 3 characters left and this video's narration needs {len(LINE)}. Nothing was voiced.", str(e.exception))
        self.assertEqual(self.calls, [])
        self.assertFalse((self.dir / 'assets' / 'takes').exists())

    def test_a_line_the_voice_cannot_say_stops_the_build(self):
        self.capture(1)

        def fails(text, voice, job_dir, *, tag):
            raise tp.TakeRejected('voice_unavailable', {'reason': 'tts_failed', 'stderr_tail': 'RuntimeError: strict narration: the picked voice failed: el: HTTP Error 401'})
        with self.assertRaises(mv.Refused) as e:
            self.build([step(1, LINE)], provide=fails)
        self.assertIn('ElevenLabs could not voice s01', str(e.exception))

    def test_only_an_elevenlabs_voice_is_accepted_and_nothing_is_made_for_another(self):
        self.capture(1)
        for voice in ('vs:4bfebca6', 'mac:Samantha', ''):
            with self.assertRaises(mv.Refused):
                self.build([step(1, LINE)], voice=voice, credits=self.no_balance_check)
        self.assertEqual((self.calls, self.made, self.dir.exists()), ([], [], False))

    def test_a_missing_or_unreadable_capture_stops_before_anything_is_spent(self):
        self.capture(1)
        with self.assertRaises(mv.Refused) as e:
            self.build([step(1, LINE), step(2, LINE)], credits=self.no_balance_check)
        self.assertIn('the screenshot for step 2 is not on this Mac', str(e.exception))
        (self.rec / 'step_2.png').write_bytes(b'not a picture')
        with self.assertRaises(mv.Refused) as e:
            self.build([step(1, LINE), step(2, LINE)], credits=self.no_balance_check)
        self.assertIn('the screenshot for step 2 could not be read', str(e.exception))
        self.assertEqual(self.calls, [])

    def test_a_drawn_screen_named_by_the_builder_is_fitted_like_a_capture(self):
        # M5 Task 12: Node writes the drawing to <draft>/assets/drawn/<sha>.png and names it in drawnSources.
        self.capture(1)
        sha = 'a' * 64
        (self.dir / 'assets' / 'drawn').mkdir(parents=True)
        Image.new('RGB', (320, 180), (250, 250, 250)).save(self.dir / 'assets' / 'drawn' / f'{sha}.png')
        drawn = {**step(2, '', (320, 180), BOX), 'media': {'pre': f'{sha}.png'}, 'capture': False, 'drawn': True}
        drawn['target'] = {'bbox': BOX, 'viewport': {'w': 320, 'h': 180}}
        a, b = self.build([step(1, ''), drawn], credits=self.no_balance_check, drawnSources={'s02': f'assets/drawn/{sha}.png'})['slides']
        self.assertEqual((b['image'], b['target'], b['viewport']), ('assets/slides/s02.png', {'x': 10, 'y': 20, 'width': 30, 'height': 40}, {'width': 320, 'height': 180}))
        self.assertFalse((self.rec / f'{sha}.png').exists())   # never read from (or written to) the recording

    def test_a_drawn_source_must_be_a_builder_named_file_inside_the_draft(self):
        self.capture(1); self.capture(2)
        for bad in ('../rec/step_2.png', 'assets/drawn/x.png', '/etc/passwd', 'assets/drawn/' + 'b' * 64 + '.png'):
            with self.assertRaises(mv.Refused) as e:
                self.build([step(1, ''), step(2, '')], credits=self.no_balance_check, drawnSources={'s02': bad})
            self.assertIn('drawn screen for step 2', str(e.exception))
        with self.assertRaises(mv.Refused) as e:
            self.build([step(1, '')], credits=self.no_balance_check, drawnSources={'s09': 'assets/drawn/' + 'c' * 64 + '.png'})
        self.assertIn('not one of its slides', str(e.exception))
        self.assertEqual(self.calls, [])

    def test_a_line_already_in_the_cache_costs_nothing(self):
        self.capture(1)
        (self.cache / name(LINE)).write_bytes(b'ID3 cached take')
        out = self.build([step(1, LINE)], credits=self.no_balance_check)
        self.assertEqual((self.calls, out['characters'], out['slides'][0]['cached']), ([], 0, True))
        self.assertEqual((self.dir / out['slides'][0]['audio']).read_bytes(), b'ID3 cached take')

    def test_cards_come_from_the_classic_generators_once_and_in_the_video_language(self):
        self.capture(1)
        out = self.build([step(1, '')], credits=self.no_balance_check, module='Testing program')
        (kind, cmd), sup = self.made
        self.assertEqual((kind, sup, out['cards'], out['moduleLabel']), ('logo', ('support', 'en'), {'logo': 'assets/cards/logo_card.mp4', 'support': 'assets/cards/support_card.mp4'}, 'Testing program'))
        self.assertIn('colorkey=0xfdfdfd:0.06:0.08,scale=1382:-2', cmd[cmd.index('-filter_complex') + 1])
        self.assertEqual((cmd[cmd.index('-t') + 1], Path(cmd[-1])), ('2.5', self.dir / 'assets' / 'cards' / 'logo_card.mp4'))
        again = self.build([step(1, '')], credits=self.no_balance_check, into=self.root / 'second')   # same cards: copied, not made again
        self.assertEqual(len(self.made), 2)
        self.assertEqual((self.root / 'second' / again['cards']['support']).read_bytes(), b'support clip')
        es = self.build([step(1, '')], credits=self.no_balance_check, language='es', module='Testing program', into=self.root / 'third')
        self.assertEqual((self.made[-1], es['moduleLabel'], len(self.made)), (('support', 'es'), 'Programa de pruebas', 3))
        self.assertEqual(self.build([step(1, '')], credits=self.no_balance_check, module='Other', into=self.root / 'fourth')['moduleLabel'], '')

    def test_what_is_copied_from_assemble_is_pinned_and_progress_names_each_phase(self):
        mb.classic_rules()
        changed = self.root / 'assemble.py'
        changed.write_text(mb.ASSEMBLE.read_text().replace('LOGO_HOLD = 2.5', 'LOGO_HOLD = 3'))
        with self.assertRaises(ValueError):
            mb.classic_rules(changed)
        self.capture(1)
        self.build([step(1, LINE)])
        self.assertEqual(self.progress, ['phase: Fitting screenshots', 'slides 1/1', 'phase: Making the logo and support cards', 'phase: Voicing narration',
                                         f'need {len(LINE)} left 5000', 'spent 0 unresolved 1', f'spent {len(LINE)} unresolved 0', 'lines 1/1'])


    # ---------- Task 6.1: journaled provider and strict balance ----------

    def test_an_unknown_balance_refuses_before_the_provider(self):
        self.capture(1)
        for unknown in (lambda: None, lambda: -1, lambda: 12.5, lambda: True):
            with self.assertRaises(mv.Refused) as e:
                self.build([step(1, LINE)], credits=unknown)
            self.assertIn('the ElevenLabs balance could not be checked', str(e.exception))
        self.assertEqual((self.calls, self.journal()), ([], []))

    def test_every_paid_line_is_journaled_and_its_receipt_reaches_the_slide(self):
        self.capture(1); self.capture(2)
        out = self.build([step(1, LINE), step(2, 'Save it.')])
        entries = self.journal()
        self.assertEqual([(e['sceneId'], e['status'], e['characters'], e['expectedCharacters'], e['buildId']) for e in entries],
                         [('s01', 'committed', len(LINE), len(LINE), 'd0123456789ab'), ('s02', 'committed', 8, 8, 'd0123456789ab')])
        self.assertEqual([s['operationId'] for s in out['slides']], [e['operationId'] for e in entries])
        self.assertTrue((self.root / 'spend' / 'rec-1.lock').exists())

    def test_a_later_failure_keeps_the_first_receipt_and_an_uncertain_second_attempt(self):
        self.capture(1); self.capture(2)

        def second_fails(text, voice, job_dir, *, tag):
            if tag == 's02':
                raise tp.TakeRejected('voice_unavailable', {'reason': 'tts_timeout'})
            return self.provide(text, voice, job_dir, tag=tag)
        with self.assertRaises(mv.Refused):
            self.build([step(1, LINE), step(2, 'Save it.')], provide=second_fails)
        self.assertEqual([(e['status'], e['characters']) for e in self.journal()], [('committed', len(LINE)), ('uncertain', None)])
        self.assertEqual(self.progress[-1], f'spent {len(LINE)} unresolved 1')
        self.assertNotIn('NARRATION_STRICT', os.environ)   # restored after the failure too
        calls = len(self.calls)
        with self.assertRaises(mv.Refused) as e:   # an unresolved charge blocks the next paid attempt
            self.build([step(1, 'A different line.')], into=self.root / 'again')
        self.assertIn('could not be confirmed', str(e.exception))
        self.assertEqual(len(self.calls), calls)

    def test_a_journal_that_cannot_be_written_means_the_provider_is_never_called(self):
        self.capture(1)
        with mock.patch.object(mb, 'durable_json', side_effect=OSError('disk full')):
            with self.assertRaises(OSError):
                self.build([step(1, LINE)])
        self.assertEqual((self.calls, self.journal()), ([], []))
        self.assertNotIn('NARRATION_STRICT', os.environ)

    def test_a_corrupt_or_foreign_journal_refuses_before_the_provider(self):
        self.capture(1)
        self.spend.parent.mkdir(parents=True)
        self.spend.write_text('{not json')
        with self.assertRaises(mv.Refused) as e:
            self.build([step(1, LINE)])
        self.assertIn('could not be read', str(e.exception))
        self.spend.write_text(json.dumps({'version': 1, 'recordingId': 'rec-2', 'entries': []}))
        with self.assertRaises(mv.Refused) as e:
            self.build([step(1, LINE)], into=self.root / 'b')
        self.assertIn('another recording', str(e.exception))
        self.assertEqual(self.calls, [])

    def test_a_receipt_above_its_preflight_is_held_as_uncertain(self):
        self.capture(1)

        def overcharges(text, voice, job_dir, *, tag):
            rec = self.provide(text, voice, job_dir, tag=tag)
            return {**rec, 'characters': rec['characters'] + 1}
        with self.assertRaises(mv.Refused):
            self.build([step(1, LINE)], provide=overcharges)
        self.assertEqual([(e['status'], e['characters']) for e in self.journal()], [('uncertain', None)])

    def test_a_balance_that_drops_between_lines_stops_before_the_next_line(self):
        self.capture(1); self.capture(2)
        left = iter([5000, 5000, 3])
        with self.assertRaises(mv.Refused) as e:
            self.build([step(1, LINE), step(2, 'Save it.')], credits=lambda: next(left))
        self.assertIn('ElevenLabs has 3 characters left and the next line needs', str(e.exception))
        self.assertEqual(([c['tag'] for c in self.calls], [e['status'] for e in self.journal()]), (['s01'], ['committed']))

    def test_the_character_cap_is_checked_and_never_raised(self):
        self.capture(1)
        for cap in (len(LINE) - 1, 'many', -1, True):
            with self.assertRaises(mv.Refused):
                self.build([step(1, LINE)], maxCharacters=cap)
        self.assertEqual(self.calls, [])
        self.assertEqual(self.build([step(1, LINE)], maxCharacters=len(LINE) + 50)['characters'], len(LINE))

    def test_a_cached_only_build_reads_no_balance_and_writes_no_journal(self):
        self.capture(1)
        (self.cache / name(LINE)).write_bytes(b'ID3 cached take')
        out = self.build([step(1, LINE)], credits=self.no_balance_check)
        self.assertEqual((self.calls, self.journal(), out['slides'][0].get('operationId')), ([], [], None))

    def test_the_request_must_name_its_journal_recording_and_build(self):
        self.capture(1)
        for missing in ('spendFile', 'recordingId', 'buildId'):
            with self.assertRaises(mv.Refused):
                self.build([step(1, LINE)], **{missing: ''})
        self.assertEqual(self.calls, [])

    def test_the_worker_pid_is_left_in_the_work_folder_for_recovery(self):
        self.capture(1)
        self.build([step(1, '')], credits=self.no_balance_check)
        self.assertEqual(json.loads((self.dir / 'worker.json').read_text()), {'pid': os.getpid()})

    def test_main_prints_one_json_line_and_exits_2_on_a_refusal(self):
        import io
        stdin = io.StringIO(json.dumps({'dir': str(self.dir), 'voice': 'mac:Samantha', 'steps': []}))
        with mock.patch('sys.stdin', stdin), mock.patch('sys.stdout', new_callable=io.StringIO) as out:
            code = mb.main()
        self.assertEqual(code, 2)
        self.assertFalse(json.loads(out.getvalue().strip())['ok'])


class PatientBalanceTest(unittest.TestCase):
    """One slow or rate-limited balance answer must not stop a build: the read is retried, then refused plainly."""

    def test_a_balance_read_that_fails_once_is_retried(self):
        answers, waits = iter([None, 4200]), []
        read = mb.patient_credits(lambda: next(answers), wait=waits.append)
        self.assertEqual(read(), 4200)
        self.assertEqual(waits, [1])

    def test_an_exception_counts_as_a_failed_read(self):
        def flaky(state={'n': 0}):
            state['n'] += 1
            if state['n'] == 1:
                raise OSError('timed out')
            return 900
        self.assertEqual(mb.patient_credits(flaky, wait=lambda _: None)(), 900)

    def test_a_balance_that_never_reads_is_unknown_after_four_tries(self):
        calls, waits = [], []
        read = mb.patient_credits(lambda: calls.append(1), wait=waits.append)
        self.assertIsNone(read())
        self.assertEqual((len(calls), waits), (4, [1, 2, 4]))

    def test_a_no_key_refusal_is_not_retried(self):
        calls = []
        def no_key():
            calls.append(1)
            raise mv.Refused('there is no ELEVENLABS_API_KEY in .env on this machine')
        with self.assertRaises(mv.Refused):
            mb.patient_credits(no_key, wait=lambda _: None)()
        self.assertEqual(len(calls), 1)

    def test_a_failed_read_mid_run_uses_the_last_read_minus_what_was_spent(self):
        with tempfile.TemporaryDirectory() as tmp:
            answers = iter([1000, None, None])
            chars = len(mb.tp.tts_port()['normalize'](LINE.strip()))
            provide = mb.journaled_provider(lambda *a, **kw: {'characters': chars, 'cached': False}, file=Path(tmp) / 'spend.json',
                                            recording_id='rec-1', build_id='d0123456789ab', credits=lambda: next(answers), progress=lambda _: None)
            provide(LINE, VOICE, Path(tmp), tag='s01')          # read 1000
            provide(LINE, VOICE, Path(tmp), tag='s02')          # read fails: 1000 - chars is used
            doc = json.loads((Path(tmp) / 'spend.json').read_text())
            self.assertEqual([e['status'] for e in doc['entries']], ['committed', 'committed'])

    def test_the_estimate_still_refuses_when_it_is_too_small(self):
        with tempfile.TemporaryDirectory() as tmp:
            chars = len(mb.tp.tts_port()['normalize'](LINE.strip()))
            answers = iter([chars + 1, None])
            provide = mb.journaled_provider(lambda *a, **kw: {'characters': chars, 'cached': False}, file=Path(tmp) / 'spend.json',
                                            recording_id='rec-1', build_id='d0123456789ab', credits=lambda: next(answers), progress=lambda _: None)
            provide(LINE, VOICE, Path(tmp), tag='s01')
            with self.assertRaises(mb.Refused) as e:
                provide(LINE, VOICE, Path(tmp), tag='s02')
            self.assertIn('1 characters left', str(e.exception))

    def test_an_unreadable_balance_mid_build_says_so_and_names_no_shortage(self):
        with tempfile.TemporaryDirectory() as tmp:
            provide = mb.journaled_provider(lambda *a, **kw: None, file=Path(tmp) / 'spend.json', recording_id='rec-1',
                                            build_id='d0123456789ab', credits=lambda: None, progress=lambda _: None)
            with self.assertRaises(mb.Refused) as e:
                provide(LINE, VOICE, Path(tmp), tag='s01')
            self.assertIn('ElevenLabs balance could not be read', str(e.exception))
            self.assertNotIn('too small', str(e.exception))

    def test_build_retries_the_balance_between_lines(self):
        t = BuildTest('test_a_balance_that_drops_between_lines_stops_before_the_next_line')
        t.setUp()
        t.capture(1); t.capture(2)
        left = iter([5000, 5000, None, 5000])   # the read before s02 fails once, then answers
        t.build([step(1, LINE), step(2, 'Save it.')], credits=lambda: next(left), wait=lambda _: None)
        self.assertEqual([c['tag'] for c in t.calls], ['s01', 's02'])
        self.assertEqual([e['status'] for e in t.journal()], ['committed', 'committed'])
        t.doCleanups()


class JournalBoundaryTest(unittest.TestCase):
    def test_unknown_balance_never_calls_the_provider(self):
        with tempfile.TemporaryDirectory() as tmp:
            calls = []
            provide = mb.journaled_provider(lambda *a, **kw: calls.append(a), file=Path(tmp) / 'spend.json',
                                            recording_id='rec-1', build_id='d0123456789ab', credits=lambda: None,
                                            progress=lambda _: None)
            with self.assertRaises(mb.Refused):
                provide(LINE, VOICE, Path(tmp), tag='s01')
            self.assertEqual(calls, [])
            self.assertFalse((Path(tmp) / 'spend.json').exists())

    def test_a_later_failure_keeps_the_first_receipt_and_the_uncertain_intent(self):
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp) / 'spend.json'
            def fake(text, voice, job_dir, *, tag):
                if tag == 's02':
                    raise tp.TakeRejected('voice_unavailable', {'reason': 'timeout_after_request'})
                return {'path': str(Path(tmp) / 'take.mp3'), 'characters': len(text), 'cached': False}
            provide = mb.journaled_provider(fake, file=file, recording_id='rec-1', build_id='d0123456789ab',
                                            credits=lambda: 5000, progress=lambda _: None)
            one = provide(LINE, VOICE, Path(tmp), tag='s01')
            with self.assertRaises(tp.TakeRejected):
                provide(LINE, VOICE, Path(tmp), tag='s02')
            entries = json.loads(file.read_text())['entries']
            self.assertEqual([e['status'] for e in entries], ['committed', 'uncertain'])
            self.assertEqual(entries[0]['operationId'], one['operationId'])
            self.assertEqual(entries[0]['characters'], len(LINE))
            self.assertIsNone(entries[1]['characters'])
            with self.assertRaises(mb.Refused):
                provide(LINE, VOICE, Path(tmp), tag='s03')

    def test_a_second_builder_holding_the_lock_is_refused(self):
        import fcntl
        with tempfile.TemporaryDirectory() as tmp:
            file, calls = Path(tmp) / 'spend.json', []
            provide = mb.journaled_provider(lambda *a, **kw: calls.append(a), file=file, recording_id='rec-1',
                                            build_id='d0123456789ab', credits=lambda: 5000, progress=lambda _: None)
            with file.with_suffix('.lock').open('a+') as other:
                fcntl.flock(other.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                with self.assertRaises(mb.Refused) as e:
                    provide(LINE, VOICE, Path(tmp), tag='s01')
            self.assertIn('another build is voicing this recording', str(e.exception))
            self.assertEqual(calls, [])


if __name__ == '__main__':
    unittest.main()
