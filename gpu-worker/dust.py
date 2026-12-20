"""Motion-compensated dust and dirt repair for the Revive GPU worker.

Dust, dirt and sparkle on a film print sit on ONE frame only; the picture under them is on the frames before and
after, usually moved a little. The repair therefore:
1. follows the motion (RAFT optical flow) to line up the previous and the next frame with this one,
2. calls a pixel dirt only where this frame differs sharply from BOTH lined-up neighbours, in the same direction
   (both brighter or both darker), while the neighbours agree with each other, and the tracking there is trusted,
3. keeps only speck-sized marks: a large area that changes (a flash, a lamp, a door opening) is real picture,
4. rebuilds only those pixels from the two neighbours. Every other pixel, including film grain and moving edges,
   is left exactly as it was (unlike a plain 3-frame median, which touches every pixel).
"""
from __future__ import annotations

import os
import subprocess
from pathlib import Path

import numpy as np

THRESHOLD = float(os.environ.get("DUST_THRESHOLD", "0.10"))  # difference (0-1) a speck must stand out by
AGREE = 0.5  # neighbours must agree within THRESHOLD * AGREE
MAX_LOCAL = 0.25  # more than this share of a 31x31 area flagged = real picture change, not dirt
MAX_FRAME = 0.02  # more than this share of the frame flagged = flash or cut: frame left alone
CUT = 0.08  # mean |dY| between frames that marks a scene cut (no repair across it)
FLOW_W = int(os.environ.get("DUST_FLOW_WIDTH", "640"))  # tracking width (multiple of 8); flow is smooth


def _luma(x):
    return 0.2126 * x[:, 0:1] + 0.7152 * x[:, 1:2] + 0.0722 * x[:, 2:3]


class Repair:
    def __init__(self, device):
        import colorize  # shares RAFT and the warp/trust helpers with the colour stage
        self.c, self.dev = colorize, device
        self.raft = colorize._raft(device)
        self.found = 0  # pixels repaired (for the log)
        self.frames = 0  # frames that had repairs

    def _flow_pair(self, y_t, y_s, return_raw=False):
        """Flow t->s and s->t at the tracking size, scaled to full-resolution pixels."""
        import torch.nn.functional as F
        h, w = y_t.shape[-2:]
        fh, fw = self.c.flow_size(h, w, FLOW_W)
        a = F.interpolate(y_t, size=(fh, fw), mode="area" if fh <= h else "bilinear") * 100
        b = F.interpolate(y_s, size=(fh, fw), mode="area" if fh <= h else "bilinear") * 100
        f_ts, f_st = self.c.flows(self.raft, a, b)
        # Tracking trusted where forward and backward motion agree and the point stays in the picture. (Not the
        # colour stage's brightness test: a speck of dirt is, by definition, a brightness mismatch.)
        back, inside = self.c.warp(f_st, f_ts)
        err = (f_ts + back).pow(2).sum(1, keepdim=True)
        mag = f_ts.pow(2).sum(1, keepdim=True) + back.pow(2).sum(1, keepdim=True)
        v = (err < 0.01 * mag + 1.0).float() * inside
        # A speck can upset the tracking right under it: fill untrusted holes smaller than ~9 px (closing).
        v = -F.max_pool2d(-F.max_pool2d(v, 9, stride=1, padding=4), 9, stride=1, padding=4)
        scale = f_ts.new_tensor([w / fw, h / fh]).view(1, 2, 1, 1)
        up = lambda f: F.interpolate(f, size=(h, w), mode="bilinear", align_corners=False) * scale  # noqa: E731
        if return_raw:
            return up(f_ts), F.interpolate(v, size=(h, w), mode="bilinear", align_corners=False), (f_ts, f_st, fw, fh)
        return up(f_ts), F.interpolate(v, size=(h, w), mode="bilinear", align_corners=False)

    def frame(self, prev, cur, nxt, save_flow_fn=None):
        """prev/cur/nxt: (1,3,H,W) 0..1 (prev/nxt may be None at an edge or cut). Returns the repaired frame."""
        import torch
        import torch.nn.functional as F
        if prev is None or nxt is None:
            return cur
        y = _luma(cur)
        f_p, v_p, raw_p = self._flow_pair(y, _luma(prev), return_raw=save_flow_fn is not None) if save_flow_fn is not None else (*self._flow_pair(y, _luma(prev)), None)
        if save_flow_fn is not None and raw_p is not None:
            save_flow_fn(*raw_p)
        f_n, v_n = self._flow_pair(y, _luma(nxt))
        wp, _ = self.c.warp(prev, f_p)
        wn, _ = self.c.warp(nxt, f_n)
        d_p, d_n = y - _luma(wp), y - _luma(wn)
        trusted = (v_p > 0.5) & (v_n > 0.5)
        speck = trusted & (torch.sign(d_p) == torch.sign(d_n)) & (torch.minimum(d_p.abs(), d_n.abs()) > THRESHOLD) \
            & ((_luma(wp) - _luma(wn)).abs() < THRESHOLD * AGREE)
        m = speck.float()
        if float(m.mean()) > MAX_FRAME:
            return cur  # a flash, a cut the detector missed, or a badly tracked frame: leave it alone
        local = F.avg_pool2d(m, 31, stride=1, padding=15, count_include_pad=False)
        m = m * (local < MAX_LOCAL).float()
        if float(m.sum()) == 0:
            return cur
        # cover the soft rim of each speck, then blend smoothly
        m = F.max_pool2d(m, 3, stride=1, padding=1)
        m = F.avg_pool2d(m, 3, stride=1, padding=1)
        self.found += int((m > 0.5).sum())
        self.frames += 1
        return cur * (1 - m) + (wp + wn) * 0.5 * m


def dust_file(inp: Path, out: Path, *, ffmpeg, probe, device, fps, keys, emit_from, emit_to, progress, cancelled, log: Path, flow_cache=None):
    """Repair dust in inp into a lossless RGB FFV1 file. The first `keys` frames (colour-pin frames) are copied
    untouched; of the video frames after them, [emit_from, emit_to) are written (the others are context: used as
    neighbours only). If `flow_cache` dict is provided, downsampled (prev, cur) flow pairs are stored so colorize.py
    skips redundant RAFT calls. Returns the number of video frames written."""
    import torch
    import torch.nn.functional as F
    import colorize

    w, h, n = probe(inp)
    n -= keys
    lf = open(log, "ab")
    enc = subprocess.Popen([ffmpeg, "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{w}x{h}",
                            "-framerate", fps, "-i", "-", "-c:v", "ffv1", "-level", "3", "-g", "1", "-slices", "4",
                            "-slicecrc", "0", "-pix_fmt", "gbrp", str(out)], stdin=subprocess.PIPE, stdout=lf, stderr=subprocess.STDOUT)
    rep = Repair(device)
    written = read = 0
    win = []  # (index, frame tensor) of the last three video frames

    def emit(i, prev, cur, nxt):
        nonlocal written
        if emit_from <= i < emit_to:
            saver = None
            if flow_cache is not None and prev is not None:
                G = colorize.FLOW_SIZE
                def saver(f_ts, f_st, fw, fh):
                    sc = f_ts.new_tensor([G / fw, G / fh]).view(1, 2, 1, 1)
                    d1 = (F.interpolate(f_ts, size=(G, G), mode="bilinear", align_corners=False) * sc).to("cpu", torch.float16).numpy()
                    d2 = (F.interpolate(f_st, size=(G, G), mode="bilinear", align_corners=False) * sc).to("cpu", torch.float16).numpy()
                    flow_cache[(i - 1, i)] = (d1, d2)
            colorize._write(enc, rep.frame(prev, cur, nxt, save_flow_fn=saver))
            written += 1

    def same_shot(a, b):
        return a is not None and b is not None and float((_luma(a) - _luma(b)).abs().mean()) < CUT

    try:
        with torch.inference_mode():
            for k, arr in enumerate(colorize._decode(ffmpeg, inp, w, h)):
                colorize._check_cancel(cancelled)
                if k < keys:
                    enc.stdin.write(np.frombuffer(arr, np.uint8).tobytes())  # pinned frames: untouched
                    continue
                x = colorize._to_tensor(np.frombuffer(arr, np.uint8).reshape(h, w, 3), device)
                win.append((read, x))
                read += 1
                if read == 2:
                    emit(0, None, win[0][1], None)  # first frame: no frame before it, left as it is
                if len(win) == 3:
                    (_, a), (i, b), (_, c) = win
                    emit(i, a if same_shot(a, b) else None, b, c if same_shot(b, c) else None)
                    win.pop(0)
                progress(min(0.99, read / max(n, 1)))
            if win:  # last frame (or the only one): no frame after it, left as it is
                emit(win[-1][0], None, win[-1][1], None)
    finally:
        try:
            enc.stdin.close()
        except OSError:
            pass
        enc.wait()
        lf.close()
    if enc.returncode != 0:
        raise RuntimeError("dust repair encoder failed")
    if read != n:
        raise RuntimeError(f"dust repair decoded {read} of {n} frames")
    if written != emit_to - emit_from:
        raise RuntimeError(f"dust repair wrote {written} of {emit_to - emit_from} frames")
    with open(log, "a") as f:
        f.write(f"dust repair: {rep.found} pixels in {rep.frames} of {read} frames\n")
    return written
