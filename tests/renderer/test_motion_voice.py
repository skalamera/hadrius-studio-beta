"""renderer.motion_voice: an edited Motion narration line is voiced again only in the voice the video's other
lines were made with, and only when ElevenLabs can pay for it. Synthetic: a fake take provider and a fake balance
(no network, no credits); cache names come from the real tts.py port (read-only)."""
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

if __name__ == '__main__':
    unittest.main()
