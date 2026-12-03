"""M7 P4: renderer.motion_drift (fit drift recaptures through M2 geometry). Synthetic PNGs only; no TTS/model/network."""
import hashlib
import json
import os
import tempfile
import unittest
from pathlib import Path

from PIL import Image

from renderer import motion_drift as md


def sha(p):
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()


def png(path, size, color=(200, 210, 220)):
    Image.new('RGB', size, color).save(path)
    return path


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='motion-drift-'))
        self.rec = self.tmp / 'rec'
        self.rec.mkdir()
        png(self.rec / 'step_new.png', (1600, 900))
        self.step = {'index': 4, 'action': 'click', 'motionSceneId': 's05', 'capture': True, 'url': 'https://app.hadrius.com/x',
                     'route': '/x', 'narration': 'Pick it.', 'caption': 'Pick it.', 'media': {'pre': 'step_old.png'},
                     'target': {'name': 'Save', 'role': 'button', 'bbox': {'x': 1, 'y': 1, 'w': 1, 'h': 1}, 'viewport': {'w': 1, 'h': 1}}, 'dpr': 2}

    def req(self, **over):
        change = {'sceneId': 's05', 'boundStep': self.step, 'rawMedia': 'step_new.png', 'rawSha256': sha(self.rec / 'step_new.png'),
                  'phase': 'pre', 'bbox': {'x': 1437, 'y': 270, 'w': 145, 'h': 20}, 'viewport': {'w': 2000, 'h': 1125}}
        change.update(over.pop('change', {}))
        r = {'schema': 1, 'kind': 'motion-fit-request', 'recordingDir': str(self.rec), 'outDir': str(self.tmp / 'out'),
             'captionsFromNarration': False, 'changes': [change]}
        r.update(over)
        return r

    def holds(self, req, code, **kw):
        with self.assertRaises(md.MotionHold) as cm:
            md.run(req, **kw)
        self.assertEqual(cm.exception.code, code, str(cm.exception))
        self.assertFalse((self.tmp / 'out').exists(), 'nothing is written on a hold')


class ValidateTest(Base):
    def test_unknown_or_missing_fields_reject_before_any_fit(self):
        calls = []
        fit = lambda *a, **k: calls.append(1)
        self.holds(self.req(extra=1), 'motion_patch_invalid', fit=fit)
        self.holds(self.req(change={'geometryVerified': True}), 'motion_patch_invalid', fit=fit)   # a caller Boolean is not proof
        r = self.req(); del r['changes'][0]['viewport']
        self.holds(r, 'motion_patch_invalid', fit=fit)
        self.assertEqual(calls, [])

    def test_geometry_holds(self):
        self.holds(self.req(change={'rawSha256': '0' * 64}), 'motion_capture_geometry_unverified')            # stale screenshot hash
        self.holds(self.req(change={'phase': 'post'}), 'motion_capture_geometry_unverified')                  # post-action capture
        self.holds(self.req(change={'bbox': None}), 'motion_capture_geometry_unverified')                     # targeted step, no box
        self.holds(self.req(change={'bbox': {'x': 1990, 'y': 0, 'w': 50, 'h': 10}}), 'motion_capture_geometry_unverified')
        self.holds(self.req(change={'viewport': {'w': 0, 'h': 1125}}), 'motion_capture_geometry_unverified')
        png(self.rec / 'padded.png', (1600, 1000))                                                             # not a uniform scale
        self.holds(self.req(change={'rawMedia': 'padded.png', 'rawSha256': sha(self.rec / 'padded.png')}), 'motion_capture_geometry_unverified')
        (self.rec / 'broken.png').write_bytes(b'not a png')
        self.holds(self.req(change={'rawMedia': 'broken.png', 'rawSha256': sha(self.rec / 'broken.png')}), 'motion_capture_geometry_unverified')
        self.holds(self.req(change={'boundStep': {**self.step, 'motionSceneId': 's06'}}), 'motion_geometry_mapping_conflict')
        self.holds(self.req(change={'boundStep': {**self.step, 'capture': False}}), 'motion_geometry_mapping_conflict')
        r = self.req(); r['changes'].append(dict(r['changes'][0]))
        self.holds(r, 'motion_invalid_geometry_changes')
        self.holds(self.req(changes=[]), 'motion_invalid_geometry_changes')
        (self.tmp / 'out').mkdir()
        with self.assertRaises(md.MotionHold) as cm:
            md.run(self.req())
        self.assertEqual(cm.exception.code, 'motion_output_exists')

    def test_injected_fit_gets_the_transient_step(self):
        seen = {}

        def fit(steps, recording_dir, drawer, *, captions_from_narration, progress):
            seen.update(step=steps[0], rec=recording_dir)
            (Path(drawer.ns['out']) / 'slides').mkdir(parents=True, exist_ok=True)
            png(Path(drawer.ns['out']) / 'slides' / 's05.png', (16, 9))
            return [{'id': 's05', 'image': 'assets/slides/s05.png', 'target': {'x': 1, 'y': 2, 'width': 3, 'height': 4},
                     'viewport': {'width': 16, 'height': 9}, 'narration': '', 'caption': '', 'route': '', 'action': 'click'}]

        class D:
            def __init__(self, out): self.ns = {'out': out}
        rows = md.run(self.req(), fit=fit, load=lambda **k: D(k['out_dir']))
        st = seen['step']
        self.assertEqual(st['id'], 's05')
        self.assertEqual(st['media'], {'pre': 'step_new.png'})
        self.assertEqual(st['target']['hint'], {'bbox': {'x': 1437, 'y': 270, 'w': 145, 'h': 20}, 'viewport': {'w': 2000, 'h': 1125}})
        self.assertNotIn('dpr', st, 'DPR is never applied twice: geometry comes from the PNG and viewport')
        self.assertEqual(self.step['motionSceneId'], 's05', 'the bound script step itself is not mutated')
        self.assertEqual(rows[0]['fittedSha256'], sha(self.tmp / 'out' / 'assets' / 'slides' / 's05.png'))
        self.assertEqual(set(rows[0]['source']), set(md.SOURCES))

        def wrong(steps, *a, **k):
            return [{'id': 's99', 'image': 'x'}]
        with self.assertRaises(md.MotionHold) as cm:
            md.run(self.req(outDir=str(self.tmp / 'o2')), fit=wrong, load=lambda **k: D(k['out_dir']))
        self.assertEqual(cm.exception.code, 'motion_geometry_mapping_conflict')


class RealGeometryTest(Base):
    """Synthetic PNG through the REAL M2 fit (fx_draw.from_recording_slide + assemble's fit_slide_to_frame)."""

    def test_css_box_scaled_into_screenshot_pixels(self):
        rows = md.run(self.req())
        self.assertEqual(rows[0]['target'], {'x': 1150, 'y': 216, 'width': 116, 'height': 16})   # 0.8 px per CSS px
        self.assertEqual(rows[0]['viewport'], {'width': 1600, 'height': 900})
        with Image.open(rows[0]['fittedPath']) as im:
            self.assertEqual(im.size, (1600, 900))

    def test_non_16_9_capture_is_padded_and_box_shifted(self):
        png(self.rec / 'tall.png', (1200, 900))
        rows = md.run(self.req(change={'rawMedia': 'tall.png', 'rawSha256': sha(self.rec / 'tall.png'), 'viewport': {'w': 1200, 'h': 900},
                                       'bbox': {'x': 100, 'y': 50, 'w': 40, 'h': 20}}))
        with Image.open(rows[0]['fittedPath']) as im:
            self.assertEqual(im.size, (1600, 900))
        self.assertEqual(rows[0]['target']['x'], 100 + 200)

    def test_untargeted_step(self):
        self.step = {**self.step, 'action': 'navigate', 'target': None}
        rows = md.run(self.req(change={'bbox': None}))
        self.assertIsNone(rows[0]['target'])


if __name__ == '__main__':
    unittest.main()
