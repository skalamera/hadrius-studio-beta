"""renderer.motion_line: the review voices one line in the project's own voice, against a known balance, with every
paid call journaled under the review's operation id. Synthetic: fake provider, fake balance, no network, no credits."""
import json
import os
import tempfile
import unittest
from pathlib import Path

from renderer import motion_line as ml
from renderer import motion_voice as mv
from renderer import take_provider as tp

VOICE = 'el:ZoiZ8fuDWInAcwPXaVeq'
OTHER_ID = 'vTckqxNLVCsRq5sZsOrw'
LINE = 'Open the risk and review its score.'
OP = '00000000-0000-4000-8000-000000000001'


def name(text, voice_id=VOICE[3:]):
    return tp.cache_name(text, voice_id, tp.default_model())


class VoiceLineTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(); self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.cache, self.assets = self.root / 'cache', self.root / 'project' / 'assets'
        self.cache.mkdir(); self.assets.mkdir(parents=True)
        self.journal = self.root / 'project' / 'voice-journal.json'
        self.calls = []
        self.addCleanup(os.environ.pop, 'NARRATION_STRICT', None); os.environ.pop('NARRATION_STRICT', None)

    def provide(self, text, voice, job_dir, *, tag):
        self.calls.append({'text': text, 'voice': voice, 'tag': tag, 'strict': os.environ.get('NARRATION_STRICT')})
        dest = Path(job_dir) / 'takes' / f'{tag}-{name(text)}'
        dest.parent.mkdir(parents=True, exist_ok=True); dest.write_bytes(b'ID3 new take')
        return {'path': str(dest), 'cached': False, 'characters': len(tp.tts_port()['normalize'](text))}

    def req(self, **over):
        return {'voice': VOICE, 'dir': str(self.assets), 'line': {'id': 's02', 'text': LINE}, 'reference': [],
                'journal': str(self.journal), 'operationId': OP, **over}

    def run_it(self, credits=lambda: 1000, provide=None, **over):
        return ml.voice_line(self.req(**over), provide=provide or self.provide, credits=credits, cache=self.cache, wait=lambda s: None)

    def test_dry_counts_exactly_and_spends_nothing(self):
        out = self.run_it(dry=True)
        need = len(tp.tts_port()['normalize'](LINE))
        self.assertEqual((out['dry'], out['need']), (True, need))
        self.assertEqual(self.calls, [])
        self.assertFalse(self.journal.exists())

    def test_paid_line_is_journaled_under_the_operation_and_strict(self):
        need = self.run_it(dry=True)['need']
        out = self.run_it(maxCharacters=need)
        self.assertEqual(self.calls, [{'text': LINE, 'voice': VOICE, 'tag': 's02', 'strict': '1'}])
        self.assertEqual((out['take']['characters'], out['take']['cached']), (need, False))
        doc = json.loads(self.journal.read_text())
        self.assertEqual([(e['buildId'], e['status'], e['characters']) for e in doc['entries']], [(OP, 'committed', need)])

    def test_unknown_balance_refuses_even_after_patient_retries(self):
        reads = []
        with self.assertRaises(mv.Refused) as e:
            self.run_it(credits=lambda: reads.append(1), maxCharacters=999)
        self.assertIn('balance could not be checked', str(e.exception))
        self.assertEqual(len(reads), 4)
        self.assertEqual(self.calls, [])

    def test_short_balance_and_cap_refuse_before_any_call(self):
        with self.assertRaises(mv.Refused):
            self.run_it(credits=lambda: 3, maxCharacters=999)
        with self.assertRaises(mv.Refused):
            self.run_it(maxCharacters=2)
        with self.assertRaises(mv.Refused):
            self.run_it()   # no confirmed count at all
        self.assertEqual(self.calls, [])

    def test_another_voice_in_the_video_refuses(self):
        ref = [{'id': 's01', 'text': 'We start.', 'audio': f'x/takes/s01-{name("We start.", OTHER_ID)}'}]
        with self.assertRaises(mv.Refused):
            self.run_it(reference=ref, maxCharacters=999)
        self.assertEqual(self.calls, [])

    def test_provider_failure_leaves_an_uncertain_entry_that_blocks_the_next_paid_line(self):
        def boom(text, voice, job_dir, *, tag):
            raise tp.TakeRejected('voice_unavailable', {'reason': 'tts_timeout'})
        with self.assertRaises(mv.Refused):
            self.run_it(provide=boom, maxCharacters=999)
        doc = json.loads(self.journal.read_text())
        self.assertEqual([e['status'] for e in doc['entries']], ['uncertain'])
        with self.assertRaises(mv.Refused) as e:
            self.run_it(operationId='00000000-0000-4000-8000-000000000002', maxCharacters=999)
        self.assertIn('could not be confirmed', str(e.exception))
        self.assertEqual(self.calls, [])

    def test_cached_line_is_free_and_not_journaled(self):
        (self.cache / name(LINE)).write_bytes(b'ID3 cached')
        out = self.run_it(credits=lambda: (_ for _ in ()).throw(AssertionError('balance read for a free line')), maxCharacters=0)
        self.assertEqual((out['take']['cached'], out['take']['characters']), (True, 0))
        self.assertFalse(self.journal.exists())

    def test_bad_request_refuses(self):
        for over in ({'line': {'id': 's02', 'text': '  '}}, {'line': {'id': '../x', 'text': LINE}}, {'operationId': 'nope'}, {'journal': ''}):
            with self.assertRaises(mv.Refused):
                self.run_it(maxCharacters=999, **over)
        self.assertEqual(self.calls, [])


if __name__ == '__main__':
    unittest.main()
