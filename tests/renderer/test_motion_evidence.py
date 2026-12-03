"""M7 P1: renderer/motion_evidence.py. Synthetic only: fake decoder output, plus one tiny generated lavfi clip
(colour bars + sine tone made on the spot by local ffmpeg; no real capture, provider or network)."""
import io
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from renderer import motion_evidence as ev

H = lambda c: c * 64  # noqa: E731


def framehash(hashes):
    head = '#format: frame checksums\n#version: 2\n#hash: SHA256\n#tb 0: 1/30\n#stream#, dts, pts, duration, size, hash\n'
    return head + ''.join(f'0, {i}, {i}, 1, 3110400, {h}\n' for i, h in enumerate(hashes))


def frames_doc(n, step=512, gap_at=None):
    out, pts = [], 0
    for i in range(n):
        if gap_at == i:
            pts += step
        out.append({'pts': pts, 'best_effort_timestamp': pts, 'duration': step, 'width': 1920, 'height': 1080, 'pix_fmt': 'yuv420p'})
        pts += step
    return {'frames': out}


def packets_doc(n, drop_hash_at=None):
    out = []
    for i in range(n):
        p = {'pts': -1024 + i * 1024, 'dts': -1024 + i * 1024, 'duration': 1024, 'size': '10', 'flags': 'K__', 'data_hash': 'SHA256:' + H('a')}
        if i == 0:
            p['side_data_list'] = [{'side_data_type': 'Skip Samples', 'skip_samples': 1024, 'discard_padding': 0}]
        if i == drop_hash_at:
            del p['data_hash']
        out.append(p)
    return {'packets': out}


def streams_doc(extra=False, nb_v=3, nb_a=4):
    streams = [{'codec_type': 'video', 'codec_name': 'h264', 'width': 1920, 'height': 1080, 'pix_fmt': 'yuv420p', 'time_base': '1/15360', 'nb_frames': str(nb_v)},
               {'codec_type': 'audio', 'codec_name': 'aac', 'sample_rate': '48000', 'channels': 2, 'time_base': '1/48000', 'nb_frames': str(nb_a), 'initial_padding': 1024}]
    if extra:
        streams.append({'codec_type': 'audio', 'codec_name': 'aac'})
    return {'format': {'format_name': 'mov', 'duration': '1.0', 'nb_streams': len(streams)}, 'streams': streams}


class Parsers(unittest.TestCase):
    def test_framehash_and_complete_coverage(self):
        hashes = ev.parse_framehash(framehash([H('1'), H('2'), H('3')]))
        self.assertEqual(hashes, [H('1'), H('2'), H('3')])
        frames = ev.parse_frames(frames_doc(3))
        packets = ev.parse_packets(packets_doc(4))
        meta = ev.stream_metadata(streams_doc())
        self.assertEqual(ev.check_coverage(frames, hashes, packets, meta), [])
        self.assertEqual(packets[0]['sideData'][0]['skip_samples'], 1024)

    def test_keyframe_flags_are_kept(self):
        doc = frames_doc(3)
        for i, f in enumerate(doc['frames']):
            f.update(key_frame=1 if i == 0 else 0, pict_type='I' if i == 0 else 'P')
        rows = ev.parse_frames(doc)
        self.assertEqual([r['key'] for r in rows], [True, False, False])
        self.assertEqual(rows[1]['pictType'], 'P')
        self.assertNotIn('key', ev.parse_frames(frames_doc(1))[0], 'older evidence without flags is not invented')

    def test_incomplete_evidence_is_named(self):
        meta = ev.stream_metadata(streams_doc())
        packets = ev.parse_packets(packets_doc(4))
        self.assertTrue(any('contiguous' in i for i in ev.check_coverage(ev.parse_frames(frames_doc(3, gap_at=2)), [H('1')] * 3, packets, meta)))
        self.assertTrue(any('frame hashes' in i for i in ev.check_coverage(ev.parse_frames(frames_doc(3)), [H('1')] * 2, packets, meta)))   # truncated
        self.assertTrue(any('container says' in i for i in ev.check_coverage(ev.parse_frames(frames_doc(2)), [H('1')] * 2, packets, meta)))
        self.assertTrue(any('audio packets' in i for i in ev.check_coverage(ev.parse_frames(frames_doc(3)), [H('1')] * 3, packets[:3], meta)))
        with self.assertRaises(ev.EvidenceError) as c:
            ev.parse_packets(packets_doc(4, drop_hash_at=2))
        self.assertEqual(c.exception.code, 'motion_probe_evidence_invalid')
        with self.assertRaises(ev.EvidenceError):
            ev.parse_frames({'frames': [{'duration': 512}]})
        with self.assertRaises(ev.EvidenceError):
            ev.parse_framehash('#hash: MD5\n0, 0, 0, 1, 1, abc\n')

    def test_extra_or_missing_tracks_are_refused(self):
        with self.assertRaises(ev.EvidenceError):
            ev.stream_metadata(streams_doc(extra=True))
        with self.assertRaises(ev.EvidenceError):
            ev.stream_metadata({'streams': [streams_doc()['streams'][0]]})


class FakeCollect(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.mp4 = self.tmp / 'in.mp4'
        self.mp4.write_bytes(b'not really an mp4')
        self.pcm = b'\x00\x01' * 100

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def runner(self, fail=None):
        def run(argv, **_kw):
            if fail and fail in argv:
                return SimpleNamespace(returncode=1, stdout='', stderr='boom')
            s = ' '.join(argv)
            if '-show_streams' in argv:
                out = json.dumps(streams_doc())
            elif '-show_frames' in argv:
                out = json.dumps(frames_doc(3))
            elif 'framehash' in argv:
                out = framehash([H('1'), H('2'), H('3')])
            elif '-show_packets' in argv:
                out = json.dumps(packets_doc(4))
            elif 'framemd5' in argv:
                out = '#format: frame checksums\n0, -1024, -1024, 1024, 10, ' + 'b' * 32 + '\n'
            elif argv[:2] == ['ffmpeg', '-version']:
                out = 'ffmpeg version test\n'
            else:
                raise AssertionError(s)
            return SimpleNamespace(returncode=0, stdout=out, stderr='')
        return run

    def popen(self, code=0):
        pcm = self.pcm

        class P:
            def __init__(self, argv, **_kw):
                assert 'pcm_f32le' in argv and '0:a:0' in argv
                self.stdout, self.stderr = io.BytesIO(pcm), io.BytesIO(b'')

            def wait(self):
                return code
        return P

    def test_collect_writes_complete_evidence_and_refuses_existing_output(self):
        out = self.tmp / 'ev'
        s = ev.collect(str(self.mp4), str(out), runner=self.runner(), popen=self.popen())
        self.assertTrue(s['complete'])
        self.assertEqual(s['video']['frames'], 3)
        self.assertEqual(s['audio']['packets'], 4)
        self.assertEqual(s['audio']['pcm']['bytes'], len(self.pcm))
        self.assertEqual(len((out / 'video-frames.jsonl').read_text().splitlines()), 3)
        self.assertEqual(json.loads((out / 'evidence.json').read_text())['files'].keys(), s['files'].keys())
        with self.assertRaises(ev.EvidenceError) as c:
            ev.collect(str(self.mp4), str(out), runner=self.runner(), popen=self.popen())
        self.assertEqual(c.exception.code, 'motion_output_exists')

    def test_one_altered_pcm_sample_changes_the_pcm_hash(self):
        a = ev.collect(str(self.mp4), str(self.tmp / 'a'), runner=self.runner(), popen=self.popen())
        self.pcm = self.pcm[:-1] + b'\x02'
        b = ev.collect(str(self.mp4), str(self.tmp / 'b'), runner=self.runner(), popen=self.popen())
        self.assertNotEqual(a['audio']['pcm']['sha256'], b['audio']['pcm']['sha256'])
        self.assertEqual(a['video']['framesSha256'], b['video']['framesSha256'])

    def test_decoder_failure_and_symlink_input_are_holds(self):
        with self.assertRaises(ev.EvidenceError):
            ev.collect(str(self.mp4), str(self.tmp / 'x'), runner=self.runner(fail='framehash'), popen=self.popen())
        with self.assertRaises(ev.EvidenceError):
            ev.collect(str(self.mp4), str(self.tmp / 'y'), runner=self.runner(), popen=self.popen(code=1))
        link = self.tmp / 'link.mp4'
        link.symlink_to(self.mp4)
        with self.assertRaises(ev.EvidenceError) as c:
            ev.collect(str(link), str(self.tmp / 'z'), runner=self.runner(), popen=self.popen())
        self.assertEqual(c.exception.code, 'motion_unsafe_path')


@unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'local ffmpeg/ffprobe not installed')
class GeneratedClip(unittest.TestCase):
    """A 1 s 64x36 testsrc + sine clip generated locally: real decoder end to end, twice, identical evidence."""

    def test_real_decoder_on_a_generated_clip(self):
        tmp = Path(tempfile.mkdtemp())
        try:
            clip = tmp / 'clip.mp4'
            subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x36:rate=30:duration=1', '-f', 'lavfi', '-i',
                            'sine=frequency=440:sample_rate=48000:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
                            '-shortest', str(clip)], check=True)
            a = ev.collect(str(clip), str(tmp / 'a'))
            b = ev.collect(str(clip), str(tmp / 'b'))
            self.assertTrue(a['complete'], a['issues'])
            self.assertEqual(a['video']['frames'], 30)
            self.assertGreater(a['audio']['packets'], 40)
            self.assertGreater(a['audio']['pcm']['bytes'], 0)
            for k in ('framesSha256', 'timingSha256'):
                self.assertEqual(a['video'][k], b['video'][k])
            self.assertEqual(a['audio'], b['audio'])
        finally:
            shutil.rmtree(tmp)


if __name__ == '__main__':
    unittest.main()
