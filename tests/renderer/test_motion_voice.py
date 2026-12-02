"""renderer.motion_voice: an edited Motion narration line is voiced again only in the voice the video's other
lines were made with, and only when ElevenLabs can pay for it. Synthetic: a fake take provider and a fake balance
(no network, no credits); cache names come from the real tts.py port (read-only)."""
import json
import os
import tempfile
import unittest
from pathlib import Path

from renderer import motion_voice as mv
from renderer import take_provider as tp

VOICE = 'el:ZoiZ8fuDWInAcwPXaVeq'
OTHER_ID = 'vTckqxNLVCsRq5sZsOrw'
LINE = "Let's open an existing risk so we can review it."


def name(text, voice_id=VOICE[3:]):
    return tp.cache_name(text, voice_id, tp.default_model())


class RevoiceTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(); self.addCleanup(tmp.cleanup)
        self.cache, self.dir = Path(tmp.name) / 'cache', Path(tmp.name) / 'motion'
        self.cache.mkdir()
        self.calls = []
        self.addCleanup(os.environ.pop, 'NARRATION_STRICT', None); os.environ.pop('NARRATION_STRICT', None)

    def provide(self, text, voice, job_dir, *, tag):
        self.calls.append({'text': text, 'voice': voice, 'tag': tag, 'strict': os.environ.get('NARRATION_STRICT')})
        dest = Path(job_dir) / 'takes' / f'{tag}-{name(text)}'
        dest.parent.mkdir(parents=True, exist_ok=True); dest.write_bytes(b'ID3 new take')
        return {'path': str(dest), 'cached': False, 'characters': len(text)}

    def run_it(self, lines, reference=(), voice=VOICE, credits=lambda: 1000, provide=None, dry=False, max_characters=None, require_balance=False):
        return mv.revoice({'voice': voice, 'dir': str(self.dir), 'lines': lines, 'reference': list(reference),
                           'dry': dry, 'maxCharacters': max_characters, 'requireBalance': require_balance},
                          provide=provide or self.provide, credits=credits, cache=self.cache)

    def no_balance_check(self):
        raise AssertionError('the balance was read for a line that costs nothing')

    def test_a_line_is_voiced_in_the_video_voice_and_nothing_else_may_speak(self):
        ref = [{'id': 's01', 'text': 'We start in the Risk Register.', 'audio': f'/cache/{name("We start in the Risk Register.")}'}]
        out = self.run_it([{'id': 's03', 'text': f'  {LINE} '}], ref)
        self.assertEqual(self.calls, [{'text': LINE, 'voice': VOICE, 'tag': 's03', 'strict': '1'}])
        self.assertEqual(out['takes'], [{'id': 's03', 'path': str(self.dir / 'takes' / f's03-{name(LINE)}'), 'cached': False, 'characters': len(LINE)}])
        self.assertEqual(out['creditsBefore'], 1000)
        self.assertNotIn('NARRATION_STRICT', os.environ)

    def test_no_credits_refuses_before_anything_is_voiced(self):
        with self.assertRaises(mv.Refused) as e:
            self.run_it([{'id': 's03', 'text': LINE}], credits=lambda: 0)
        self.assertIn(f'ElevenLabs has 0 characters left and the edited narration needs {len(LINE)}', str(e.exception))
        self.assertEqual(self.calls, [])
        self.assertFalse(self.dir.exists())

    def test_credits_must_cover_every_edited_line_or_none_is_voiced(self):
        with self.assertRaises(mv.Refused) as e:
            self.run_it([{'id': 's03', 'text': LINE}, {'id': 's05', 'text': LINE + ' Then score it.'}], credits=lambda: len(LINE) + 5)
        self.assertIn('Nothing was voiced', str(e.exception))
        self.assertEqual(self.calls, [])

    def test_an_unreadable_balance_still_tries_and_a_provider_failure_stops_the_render(self):
        def fails(text, voice, job_dir, *, tag):
            raise tp.TakeRejected('voice_unavailable', {'reason': 'tts_failed', 'stderr_tail': 'RuntimeError: strict narration: the picked voice failed: el: HTTP Error 401'})
        with self.assertRaises(mv.Refused) as e:
            self.run_it([{'id': 's03', 'text': LINE}], credits=lambda: None, provide=fails)
        self.assertIn('ElevenLabs could not voice s03', str(e.exception))
        self.assertIn('strict narration: the picked voice failed', str(e.exception))

    def test_a_line_already_in_the_cache_costs_nothing(self):
        (self.cache / name(LINE)).write_bytes(b'ID3 cached take')
        out = self.run_it([{'id': 's03', 'text': LINE}], credits=self.no_balance_check)
        self.assertEqual(self.calls, [])
        take = out['takes'][0]
        self.assertEqual((take['cached'], take['characters']), (True, 0))
        self.assertEqual(Path(take['path']).read_bytes(), b'ID3 cached take')
        self.assertEqual(Path(take['path']).parent, self.dir / 'takes')

    def test_a_video_whose_other_lines_are_in_another_voice_is_refused(self):
        ref = [{'id': 's01', 'text': 'We start in the Risk Register.', 'audio': f'/cache/{name("We start in the Risk Register.", OTHER_ID)}'}]
        with self.assertRaises(mv.Refused) as e:
            self.run_it([{'id': 's03', 'text': LINE}], ref, credits=self.no_balance_check)
        self.assertIn('the takes for s01 were not made with that voice', str(e.exception))
        self.assertEqual(self.calls, [])

    def test_an_earlier_new_take_counts_as_the_video_voice(self):
        ref = [{'id': 's03', 'text': LINE, 'audio': f'out/_motion/x/takes/s03-{name(LINE)}'}]
        self.run_it([{'id': 's05', 'text': 'Now set the score.'}], ref)
        self.assertEqual([c['tag'] for c in self.calls], ['s05'])

    def test_only_an_elevenlabs_voice_is_voiced_again(self):
        for voice in ('vs:4bfebca6', 'mac:Samantha', ''):
            with self.assertRaises(mv.Refused):
                self.run_it([{'id': 's03', 'text': LINE}], voice=voice, credits=self.no_balance_check)
        self.assertEqual(self.calls, [])

    def test_a_dry_run_counts_the_characters_and_voices_nothing(self):
        (self.cache / name('Already said.')).write_bytes(b'ID3 cached take')
        out = self.run_it([{'id': 's03', 'text': LINE}, {'id': 's05', 'text': 'Already said.'}], dry=True)
        self.assertEqual((out['dry'], out['need'], out['cached'], out['creditsLeft']), (True, len(LINE), ['s05'], 1000))
        self.assertEqual(self.calls, [])
        self.assertFalse(self.dir.exists())

    def test_a_dry_run_still_refuses_what_a_render_would(self):
        ref = [{'id': 's01', 'text': 'We start.', 'audio': f'/cache/{name("We start.", OTHER_ID)}'}]
        with self.assertRaises(mv.Refused):
            self.run_it([], ref, dry=True)
        with self.assertRaises(mv.Refused):
            self.run_it([{'id': 's03', 'text': LINE}], credits=lambda: 3, dry=True)

    def test_voicing_stops_at_the_confirmed_number_of_characters(self):
        with self.assertRaises(mv.Refused) as e:
            self.run_it([{'id': 's03', 'text': LINE}], max_characters=len(LINE) - 1)
        self.assertIn('were confirmed', str(e.exception))
        self.assertEqual(self.calls, [])
        self.run_it([{'id': 's03', 'text': LINE}], max_characters=len(LINE))
        self.assertEqual([c['tag'] for c in self.calls], ['s03'])

    def test_unknown_balance_cannot_spend_in_review(self):
        for dry in (True, False):
            with self.assertRaises(mv.Refused) as e:
                self.run_it([{'id': 's03', 'text': LINE}], credits=lambda: None, require_balance=True, dry=dry)
            self.assertIn('balance could not be checked', str(e.exception))
        self.assertEqual(self.calls, [])

    def test_a_one_slide_video_still_proves_its_own_old_take(self):
        # The edited line's own old take (made from its old audioText in another voice) is the only reference.
        ref = [{'id': 's01', 'text': 'Old words.', 'audio': f'out/_motion/x/assets/takes/s01-{name("Old words.", OTHER_ID)}'}]
        with self.assertRaises(mv.Refused) as e:
            self.run_it([{'id': 's01', 'text': LINE}], ref, credits=self.no_balance_check, require_balance=True)
        self.assertIn('were not made with that voice', str(e.exception))
        self.assertEqual(self.calls, [])


class WholeVideoTest(unittest.TestCase):
    """M4 decision C: price, then voice, a whole video in a voice the user picks. Strict: the confirmed number is a cap,
    an unreadable balance refuses, only ElevenLabs, never another voice, every paid call journaled durably."""

    RUN = '00000000-0000-4000-8000-00000000abcd'

    def setUp(self):
        tmp = tempfile.TemporaryDirectory(); self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.cache, self.dir = self.root / 'cache', self.root / 'motion' / 'assets'
        self.journal = self.root / 'motion' / 'voice-journal.json'
        self.cache.mkdir()
        self.calls = []
        self.addCleanup(os.environ.pop, 'NARRATION_STRICT', None); os.environ.pop('NARRATION_STRICT', None)
        # s01 already has a take in VOICE inside the project, s02 is in the TTS cache in VOICE, s03 is in neither.
        kept = self.dir / 'takes' / name('We start in the Risk Register.')
        kept.parent.mkdir(parents=True); kept.write_bytes(b'ID3 kept take')
        (self.cache / name(LINE)).write_bytes(b'ID3 cached take')
        self.lines = [{'id': 's01', 'text': 'We start in the Risk Register.', 'audio': str(kept)},
                      {'id': 's02', 'text': LINE, 'audio': '/elsewhere/n02.mp3'},
                      {'id': 's03', 'text': 'Now set the score.', 'audio': None},
                      {'id': 's04', 'text': '   ', 'audio': None}]
        self.all = sum(len(l['text']) for l in self.lines[:3])

    def provide(self, text, voice, job_dir, *, tag):
        self.calls.append({'text': text, 'voice': voice, 'tag': tag, 'strict': os.environ.get('NARRATION_STRICT')})
        dest = Path(job_dir) / 'takes' / f'{tag}-{name(text, voice[3:])}'
        dest.parent.mkdir(parents=True, exist_ok=True); dest.write_bytes(b'ID3 new take')
        return {'path': str(dest), 'cached': False, 'characters': len(text)}

    def whole(self, voice, cap, credits=lambda: 1000, provide=None, said=None, lines=None, journal=True):
        req = {'voice': voice, 'dir': str(self.dir), 'lines': self.lines if lines is None else lines, 'maxCharacters': cap}
        if journal:
            req.update(journal=str(self.journal), operationId=self.RUN)
        return mv.whole_video(req, provide=provide or self.provide, credits=credits, cache=self.cache,
                              filter_for=lambda vid: f'filter-for-{vid}', say=said)

    def entries(self):
        return json.loads(self.journal.read_text())['entries'] if self.journal.exists() else []

    def no_balance_check(self):
        raise AssertionError('the balance was read for a video that costs nothing')

    def test_the_price_is_what_is_not_already_in_that_voice(self):
        other = f'el:{OTHER_ID}'
        out = mv.price_whole_video({'voices': [VOICE, other, 'vs:4bfebca6'], 'lines': self.lines}, credits=lambda: 1000, cache=self.cache)
        self.assertEqual((out['lines'], out['creditsLeft'], len(out['voices'])), (3, 1000, 2))
        self.assertEqual(out['voices'][0], {'voice': VOICE, 'characters': len('Now set the score.'), 'kept': ['s01'], 'cached': ['s02']})
        self.assertEqual(out['voices'][1], {'voice': other, 'characters': self.all, 'kept': [], 'cached': []})
        self.assertEqual(self.calls, [])

    def test_a_lock_check_price_never_reads_the_balance(self):
        out = mv.price_whole_video({'voices': [VOICE, f'el:{OTHER_ID}'], 'lines': self.lines, 'balance': False}, credits=self.no_balance_check, cache=self.cache)
        self.assertEqual((out['creditsLeft'], out['problem']), (None, None))
        self.assertEqual(out['voices'][0]['kept'], ['s01'])

    def test_a_video_already_in_the_chosen_voice_costs_nothing(self):
        out = mv.price_whole_video({'voices': [VOICE], 'lines': self.lines[:2]}, credits=self.no_balance_check, cache=self.cache)
        self.assertEqual((out['voices'][0]['characters'], out['creditsLeft']), (0, None))
        done = self.whole(VOICE, 0, credits=self.no_balance_check, lines=self.lines[:2])
        self.assertEqual((done['kept'], done['spent'], self.calls), (['s01'], 0, []))
        self.assertEqual([(t['id'], t['cached'], t['characters']) for t in done['takes']], [('s02', True, 0)])
        self.assertEqual(Path(done['takes'][0]['path']).read_bytes(), b'ID3 cached take')
        self.assertEqual(self.entries(), [])                       # nothing paid: nothing journaled

    def test_the_whole_video_is_voiced_in_the_new_voice_under_the_confirmed_number(self):
        other, said = f'el:{OTHER_ID}', []
        out = self.whole(other, self.all, said=said.append)
        self.assertEqual([(c['tag'], c['voice'], c['strict']) for c in self.calls], [('s01', other, '1'), ('s02', other, '1'), ('s03', other, '1')])
        self.assertEqual((out['voice'], out['spent'], out['kept'], out['voiceFilter']), (other, self.all, [], f'filter-for-{OTHER_ID}'))
        self.assertEqual([Path(t['path']).parent for t in out['takes']], [self.dir / 'takes'] * 3)
        self.assertEqual(said[-1], f"[voice] 3/3 s03 {len('Now set the score.')}")
        self.assertNotIn('NARRATION_STRICT', os.environ)
        rows = self.entries()
        self.assertEqual([(e['status'], e['buildId'], e['sceneId'], e['characters']) for e in rows],
                         [('committed', self.RUN, 's01', len(self.lines[0]['text'])), ('committed', self.RUN, 's02', len(LINE)),
                          ('committed', self.RUN, 's03', len('Now set the score.'))])

    def test_nothing_is_voiced_without_the_confirmed_number_and_a_known_balance(self):
        other = f'el:{OTHER_ID}'
        for cap, credits, why in ((None, lambda: 1000, 'were confirmed'), (self.all - 1, lambda: 1000, 'were confirmed'),
                                  (True, lambda: 1000, 'were confirmed'),
                                  (self.all, lambda: None, 'could not be read'),
                                  (self.all, lambda: self.all - 1, f'ElevenLabs has {self.all - 1} characters left and voicing this video needs {self.all}')):
            with self.assertRaises(mv.Refused) as e:
                self.whole(other, cap, credits=credits)
            self.assertIn(why, str(e.exception))
            self.assertIn('Nothing was voiced', str(e.exception))
        for voice in ('vs:4bfebca6', 'mac:Samantha', '', None):
            with self.assertRaises(mv.Refused):
                self.whole(voice, 0)
        with self.assertRaises(mv.Refused) as e:
            self.whole(other, self.all, journal=False)
        self.assertIn('spend journal', str(e.exception))
        self.assertEqual(self.calls, [])
        self.assertFalse(self.journal.exists())

    def test_a_failure_part_way_reports_what_was_already_spent_and_the_charge_it_cannot_confirm(self):
        def second_fails(text, voice, job_dir, *, tag):
            if tag == 's02':
                raise tp.TakeRejected('voice_unavailable', {'reason': 'tts_failed', 'stderr_tail': 'el: HTTP Error 429'})
            return self.provide(text, voice, job_dir, tag=tag)
        with self.assertRaises(mv.Refused) as e:
            self.whole(f'el:{OTHER_ID}', 1000, provide=second_fails)
        self.assertIn('ElevenLabs could not voice s02', str(e.exception))
        self.assertEqual(e.exception.spent, len('We start in the Risk Register.'))
        self.assertTrue(e.exception.uncertain)                      # the failed call may have been charged
        self.assertEqual([e['status'] for e in self.entries()], ['committed', 'uncertain'])
        # The uncertain charge blocks the next paid line until it is reconciled; nothing more is voiced.
        self.calls.clear()
        with self.assertRaises(mv.Refused) as again:
            self.whole(f'el:{OTHER_ID}', 1000)
        self.assertIn('could not be confirmed', str(again.exception))
        self.assertEqual(self.calls, [])

    def test_a_cache_take_lost_after_the_price_never_spends_past_the_cap(self):
        other = f'el:{OTHER_ID}'
        (self.cache / name(LINE, OTHER_ID)).write_bytes(b'ID3 cached in other')
        cap = self.all - len(LINE)                                  # s02 was free when priced
        def first_prunes(text, voice, job_dir, *, tag):
            (self.cache / name(LINE, OTHER_ID)).unlink(missing_ok=True)
            return self.provide(text, voice, job_dir, tag=tag)
        with self.assertRaises(mv.Refused) as e:
            self.whole(other, cap, provide=first_prunes)
        self.assertIn('No further lines were voiced', str(e.exception))
        self.assertEqual([c['tag'] for c in self.calls], ['s01'])
        self.assertEqual(e.exception.spent, len(self.lines[0]['text']))
        self.assertFalse(e.exception.uncertain)

    def test_the_returned_takes_are_proved_by_name_and_duration_before_they_are_installed(self):
        other = f'el:{OTHER_ID}'
        out = self.whole(other, self.all)
        lines = [{'id': t['id'], 'text': l['text'], 'audio': t['path']} for t, l in zip(out['takes'], self.lines)]
        proof = mv.verify_whole_takes({'voice': other, 'model': tp.default_model(), 'lines': lines}, probe=lambda p: {'duration': 2.5})
        self.assertEqual(proof['checked'], [{'id': l['id'], 'duration': 2.5} for l in lines])
        for broken, why in (([{**lines[0], 'audio': lines[1]['audio']}], 'does not match'), ([{**lines[0], 'audio': str(self.root / 'gone.mp3')}], 'missing or empty')):
            with self.assertRaises(mv.Refused) as e:
                mv.verify_whole_takes({'voice': other, 'model': tp.default_model(), 'lines': broken}, probe=lambda p: {'duration': 2.5})
            self.assertIn(why, str(e.exception))
        with self.assertRaises(mv.Refused):
            mv.verify_whole_takes({'voice': other, 'model': 'another-model', 'lines': lines}, probe=lambda p: {'duration': 2.5})
        with self.assertRaises(mv.Refused):
            mv.verify_whole_takes({'voice': other, 'model': tp.default_model(), 'lines': lines}, probe=lambda p: {'duration': 0})
        with self.assertRaises(mv.Refused):
            mv.verify_whole_takes({'voice': 'vs:4bfebca6', 'model': tp.default_model(), 'lines': lines}, probe=lambda p: {'duration': 2.5})


if __name__ == '__main__':
    unittest.main()
