"""renderer.motion_voice_drift: a Motion drift narration repair voices ONLY the approved new lines, in the voice the
published takes prove, and refuses before any spend when the allowance or the ElevenLabs balance does not cover it.
Synthetic: fake take provider and fake balance (no network, no credits); cache names come from the real tts.py port."""
import json
import os
import tempfile
import unittest
from pathlib import Path

from renderer import motion_voice_drift as vd
from renderer import take_provider as tp

VOICE = 'el:vTckqxNLVCsRq5sZsOrw'
OTHER = 'ZoiZ8fuDWInAcwPXaVeq'
NEW = "We'll name the test; the due date is the day we picked."
NEW2 = "Then we assign an owner to the task."


def cname(text, vid=VOICE[3:]):
    return tp.cache_name(text, vid, tp.default_model())


class VoiceForDriftTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(); self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.cache = self.root / 'cache'; self.cache.mkdir()
        self.calls, self.balance_reads = [], 0
        os.environ.pop('NARRATION_STRICT', None); self.addCleanup(os.environ.pop, 'NARRATION_STRICT', None)
        ref_text = 'Within the Testing Program module, let us schedule a new test.'
        take = self.root / 'published' / f's01-{cname(ref_text)}'
        take.parent.mkdir(); take.write_bytes(b'ID3 published take')
        self.reference = [{'id': 's01', 'text': ref_text, 'audio': str(take)}]

    def provide(self, text, voice, job_dir, *, tag):
        self.calls.append({'text': text, 'voice': voice, 'tag': tag, 'strict': os.environ.get('NARRATION_STRICT')})
        dest = Path(job_dir) / 'takes' / f'{tag}-{cname(text)}'
        dest.parent.mkdir(parents=True, exist_ok=True); dest.write_bytes(b'ID3 new take ' + text.encode())
        return {'path': str(dest), 'cached': False, 'characters': len(tp.tts_port()['normalize'](text))}

    def credits(self, value=10_000):
        def read():
            self.balance_reads += 1
            return value
        return read

    def req(self, lines, **kw):
        return {'voice': VOICE, 'dir': str(self.root / 'voice'), 'lines': lines, 'reference': self.reference, 'maxCharacters': 1000,
                'journal': str(self.root / 'journal' / 'voice-journal.json'), 'operationId': 'op-1', 'recordingId': 'drift-motion:Demo', **kw}

    def run_it(self, lines, credits=None, provide=None, **kw):
        return vd.voice_for_drift(self.req(lines, **kw), provide=provide or self.provide, credits=credits or self.credits(), cache=self.cache)

    def hold(self, code, *a, **kw):
        with self.assertRaises(vd.VoiceHold) as e:
            self.run_it(*a, **kw)
        self.assertEqual(e.exception.code, code, str(e.exception))
        return e.exception

    def test_only_the_new_line_is_voiced_in_the_published_voice_strictly_and_journaled(self):
        out = self.run_it([{'id': 's05', 'text': NEW}])
        self.assertEqual([c['tag'] for c in self.calls], ['s05'])
        self.assertEqual(self.calls[0]['voice'], VOICE)
        self.assertEqual(self.calls[0]['strict'], '1')
        self.assertNotIn('NARRATION_STRICT', os.environ)
        self.assertEqual(out['voice'], VOICE)
        self.assertEqual(out['spent'], out['need'])
        self.assertGreater(out['spent'], 0)
        self.assertTrue(out['takes'][0]['operationId'])
        doc = json.loads((self.root / 'journal' / 'voice-journal.json').read_text())
        self.assertEqual([e['status'] for e in doc['entries']], ['committed'])
        self.assertEqual(doc['entries'][0]['characters'], out['spent'])

    def test_a_cached_line_costs_nothing_and_never_reads_the_balance(self):
        (self.cache / cname(NEW)).write_bytes(b'ID3 cached')
        out = self.run_it([{'id': 's05', 'text': NEW}], credits=lambda: self.fail('balance read'))
        self.assertEqual((out['spent'], out['need'], self.calls), (0, 0, []))
        self.assertTrue(out['takes'][0]['cached'])
        self.assertTrue(out['takes'][0]['path'].endswith(f's05-{cname(NEW)}'))

    def test_no_credits_fails_before_anything_is_spent(self):
        e = self.hold('motion_voice_credits_unavailable', [{'id': 's05', 'text': NEW}], credits=self.credits(3))
        self.assertIn('3 characters left', str(e))
        self.assertEqual(self.calls, [])
        self.assertFalse((self.root / 'journal').exists())

    def test_an_unreadable_balance_fails_before_anything_is_spent(self):
        self.hold('motion_voice_credits_unavailable', [{'id': 's05', 'text': NEW}], credits=lambda: None)
        self.assertEqual(self.calls, [])

    def test_the_allowance_is_checked_before_the_balance(self):
        e = self.hold('motion_voice_allowance_exceeded', [{'id': 's05', 'text': NEW}], maxCharacters=0)
        self.assertEqual((self.calls, self.balance_reads), ([], 0))
        self.assertIn('0 were confirmed', str(e))

    def test_a_missing_allowance_is_no_allowance(self):
        self.hold('motion_voice_allowance_exceeded', [{'id': 's05', 'text': NEW}], maxCharacters=None)

    def test_the_voice_must_be_proven_by_every_published_take(self):
        bad = self.root / 'published' / f's02-{cname("Other line.", OTHER)}'; bad.write_bytes(b'ID3 x')
        self.reference.append({'id': 's02', 'text': 'Other line.', 'audio': str(bad)})
        e = self.hold('motion_voice_unproven', [{'id': 's05', 'text': NEW}])
        self.assertIn('s02', str(e))
        self.assertEqual(self.calls, [])

    def test_never_a_default_or_non_elevenlabs_voice(self):
        self.hold('motion_voice_unproven', [{'id': 's05', 'text': NEW}], voice='Elena')
        self.hold('motion_voice_unproven', [{'id': 's05', 'text': NEW}], voice=None)
        self.hold('motion_voice_unproven', [{'id': 's05', 'text': NEW}], reference=[])

    def test_an_unresolved_earlier_charge_refuses_further_voicing(self):
        j = self.root / 'journal' / 'voice-journal.json'; j.parent.mkdir()
        j.write_text(json.dumps({'version': 1, 'recordingId': 'drift-motion:Demo', 'entries': [{'status': 'pending', 'buildId': 'op-0'}]}))
        e = self.hold('motion_voice_spend_unresolved', [{'id': 's05', 'text': NEW}])
        self.assertTrue(e.uncertain)
        self.assertEqual(self.calls, [])

    def test_a_failure_after_a_paid_line_keeps_the_charge_bound(self):
        def provide(text, voice, job_dir, *, tag):
            if tag == 's09':
                raise tp.TakeRejected('voice_unavailable', {'reason': 'tts_failed', 'stderr_tail': 'quota'})
            return self.provide(text, voice, job_dir, tag=tag)
        e = self.hold('motion_voice_spend_unresolved', [{'id': 's05', 'text': NEW}, {'id': 's09', 'text': NEW2}], provide=provide)
        self.assertGreater(e.spent, 0)
        self.assertTrue(e.uncertain)          # the s09 call is journaled 'uncertain', never assumed free
        doc = json.loads((self.root / 'journal' / 'voice-journal.json').read_text())
        self.assertEqual([x['status'] for x in doc['entries']], ['committed', 'uncertain'])
        self.assertNotIn('NARRATION_STRICT', os.environ)

    def test_empty_or_duplicate_lines_hold(self):
        self.hold('motion_narration_mapping_invalid', [{'id': 's05', 'text': '  '}])
        self.hold('motion_narration_mapping_invalid', [{'id': 's05', 'text': NEW}, {'id': 's05', 'text': NEW2}])


if __name__ == '__main__':
    unittest.main()
