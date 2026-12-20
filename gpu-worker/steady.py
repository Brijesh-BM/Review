"""Motion-compensated shimmer reduction ("steady detail") for the Revive GPU worker.

An image upscaler works one frame at a time, so the fine detail it invents (texture, hair, grain-like structure)
can differ a little from frame to frame: on a still or slowly moving picture that reads as shimmer. A plain
temporal filter (atadenoise) calms it but cannot follow motion.

Here each upscaled frame is split into a base (a plain enlargement of the real frame) and the AI detail on top.
The detail of the previous output is carried along the motion (RAFT optical flow, measured on the real source
frames) and blended in where that motion is trusted; elsewhere the frame keeps its own detail. The base always
comes from the current frame, so real motion, cuts and changes are never smeared: only the invented detail is
steadied. Nothing is carried across a scene cut.

STATUS (2026-12-13): experimental, NOT used by the worker. Benchmark (48 frames 160x90 -> 640x360,
realesr-general-x4v3, truth = the original 640x360 clip): shimmer 1.19 -> 0.75 (-37 %), but detail kept
76 % -> 73 % and PSNR 24.42 -> 24.36 dB. That is a small sharpness loss, so it stays off until it beats
"none" on detail as well; atadenoise (the shimmer option in run_spandrel) stays the shipped one.
"""
from __future__ import annotations

import os

STEADY = {1: float(os.environ.get("STEADY_NORMAL", "0.5")), 2: float(os.environ.get("STEADY_STRONG", "0.7"))}  # share carried over
FLOW_W = int(os.environ.get("STEADY_FLOW_WIDTH", "960"))  # tracking width (multiple of 8) on the source frames
CUT = 0.08  # mean |dY| between source frames that marks a scene cut


def available() -> bool:
    import colorize
    return colorize.flow_available()


def _luma(x):
    return 0.2126 * x[:, 0:1] + 0.7152 * x[:, 1:2] + 0.0722 * x[:, 2:3]


class Steady:
    def __init__(self, level, device):
        import colorize
        self.c, self.k = colorize, STEADY[level]
        self.raft = colorize._raft(device)
        self.prev = None  # (source luma, steadied detail)

    def __call__(self, x, y):
        """x: source frame (1,3,h,w), y: upscaled frame (1,3,H,W), both 0..1 float. Returns the steadied frame."""
        import torch.nn.functional as F
        H, W = y.shape[-2:]
        base = F.interpolate(x.float(), size=(H, W), mode="bicubic", align_corners=False)
        d = y.float() - base
        ly = _luma(x.float())
        if self.prev is not None and float((ly - self.prev[0]).abs().mean()) < CUT:
            h, w = ly.shape[-2:]
            fh, fw = self.c.flow_size(h, w, FLOW_W)
            a = F.interpolate(ly, size=(fh, fw), mode="area" if fh <= h else "bilinear") * 100
            b = F.interpolate(self.prev[0], size=(fh, fw), mode="area" if fh <= h else "bilinear") * 100
            f_tp, f_pt = self.c.flows(self.raft, a, b)
            v = self.c.trust(a, b, f_tp, f_pt)  # forward-backward agreement, in picture, brightness matches
            up = F.interpolate(f_tp, size=(H, W), mode="bilinear", align_corners=False)
            up = up * up.new_tensor([W / fw, H / fh]).view(1, 2, 1, 1)
            dw, _ = self.c.warp(self.prev[1], up, mode="bicubic")  # bicubic: carrying detail must not blur it
            v = F.interpolate(v, size=(H, W), mode="bilinear", align_corners=False)
            mixed = d + (self.k * v) * (dw - d)
            # Keep the detail as strong as this frame's own (blending patterns that do not line up exactly
            # would weaken it): the pattern is steadied, its contrast is not reduced.
            r = max(2, W // 320)
            own = F.avg_pool2d(d.pow(2).mean(1, keepdim=True), 2 * r + 1, stride=1, padding=r, count_include_pad=False).sqrt()
            got = F.avg_pool2d(mixed.pow(2).mean(1, keepdim=True), 2 * r + 1, stride=1, padding=r, count_include_pad=False).sqrt()
            d = mixed * (own / got.clamp(min=1e-4)).clamp(1.0, 1.6)
        self.prev = (ly, d)
        return base + d
