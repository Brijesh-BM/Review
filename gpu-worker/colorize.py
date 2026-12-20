"""Automatic colourisation of black-and-white footage for the Revive GPU worker.

DDColor (Apache-2.0, https://github.com/piddnad/DDColor) predicts the colour of every frame. Three rules keep
the result faithful to the film:

1. Detail is never touched. Only colour comes from the model, added as a brightness-neutral shift, so the
   output's luma (Y') is the source's own: hair, faces, texture and motion stay exactly as filmed. Where a
   colour would leave the displayable range it is reduced, never clipped, so brightness stays exact there too.
2. Colour edges follow the picture's edges. The model works at 512x512; its colour is brought to full size
   with a guided filter steered by the full-resolution picture, so colour does not bleed across edges.
3. Colour stays with the object. The model guesses each frame on its own, so an unsure object (a shirt, an
   accessory) can switch colour from frame to frame, most of all while it moves. Optical flow (RAFT) tracks
   where every pixel goes, and colour is carried along that motion with a long memory, forwards and backwards
   through the shot: each frame adds only ALPHA of its own guess. Colour is inherited only where the motion is
   trustworthy (forward and backward flow agree, brightness matches, the point stays in the picture) and never
   across a scene cut; elsewhere the frame keeps its own guess. Colour strength is carried separately, so
   conflicting guesses do not average out to grey.
   Without torchvision (or COLOR_TEMPORAL=window) the previous method is used: a per-pixel average over
   +-RADIUS frames where the picture is unchanged.

4. The user can say what colour something really is (colour pins). A pin marks an object on one frame (a point,
   or a box: a shirt rather than the whole person) and gives its colour. SAM 2.1 (Apache-2.0, via transformers)
   finds the object and follows it through the shot; inside it the pin's colour replaces the model's guess and is
   not diluted by rule 3. The pinned frames travel in front of the task's frames (`keys`) and are not output.

A colour-mode task may carry context frames (skip_head / skip_tail): they feed rule 3 at segment edges, so
neighbouring segments join without a colour step, and are dropped from the output.
"""
from __future__ import annotations

import collections
import os
import subprocess
import threading
import queue
import urllib.request
from pathlib import Path

import numpy as np

COLOR_MODELS = {
    "ddcolor_modelscope": ("Natural: DDColor, trained on the widest range of real photos",
                           "https://huggingface.co/piddnad/ddcolor_modelscope/resolve/main/pytorch_model.bin"),
    "ddcolor_artistic": ("Vivid: DDColor Artistic, richer and bolder colour",
                         "https://huggingface.co/piddnad/ddcolor_artistic/resolve/main/pytorch_model.bin"),
}
DEFAULT_MODEL = "ddcolor_modelscope"
SIZE = 512  # DDColor's training resolution
RADIUS = int(os.environ.get("COLOR_TEMPORAL_RADIUS", "3"))  # frames on each side for flicker removal
SIGMA_L = float(os.environ.get("COLOR_TEMPORAL_SIGMA", "4"))  # L* difference (0-100) at which a neighbour counts less
CUT_L = float(os.environ.get("COLOR_CUT_THRESHOLD", "10"))  # mean |dL*| between frames that marks a scene cut
GUIDE_R, GUIDE_EPS = 4, 1e-3  # guided upsampling: radius in model pixels, edge sensitivity
# Motion-tracked colour (rule 3). flow = optical flow + memory (default), window = previous method, off = none.
TEMPORAL = os.environ.get("COLOR_TEMPORAL", "flow")
ALPHA = float(os.environ.get("COLOR_FLOW_ALPHA", "0.03"))  # share of a frame's own guess; memory ~ 1/ALPHA frames
FLOW_SIZE = int(os.environ.get("COLOR_FLOW_SIZE", "256"))  # tracking grid (multiple of 8); colour is low-detail
FLOW_ITERS = int(os.environ.get("COLOR_FLOW_ITERS", "12"))  # RAFT refinement steps

# BT.709 (the restored frames are BT.709): luma weights and the chroma -> RGB offsets for full-range values.
KR, KG, KB = 0.2126, 0.7152, 0.0722


def available() -> bool:
    try:
        import spandrel_extra_arches  # noqa: F401
        return True
    except Exception:
        return False


def list_models(models_dir: Path):
    d = models_dir / "color"
    return [{"id": k, "label": v[0], "installed": (d / f"{k}.pth").exists()} for k, v in COLOR_MODELS.items()]


def model_file(models_dir: Path, model_id: str) -> Path:
    if model_id not in COLOR_MODELS:
        raise ValueError(f"unknown colour model {model_id}")
    d = models_dir / "color"  # own folder: not listed as an upscaling model
    d.mkdir(parents=True, exist_ok=True)
    f = d / f"{model_id}.pth"
    if not f.exists():
        tmp = f.with_suffix(".part")
        urllib.request.urlretrieve(COLOR_MODELS[model_id][1], tmp)
        tmp.replace(f)
    return f


_cache = {"id": None, "model": None, "installed": False}


def load(models_dir: Path, model_id: str, dev):
    if _cache["id"] == model_id:
        return _cache["model"]
    import torch
    import spandrel_extra_arches
    from spandrel import ModelLoader

    if not _cache["installed"]:
        spandrel_extra_arches.install()
        _cache["installed"] = True
    _cache.update(id=None, model=None)
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    desc = ModelLoader(device=dev).load_from_file(str(model_file(models_dir, model_id)))
    if desc.architecture.id != "DDColor":
        raise ValueError(f"{model_id} is not a DDColor model")
    model = desc.model.eval()
    model.input_size = (SIZE, SIZE)
    _cache.update(id=model_id, model=model)
    return model


# ---------------------------------------------------------------- colour maths (torch, NCHW, values 0..1)
def _lab_tools():
    # DDColor's own colour conversion (kornia, Apache-2.0), as packaged with its spandrel loader.
    from spandrel_extra_arches.architectures.DDColor.__color import lab_to_rgb, rgb_to_lab
    return rgb_to_lab, lab_to_rgb


def luma(rgb):
    return KR * rgb[:, 0:1] + KG * rgb[:, 1:2] + KB * rgb[:, 2:3]


def box(x, r):
    import torch.nn.functional as F
    return F.avg_pool2d(x, 2 * r + 1, stride=1, padding=r, count_include_pad=False)


def guided_upsample(p_low, i_low, i_full, r=GUIDE_R, eps=GUIDE_EPS):
    """Fast guided filter (He & Sun 2015): fit q = a*I + b on the low-res pair, apply it at full size."""
    import torch.nn.functional as F
    mean_i, mean_p = box(i_low, r), box(p_low, r)
    cov = box(i_low * p_low, r) - mean_i * mean_p
    var = box(i_low * i_low, r) - mean_i * mean_i
    a = cov / (var + eps)
    b = mean_p - a * mean_i
    a, b = box(a, r), box(b, r)
    size = i_full.shape[-2:]
    a = F.interpolate(a, size=size, mode="bilinear", align_corners=False)
    b = F.interpolate(b, size=size, mode="bilinear", align_corners=False)
    return a * i_full + b


def with_chroma(y, rgb_colour, amount):
    """Keep luma y exactly; take only the colour of rgb_colour (scaled by amount). Out-of-range colour is
    reduced per pixel (never clipped) so the result's luma is still exactly y."""
    import torch
    d = rgb_colour - luma(rgb_colour)  # brightness-neutral colour offset: KR*dR + KG*dG + KB*dB == 0
    d = d * amount
    big = torch.full_like(d, 1e9)
    room_up = torch.where(d > 1e-6, (1 - y) / d.clamp(min=1e-6), big)
    room_dn = torch.where(d < -1e-6, y / (-d).clamp(min=1e-6), big)
    k = torch.minimum(room_up, room_dn).amin(dim=1, keepdim=True).clamp(max=1.0)
    return y + k * d


# ---------------------------------------------------------------- one frame -> model colour
class Frame:
    __slots__ = ("y", "l_low", "ab", "scene")

    def __init__(self, y, l_low, ab, scene):
        self.y, self.l_low, self.ab, self.scene = y, l_low, ab, scene


def analyse(model, rgb, dev):
    """rgb: (1,3,H,W) 0..1. Returns full-res luma, low-res L* (0-100) and the model's a*b* (1,2,S,S)."""
    import torch
    import torch.nn.functional as F
    rgb_to_lab, lab_to_rgb = _lab_tools()
    y = luma(rgb)
    small = F.interpolate(y.expand(-1, 3, -1, -1), size=(SIZE, SIZE), mode="bilinear", align_corners=False).clamp(0, 1)
    l_low = rgb_to_lab(small)[:, :1]
    zero = torch.zeros_like(l_low)
    gray = lab_to_rgb(torch.cat([l_low, zero, zero], 1))  # the grey image exactly as DDColor was trained on
    ab = model(gray)
    return y, l_low, ab


def smooth_ab(frames, t):
    """Per-pixel temporal average of a*b* around frame t, weighted by picture similarity, same scene only."""
    import torch
    c = frames[t]
    num = torch.zeros_like(c.ab)
    den = torch.zeros_like(c.l_low)
    for s, f in enumerate(frames):
        if f is None or f.scene != c.scene:
            continue
        dt = s - t
        w = torch.exp(-((f.l_low - c.l_low) ** 2) / (2 * SIGMA_L ** 2)) * float(np.exp(-(dt * dt) / (2 * (RADIUS / 1.5 + 1e-6) ** 2)))
        num += w * f.ab
        den += w
    return num / den.clamp(min=1e-6)


def render(f, ab, amount):
    """Model colour at 512 -> guided upsample to full size -> combine with the untouched luma."""
    import torch
    rgb_to_lab, lab_to_rgb = _lab_tools()
    import torch.nn.functional as F
    y = f.y
    l_full = rgb_to_lab(y.expand(-1, 3, -1, -1).clamp(0, 1))[:, :1]
    l_lowg = F.interpolate(l_full, size=(SIZE, SIZE), mode="bilinear", align_corners=False)
    ab_full = torch.cat([guided_upsample(ab[:, i:i + 1], l_lowg / 100, l_full / 100) for i in range(2)], 1)
    colour = lab_to_rgb(torch.cat([l_full, ab_full], 1))
    return with_chroma(y, colour, amount)


# ---------------------------------------------------------------- motion tracking (optical flow)
_flow = {"model": None}


def flow_available() -> bool:
    try:
        from torchvision.models.optical_flow import raft_large  # noqa: F401
        return True
    except Exception:
        return False


def temporal_mode() -> str:
    if TEMPORAL == "flow" and not flow_available():
        return "window"
    return TEMPORAL if TEMPORAL in ("flow", "window", "off") else "flow"


def _raft(dev):
    if _flow["model"] is None:
        from torchvision.models.optical_flow import Raft_Large_Weights, raft_large
        _flow["model"] = raft_large(weights=Raft_Large_Weights.DEFAULT, progress=False).to(dev).eval()
    return _flow["model"]


def flow_size(h, w, max_w):
    """Tracking size for RAFT: multiples of 8, at most max_w wide, and at least 128 on each side (RAFT needs that)."""
    k = min(1.0, max_w / w)
    k = max(k, 128 / h, 128 / w)
    return max(128, int(round(h * k / 8)) * 8), max(128, int(round(w * k / 8)) * 8)


def flows(model, a, b):
    """RAFT both ways between two L* maps (1,1,G,G). Returns (flow a->b, flow b->a), in grid pixels."""
    import torch
    x1 = (torch.cat([a, b]) / 50 - 1).expand(-1, 3, -1, -1).contiguous()
    x2 = (torch.cat([b, a]) / 50 - 1).expand(-1, 3, -1, -1).contiguous()
    f = model(x1, x2, num_flow_updates=FLOW_ITERS)[-1]
    return f[0:1], f[1:2]


def warp(x, flow, mode="bilinear"):
    """Sample x at p + flow(p) for every pixel p. Also returns a 0/1 mask: 1 where that point is in the picture."""
    import torch
    import torch.nn.functional as F
    _, _, h, w = x.shape
    gy, gx = torch.meshgrid(torch.arange(h, device=x.device, dtype=x.dtype), torch.arange(w, device=x.device, dtype=x.dtype), indexing="ij")
    px, py = gx + flow[:, 0], gy + flow[:, 1]
    inside = ((px >= 0) & (px <= w - 1) & (py >= 0) & (py <= h - 1)).to(x.dtype).unsqueeze(1)
    grid = torch.stack([2 * px / (w - 1) - 1, 2 * py / (h - 1) - 1], -1)
    return F.grid_sample(x, grid, mode=mode, padding_mode="border", align_corners=True), inside


def trust(l_t, l_s, f_ts, f_st):
    """How far frame t may inherit from frame s, per pixel (0..1). f_ts: t->s flow, f_st: s->t flow."""
    import torch
    l_w, inside = warp(l_s, f_ts)
    back, _ = warp(f_st, f_ts)
    err = (f_ts + back).pow(2).sum(1, keepdim=True)
    mag = f_ts.pow(2).sum(1, keepdim=True) + back.pow(2).sum(1, keepdim=True)
    consistent = (err < 0.01 * mag + 1.0).to(l_t.dtype)  # forward-backward check (occlusions, bad matches)
    return consistent * inside * torch.exp(-((l_t - l_w) ** 2) / (2 * SIGMA_L ** 2))


def carry(own, own_mag, prev, prev_mag, v, alpha=ALPHA):
    """One step of the memory: blend this frame's guess with what flowed in, weighted by trust v.
    alpha: share of this frame's own guess (a number, or per pixel: 1 where a colour pin decides)."""
    keep = (1 - alpha) * v
    den = alpha + keep
    return (alpha * own + keep * prev) / den, (alpha * own_mag + keep * prev_mag) / den


# ---------------------------------------------------------------- colour pins (reference keyframes)
PIN_MODEL = os.environ.get("COLOR_PIN_MODEL", "facebook/sam2.1-hiera-small")  # SAM 2.1 (Apache-2.0)
PIN_MEMORY = 16  # tracked frames kept per pin session (SAM 2 itself looks back 7)
_sam = {"model": None, "proc": None}


def pins_available() -> bool:
    try:
        from transformers import Sam2VideoModel, Sam2VideoProcessor  # noqa: F401
        return True
    except Exception:
        return False


def _sam2(models_dir: Path, dev):
    if _sam["model"] is None:
        from transformers import Sam2VideoModel, Sam2VideoProcessor
        cache = str(models_dir / "sam2")
        _sam["proc"] = Sam2VideoProcessor.from_pretrained(PIN_MODEL, cache_dir=cache)
        _sam["model"] = Sam2VideoModel.from_pretrained(PIN_MODEL, cache_dir=cache).to(dev).eval()
    return _sam["model"], _sam["proc"]


class Pins:
    """Colour pins. Each pin says "the object at (x, y) of key frame k is this colour" for task frames
    [from, to). SAM 2 finds the object on its key frame and follows it through the frames (one tracking session
    per key frame); inside the object the pin's colour replaces the model's guess. Brightness and detail stay the
    film's own (rule 1): only a* b* change, slightly less saturated in deep shadow, as real colour is."""

    def __init__(self, pins, keys, models_dir: Path, dev):
        import torch
        rgb_to_lab, _ = _lab_tools()
        self.pins, self.dev = pins, dev
        self.model, self.proc = _sam2(models_dir, dev)
        self.by_key = {k: [i for i, q in enumerate(pins) if q["key"] == k] for k in range(keys)}
        self.sessions = {}  # key -> SAM 2 session, started on the key frame
        self.next = {}  # key -> next frame index in that session (explicit: pruning makes counting unreliable)
        self.ab, self.l = [], []
        for q in pins:
            c = torch.tensor([int(q["color"][i:i + 2], 16) / 255 for i in (1, 3, 5)]).view(1, 3, 1, 1)
            lab = rgb_to_lab(c).to(dev)
            self.l.append(float(lab[0, 0]))
            self.ab.append(lab[:, 1:])
        self.found = [0] * len(pins)  # frames where each pin's object was found (for the log)

    def _pixels(self, arr):
        return self.proc(images=arr, device=self.dev, return_tensors="pt")

    def key_frame(self, k, arr):
        """arr: the key frame, (H, W, 3) uint8."""
        import torch
        idx = self.by_key.get(k)
        if not idx:
            return
        h, w = arr.shape[:2]
        inputs = self._pixels(arr)
        sess = self.proc.init_video_session(inference_device=self.dev, dtype=torch.float32)
        for i in idx:
            q = self.pins[i]
            if "x2" in q:  # a box says exactly which object (a shirt, not the whole person)
                box = [min(q["x"], q["x2"]) * (w - 1), min(q["y"], q["y2"]) * (h - 1), max(q["x"], q["x2"]) * (w - 1), max(q["y"], q["y2"]) * (h - 1)]
                prompt = {"input_boxes": [[box]]}
            else:
                prompt = {"input_points": [[[[q["x"] * (w - 1), q["y"] * (h - 1)]]]], "input_labels": [[[1]]]}
            self.proc.add_inputs_to_inference_session(inference_session=sess, frame_idx=0, obj_ids=i + 1,
                                                      original_size=inputs.original_sizes[0], **prompt)
        self.model(inference_session=sess, frame=inputs.pixel_values[0], frame_idx=0)
        self.sessions[k] = sess
        self.next[k] = 1

    def _prune(self, sess, now):
        # Streaming keeps every frame and its tracking memory; only the last few are ever looked at.
        old = now - PIN_MEMORY
        if sess.processed_frames:
            for f in [f for f in sess.processed_frames if 0 < f < now]:
                del sess.processed_frames[f]
        for per in sess.output_dict_per_obj.values():
            for f in [f for f in per["non_cond_frame_outputs"] if f < old]:
                del per["non_cond_frame_outputs"][f]
        for per in sess.frames_tracked_per_obj.values():
            for f in [f for f in per if 0 < f < old]:
                del per[f]

    def apply(self, t, arr, l_low, ab):
        """Frame t of the task: returns (a*b* with the pins' colours, how much the pins decide per pixel 0..1)."""
        import torch
        import torch.nn.functional as F
        decided = torch.zeros_like(l_low)
        live = [k for k, idx in self.by_key.items() if k in self.sessions and any(self.pins[i]["from"] <= t < self.pins[i]["to"] for i in idx)]
        if not live:
            return ab, decided
        pixels = self._pixels(arr).pixel_values[0]
        for k in live:
            sess = self.sessions[k]
            now = self.next[k]
            self.next[k] += 1
            out = self.model(inference_session=sess, frame=pixels, frame_idx=now)
            masks = self.proc.post_process_masks([out.pred_masks], original_sizes=[[SIZE, SIZE]], binarize=False)[0]
            for j, i in enumerate(self.by_key[k]):
                q = self.pins[i]
                if not q["from"] <= t < q["to"]:
                    continue
                m = torch.sigmoid(masks[j:j + 1, :1].float()).to(ab.dtype)
                if float(m.max()) < 0.5:
                    continue  # object not in this frame
                self.found[i] += 1
                shade = ((l_low + 10) / (self.l[i] + 10)).clamp(0.3, 1.0)  # deep shadow holds less colour
                ab = ab * (1 - m) + self.ab[i] * shade * m
                decided = torch.maximum(decided, m)
            self._prune(sess, now)
        return ab, decided


def _frames(ffmpeg, inp, w, h, keys, pins):
    """The task's frames as (H, W, 3) uint8 arrays; the first `keys` (pinned frames) go to the pins only."""
    for i, buf in enumerate(_decode(ffmpeg, inp, w, h)):
        arr = np.frombuffer(buf, np.uint8).reshape(h, w, 3)
        if i < keys:
            if pins is not None:
                pins.key_frame(i, arr)
            continue
        yield arr


# ---------------------------------------------------------------- whole file
def _decode(ffmpeg, inp, w, h):
    """Yield the frames of inp as RGB bytes, read on a thread."""
    dec = subprocess.Popen([ffmpeg, "-v", "error", "-i", str(inp), "-map", "0:v:0",
                            "-vf", "scale=in_color_matrix=bt709:in_range=tv:flags=accurate_rnd+full_chroma_int,format=rgb24",
                            "-fps_mode", "passthrough",  # every stored frame exactly once: never duplicate or drop
                            "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    frame_bytes = w * h * 3
    inq: queue.Queue = queue.Queue(maxsize=4)

    def reader():
        try:
            while True:
                buf = dec.stdout.read(frame_bytes)
                if len(buf) < frame_bytes:
                    break
                inq.put(buf)
        finally:
            inq.put(None)

    threading.Thread(target=reader, daemon=True).start()
    try:
        while (buf := inq.get()) is not None:
            yield buf
    finally:
        dec.kill()


def _to_tensor(arr, device):
    import torch
    x = torch.from_numpy(arr.copy()).to(device)
    return x.permute(2, 0, 1).unsqueeze(0).float().div_(255)


def _write(enc, rgb):
    import torch
    enc.stdin.write(rgb.clamp(0, 1).mul(255).round().to(torch.uint8)[0].permute(1, 2, 0).contiguous().cpu().numpy().tobytes())


def _check_cancel(cancelled):
    if cancelled():
        from engines import Cancelled
        raise Cancelled()


def colorize_file(p, inp: Path, out: Path, *, ffmpeg, probe, device, models_dir: Path, progress, cancelled, log: Path):
    """Colourise every frame of inp into a lossless RGB FFV1 file. Returns the number of frames written."""
    import torch

    model = load(models_dir, p["color_model"], device)
    w, h, n = probe(inp)
    keys = p.get("keys", 0)
    pins = Pins(p["pins"], keys, models_dir, device) if keys else None
    n -= keys  # the pinned frames come first and are not part of the video
    head, tail = p["skip_head"], p["skip_tail"]
    keep_to = n - tail
    if keep_to - head < 1:
        raise ValueError(f"nothing to colourise: {n} frames, {head} + {tail} context")
    lf = open(log, "ab")
    enc = subprocess.Popen([ffmpeg, "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{w}x{h}",
                            "-framerate", p["fps"], "-i", "-", "-c:v", "ffv1", "-level", "3", "-g", "1", "-slices", "4",
                            "-slicecrc", "0", "-pix_fmt", "gbrp", str(out)], stdin=subprocess.PIPE, stdout=lf, stderr=subprocess.STDOUT)
    mode = temporal_mode()
    try:
        with torch.inference_mode():
            run = _colorize_flow if mode == "flow" else _colorize_window
            read, written = run(model, p, inp, enc, w, h, n, head, keep_to, ffmpeg=ffmpeg, device=device, pins=pins,
                                progress=progress, cancelled=cancelled, radius=RADIUS if mode == "window" else 0)
        if pins is not None:
            with open(log, "a") as lf2:
                lf2.write("colour pins: object found in " + ", ".join(f"{f} frames" for f in pins.found) + "\n")
    finally:
        try:
            enc.stdin.close()
        except OSError:
            pass
        enc.wait()
        lf.close()
    if enc.returncode != 0:
        raise RuntimeError("colour encoder failed")
    if read != n:
        raise RuntimeError(f"colourise decoded {read} of {n} frames")
    if written != keep_to - head:
        raise RuntimeError(f"colourised {written} of {keep_to - head} frames")
    return written


def _colorize_window(model, p, inp, enc, w, h, n, head, keep_to, *, ffmpeg, device, pins, progress, cancelled, radius):
    """Previous method (and COLOR_TEMPORAL=off with radius 0): per-pixel average over +-radius frames."""
    win: collections.deque = collections.deque()  # (source index, Frame): next-radius .. next+radius
    st = {"next": head, "read": 0, "scene": 0, "prev": None}

    def emit(final: bool):
        while st["next"] < keep_to and win:
            last = win[-1][0]
            if last < st["next"] or (not final and last < st["next"] + radius):
                return  # look-ahead for this frame not decoded yet
            frames = [f for _, f in win]
            center = st["next"] - win[0][0]
            _write(enc, render(frames[center], smooth_ab(frames, center) if radius else frames[center].ab, p["color_amount"]))
            st["next"] += 1
            while win and win[0][0] < st["next"] - radius:
                win.popleft()
            progress(min(0.99, st["next"] / max(n, 1)))

    keys = p.get("keys", 0)
    for arr in _frames(ffmpeg, inp, w, h, keys, pins):
        _check_cancel(cancelled)
        i = st["read"]
        st["read"] += 1
        if i < head - radius or i > keep_to - 1 + radius:
            continue  # context beyond the reach of the temporal window: decode only
        y, l_low, ab = analyse(model, _to_tensor(arr, device), device)
        if pins is not None:
            ab, _ = pins.apply(i, arr, l_low, ab)
        if st["prev"] is not None and float((l_low - st["prev"]).abs().mean()) > CUT_L:
            st["scene"] += 1
        st["prev"] = l_low
        win.append((i, Frame(y, l_low, ab, st["scene"])))
        emit(final=False)
    emit(final=True)
    return st["read"], st["next"] - head


def _colorize_flow(model, p, inp, enc, w, h, n, head, keep_to, *, ffmpeg, device, pins, progress, cancelled, radius):
    """Motion-tracked colour: pass 1 analyses every frame and carries colour forwards along the optical flow;
    pass 2 carries it backwards and renders. Only small maps are kept per frame (on the CPU)."""
    import torch
    import torch.nn.functional as F

    raft = _raft(device)
    G = FLOW_SIZE
    down = lambda x: F.interpolate(x, size=(G, G), mode="area")  # noqa: E731
    half = lambda x: x.to("cpu", torch.float16)  # noqa: E731
    full = lambda x: x.to(device, torch.float32)  # noqa: E731
    ab512, own, own_m, own_a, fwd, fwd_m, f_next, v_next = [], [], [], [], [], [], [], []
    prev = None  # (L grid, scene)
    scene, read = 0, 0
    keys = p.get("keys", 0)

    # ---- pass 1: model colour (and colour pins), flow to the previous frame, forward memory
    for arr in _frames(ffmpeg, inp, w, h, keys, pins):
        _check_cancel(cancelled)
        _, l_low, ab = analyse(model, _to_tensor(arr, device), device)
        alpha = ALPHA
        if pins is not None:
            ab, decided = pins.apply(read, arr, l_low, ab)
            alpha = ALPHA + (1 - ALPHA) * down(decided)  # where a pin decides, its colour is not diluted
        lg, abg = down(l_low), down(ab)
        mg = abg.norm(dim=1, keepdim=True)
        if prev is not None and float((l_low - prev[2]).abs().mean()) > CUT_L:
            scene += 1
        acc, acc_m = abg, mg
        if prev is not None and prev[1] == scene:
            f_tp, f_pt = flows(raft, lg, prev[0])  # this -> previous, previous -> this
            v = trust(lg, prev[0], f_tp, f_pt)
            pa, _ = warp(full(fwd[-1]), f_tp)
            pm, _ = warp(full(fwd_m[-1]), f_tp)
            acc, acc_m = carry(abg, mg, pa, pm, v, alpha)
            f_next[-1] = half(f_pt)  # for the backward pass: previous -> this, and its trust
            v_next[-1] = half(trust(prev[0], lg, f_pt, f_tp))
        ab512.append(half(ab))
        own.append(half(abg))
        own_m.append(half(mg))
        own_a.append(half(alpha) if pins is not None else None)
        fwd.append(half(acc))
        fwd_m.append(half(acc_m))
        f_next.append(None)
        v_next.append(None)
        prev = (lg, scene, l_low)
        read += 1
        progress(min(0.6, 0.6 * read / max(n, 1)))

    # ---- backward memory, then the final colour change per frame (a low-detail correction of the model colour)
    corr = [None] * read
    back = back_m = None
    for t in range(read - 1, -1, -1):
        a, m = full(own[t]), full(own_m[t])
        if back is not None and f_next[t] is not None:
            pa, _ = warp(back, full(f_next[t]))
            pm, _ = warp(back_m, full(f_next[t]))
            a2, m2 = carry(a, m, pa, pm, full(v_next[t]), ALPHA if own_a[t] is None else full(own_a[t]))
        else:
            a2, m2 = a, m
        back, back_m = a2, m2
        if head <= t < keep_to:
            # Both directions count; the shared own guess is counted once more than needed, which is harmless.
            mean = (full(fwd[t]) + a2) / 2
            strength = (full(fwd_m[t]) + m2) / 2
            scale = (strength / mean.norm(dim=1, keepdim=True).clamp(min=1e-3)).clamp(max=3.0)
            corr[t] = half(mean * scale - a)  # change applied to this frame's model colour
    fwd = fwd_m = f_next = v_next = own_a = None

    # ---- pass 2: render each kept frame with its tracked colour
    written = 0
    for i, arr in enumerate(_frames(ffmpeg, inp, w, h, keys, None)):
        _check_cancel(cancelled)
        if i < head or i >= keep_to:
            continue
        x = _to_tensor(arr, device)
        ab = full(ab512[i]) + F.interpolate(full(corr[i]), size=(SIZE, SIZE), mode="bilinear", align_corners=False)
        _write(enc, render(Frame(luma(x), None, None, 0), ab, p["color_amount"]))
        written += 1
        progress(0.6 + 0.39 * written / max(keep_to - head, 1))
    return read, written
