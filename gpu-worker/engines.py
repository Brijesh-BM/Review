"""AI engines for the Revive GPU worker.

spandrel  - any single-image super-resolution model (Real-ESRGAN, SwinIR, HAT, DAT, ...) loaded with
            the `spandrel` library; frames stream through the GPU, nothing is written to disk.
seedvr2   - ByteDance SeedVR2 video diffusion restoration, driven through the standalone CLI of
            numz/ComfyUI-SeedVR2_VideoUpscaler (optional, needs a big NVIDIA GPU).
"""
from __future__ import annotations

import os
import queue
import re
import shlex
import subprocess
import sys
import threading
import time
from pathlib import Path

import numpy as np

import colorize
import downloads
import dust
RBVSR_ID = "RealBasicVSR_x4"  # same as realbasicvsr.MODEL_ID; that module needs torch, so it is imported only when used

ROOT = Path(__file__).resolve().parent
MODELS = Path(os.environ.get("WORKER_MODELS", ROOT / "models"))
FFMPEG = os.environ.get("FFMPEG", "ffmpeg")
FFPROBE = os.environ.get("FFPROBE", "ffprobe")
SEEDVR2_DIR = os.environ.get("SEEDVR2_DIR", "")
SEEDVR2_PYTHON = os.environ.get("SEEDVR2_PYTHON", sys.executable)
SEEDVR2_BATCH = int(os.environ.get("SEEDVR2_BATCH", "5"))  # must be 4n+1; bigger = steadier, more VRAM
SEEDVR2_MAX_SHORT = int(os.environ.get("SEEDVR2_MAX_SHORT", "2160"))
SEEDVR2_CHUNK_SIZE = int(os.environ.get("SEEDVR2_CHUNK_SIZE", "0"))  # 0 = let CLI decide
SEEDVR2_OVERLAP = int(os.environ.get("SEEDVR2_OVERLAP", "3"))
SEEDVR2_EXTRA = os.environ.get("SEEDVR2_EXTRA_ARGS", "")  # e.g. "--blocks_to_swap 16 --dit_offload_device cpu --vae_decode_tiled"
SEEDVR2_PERSISTENT = os.environ.get("SEEDVR2_PERSISTENT", "1") != "0"
FACE_HALF = os.environ.get("FACE_HALF", "1") != "0"

# Models downloaded automatically on first use: (label, URL, SHA-256 of the file). Drop any other .pth/.safetensors into models/ to add it.
KNOWN_MODELS = {
    "realesr-general-x4v3": ("Real-ESRGAN General v3: real footage, fast",
                             "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesr-general-x4v3.pth",
                             "8dc7edb9ac80ccdc30c3a5dca6616509367f05fbc184ad95b731f05bece96292"),
    "RealESRGAN_x4plus": ("Real-ESRGAN x4plus: strongest texture rebuild",
                          "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.1.0/RealESRGAN_x4plus.pth",
                          "4fa0d38905f75ac06eb49a7951b426670021be3018265fd191d2125df9d682f1"),
    "RealESRGAN_x2plus": ("Real-ESRGAN x2plus: gentle 2x for HD sources",
                          "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.1/RealESRGAN_x2plus.pth",
                          "49fafd45f8fd7aa8d31ab2a22d14d91b536c34494a5cfe31eb5d89c2fa266abb"),
    "realesr-animevideov3": ("AnimeVideo v3: animation",
                             "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesr-animevideov3.pth",
                             "b8a8376811077954d82ca3fcf476f1ac3da3e8a68a4f4d71363008000a18b75d"),
    # Trained on compressed, blurry and noisy input (web downloads, re-encodes), not only clean film.
    "realesr-general-wdn-x4v3": ("Real-ESRGAN General v3 (denoise): compressed web video, fast",
                                 "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesr-general-wdn-x4v3.pth",
                                 "1641f8c4464b9f097c9fdda5589273713f67cf59f3d909e0bd688f0cee269dca"),
    "BSRGANx2": ("BSRGAN 2x: blurry, compressed HD to 4K",
                 "https://github.com/cszn/KAIR/releases/download/v1.0/BSRGANx2.pth",
                 "614f68bcafcf123a1ea51cc75ae5741640a8b1d49dd75757ad3ad531f772c736"),
    "BSRGAN": ("BSRGAN 4x: blurry, compressed low-resolution video",
               "https://github.com/cszn/KAIR/releases/download/v1.0/BSRGAN.pth",
               "5d505a0766160921e0388d76e1ddf08cb114303990f9080432bf2b1c988b1c54"),
    "SwinIR_RealSR_x2": ("SwinIR 2x: sharpest for compressed HD, slow",
                         "https://github.com/JingyunLiang/SwinIR/releases/download/v0.0/003_realSR_BSRGAN_DFO_s64w8_SwinIR-M_x2_GAN.pth",
                         "f397408977a3e07eb06afb7238d453a12ef35ebab7328a54241f307860dbe342"),
    # Video-aware: uses the neighbouring frames (see realbasicvsr.py). Official checkpoint, slimmed on download.
    RBVSR_ID: ("RealBasicVSR: video-aware, uses neighbouring frames (SD and low-res sources)",
                            "https://www.dropbox.com/s/eufigxmmkv5woop/RealBasicVSR.pth?dl=1",
                            "f2d73c0fe3e33869c812f608be77cbdbfc356443b718b78c9a6cb97027ce5de7"),
}
FACE_MODEL_ID = "GFPGANv1.4"
FACE_MODELS = {
    FACE_MODEL_ID: ("GFPGAN v1.4: face restoration",
                    "https://github.com/TencentARC/GFPGAN/releases/download/v1.3.4/GFPGANv1.4.pth",
                    "e2cd4703ab14f4d01fd1383a8a8b266f9a5833dacee8e6a79d3bf21a1b6be5ad"),
    # Apache-2.0. Rebuilds very blurry faces more strongly. (CodeFormer is non-commercial only, so not offered.)
    "RestoreFormer": ("RestoreFormer: stronger repair for very blurry faces",
                      "https://github.com/TencentARC/GFPGAN/releases/download/v1.3.4/RestoreFormer.pth",
                      "07404d446d62ca3d5ed38b1de09a947a1e77d46dbccec961a74d713a8f24ace0"),
}
# Used by facexlib to find and outline faces.
FACE_TOOLS = {
    "detection_Resnet50_Final.pth": ("https://github.com/xinntao/facexlib/releases/download/v0.1.0/detection_Resnet50_Final.pth",
                                     "6d1de9c2944f2ccddca5f5e010ea5ae64a39845a86311af6fdf30841b0a5a16d"),
    "parsing_parsenet.pth": ("https://github.com/xinntao/facexlib/releases/download/v0.2.2/parsing_parsenet.pth",
                             "3d558d8d0e42c20224f13cf5a29c79eba2d59913419f945545d8cf7b72920de2"),
}
FACE_CHOICES = {"gfpgan": FACE_MODEL_ID, "restoreformer": "RestoreFormer"}
SEEDVR2_MODELS = {
    "seedvr2_ema_3b_fp8_e4m3fn.safetensors": "SeedVR2 3B FP8: 12-16 GB GPUs",
    "seedvr2_ema_3b_fp16.safetensors": "SeedVR2 3B FP16: 24 GB GPUs",
    "seedvr2_ema_7b_fp8_e4m3fn_mixed_block35_fp16.safetensors": "SeedVR2 7B FP8: best quality, 24 GB+",
    "seedvr2_ema_7b_fp16.safetensors": "SeedVR2 7B FP16: best quality, 48 GB+",
    "seedvr2_ema_3b-Q4_K_M.gguf": "SeedVR2 3B GGUF Q4: 8 GB GPUs (slow)",
}

CODECS = {
    "hevc": ("yuv420p10le", lambda q: ["-c:v", "libx265", "-preset", "medium", "-crf", str(q), "-x265-params", "aq-mode=3:no-sao=1:log-level=error"]),
    # SVT-AV1 ignores FFmpeg colour tags; set them explicitly or the file has no primaries/transfer labels.
    "av1": ("yuv420p10le", lambda q: ["-c:v", "libsvtav1", "-preset", "6", "-crf", str(q), "-svtav1-params",
                                      "tune=0:color-primaries=1:transfer-characteristics=1:matrix-coefficients=1:color-range=0"]),
    "h264": ("yuv420p", lambda q: ["-c:v", "libx264", "-preset", "slow", "-crf", str(q), "-profile:v", "high"]),
    "hevc_nvenc": ("p010le", lambda q: ["-c:v", "hevc_nvenc", "-preset", "p6", "-rc", "constqp", "-qp", str(q), "-profile:v", "main10"]),
    # Still images (Revive Images): lossless RGB, so a photo comes back without any compression or chroma loss.
    "ffv1": ("gbrp", lambda q: ["-c:v", "ffv1", "-level", "3", "-g", "1", "-slices", "4", "-slicecrc", "0"]),
}
COLOR_TAGS = ["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv"]


class Cancelled(Exception):
    pass


# ---------------------------------------------------------------- hardware / capabilities
def torch_device():
    import torch
    if torch.cuda.is_available():
        return torch.device("cuda")
    if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
        return torch.device("mps")
    return torch.device("cpu")


_encoders = None


def ffmpeg_encoders():
    global _encoders
    if _encoders is None:
        out = subprocess.run([FFMPEG, "-hide_banner", "-encoders"], capture_output=True, text=True).stdout
        _encoders = {k for k, enc in (("hevc", "libx265"), ("av1", "libsvtav1"), ("h264", "libx264"), ("hevc_nvenc", "hevc_nvenc"))
                     if re.search(rf"\s{enc}\s", out)}
        if "hevc_nvenc" in _encoders:  # compiled in is not enough: needs a real NVIDIA GPU + driver
            r = subprocess.run([FFMPEG, "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30", "-frames:v", "3",
                                "-vf", "format=p010le", *CODECS["hevc_nvenc"][1](20), "-f", "null", "-"], capture_output=True)
            if r.returncode != 0:
                _encoders.discard("hevc_nvenc")
        _encoders.add("ffv1")  # built into every FFmpeg; listing it tells Revive this worker can return lossless stills
    return _encoders


def seedvr2_available():
    return bool(SEEDVR2_DIR) and (Path(SEEDVR2_DIR) / "inference_cli.py").exists()


def list_models():
    MODELS.mkdir(parents=True, exist_ok=True)
    found = {p.stem: p for p in MODELS.iterdir() if p.suffix in (".pth", ".safetensors", ".pt", ".ckpt") and p.stem not in FACE_MODELS}
    models = [{"id": k, "label": v[0], "installed": k in found} for k, v in KNOWN_MODELS.items()]
    models += [{"id": k, "label": f"{k} (custom)", "installed": True} for k in sorted(found) if k not in KNOWN_MODELS]
    return models


def describe():
    import torch
    dev = torch_device()
    gpus = []
    if dev.type == "cuda":
        for i in range(torch.cuda.device_count()):
            p = torch.cuda.get_device_properties(i)
            gpus.append({"name": p.name, "vram_gb": round(p.total_memory / 2**30, 1)})
    return {
        "device": dev.type,
        "gpus": gpus,
        "encoders": sorted(ffmpeg_encoders()),
        "engines": {
            "spandrel": {"available": True, "models": list_models(), "faces": face_available(),
                         "face_models": list(FACE_CHOICES) if face_available() else []},
            "seedvr2": {"available": seedvr2_available(),
                        "models": [{"id": k, "label": v} for k, v in SEEDVR2_MODELS.items()] if seedvr2_available() else []},
            # Not upscalers: optional first stages (work with both engines).
            "dust": {"available": colorize.flow_available()},  # motion-compensated dust repair (RAFT)
            "colorize": {"available": colorize.available(), "temporal": colorize.temporal_mode(),
                         "pins": colorize.available() and colorize.pins_available(),
                         "models": colorize.list_models(MODELS) if colorize.available() else []},
        },
    }


# ---------------------------------------------------------------- validation
SAFE_ID = re.compile(r"^[A-Za-z0-9_.\-]{1,120}$")
RATE = re.compile(r"^\d{1,6}(/\d{1,6})?$")
COLOR_HEX = re.compile(r"^#[0-9a-fA-F]{6}$")


def validate(p: dict) -> dict:
    def num(k, lo, hi, default=None, integer=False):
        v = p.get(k, default)
        if v is None:
            raise ValueError(f"missing {k}")
        v = int(v) if integer else float(v)
        if not lo <= v <= hi:
            raise ValueError(f"{k} out of range")
        return v

    engine = p.get("engine")
    if engine not in ("spandrel", "seedvr2"):
        raise ValueError("engine must be spandrel or seedvr2")
    model = str(p.get("model", ""))
    if not SAFE_ID.match(model):
        raise ValueError("bad model id")
    if engine == "spandrel" and float(p.get("face") or 0) > 0 and not face_available():
        raise ValueError("face restoration needs facexlib on this worker (pip install facexlib opencv-python-headless)")
    if engine == "seedvr2" and not seedvr2_available():
        raise ValueError("SeedVR2 is not installed on this worker")
    codec = p.get("codec", "hevc")
    if codec not in CODECS:
        raise ValueError("bad codec")
    fps = str(p.get("fps", ""))
    if not RATE.match(fps):
        raise ValueError("bad fps")
    w, h = num("width", 16, 8192, integer=True), num("height", 16, 8192, integer=True)
    if w % 2 or h % 2:
        raise ValueError("width/height must be even")
    color = bool(p.get("colorize"))
    color_model = str(p.get("color_model") or colorize.DEFAULT_MODEL)
    if color:
        if not colorize.available():
            raise ValueError("colourisation needs spandrel_extra_arches on this worker (pip install spandrel_extra_arches)")
        if color_model not in colorize.COLOR_MODELS:
            raise ValueError("bad colour model")
    # Motion-compensated dust repair (instead of Revive's plain 3-frame median, which also touches moving edges).
    dust_on = bool(p.get("dust"))
    if dust_on and not colorize.flow_available():
        raise ValueError("dust repair needs torchvision (RAFT optical flow) on this worker")
    # Colour pins: the first `keys` input frames are pinned frames; each pin marks an object (point x, y on its
    # key frame) and its colour, for task frames [from, to) after the key frames.
    keys = num("keys", 0, 200, 0, integer=True) if color else 0
    pins = []
    if keys:
        if not colorize.pins_available():
            raise ValueError('colour pins need SAM 2 on this worker (pip install "transformers==4.57.1")')
        raw = p.get("pins")
        if not isinstance(raw, list) or not 1 <= len(raw) <= 200:
            raise ValueError("bad pins")
        for q in raw:
            if not isinstance(q, dict) or not COLOR_HEX.match(str(q.get("color", ""))):
                raise ValueError("bad pin")
            key, x, y = int(q.get("key", -1)), float(q.get("x", -1)), float(q.get("y", -1))
            lo, hi = int(q.get("from", -1)), int(q.get("to", -1))
            if not (0 <= key < keys and 0 <= x <= 1 and 0 <= y <= 1 and 0 <= lo < hi <= 10_000_000):
                raise ValueError("bad pin")
            pin = {"key": key, "x": x, "y": y, "color": str(q["color"]).lower(), "from": lo, "to": hi}
            if q.get("x2") is not None:  # a box around the object instead of a single point
                x2, y2 = float(q["x2"]), float(q.get("y2", -1))
                if not (0 <= x2 <= 1 and 0 <= y2 <= 1):
                    raise ValueError("bad pin")
                pin.update(x2=x2, y2=y2)
            # Optional negative points (exclude background/skin areas)
            neg_raw = q.get("neg")
            if isinstance(neg_raw, list):
                neg = []
                for pt in neg_raw[:20]:
                    if isinstance(pt, (list, tuple)) and len(pt) == 2:
                        nx, ny = float(pt[0]), float(pt[1])
                        if 0 <= nx <= 1 and 0 <= ny <= 1:
                            neg.append([nx, ny])
                if neg:
                    pin["neg"] = neg
            # Cross-segment tracking metadata: offset (in frames) from key frame to segment frame 0.
            # 0 or absent means adjacent (normal temporal tracking); large offsets trigger appearance matching/warning.
            if q.get("key_offset") is not None:
                pin["key_offset"] = int(q["key_offset"])
            pins.append(pin)
    return {
        "keys": keys, "pins": pins, "dust": dust_on, "single_frame": bool(p.get("single_frame")),
        "colorize": color, "color_model": color_model,
        "color_amount": num("color_amount", 0.3, 1.5, 1.0),
        # context frames around a segment: they steady the colour / give dust repair its neighbours at the
        # segment's edges, then are dropped
        "skip_head": num("skip_head", 0, 64, 0, integer=True) if color or dust_on else 0,
        "skip_tail": num("skip_tail", 0, 64, 0, integer=True) if color or dust_on else 0,
        "engine": engine, "model": model, "codec": codec, "fps": fps, "width": w, "height": h,
        "quality": num("quality", 0, 51, 18), "frames": num("frames", 1, 10_000_000, integer=True),
        "sharpen": num("sharpen", 0, 1, 0), "grain": num("grain", 0, 2, 0, integer=True),
        "shimmer": num("shimmer", 0, 2, 0, integer=True),
        "strength": num("strength", 0.5, 1, 1),
        "face": num("face", 0, 1, 0) if engine == "spandrel" else 0.0,  # SeedVR2 restores faces itself
        "face_model": FACE_CHOICES.get(str(p.get("face_model") or "gfpgan"), FACE_MODEL_ID),
        "tile": num("tile", 0, 4096, 0, integer=True),
    }


# ---------------------------------------------------------------- shared helpers
def probe(path: Path):
    out = subprocess.run([FFPROBE, "-v", "error", "-select_streams", "v:0", "-count_packets", "-show_entries",
                          "stream=width,height,nb_read_packets", "-of", "csv=p=0", str(path)],
                         capture_output=True, text=True, check=True).stdout.strip().split(",")
    return int(out[0]), int(out[1]), int(out[2])


def probe_pix_fmt(path: Path) -> str:
    return subprocess.run([FFPROBE, "-v", "error", "-select_streams", "v:0", "-show_entries",
                           "stream=pix_fmt", "-of", "csv=p=0", str(path)],
                          capture_output=True, text=True).stdout.strip()


def is_rgb_pix_fmt(fmt: str) -> bool:
    return bool(re.match(r"^(gbr|rgb|bgr|argb|abgr|rgba|bgra)", (fmt or "").lower()))


def encoder_for(p):
    codec = p["codec"]
    if codec not in ffmpeg_encoders():
        codec = "hevc"  # e.g. NVENC requested but this machine has no NVIDIA encoder
    pix, args = CODECS[codec]
    return pix, args(int(round(p["quality"])))


SHIMMER = {  # keep identical to lib/pipeline.js
    1: "atadenoise=0a=0.02:0b=0.04:1a=0.02:1b=0.04:2a=0.02:2b=0.04:s=5",
    2: "atadenoise=0a=0.03:0b=0.06:1a=0.03:1b=0.06:2a=0.03:2b=0.06:s=9",
}


def post_filters(p, pix, frames=5):
    """Same finishing chain as the Revive server: exact size, BT.709, shimmer, sharpen, grain."""
    if pix == "gbrp":  # lossless still: stays RGB; only the grain is added on brightness (as in the video chain)
        f = [f"scale={p['width']}:{p['height']}:flags=lanczos+accurate_rnd+full_chroma_int", "format=gbrp", "setsar=1"]
        if p["sharpen"] > 0:
            f.append(f"cas=strength={p['sharpen']:.2f}")
        if p["grain"] in (1, 2):  # 8-bit with exact rounding: a grey photo stays exactly grey (10-bit left a 1-level cast)
            ex = "accurate_rnd+full_chroma_int+bitexact"
            f += [f"scale=out_color_matrix=bt709:out_range=pc:flags={ex},format=yuv444p", f"noise=c0s={3 if p['grain'] == 1 else 6}:c0f=u",
                  f"scale=in_color_matrix=bt709:in_range=pc:flags={ex},format=gbrp"]
        return ",".join(f)
    mid = "yuv420p10le" if pix in ("yuv420p10le", "p010le") else "yuv420p"
    f = [f"scale={p['width']}:{p['height']}:flags=lanczos+accurate_rnd:out_color_matrix=bt709:out_range=tv",
         f"format={mid}", "setsar=1"]
    if frames >= 5 and p.get("shimmer") in SHIMMER:
        f.append(SHIMMER[p["shimmer"]])
    if p["sharpen"] > 0:
        f.append(f"cas=strength={p['sharpen']:.2f}")
    if p["grain"] == 1:
        f.append("noise=c0s=3:c0f=t+u")
    if p["grain"] == 2:
        f.append("noise=c0s=6:c0f=t+u")
    f.append(f"format={pix}")
    return ",".join(f)


def run_logged(cmd, log: Path, cancelled, cwd=None):
    with open(log, "ab") as lf:
        proc = subprocess.Popen(cmd, stdout=lf, stderr=subprocess.STDOUT, cwd=cwd)
        while proc.poll() is None:
            if cancelled():
                proc.kill()
                raise Cancelled()
            time.sleep(0.5)
    if proc.returncode != 0:
        raise RuntimeError(f"{Path(cmd[0]).name} failed ({proc.returncode}): {tail(log)}")


def tail(log: Path, n=8):
    try:
        return "\n".join(log.read_text(errors="replace").strip().splitlines()[-n:])
    except OSError:
        return ""


# ---------------------------------------------------------------- spandrel engine
_model_cache = {"id": None, "model": None}


def ensure_model_file(model_id: str) -> Path:
    MODELS.mkdir(parents=True, exist_ok=True)
    known = {**KNOWN_MODELS, **FACE_MODELS}.get(model_id)
    dest = MODELS / f"{model_id}.pth"
    if model_id == RBVSR_ID and not dest.exists():  # keep only the network used for upscaling (210 MB -> 25 MB)
        full = downloads.fetch(known[1], MODELS / f"{model_id}.full", known[2])
        import realbasicvsr
        tmp = MODELS / f"{model_id}.part"
        realbasicvsr.slim_weights(full, tmp)
        tmp.replace(dest)
        full.unlink()
    if model_id == RBVSR_ID:
        return dest  # its weights are checked when they are loaded (realbasicvsr.VideoUpscaler)
    if known and dest.exists():
        return downloads.fetch(known[1], dest, known[2])
    for ext in (".pth", ".safetensors", ".pt", ".ckpt"):  # your own models
        if (MODELS / f"{model_id}{ext}").exists():
            return MODELS / f"{model_id}{ext}"
    if not known:
        raise ValueError(f"model {model_id} not found in {MODELS}")
    return downloads.fetch(known[1], dest, known[2])


# ---------------------------------------------------------------- face restoration (GFPGAN)
_face = {"model": None, "id": None, "arch": None, "helper": None, "scale": None}


def face_available():
    try:
        import cv2  # noqa: F401
        import facexlib  # noqa: F401
        return True
    except Exception:
        return False


def _face_tools(scale: int, model_id: str = FACE_MODEL_ID):
    import torch
    from facexlib.utils.face_restoration_helper import FaceRestoreHelper
    from spandrel import ModelLoader

    dev = torch_device()
    if _face["model"] is None or _face["id"] != model_id:
        _face["model"] = None
        path = str(ensure_model_file(model_id))
        with colorize.MODEL_LOCK:
            desc = ModelLoader(device=dev).load_from_file(path)
        _face["id"], _face["arch"] = model_id, desc.architecture.name
        desc.eval()
        if FACE_HALF and dev.type == "cuda" and getattr(desc, "supports_half", False):
            try:
                desc.half()
            except Exception:
                pass
        _face["model"] = desc.model
    if _face["helper"] is None or _face["scale"] != scale:
        # Faces are found on the original frame and pasted onto the AI-upscaled frame (x scale).
        # facexlib downloads its own models without checking them: put checked ones where it looks first.
        import facexlib
        weights = Path(facexlib.__file__).parent / "weights"
        for name, (url, sha256) in FACE_TOOLS.items():
            downloads.fetch(url, weights / name, sha256)
        with colorize.MODEL_LOCK:
            _face["helper"] = FaceRestoreHelper(scale, face_size=512, crop_ratio=(1, 1), det_model="retinaface_resnet50",
                                                save_ext="png", use_parse=True, device=dev, model_rootpath=str(weights))
        _face["scale"] = scale
    return _face["model"], _face["helper"]


def restore_faces(orig_rgb: np.ndarray, up_rgb: np.ndarray, scale: int, weight: float, model_id: str = FACE_MODEL_ID) -> np.ndarray:
    """GFPGAN v1.4 or RestoreFormer on every face. weight 0..1 blends the restored face with the original crop."""
    import cv2
    import torch

    model, helper = _face_tools(scale, model_id)
    gfpgan = _face["arch"] == "GFPGAN"
    dtype = next(model.parameters()).dtype
    helper.clean_all()
    helper.read_image(np.ascontiguousarray(orig_rgb[:, :, ::-1]))  # facexlib works in BGR
    if helper.get_face_landmarks_5(only_center_face=False, eye_dist_threshold=5) == 0:
        return up_rgb
    helper.align_warp_face()
    dev = torch_device()
    with torch.inference_mode():
        for crop in helper.cropped_faces:
            t = torch.from_numpy(np.ascontiguousarray(crop[:, :, ::-1])).to(dev).permute(2, 0, 1).to(dtype).div(255)
            t = t.sub(0.5).div(0.5).unsqueeze(0)
            # randomize_noise=False keeps the same face identical from frame to frame (no flicker).
            out = model(t, return_rgb=False, randomize_noise=False)[0] if gfpgan else model(t)[0]
            out = out.float().clamp(-1, 1).add(1).div(2)[0].permute(1, 2, 0).cpu().numpy()
            restored = np.ascontiguousarray((out[:, :, ::-1] * 255).round().astype(np.uint8))
            if weight < 0.999:
                restored = cv2.addWeighted(restored, weight, crop, 1 - weight, 0)
            helper.add_restored_face(restored)
    helper.get_inverse_affine(None)
    pasted = helper.paste_faces_to_input_image(upsample_img=np.ascontiguousarray(up_rgb[:, :, ::-1]))
    return np.ascontiguousarray(pasted[:, :, ::-1])


def load_spandrel(model_id: str):
    import torch
    from spandrel import ImageModelDescriptor, ModelLoader

    if _model_cache["id"] == model_id:
        return _model_cache["model"]
    _model_cache.update(id=None, model=None)
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    dev = torch_device()
    if model_id == RBVSR_ID:  # video-aware model: not a spandrel architecture
        import realbasicvsr
        path = ensure_model_file(model_id)
        with colorize.MODEL_LOCK:
            desc = realbasicvsr.VideoUpscaler(path, dev)
        if dev.type == "cuda":
            desc.half()
        _model_cache.update(id=model_id, model=desc)
        return desc
    path = str(ensure_model_file(model_id))
    with colorize.MODEL_LOCK:
        desc = ModelLoader(device=dev).load_from_file(path)
    if not isinstance(desc, ImageModelDescriptor):
        raise ValueError(f"{model_id} is not an image super-resolution model")
    desc.eval()
    if dev.type == "cuda" and desc.supports_half:
        desc.half()
    _model_cache.update(id=model_id, model=desc)
    return desc


def infer(model, x, tile: int):
    if tile <= 0:
        return model(x)
    _, _, h, w = x.shape
    s, pad = model.scale, 16
    out = None
    for y0 in range(0, h, tile):
        for x0 in range(0, w, tile):
            y1, x1 = min(y0 + tile, h), min(x0 + tile, w)
            ya, xa, yb, xb = max(y0 - pad, 0), max(x0 - pad, 0), min(y1 + pad, h), min(x1 + pad, w)
            o = model(x[:, :, ya:yb, xa:xb])
            if out is None:
                out = x.new_zeros((1, o.shape[1], h * s, w * s))
            out[:, :, y0 * s:y1 * s, x0 * s:x1 * s] = o[:, :, (y0 - ya) * s:(y1 - ya) * s, (x0 - xa) * s:(x1 - xa) * s]
    return out


def run_spandrel(p, inp: Path, out: Path, progress, cancelled):
    import torch

    model = load_spandrel(p["model"])
    dev = torch_device()
    dtype = next(model.model.parameters()).dtype
    w, h, n = probe(inp)
    s = model.scale
    pix, enc_args = encoder_for(p)
    log = out.with_suffix(".log")

    dec_vf = "format=rgb24" if is_rgb_pix_fmt(probe_pix_fmt(inp)) else \
        "scale=in_color_matrix=bt709:in_range=tv:flags=accurate_rnd+full_chroma_int,format=rgb24"
    dec = subprocess.Popen([FFMPEG, "-v", "error", "-i", str(inp), "-map", "0:v:0",
                            "-vf", dec_vf,
                            "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    lf = open(log, "ab")
    enc = subprocess.Popen([FFMPEG, "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{w * s}x{h * s}",
                            "-framerate", p["fps"], "-i", "-", "-vf", post_filters(p, pix, n), *enc_args,
                            *(COLOR_TAGS if pix != "gbrp" else []), str(out)],
                           stdin=subprocess.PIPE, stdout=lf, stderr=subprocess.STDOUT)

    inq: queue.Queue = queue.Queue(maxsize=6)
    outq: queue.Queue = queue.Queue(maxsize=6)
    frame_bytes = w * h * 3
    errors = []

    def reader():
        try:
            while True:
                buf = dec.stdout.read(frame_bytes)
                if len(buf) < frame_bytes:
                    break
                inq.put(buf)
        finally:
            inq.put(None)

    def writer():
        try:
            while (b := outq.get()) is not None:
                enc.stdin.write(b)
        except Exception as e:  # encoder died
            errors.append(e)
            while outq.get() is not None:
                pass

    threading.Thread(target=reader, daemon=True).start()
    wt = threading.Thread(target=writer, daemon=True)
    wt.start()

    tile, done = p["tile"], 0

    def frames():
        while (b := inq.get()) is not None:
            if cancelled():
                raise Cancelled()
            if errors:
                raise RuntimeError(f"encoder failed: {tail(log)}")
            t = torch.from_numpy(np.frombuffer(b, np.uint8).reshape(h, w, 3)).to(dev)
            yield b, t.permute(2, 0, 1).unsqueeze(0).to(dtype).div_(255)

    def upscaled():
        nonlocal tile
        if hasattr(model, "stream"):  # video-aware model: works on runs of frames
            yield from model.stream(frames(), w, h)
            return
        for b, x in frames():
            while True:
                try:
                    y = infer(model, x, tile)
                    break
                except torch.cuda.OutOfMemoryError:
                    torch.cuda.empty_cache()
                    tile = 512 if tile == 0 else tile // 2
                    if tile < 64:
                        raise
            yield b, x, y

    try:
        with torch.inference_mode():
            for buf, x, y in upscaled():
                if p["strength"] < 0.999:  # AI strength: mix in a plain bicubic enlargement of the original
                    base = torch.nn.functional.interpolate(x, size=y.shape[-2:], mode="bicubic", align_corners=False)
                    y = y.mul_(p["strength"]).add_(base, alpha=1 - p["strength"])
                y = (y.clamp_(0, 1).mul_(255).round_().to(torch.uint8))[0].permute(1, 2, 0).contiguous().cpu().numpy()
                if p["face"] > 0:
                    y = restore_faces(np.frombuffer(buf, np.uint8).reshape(h, w, 3), y, s, p["face"], p["face_model"])
                outq.put(y.tobytes())
                done += 1
                progress(min(0.99, done / max(n, 1)))
    finally:
        outq.put(None)
        wt.join()
        try:
            enc.stdin.close()
        except OSError:
            pass
        dec.kill()
        enc.wait()
        lf.close()
    if enc.returncode != 0 or errors:
        raise RuntimeError(f"encoder failed: {tail(log)}")
    if done != n:
        raise RuntimeError(f"processed {done} of {n} frames")
    return done


# ---------------------------------------------------------------- SeedVR2 engine
_seedvr2_mod = {"loaded": False, "fn": None}


def _seedvr2_inprocess(cmd_args: list[str], log: Path, cancelled) -> bool:
    """Attempt to keep SeedVR2 warm in-process across segments so 3B/7B weights are not reloaded per 20s clip.
    Returns False if the upstream CLI version does not expose a reusable entry point (falls back to subprocess).
    """
    if not SEEDVR2_PERSISTENT:
        return False
    try:
        if not _seedvr2_mod["loaded"]:
            if str(SEEDVR2_DIR) not in sys.path:
                sys.path.insert(0, str(SEEDVR2_DIR))
            import inference_cli  # type: ignore
            _seedvr2_mod["fn"] = getattr(inference_cli, "run_inference", None) or getattr(inference_cli, "main", None)
            _seedvr2_mod["loaded"] = True
        fn = _seedvr2_mod["fn"]
        if fn is None or fn.__name__ == "main":
            return False
        if cancelled():
            raise Cancelled()
        with open(log, "ab") as lf:
            lf.write(b"[seedvr2] running warm in-process\n")
        fn(cmd_args)
        return True
    except Cancelled:
        raise
    except Exception as e:
        with open(log, "ab") as lf:
            lf.write(f"[seedvr2] in-process fallback to subprocess: {e}\n".encode("utf-8", "replace"))
        return False


def run_seedvr2(p, inp: Path, out: Path, progress, cancelled):
    work = inp.parent
    log = out.with_suffix(".log")
    _, _, n = probe(inp)
    # SeedVR2's reader gets explicit BT.709 color tags so LAB colour correction stays accurate.
    seed_in = work / "seed_in.mp4"
    in_vf = "scale=out_color_matrix=bt709:out_range=tv:flags=accurate_rnd+full_chroma_int,format=yuv444p" \
        if is_rgb_pix_fmt(probe_pix_fmt(inp)) else \
        "scale=in_color_matrix=bt709:in_range=tv:flags=accurate_rnd+full_chroma_int,format=yuv444p"
    run_logged([FFMPEG, "-v", "error", "-y", "-i", str(inp), "-map", "0:v:0", "-vf", in_vf,
                "-c:v", "libx264", "-preset", "veryfast", "-qp", "0", *COLOR_TAGS, str(seed_in)], log, cancelled)
    seed_out = work / "seed_out.mp4"
    short = min(min(p["width"], p["height"]), SEEDVR2_MAX_SHORT)
    cli_args = [str(seed_in), "--output", str(seed_out),
                "--output_format", "mp4", "--resolution", str(short), "--batch_size", str(SEEDVR2_BATCH),
                "--dit_model", p["model"], "--video_backend", "ffmpeg", "--10bit", "--color_correction", "lab",
                *(["--chunk_size", str(SEEDVR2_CHUNK_SIZE), "--temporal_overlap", str(SEEDVR2_OVERLAP)] if SEEDVR2_CHUNK_SIZE > 0 else []),
                *shlex.split(SEEDVR2_EXTRA)]
    if not _seedvr2_inprocess(cli_args, log, cancelled):
        cmd = [SEEDVR2_PYTHON, str(Path(SEEDVR2_DIR) / "inference_cli.py"), *cli_args]
        t0 = time.time()
        est = max(30.0, n * 2.0)  # rough: refined by the real run, only used for the progress bar
        with open(log, "ab") as lf:
            proc = subprocess.Popen(cmd, stdout=lf, stderr=subprocess.STDOUT, cwd=SEEDVR2_DIR)
            while proc.poll() is None:
                if cancelled():
                    proc.kill()
                    raise Cancelled()
                progress(min(0.9, 0.9 * (time.time() - t0) / est))
                time.sleep(1)
        if proc.returncode != 0:
            raise RuntimeError(f"SeedVR2 failed: {tail(log)}")
    if not seed_out.exists():  # some versions write <name>_upscaled.mp4 next to the input instead
        alt = list(work.glob("seed_in_upscaled*.mp4"))
        if not alt:
            raise RuntimeError(f"SeedVR2 produced no output: {tail(log)}")
        seed_out = alt[0]
    _, _, got = probe(seed_out)
    if got < n:
        raise RuntimeError(f"SeedVR2 returned {got} of {n} frames")
    pix, enc_args = encoder_for(p)
    fit = f"scale={p['width']}:{p['height']}:flags=lanczos+accurate_rnd+full_chroma_int:in_color_matrix=bt709:in_range=tv,format=gbrp"
    if p["strength"] < 0.999:  # AI strength: blend with a plain Lanczos enlargement of the original
        graph = (f"[0:v]{fit}[ai];[1:v]{fit}[base];[ai][base]blend=all_mode=normal:all_opacity={p['strength']:.3f},"
                 f"{post_filters(p, pix, n)}[out]")
        inputs = ["-i", str(seed_out), "-i", str(inp)]
    else:
        graph, inputs = f"[0:v]{fit},{post_filters(p, pix, n)}[out]", ["-i", str(seed_out)]
    run_logged([FFMPEG, "-v", "error", "-y", *inputs, "-filter_complex", graph, "-map", "[out]", "-frames:v", str(n), "-r", p["fps"],
                *enc_args, *COLOR_TAGS, str(out)], log, cancelled)
    return n


def run(p, inp: Path, out: Path, progress, cancelled):
    """Optional stages at the source size, each lossless: dust repair -> colourise -> upscale.
    When both dust repair and colourisation run, optical flow computed in dust.py is shared with colorize.py
    so RAFT does not run 3x on the exact same frames.
    """
    engine = run_seedvr2 if p["engine"] == "seedvr2" else run_spandrel
    # rough shares of the time each stage takes, for the progress bar
    shares = [("dust", 0.15 if p["dust"] else 0), ("colour", 0.35 if p["colorize"] else 0)]
    done = 0.0
    temps = []
    src = inp
    shared_flows = {} if (p["dust"] and p["colorize"]) else None
    try:
        if p["dust"]:
            cleaned = inp.with_name("dust.mkv")
            temps.append(cleaned)
            n = probe(inp)[2] - p["keys"]
            # Colour needs the context frames too; otherwise only the segment's own frames go on.
            lo, hi = (0, n) if p["colorize"] else (p["skip_head"], n - p["skip_tail"])
            dust.dust_file(inp, cleaned, ffmpeg=FFMPEG, probe=probe, device=torch_device(), fps=p["fps"], keys=p["keys"],
                           emit_from=lo, emit_to=hi, progress=lambda v: progress(done + shares[0][1] * v), cancelled=cancelled,
                           log=out.with_suffix(".log"), flow_cache=shared_flows)
            done += shares[0][1]
            src = cleaned
        if p["colorize"]:
            # Black and white: colourise (lossless RGB at the source size), then upscale the colour frames.
            # Face restoration and the AI-strength blend then work on colour too.
            coloured = inp.with_name("colour.mkv")
            temps.append(coloured)
            base = done
            colorize.colorize_file(p, src, coloured, ffmpeg=FFMPEG, probe=probe, device=torch_device(), models_dir=MODELS,
                                   progress=lambda v: progress(base + shares[1][1] * v), cancelled=cancelled,
                                   log=out.with_suffix(".log"), flow_cache=shared_flows)
            done += shares[1][1]
            src = coloured
        return engine(p, src, out, lambda v: progress(done + (1 - done) * v), cancelled)
    finally:
        for f in temps:
            f.unlink(missing_ok=True)
