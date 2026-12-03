"""M7 P4: fit drift recaptures through M2's own geometry (renderer.motion_build.fit_slides), nothing else.

    echo '<request json>' | .venv/bin/python -m renderer.motion_drift

Request (JSON on stdin, every key required, unknown keys refused):
  {"schema": 1, "kind": "motion-fit-request", "recordingDir": "<abs dir holding the raw recaptures>",
   "outDir": "<abs NEW dir: fitted PNGs land in <outDir>/assets/slides/>", "captionsFromNarration": false,
   "changes": [{"sceneId": "s05", "boundStep": {...copy of the bound script step...}, "rawMedia": "step_<sha12>.png",
                "rawSha256": "<sha256 of the raw PNG bytes>", "phase": "pre",
                "bbox": {"x":..,"y":..,"w":..,"h":..}, "viewport": {"w":..,"h":..}}]}

The Node binder (tools/drift/motion-patch.mjs) has already checked that each change is bound to an approved,
evidence-backed recapture; this module re-checks every byte and field it relies on (raw hash, PNG decode, uniform
CSS->pixel scale, pre-action phase) and never trusts a caller Boolean such as `geometryVerified`. It reads only the
request's raw PNGs and writes only under `outDir` (which must not exist). No TTS, model, bridge or network import.

One JSON line on stdout: {"ok": true, "rows": [...]} or {"ok": false, "code": "...", "error": "..."} (exit 2).
"""
from __future__ import annotations

import hashlib
import json
import math
import re
import sys
from pathlib import Path

from . import fx_draw
from . import motion_build

ROOT = Path(__file__).resolve().parent.parent
SOURCES = ('renderer/motion_build.py', 'renderer/fx_draw.py', 'renderer/assemble.py', 'renderer/motion_drift.py')
SCENE_ID = re.compile(r'^s\d+$')
RAW_NAME = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]*\.png$')
REQUEST_KEYS = {'schema', 'kind', 'recordingDir', 'outDir', 'captionsFromNarration', 'changes'}
CHANGE_KEYS = {'sceneId', 'boundStep', 'rawMedia', 'rawSha256', 'phase', 'bbox', 'viewport'}


class MotionHold(ValueError):
    """A named hold; `code` is a MotionHold code the Node side understands."""

    def __init__(self, code: str, detail: str = ''):
        super().__init__(f'{code}: {detail}' if detail else code)
        self.code = code
        self.detail = detail


def sha256_file(path) -> str:
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def source_identity(root=ROOT) -> dict:
    """The M2 geometry code this fit ran (recorded with every fitted row)."""
    return {rel: sha256_file(Path(root) / rel) for rel in SOURCES}


def _num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def validate_request(req: dict) -> dict:
    if not isinstance(req, dict) or set(req) != REQUEST_KEYS:
        extra = sorted(set(req or {}) - REQUEST_KEYS) if isinstance(req, dict) else []
        raise MotionHold('motion_patch_invalid', f'request keys {sorted(req) if isinstance(req, dict) else type(req).__name__}; unknown {extra}')
    if req['schema'] != 1 or req['kind'] != 'motion-fit-request':
        raise MotionHold('motion_patch_invalid', 'request schema/kind')
    if type(req['captionsFromNarration']) is not bool:
        raise MotionHold('motion_patch_invalid', 'captionsFromNarration must be a boolean')
    for k in ('recordingDir', 'outDir'):
        if not (isinstance(req[k], str) and Path(req[k]).is_absolute()):
            raise MotionHold('motion_patch_invalid', f'{k} must be an absolute path')
    rec = Path(req['recordingDir'])
    if rec.is_symlink() or not rec.is_dir():
        raise MotionHold('motion_patch_invalid', 'recordingDir is not a directory')
    if Path(req['outDir']).exists():
        raise MotionHold('motion_output_exists', req['outDir'])
    changes = req['changes']
    if not isinstance(changes, list) or not changes:
        raise MotionHold('motion_invalid_geometry_changes', 'no changes')
    ids = [c.get('sceneId') if isinstance(c, dict) else None for c in changes]
    if len(set(ids)) != len(ids):
        raise MotionHold('motion_invalid_geometry_changes', 'a slide is changed twice')
    for c in changes:
        if not isinstance(c, dict) or set(c) != CHANGE_KEYS:
            raise MotionHold('motion_patch_invalid', f'change keys {sorted(c) if isinstance(c, dict) else c!r}')
        sid = c['sceneId']
        if not (isinstance(sid, str) and SCENE_ID.match(sid)):
            raise MotionHold('motion_invalid_geometry_changes', f'sceneId {sid!r}')
        if c['phase'] != 'pre':
            raise MotionHold('motion_capture_geometry_unverified', f'{sid}: only a pre-action capture can replace a slide (got {c["phase"]!r})')
        if not (isinstance(c['rawMedia'], str) and RAW_NAME.match(c['rawMedia'])):
            raise MotionHold('motion_patch_invalid', f'{sid}: raw media name')
        if not (isinstance(c['rawSha256'], str) and re.fullmatch(r'[a-f0-9]{64}', c['rawSha256'])):
            raise MotionHold('motion_patch_invalid', f'{sid}: raw sha256')
        b, v = c['bbox'], c['viewport']
        if b is None:
            if c['boundStep'].get('target') if isinstance(c['boundStep'], dict) else True:
                raise MotionHold('motion_capture_geometry_unverified', f'{sid}: target box missing for a targeted step')
        elif not (isinstance(b, dict) and set(b) == {'x', 'y', 'w', 'h'} and all(_num(b[k]) for k in b) and b['w'] > 0 and b['h'] > 0
                  and b['x'] >= 0 and b['y'] >= 0):
            raise MotionHold('motion_capture_geometry_unverified', f'{sid}: target box missing or invalid')
        if not (isinstance(v, dict) and set(v) == {'w', 'h'} and all(_num(v[k]) and v[k] > 0 for k in v)):
            raise MotionHold('motion_capture_geometry_unverified', f'{sid}: viewport missing or invalid')
        if b is not None and (b['x'] + b['w'] > v['w'] + 1 or b['y'] + b['h'] > v['h'] + 1):
            raise MotionHold('motion_capture_geometry_unverified', f'{sid}: target box lies outside the viewport')
        step = c['boundStep']
        if not isinstance(step, dict) or step.get('motionSceneId') != sid or step.get('capture') is False or step.get('drawn') is True:
            raise MotionHold('motion_geometry_mapping_conflict', f'{sid}: bound step is not this captured slide\'s step')
        raw = rec / c['rawMedia']
        if raw.is_symlink() or not raw.is_file():
            raise MotionHold('motion_capture_geometry_unverified', f'{sid}: raw capture is missing')
        if sha256_file(raw) != c['rawSha256']:
            raise MotionHold('motion_capture_geometry_unverified', f'{sid}: raw capture bytes are not the bound recapture (stale screenshot)')
        try:
            pw, ph = motion_build.png_size(raw, int(step.get('index', 0)) + 1)
        except Exception as e:  # Refused -> named hold
            raise MotionHold('motion_capture_geometry_unverified', f'{sid}: raw capture is not a readable PNG') from e
        sx, sy = pw / v['w'], ph / v['h']
        if abs(sx - sy) > 0.01 * max(sx, sy):
            raise MotionHold('motion_capture_geometry_unverified',
                             f'{sid}: {pw}x{ph} PNG is not a uniform scale of the {v["w"]}x{v["h"]} viewport (padded or cropped image)')
    return req


def fit_replacements(request, *, drawer, fit=motion_build.fit_slides):
    """Plan P4.4: one M2 fit per approved changed captured slide; returns M2's own rows (image/target/viewport)."""
    changes = request['changes']
    if not changes or len({c['sceneId'] for c in changes}) != len(changes):
        raise MotionHold('motion_invalid_geometry_changes')
    rows = []
    for change in changes:
        step = dict(change['boundStep'])
        if change['bbox'] is None:
            step['target'] = None                     # an untargeted step (navigate/view): no box, fitted target None
        else:
            target = dict(step.get('target') or {})
            # Today's validated CSS box in the hint, consistently (never a stale target.bbox); DPR comes from PNG/viewport.
            target['hint'] = {'bbox': change['bbox'], 'viewport': change['viewport']}
            step['target'] = target
        step.update(id=change['sceneId'], media={'pre': change['rawMedia']})
        step.pop('dpr', None)
        fitted = fit([step], request['recordingDir'], drawer, captions_from_narration=request['captionsFromNarration'],
                     progress=lambda _line: None)
        if len(fitted) != 1 or fitted[0]['id'] != change['sceneId']:
            raise MotionHold('motion_geometry_mapping_conflict', change['sceneId'])
        rows.append(fitted[0])
    return rows


def run(request, *, fit=motion_build.fit_slides, load=fx_draw.load, root=ROOT):
    req = validate_request(request)
    out = Path(req['outDir'])
    assets = out / 'assets'
    assets.mkdir(parents=True)
    drawer = load(out_dir=assets, tmp_dir=assets / '_tmp', needs_drawn_highlight=True)
    try:
        rows = fit_replacements(req, drawer=drawer, fit=fit)
    finally:
        import shutil
        shutil.rmtree(assets / '_tmp', ignore_errors=True)
    ident = source_identity(root)
    result = []
    for change, row in zip(req['changes'], rows):
        fitted = out / row['image']
        if fitted.is_symlink() or not fitted.is_file() or out.resolve() not in fitted.resolve().parents:
            raise MotionHold('motion_geometry_mapping_conflict', f'{change["sceneId"]}: fitted image missing')
        t = row['target']
        if t is not None and not (isinstance(t, dict) and all(_num(t.get(k)) for k in ('x', 'y', 'width', 'height'))):
            raise MotionHold('motion_capture_geometry_unverified', f'{change["sceneId"]}: fitted target')
        result.append({'sceneId': change['sceneId'], 'image': row['image'], 'fittedPath': str(fitted), 'fittedSha256': sha256_file(fitted),
                       'target': t, 'viewport': row['viewport'], 'rawMedia': change['rawMedia'], 'rawSha256': change['rawSha256'],
                       'input': {'bbox': change['bbox'], 'viewport': change['viewport']}, 'source': ident})
    return result


def main() -> int:
    try:
        req = json.loads(sys.stdin.read())
        rows = run(req)
    except MotionHold as e:
        print(json.dumps({'ok': False, 'code': e.code, 'error': str(e)}))
        return 2
    except motion_build.Refused as e:
        print(json.dumps({'ok': False, 'code': 'motion_capture_geometry_unverified', 'error': str(e)}))
        return 2
    except (ValueError, KeyError, TypeError) as e:
        print(json.dumps({'ok': False, 'code': 'motion_patch_invalid', 'error': str(e)}))
        return 2
    print(json.dumps({'ok': True, 'rows': rows}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
