"""renderer.motion_drift_qa: the narration half of a Motion drift certificate. Synthetic media made here with local
ffmpeg (sine tones, a tone music bed): no TTS, model, network or real video. The transcriber is always injected."""
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from renderer import motion_drift_qa as q

SRC = '\n'.join(q.MIX_PINS)
RATE = 48000


def tone(dest, freq, seconds, rate=44100, volume=0.3):
    subprocess.run(['ffmpeg', '-y', '-v', 'error', '-f', 'lavfi', '-i', f'sine=frequency={freq}:sample_rate={rate}:duration={seconds}',
                    '-af', f'volume={volume}', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k', str(dest)], check=True)
    return dest


def timeline(scenes, total):
    return {'total': total, 'fps': 30, 'scenes': scenes}


def scene(sid, start, dur, audio=None, audio_dur=0.0):
    return {'id': sid, 'type': 'step', 'start': start, 'end': start + dur, 'out': start + dur - 0.6, 'voiceAt': start + 0.6 if audio else None,
            'audio': audio, 'audioDur': audio_dur, 'transition': 'soft', 'transitionDur': 0.5}


@unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'needs local ffmpeg')
class AudioCertificateTest(unittest.TestCase):
    """Published: s01 (1.0 s line), s02 (1.0 s line, CHANGED), s03 (0.8 s line). Candidate: s02's line is 1.25 s, so its scene
    is 0.3 s longer (whole 0.1 s steps) and s03 moves by +0.3 s."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory(); self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.base, self.next = self.dir / 'base', self.dir / 'next'
        for root in (self.base, self.next):
            (root / 'takes').mkdir(parents=True)
            tone(root / 'takes' / 's01.mp3', 440, 1.0); tone(root / 'takes' / 's03.mp3', 660, 0.8)
            subprocess.run(['ffmpeg', '-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=110:sample_rate=44100:duration=3', '-ac', '2', str(root / 'music.wav')], check=True)
        tone(self.base / 'takes' / 's02.mp3', 550, 1.0)
        tone(self.next / 'takes' / 's02-new.mp3', 520, 1.25)
        self.spec = {'voiceFilter': '', 'music': 'music.wav', 'bumpers': {'pre': [], 'post': []}, 'fps': 30}
        self.tb = timeline([scene('s01', 0, 2.0, 'takes/s01.mp3', 1.0), scene('s02', 1.4, 2.0, 'takes/s02.mp3', 1.0), scene('s03', 2.8, 2.0, 'takes/s03.mp3', 0.8)], 4.8)
        self.tn = timeline([scene('s01', 0, 2.0, 'takes/s01.mp3', 1.0), scene('s02', 1.4, 2.3, 'takes/s02-new.mp3', 1.25), scene('s03', 3.1, 2.0, 'takes/s03.mp3', 0.8)], 5.1)
        self.pub = q.reproduce_audio(self.tb, self.spec, self.base, self.dir / 'published-mp4')
        self.cand = q.reproduce_audio(self.tn, self.spec, self.next, self.dir / 'candidate-mp4')
        self.n = 0

    def req(self, **kw):
        self.n += 1
        r = {'out': str(self.dir / f'qa-{self.n}'), 'mixProfileSource': SRC, 'changed': ['s02'], 'shift': {'s01': 0, 's02': 0, 's03': 0.3},
             'takes': {'published': {'s01': q.sha256_file(self.base / 'takes/s01.mp3'), 's02': q.sha256_file(self.base / 'takes/s02.mp3'), 's03': q.sha256_file(self.base / 'takes/s03.mp3')}},
             'base': {'timeline': self.tb, 'spec': self.spec, 'root': str(self.base), 'mp4': str(self.pub)},
             'next': {'timeline': self.tn, 'spec': self.spec, 'root': str(self.next), 'mp4': str(self.cand)}}
        r.update(kw)
        return r

    def hold(self, code, req):
        with self.assertRaises(q.MotionHoldError) as e:
            q.certify_motion_audio(req)
        self.assertEqual(e.exception.code, code, str(e.exception))
        return e.exception

    def test_retimed_soundtrack_is_proven_exactly(self):
        r = q.certify_motion_audio(self.req())
        self.assertTrue(r['reproduction']['published']['equal'] and r['reproduction']['candidate']['equal'])
        self.assertGreater(r['music']['equalSamples'], 0)
        segs = {s['scene']: s for s in r['voice']['segments']}
        self.assertTrue(segs['s02']['changed'])
        self.assertEqual(segs['s03']['candidateStart'] - segs['s03']['publishedStart'], int(0.3 * RATE))
        self.assertEqual(segs['s01']['candidateStart'], segs['s01']['publishedStart'])
        self.assertEqual([t['scene'] for t in r['unchangedTakes']], ['s01', 's03'])
        self.assertTrue((self.dir / 'qa-1' / 'audio-report.json').exists())

    def test_an_unchanged_take_must_be_byte_identical(self):
        (self.next / 'takes' / 's03.mp3').write_bytes((self.next / 'takes' / 's03.mp3').read_bytes() + b'x')
        self.assertIn('s03', str(self.hold('motion_narration_audio_unproved', self.req())))

    def test_a_soundtrack_that_is_not_the_renderers_output_holds(self):
        self.hold('motion_narration_audio_unproved', self.req(next={**self.req()['next'], 'mp4': str(self.pub)}))

    def test_the_published_soundtrack_must_be_reproduced_first(self):
        e = self.hold('motion_narration_audio_unproved', self.req(base={**self.req()['base'], 'mp4': str(self.cand)}))
        self.assertIn('published', str(e))

    def test_a_line_at_the_wrong_offset_holds(self):
        self.hold('motion_retime_scope_unproved', self.req(shift={'s01': 0, 's02': 0, 's03': 0.2}))

    def test_a_tampered_take_inside_the_rendered_candidate_is_caught(self):
        # the candidate soundtrack was made from another s03 take; the files on disk are the certified ones
        other = self.dir / 'other'; shutil.copytree(self.next, other)
        tone(other / 'takes' / 's03.mp3', 700, 0.8)
        bad = q.reproduce_audio(self.tn, self.spec, other, self.dir / 'tampered-mp4')
        self.hold('motion_narration_audio_unproved', self.req(next={**self.req()['next'], 'mp4': str(bad)}))

    def test_the_new_take_must_match_the_format_and_loudness_of_the_others(self):
        tone(self.next / 'takes' / 's02-new.mp3', 520, 1.25, rate=22050)
        self.assertIn('format', str(self.hold('motion_take_format_mismatch', self.req())))
        tone(self.next / 'takes' / 's02-new.mp3', 520, 1.25, volume=0.002)
        self.assertIn('LUFS', str(self.hold('motion_take_format_mismatch', self.req())))

    def test_an_unmeasured_mix_holds(self):
        self.hold('motion_narration_audio_unproved', self.req(mixProfileSource=SRC.replace('ratio=2', 'ratio=3')))

    def test_silent_to_spoken_is_not_a_repair(self):
        tb = json.loads(json.dumps(self.tb)); tb['scenes'][1]['audio'] = None
        self.hold('motion_narration_mapping_invalid', self.req(base={**self.req()['base'], 'timeline': tb}))


@unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'needs local ffmpeg')
class StructureAudioTest(unittest.TestCase):
    """M7 ext C. Published: s01, s02, s03 (each a 1.0/1.0/0.8 s line). Candidate: s02 CUT (s03 moves 1.4 s earlier) and a NEW
    slide s04 after s03 with its own new take. Unchanged lines must be sample-identical at their own new positions."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory(); self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.base, self.next = self.dir / 'base', self.dir / 'next'
        for root in (self.base, self.next):
            (root / 'takes').mkdir(parents=True)
            tone(root / 'takes' / 's01.mp3', 440, 1.0); tone(root / 'takes' / 's03.mp3', 660, 0.8)
            subprocess.run(['ffmpeg', '-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=110:sample_rate=44100:duration=3', '-ac', '2', str(root / 'music.wav')], check=True)
        tone(self.base / 'takes' / 's02.mp3', 550, 1.0)
        tone(self.next / 'takes' / 's04-new.mp3', 520, 1.1)
        self.spec = {'voiceFilter': '', 'music': 'music.wav', 'bumpers': {'pre': [], 'post': []}, 'fps': 30}
        self.tb = timeline([scene('s01', 0, 2.0, 'takes/s01.mp3', 1.0), scene('s02', 1.4, 2.0, 'takes/s02.mp3', 1.0), scene('s03', 2.8, 2.0, 'takes/s03.mp3', 0.8)], 4.8)
        self.tn = timeline([scene('s01', 0, 2.0, 'takes/s01.mp3', 1.0), scene('s03', 1.4, 2.0, 'takes/s03.mp3', 0.8), scene('s04', 2.8, 2.0, 'takes/s04-new.mp3', 1.1)], 4.8)
        self.pub = q.reproduce_audio(self.tb, self.spec, self.base, self.dir / 'published-mp4')
        self.cand = q.reproduce_audio(self.tn, self.spec, self.next, self.dir / 'candidate-mp4')
        self.n = 0

    def req(self, **kw):
        self.n += 1
        r = {'out': str(self.dir / f'qa-{self.n}'), 'mixProfileSource': SRC, 'structure': True, 'changed': ['s04'], 'removed': ['s02'], 'shift': {'s01': 0, 's03': -1.4},
             'takes': {'published': {k: q.sha256_file(self.base / 'takes' / f'{k}.mp3') for k in ('s01', 's02', 's03')}},
             'base': {'timeline': self.tb, 'spec': self.spec, 'root': str(self.base), 'mp4': str(self.pub)},
             'next': {'timeline': self.tn, 'spec': self.spec, 'root': str(self.next), 'mp4': str(self.cand)}}
        r.update(kw)
        return r

    def test_cut_and_added_lines_are_proven_exactly(self):
        r = q.certify_motion_audio(self.req())
        self.assertEqual(r['kind'], 'motion-structure-audio')
        segs = {s['scene']: s for s in r['voice']['segments']}
        self.assertTrue(segs['s04']['changed'])
        self.assertEqual(segs['s03']['publishedStart'] - segs['s03']['candidateStart'], int(1.4 * RATE))
        self.assertEqual(r['voice']['removed'], ['s02'])
        self.assertEqual([t['scene'] for t in r['unchangedTakes']], ['s01', 's03'])

    def test_a_cut_slide_must_really_be_gone_and_nothing_else(self):
        with self.assertRaises(q.MotionHoldError) as e:
            q.certify_motion_audio(self.req(removed=['s02', 's03']))
        self.assertEqual(e.exception.code, 'motion_structure_unproved')

    def test_an_added_slide_speaking_an_unvoiced_take_holds(self):
        with self.assertRaises(q.MotionHoldError) as e:
            q.certify_motion_audio(self.req(changed=[]))
        self.assertEqual(e.exception.code, 'motion_structure_unproved')

    def test_a_moved_line_that_sounds_different_holds(self):
        other = self.dir / 'other'; shutil.copytree(self.next, other)
        tone(other / 'takes' / 's03.mp3', 700, 0.8)
        bad = q.reproduce_audio(self.tn, self.spec, other, self.dir / 'tampered-mp4')
        with self.assertRaises(q.MotionHoldError) as e:
            q.certify_motion_audio(self.req(next={**self.req()['next'], 'mp4': str(bad)}))
        self.assertEqual(e.exception.code, 'motion_narration_audio_unproved')


class VoiceStemTest(unittest.TestCase):
    def tl(self, starts):
        return {'scenes': [{'id': k, 'voiceAt': v, 'audio': f'{k}.mp3'} for k, v in starts.items()]}

    def stem(self, starts, total, values):
        import struct
        buf = bytearray(total * 8)
        for k, v in starts.items():
            a = q.js_round(v * 1000) * RATE // 1000
            for i in range(100):
                buf[(a + i) * 8:(a + i) * 8 + 8] = struct.pack('<ff', values[k], values[k])
        return bytes(buf)

    def test_unchanged_segments_equal_at_offset_changed_segment_sounds(self):
        b, n = {'s01': 0.01, 's02': 0.02, 's03': 0.03}, {'s01': 0.01, 's02': 0.02, 's03': 0.04}
        vb = self.stem(b, 2400, {'s01': 0.5, 's02': 0.25, 's03': 0.75}); vn = self.stem(n, 2880, {'s01': 0.5, 's02': -0.25, 's03': 0.75})
        r = q.voice_stem_check(vb, vn, self.tl(b), self.tl(n), {'s02'}, {'s03': 0.01})
        self.assertEqual([s['scene'] for s in r['segments']], ['s01', 's02', 's03'])
        with self.assertRaises(q.MotionHoldError):   # s03 changed sound but is not a changed line
            q.voice_stem_check(vb, self.stem(n, 2880, {'s01': 0.5, 's02': -0.25, 's03': 0.7}), self.tl(b), self.tl(n), {'s02'}, {'s03': 0.01})
        with self.assertRaises(q.MotionHoldError):   # the changed line is silent
            q.voice_stem_check(vb, self.stem(n, 2880, {'s01': 0.5, 's02': 0.0, 's03': 0.75}), self.tl(b), self.tl(n), {'s02'}, {'s03': 0.01})

    def test_js_number_formatting(self):
        self.assertEqual(q.js_fixed3(49.976999999999990), '49.977')
        self.assertEqual(q.js_fixed3(1.0005), '1.000')      # binary value just below .0005, as JavaScript rounds it
        self.assertEqual(q.js_round(2.5), 3)
        self.assertEqual(q.js_round(-2.5), -2)


class TranscriptTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(); self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.mp4 = self.dir / 'candidate.mp4'; self.mp4.write_bytes(b'candidate')
        self.lines = [{'id': 's01', 'text': 'We open the calendar.', 'start': 1.0, 'end': 2.0},
                      {'id': 's05', 'text': 'We name the test and keep the date.', 'start': 3.0, 'end': 5.0},
                      {'id': 's06', 'text': 'Then we open the date picker.', 'start': 6.0, 'end': 7.5}]
        self.n = 0

    def segs(self, override=None):
        out = []
        for l in self.lines:
            text = (override or {}).get(l['id'], l['text'])
            ws = q_tokens(text)
            out.append({'text': text, 'words': [{'w': w, 's': l['start'] + i * 0.1, 'e': l['start'] + i * 0.1 + 0.05} for i, w in enumerate(ws)]})
        return out

    def run_it(self, transcriber, **kw):
        self.n += 1
        req = {'out': str(self.dir / f't{self.n}'), 'candidate': str(self.mp4), 'candidateSha256': q.sha256_file(self.mp4), 'lines': self.lines,
               'changed': [{'sceneId': 's05', 'old': 'We give the test a name; the due date fills in for the day we picked.', 'new': self.lines[1]['text']}], **kw}
        return q.certify_motion_transcript(req, transcriber=transcriber)

    def hold(self, code, *a, **kw):
        with self.assertRaises(q.MotionHoldError) as e:
            self.run_it(*a, **kw)
        self.assertEqual(e.exception.code, code, str(e.exception))
        return e.exception

    def test_new_line_heard_in_its_shifted_slot_passes(self):
        r = self.run_it(lambda media, wd: self.segs())
        self.assertTrue(r['ok'])
        self.assertEqual(r['lines']['s05']['recall'], 1.0)
        self.assertEqual(len(r['sha256']), 64)

    def test_old_only_words_heard_anywhere_hold(self):
        e = self.hold('motion_transcript_failed', lambda media, wd: self.segs({'s05': 'We give the test a name the due date fills in for the day we picked'}))
        self.assertIn('old narration', str(e))

    def test_low_recall_holds(self):
        self.hold('motion_transcript_failed', lambda media, wd: self.segs({'s05': 'the'}))

    def test_missing_model_or_failed_asr_holds_never_downloads(self):
        def boom(media, wd):
            raise RuntimeError('transcription_failed: model not cached')
        self.hold('motion_asr_unavailable', boom)
        self.hold('motion_asr_unavailable', lambda media, wd: [{'text': 'x'}])

    def test_transcript_is_bound_to_the_certified_candidate(self):
        self.hold('motion_certificate_evidence_missing', lambda media, wd: self.segs(), candidateSha256='0' * 64)

    def test_structure_mode_cut_line_words_must_not_be_heard_reorder_needs_no_change(self):
        cut = [{'sceneId': 's09', 'old': 'Every task needs an owner, so assign one.', 'new': ''}]
        self.assertTrue(self.run_it(lambda media, wd: self.segs(), changed=cut, structure=True)['ok'])
        self.assertTrue(self.run_it(lambda media, wd: self.segs(), changed=[], structure=True)['ok'])
        self.hold('motion_noop', lambda media, wd: self.segs(), changed=[])
        e = self.hold('motion_transcript_failed', lambda media, wd: self.segs({'s05': self.lines[1]['text'] + ' every owner assign'}), changed=cut, structure=True)
        self.assertIn('s09', str(e))


def q_tokens(text):
    from renderer.drift_update import _tokens
    return _tokens(text)


if __name__ == '__main__':
    unittest.main()
