"""M7 P1: decoded evidence for one Motion MP4 (no network, no TTS, no model; reads the file only).

    python -m renderer.motion_evidence INPUT.mp4 --out DIR

Writes into DIR (which must not exist yet):
  evidence.json      summary: file identity, decoder version, stream metadata, coverage, hashes of every list below
  video-frames.jsonl one line per decoded frame in presentation order: index, native pts/best-effort/duration (stream
                     time base), width/height/pix_fmt, sha256 of the fixed yuv420p planes (ffmpeg framehash)
  audio-packets.jsonl one line per audio packet: index, pts, dts, duration, size, flags, payload sha256, skip/discard
                     side data (priming)
  audio-packets.framemd5  ffmpeg `-c copy -f framemd5` of the audio stream (per-packet md5, a second opinion)
Decoded PCM (native rate/channels, f32le) is streamed and hashed (sha256 + md5), never buffered or written.

Nothing is normalized to hide an offset: PTS are the stream's own, priming packets and skip samples are kept.
A file with other than exactly one video and one audio stream is refused rather than picking a convenient track.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

SCHEMA = 1


class EvidenceError(ValueError):
    """A named evidence failure; `code` is a MotionHold code the Node side understands."""

    def __init__(self, code: str, detail: str = ''):
        super().__init__(f'{code}: {detail}' if detail else code)
        self.code = code
        self.detail = detail


def _canon(value) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(',', ':')).encode()


def _sha(value) -> str:
    return hashlib.sha256(value if isinstance(value, bytes) else _canon(value)).hexdigest()


def _run(argv, *, runner=subprocess.run) -> str:
    res = runner(argv, capture_output=True, text=True, check=False)
    if res.returncode != 0:
        raise EvidenceError('motion_probe_evidence_invalid', f'{argv[0]} exited {res.returncode}: {(res.stderr or "")[-400:]}')
    return res.stdout


# ------------------------------------------------------------------------------------------------ parsers (pure)
def parse_framehash(text: str) -> list[str]:
    """Per-frame sha256 values from ffmpeg `-f framehash -hash sha256`, in output (presentation) order."""
    if '#hash: SHA256' not in text:
        raise EvidenceError('motion_probe_evidence_invalid', 'framehash output is not SHA256')
    hashes = []
    for line in text.splitlines():
        if not line or line.startswith('#'):
            continue
        parts = [p.strip() for p in line.split(',')]
        if len(parts) != 6 or parts[0] != '0' or len(parts[5]) != 64:
            raise EvidenceError('motion_probe_evidence_invalid', f'unreadable framehash line: {line[:80]}')
        hashes.append(parts[5])
    return hashes


def parse_frames(doc: dict) -> list[dict]:
    rows = []
    for i, f in enumerate(doc.get('frames') or []):
        pts = f.get('pts')
        if not isinstance(pts, int):
            raise EvidenceError('motion_probe_evidence_invalid', f'frame {i} has no native pts')
        row = {'index': i, 'pts': pts, 'bestEffort': f.get('best_effort_timestamp'), 'duration': f.get('duration'),
               'width': f.get('width'), 'height': f.get('height'), 'pixFmt': f.get('pix_fmt')}
        # M7 P5: the encoder's keyframes (GOP boundaries) bound how far a changed frame can alter its neighbours.
        if 'key_frame' in f:
            row['key'] = f.get('key_frame') == 1
        if 'pict_type' in f:
            row['pictType'] = f.get('pict_type')
        rows.append(row)
    return rows


def parse_packets(doc: dict) -> list[dict]:
    rows = []
    for i, p in enumerate(doc.get('packets') or []):
        if not isinstance(p.get('pts'), int) or not isinstance(p.get('dts'), int) or not isinstance(p.get('duration'), int):
            raise EvidenceError('motion_probe_evidence_invalid', f'audio packet {i} lacks pts/dts/duration')
        h = str(p.get('data_hash') or '')
        if not h.startswith('SHA256:') or len(h) != 71:
            raise EvidenceError('motion_probe_evidence_invalid', f'audio packet {i} lacks a payload hash')
        side = [{k: v for k, v in sorted(s.items())} for s in (p.get('side_data_list') or [])]
        rows.append({'index': i, 'pts': p['pts'], 'dts': p['dts'], 'duration': p['duration'], 'size': int(p['size']),
                     'flags': p.get('flags'), 'sha256': h[7:], 'sideData': side})
    return rows


def stream_metadata(doc: dict) -> dict:
    streams = doc.get('streams') or []
    video = [s for s in streams if s.get('codec_type') == 'video']
    audio = [s for s in streams if s.get('codec_type') == 'audio']
    if len(video) != 1 or len(audio) != 1 or len(streams) != 2:
        raise EvidenceError('motion_probe_evidence_invalid',
                            f'expected exactly one video and one audio stream, found {len(video)} video, {len(audio)} audio, {len(streams)} total')
    v, a = video[0], audio[0]
    keep_v = ['codec_name', 'profile', 'level', 'width', 'height', 'pix_fmt', 'color_range', 'color_space', 'color_transfer',
              'color_primaries', 'time_base', 'r_frame_rate', 'avg_frame_rate', 'nb_frames', 'duration_ts', 'start_pts', 'has_b_frames',
              'sample_aspect_ratio']
    keep_a = ['codec_name', 'profile', 'sample_rate', 'channels', 'channel_layout', 'sample_fmt', 'time_base', 'nb_frames', 'duration_ts',
              'start_pts', 'initial_padding']
    fmt = doc.get('format') or {}
    return {'format': {k: fmt.get(k) for k in ['format_name', 'duration', 'start_time', 'nb_streams']},
            'formatTags': fmt.get('tags') or {},
            'video': {k: v.get(k) for k in keep_v}, 'audio': {k: a.get(k) for k in keep_a}}


def check_coverage(frames: list[dict], hashes: list[str], packets: list[dict], meta: dict) -> list[str]:
    """Every reason this evidence is incomplete (an empty list = complete)."""
    issues = []
    if not frames:
        issues.append('no decoded video frames')
    if len(frames) != len(hashes):
        issues.append(f'{len(frames)} probed frames but {len(hashes)} frame hashes')
    nb = meta['video'].get('nb_frames')
    if nb is not None and str(nb).isdigit() and int(nb) != len(frames):
        issues.append(f'container says {nb} frames, decoded {len(frames)}')
    for i in range(1, len(frames)):
        prev, cur = frames[i - 1], frames[i]
        if cur['pts'] <= prev['pts']:
            issues.append(f'video pts not increasing at frame {i}')
            break
        if isinstance(prev['duration'], int) and cur['pts'] - prev['pts'] != prev['duration']:
            issues.append(f'video pts not contiguous at frame {i} ({prev["pts"]} + {prev["duration"]} != {cur["pts"]})')
            break
    dims = {(f['width'], f['height'], f['pixFmt']) for f in frames}
    if len(dims) > 1:
        issues.append(f'frame geometry/pixel format changes mid-stream: {sorted(map(str, dims))}')
    if not packets:
        issues.append('no audio packets')
    for i in range(1, len(packets)):
        if packets[i]['pts'] != packets[i - 1]['pts'] + packets[i - 1]['duration']:
            issues.append(f'audio packet pts not contiguous at packet {i}')
            break
    nba = meta['audio'].get('nb_frames')
    if nba is not None and str(nba).isdigit() and int(nba) != len(packets):
        issues.append(f'container says {nba} audio packets, read {len(packets)}')
    return issues


def _pcm_hash(path: str, *, popen: object = subprocess.Popen) -> dict:
    argv = ['ffmpeg', '-v', 'error', '-nostdin', '-i', path, '-map', '0:a:0', '-vn', '-c:a', 'pcm_f32le', '-f', 'f32le', '-']
    proc = popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE)  # type: ignore[operator]
    sha, md5, total = hashlib.sha256(), hashlib.md5(), 0
    try:
        while True:
            chunk = proc.stdout.read(1 << 20)
            if not chunk:
                break
            sha.update(chunk); md5.update(chunk); total += len(chunk)
        err = proc.stderr.read()
    finally:
        proc.stdout.close()
        proc.stderr.close()
    if proc.wait() != 0:
        raise EvidenceError('motion_probe_evidence_invalid', f'PCM decode failed: {err[-400:]!r}')
    return {'sha256': sha.hexdigest(), 'md5': md5.hexdigest(), 'bytes': total}


def _file_identity(path: str) -> dict:
    sha, md5, n = hashlib.sha256(), hashlib.md5(), 0
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            sha.update(chunk); md5.update(chunk); n += len(chunk)
    return {'sha256': sha.hexdigest(), 'md5': md5.hexdigest(), 'bytes': n}


def _jsonl(rows) -> bytes:
    return b''.join(_canon(r) + b'\n' for r in rows)


# ------------------------------------------------------------------------------------------------ collector
def collect(mp4: str, out: str, *, runner=subprocess.run, popen: object = subprocess.Popen) -> dict:
    src = Path(mp4)
    if src.is_symlink() or not src.is_file():
        raise EvidenceError('motion_unsafe_path', f'{mp4} is not a regular file')
    dest = Path(out)
    if dest.exists():
        raise EvidenceError('motion_output_exists', str(dest))
    before = _file_identity(str(src))
    probe = json.loads(_run(['ffprobe', '-v', 'error', '-show_format', '-show_streams', '-of', 'json', str(src)], runner=runner))
    meta = stream_metadata(probe)
    frames = parse_frames(json.loads(_run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_frames', '-show_entries',
                                           'frame=pts,pkt_dts,best_effort_timestamp,duration,width,height,pix_fmt,key_frame,pict_type', '-of', 'json', str(src)], runner=runner)))
    hashes = parse_framehash(_run(['ffmpeg', '-v', 'error', '-nostdin', '-i', str(src), '-map', '0:v:0', '-an', '-fps_mode', 'passthrough',
                                   '-pix_fmt', 'yuv420p', '-f', 'framehash', '-hash', 'sha256', '-'], runner=runner))
    packets = parse_packets(json.loads(_run(['ffprobe', '-v', 'error', '-select_streams', 'a:0', '-show_packets', '-show_data_hash', 'sha256',
                                             '-show_entries', 'packet=pts,dts,duration,size,flags,data_hash:packet_side_data', '-of', 'json', str(src)], runner=runner)))
    amd5 = _run(['ffmpeg', '-v', 'error', '-nostdin', '-i', str(src), '-map', '0:a:0', '-c', 'copy', '-f', 'framemd5', '-'], runner=runner)
    pcm = _pcm_hash(str(src), popen=popen)
    version = _run(['ffmpeg', '-version'], runner=runner).splitlines()[0].strip()
    issues = check_coverage(frames, hashes, packets, meta)
    for f, h in zip(frames, hashes):
        f['sha256'] = h
    after = _file_identity(str(src))
    if after != before:
        raise EvidenceError('motion_render_source_changed', f'{mp4} changed while it was being decoded')
    vbytes, abytes = _jsonl(frames), _jsonl(packets)
    amd5_lines = '\n'.join(l for l in amd5.splitlines() if l and not l.startswith('#')).encode()
    summary = {
        'schema': SCHEMA, 'kind': 'motion-decoded-evidence', 'file': {'name': src.name, **before}, 'decoder': version,
        'metadata': meta, 'metadataSha256': _sha(meta),
        'video': {'frames': len(frames), 'timeBase': meta['video']['time_base'], 'firstPts': frames[0]['pts'] if frames else None,
                  'lastPts': frames[-1]['pts'] if frames else None,
                  'framesSha256': _sha([f['sha256'] for f in frames]),
                  'timingSha256': _sha([[f['pts'], f['bestEffort'], f['duration']] for f in frames]),
                  'listSha256': _sha(vbytes),
                  'keyframes': [f['index'] for f in frames if f.get('key')]},
        'audio': {'packets': len(packets), 'timeBase': meta['audio']['time_base'],
                  'payloadSha256': _sha([[p['sha256'], p['size']] for p in packets]),
                  'timingSha256': _sha([[p['pts'], p['dts'], p['duration']] for p in packets]),
                  'primingSha256': _sha([[p['index'], p['sideData']] for p in packets if p['sideData']] + [meta['audio'].get('initial_padding')]),
                  'listSha256': _sha(abytes), 'framemd5Sha256': _sha(amd5_lines), 'pcm': pcm},
        'complete': not issues, 'issues': issues,
    }
    dest.mkdir(parents=True)
    (dest / 'video-frames.jsonl').write_bytes(vbytes)
    (dest / 'audio-packets.jsonl').write_bytes(abytes)
    (dest / 'audio-packets.framemd5').write_text(amd5)
    summary['files'] = {n: _sha((dest / n).read_bytes()) for n in ['video-frames.jsonl', 'audio-packets.jsonl', 'audio-packets.framemd5']}
    (dest / 'evidence.json').write_bytes(json.dumps(summary, indent=1, sort_keys=True).encode() + b'\n')
    return summary


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description='Decoded evidence for one Motion MP4.')
    ap.add_argument('mp4')
    ap.add_argument('--out', required=True)
    a = ap.parse_args(argv)
    try:
        s = collect(a.mp4, a.out)
    except EvidenceError as e:
        print(json.dumps({'ok': False, 'code': e.code, 'error': str(e)}))
        return 2
    print(json.dumps({'ok': True, 'complete': s['complete'], 'issues': s['issues'], 'evidence': os.path.join(a.out, 'evidence.json'),
                      'frames': s['video']['frames'], 'packets': s['audio']['packets']}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
