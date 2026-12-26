"""RealBasicVSR (Chan et al., CVPR 2022, Apache-2.0): video-aware 4x upscaling for real-world footage.

Image upscalers look at one frame at a time and guess the detail. RealBasicVSR also looks at the neighbouring
frames: optical flow (SPyNet) lines them up and the detail they really contain is carried forward and backward
through the clip, so it is recovered rather than invented, and it does not flicker from frame to frame.
A cleaning stage removes noise and compression damage first.

The network below is the original one from mmediting (RealBasicVSRNet / BasicVSRNet / SPyNet), written in plain
PyTorch so no mmcv/mmedit install is needed; it loads the official checkpoint unchanged (strict).
Built for low-resolution sources (SD, VHS, DVD, old web video): its 4x output of a full-HD source is 8K-sized
and needs a lot of GPU memory, so HD sources are better served by an image model with 2x (BSRGAN 2x, SwinIR 2x).
"""
import hashlib
from collections import deque
from pathlib import Path

import torch
import torch.nn.functional as F
from torch import nn

MODEL_ID = "RealBasicVSR_x4"
WEIGHTS_SHA256 = "a8d89903799991fda6aba17f7fd8bfc05a25a9c7d59b1a606807b28929381f9d"  # weights_sha256() of the generator in the official checkpoint


def flow_warp(x, flow, padding_mode="zeros"):
    _, _, h, w = x.shape
    gy, gx = torch.meshgrid(torch.arange(h, device=x.device), torch.arange(w, device=x.device), indexing="ij")
    grid = torch.stack((gx, gy), 2).type_as(x) + flow
    gxn = 2.0 * grid[..., 0] / max(w - 1, 1) - 1.0
    gyn = 2.0 * grid[..., 1] / max(h - 1, 1) - 1.0
    return F.grid_sample(x, torch.stack((gxn, gyn), dim=3), mode="bilinear", padding_mode=padding_mode, align_corners=True)


class ResidualBlockNoBN(nn.Module):
    def __init__(self, ch=64):
        super().__init__()
        self.conv1 = nn.Conv2d(ch, ch, 3, 1, 1)
        self.conv2 = nn.Conv2d(ch, ch, 3, 1, 1)
        self.relu = nn.ReLU(inplace=True)

    def forward(self, x):
        return x + self.conv2(self.relu(self.conv1(x)))


class ResidualBlocksWithInputConv(nn.Module):
    def __init__(self, cin, cout=64, blocks=30):
        super().__init__()
        self.main = nn.Sequential(nn.Conv2d(cin, cout, 3, 1, 1), nn.LeakyReLU(0.1, inplace=True),
                                  nn.Sequential(*[ResidualBlockNoBN(cout) for _ in range(blocks)]))

    def forward(self, x):
        return self.main(x)


class PixelShufflePack(nn.Module):
    def __init__(self, cin, cout, scale, k=3):
        super().__init__()
        self.scale = scale
        self.upsample_conv = nn.Conv2d(cin, cout * scale * scale, k, padding=(k - 1) // 2)

    def forward(self, x):
        return F.pixel_shuffle(self.upsample_conv(x), self.scale)


class _Conv(nn.Module):  # mmcv ConvModule without norm: keys "<i>.conv.weight"
    def __init__(self, cin, cout, relu=True):
        super().__init__()
        self.conv = nn.Conv2d(cin, cout, 7, 1, 3)
        self.relu = relu

    def forward(self, x):
        x = self.conv(x)
        return F.relu(x) if self.relu else x


class SPyNetBasicModule(nn.Module):
    def __init__(self):
        super().__init__()
        self.basic_module = nn.Sequential(_Conv(8, 32), _Conv(32, 64), _Conv(64, 32), _Conv(32, 16), _Conv(16, 2, relu=False))

    def forward(self, x):
        return self.basic_module(x)


class SPyNet(nn.Module):
    def __init__(self):
        super().__init__()
        self.basic_module = nn.ModuleList([SPyNetBasicModule() for _ in range(6)])
        self.register_buffer("mean", torch.tensor([0.485, 0.456, 0.406]).view(1, 3, 1, 1))
        self.register_buffer("std", torch.tensor([0.229, 0.224, 0.225]).view(1, 3, 1, 1))

    def compute_flow(self, ref, supp):
        n, _, h, w = ref.shape
        ref, supp = [(ref - self.mean) / self.std], [(supp - self.mean) / self.std]
        for _ in range(5):
            ref.append(F.avg_pool2d(ref[-1], 2, 2, count_include_pad=False))
            supp.append(F.avg_pool2d(supp[-1], 2, 2, count_include_pad=False))
        ref, supp = ref[::-1], supp[::-1]
        flow = ref[0].new_zeros(n, 2, h // 32, w // 32)
        for lv in range(len(ref)):
            up = flow if lv == 0 else F.interpolate(flow, scale_factor=2, mode="bilinear", align_corners=True) * 2.0
            flow = up + self.basic_module[lv](torch.cat([ref[lv], flow_warp(supp[lv], up.permute(0, 2, 3, 1), "border"), up], 1))
        return flow

    def forward(self, ref, supp):
        h, w = ref.shape[2:4]
        wu, hu = -(-w // 32) * 32, -(-h // 32) * 32
        ref = F.interpolate(ref, size=(hu, wu), mode="bilinear", align_corners=False)
        supp = F.interpolate(supp, size=(hu, wu), mode="bilinear", align_corners=False)
        flow = F.interpolate(self.compute_flow(ref, supp), size=(h, w), mode="bilinear", align_corners=False)
        flow[:, 0] *= w / wu
        flow[:, 1] *= h / hu
        return flow


class BasicVSRNet(nn.Module):
    def __init__(self, ch=64, blocks=20):
        super().__init__()
        self.ch = ch
        self.spynet = SPyNet()
        self.backward_resblocks = ResidualBlocksWithInputConv(ch + 3, ch, blocks)
        self.forward_resblocks = ResidualBlocksWithInputConv(ch + 3, ch, blocks)
        self.fusion = nn.Conv2d(ch * 2, ch, 1, 1, 0)
        self.upsample1 = PixelShufflePack(ch, ch, 2)
        self.upsample2 = PixelShufflePack(ch, 64, 2)
        self.conv_hr = nn.Conv2d(64, 64, 3, 1, 1)
        self.conv_last = nn.Conv2d(64, 3, 3, 1, 1)
        self.lrelu = nn.LeakyReLU(0.1, inplace=True)

    def forward(self, lrs):
        n, t, c, h, w = lrs.shape
        a = lrs[:, :-1].reshape(-1, c, h, w)
        b = lrs[:, 1:].reshape(-1, c, h, w)
        flows_backward = self.spynet(a, b).view(n, t - 1, 2, h, w)
        flows_forward = self.spynet(b, a).view(n, t - 1, 2, h, w)
        feats = []
        prop = lrs.new_zeros(n, self.ch, h, w)
        for i in range(t - 1, -1, -1):  # backward in time
            if i < t - 1:
                prop = flow_warp(prop, flows_backward[:, i].permute(0, 2, 3, 1))
            prop = self.backward_resblocks(torch.cat([lrs[:, i], prop], 1))
            feats.append(prop)
        feats = feats[::-1]
        prop = torch.zeros_like(prop)
        outs = []
        for i in range(t):  # forward in time, then upsample with both directions
            cur = lrs[:, i]
            if i > 0:
                prop = flow_warp(prop, flows_forward[:, i - 1].permute(0, 2, 3, 1))
            prop = self.forward_resblocks(torch.cat([cur, prop], 1))
            o = self.lrelu(self.fusion(torch.cat([feats[i], prop], 1)))
            o = self.lrelu(self.upsample1(o))
            o = self.lrelu(self.upsample2(o))
            o = self.conv_last(self.lrelu(self.conv_hr(o)))
            outs.append(o + F.interpolate(cur, scale_factor=4, mode="bilinear", align_corners=False))
            feats[i] = None  # free memory as we go
        return torch.stack(outs, 1)


class RealBasicVSRNet(nn.Module):
    def __init__(self, ch=64, prop_blocks=20, clean_blocks=20):
        super().__init__()
        self.image_cleaning = nn.Sequential(ResidualBlocksWithInputConv(3, ch, clean_blocks), nn.Conv2d(ch, 3, 3, 1, 1))
        self.basicvsr = BasicVSRNet(ch, prop_blocks)

    def forward(self, lqs):
        n, t, c, h, w = lqs.shape
        # Official setting (dynamic_refine_thres = 255): one cleaning pass.
        x = lqs.reshape(-1, c, h, w)
        lqs = (x + self.image_cleaning(x)).view(n, t, c, h, w)
        return self.basicvsr(lqs)


def slim_weights(src: Path, dest: Path):
    """The official file (210 MB) also holds the training discriminator and optimiser: keep the EMA generator only."""
    ck = torch.load(str(src), map_location="cpu", weights_only=True)  # True: a file cannot run code while loading
    sd = ck.get("state_dict", ck)
    pre = "generator_ema." if any(k.startswith("generator_ema.") for k in sd) else "generator."
    out = {k[len(pre):]: v for k, v in sd.items() if k.startswith(pre)}
    if not out:  # already slim
        out = sd
    torch.save(out, str(dest))


def weights_sha256(sd) -> str:
    """Hash of the weights themselves. A slimmed file has no fixed hash: its bytes depend on the PyTorch version."""
    h = hashlib.sha256()
    for k in sorted(sd):
        h.update(f"{k} {sd[k].dtype} {tuple(sd[k].shape)}\n".encode())
        h.update(sd[k].contiguous().numpy().tobytes())
    return h.hexdigest()


class VideoUpscaler:
    """Looks like a spandrel model to the worker (scale, supports_half, model), plus stream() for whole clips."""
    scale = 4
    supports_half = True

    def __init__(self, path: Path, device):
        net = RealBasicVSRNet()
        sd = torch.load(str(path), map_location="cpu", weights_only=True)
        if weights_sha256(sd) != WEIGHTS_SHA256:
            raise RuntimeError(f"{path} is damaged or is not the official model (SHA-256 of its weights does not match). "
                               "Delete it to download it again.")
        net.load_state_dict(sd, strict=True)
        self.model = net.eval().to(device)
        self.device = device

    def half(self):
        self.model.half()
        return self

    def _run(self, xs):
        # xs: list of (3, h, w) frames -> (1, t, 3, h, w)
        if len(xs) == 1:  # flow needs two frames
            return self.model(torch.stack([xs[0], xs[0]], 0).unsqueeze(0))[0, :1]
        return self.model(torch.stack(xs, 0).unsqueeze(0))[0]

    def stream(self, items, width, height):
        """items: iterator of (buf, x) with x a (1, 3, h, w) tensor in 0..1. Yields (buf, x, y) in order.
        Works in windows: `chunk` frames are upscaled together with `ctx` real frames on each side, so detail
        carries across window joins and memory stays bounded. Windows shrink for larger frames."""
        if min(width, height) < 64:
            raise ValueError("RealBasicVSR needs frames of at least 64x64 pixels")
        chunk = max(4, min(20, int(30 * (720 * 576) / (width * height))))
        ctx = 4 if chunk >= 10 else 2
        hist: deque = deque(maxlen=ctx)
        pending = []

        def emit(final=False):
            nonlocal pending, chunk
            while pending and (final or len(pending) >= chunk + ctx):
                take = pending[:chunk]
                window = list(hist) + pending[:chunk + ctx]
                try:
                    ys = self._run([x[0] for _, x in window])
                except torch.cuda.OutOfMemoryError:
                    torch.cuda.empty_cache()
                    if chunk <= 2:
                        raise
                    chunk = max(2, chunk // 2)
                    continue
                off = len(hist)
                for i, (buf, x) in enumerate(take):
                    yield buf, x, ys[off + i].unsqueeze(0)
                hist.extend(take)
                pending = pending[len(take):]

        for item in items:
            pending.append(item)
            yield from emit()
        yield from emit(final=True)
