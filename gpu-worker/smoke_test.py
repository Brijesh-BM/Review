"""Standalone smoke test and GPU benchmark for the Revive GPU worker.

Run on any machine (CPU verifies maths/validation; CUDA also benchmarks real FPS, VRAM, and estimated $/movie):
    python gpu-worker/smoke_test.py
"""
from __future__ import annotations

import os
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import colorize
import engines
import worker


def test_validation():
    p = engines.validate({
        "engine": "spandrel", "model": "realesr-general-x4v3", "width": 640, "height": 360,
        "fps": "24/1", "frames": 10, "codec": "hevc", "quality": 18,
    })
    assert p["width"] == 640 and p["single_frame"] is False
    p2 = engines.validate({
        "engine": "spandrel", "model": "RealESRGAN_x4plus", "width": 640, "height": 360,
        "fps": "25/1", "frames": 1, "codec": "ffv1", "quality": 0, "single_frame": True,
    })
    assert p2["single_frame"] is True and p2["codec"] == "ffv1"
    for bad in ({"engine": "bad"}, {"engine": "spandrel", "model": "../evil", "width": 640, "height": 360, "fps": "24/1", "frames": 1}):
        try:
            engines.validate(bad)
            raise AssertionError(f"should have failed: {bad}")
        except ValueError:
            pass
    print("[PASS] engines.validate")


def test_color_maths():
    try:
        import torch
    except ImportError:
        print("[SKIP] torch not installed: skipping colour maths check")
        return
    rgb_to_lab, lab_to_rgb = colorize._lab_tools()
    x = torch.rand(4, 3, 16, 16)
    rt = lab_to_rgb(rgb_to_lab(x))
    max_err = float((x - rt).abs().max())
    assert max_err < 1e-3, f"Lab roundtrip error too high: {max_err}"
    y = colorize.luma(x)
    c = torch.rand(4, 3, 16, 16)
    out = colorize.with_chroma(y, c, 1.0)
    luma_err = float((colorize.luma(out) - y).abs().max())
    assert luma_err < 1e-5, f"with_chroma broke luma preservation: {luma_err}"
    assert engines.is_rgb_pix_fmt("gbrp") and not engines.is_rgb_pix_fmt("yuv444p")
    print(f"[PASS] Lab roundtrip max_err={max_err:.6f}, luma_err={luma_err:.7f}")


def benchmark_cuda():
    try:
        import torch
        if not torch.cuda.is_available():
            print("[SKIP] no CUDA GPU detected; run on RunPod/RTX 4090 for real FPS/VRAM/$ benchmarks")
            return
    except ImportError:
        print("[SKIP] torch not installed")
        return
    import numpy as np
    import subprocess
    with tempfile.TemporaryDirectory() as td:
        inp = Path(td) / "syn.mkv"
        out = Path(td) / "out.mkv"
        subprocess.run([engines.FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
                        "-f", "lavfi", "-i", "testsrc2=size=640x480:rate=24", "-frames:v", "48",
                        "-c:v", "ffv1", "-pix_fmt", "yuv444p", str(inp)], check=True)
        torch.cuda.reset_peak_memory_stats()
        t0 = time.time()
        params = engines.validate({
            "engine": "spandrel", "model": "realesr-general-x4v3", "width": 1920, "height": 1440,
            "fps": "24/1", "frames": 48, "codec": "hevc", "quality": 20, "sharpen": 0.25, "grain": 1,
        })
        n = engines.run(params, inp, out, progress=lambda _: None, cancelled=lambda: False)
        dt = time.time() - t0
        fps = n / max(dt, 1e-3)
        vram = torch.cuda.max_memory_allocated() / 2**30
        gpu_hr_2h = (172800 / fps) / 3600
        print(f"[BENCH] {gpu_name()} realesr-general-x4v3 480p->1440p: {fps:.2f} fps, peak VRAM={vram:.2f} GB, est 2h movie={gpu_hr_2h:.1f} h (${gpu_hr_2h * 0.55:.2f} @ $0.55/h)")


def gpu_name():
    import torch
    return torch.cuda.get_device_name(0)


if __name__ == "__main__":
    test_validation()
    test_color_maths()
    assert hasattr(worker, "tasks_lock")
    print("[PASS] worker.tasks_lock present")
    if os.environ.get("RUN_BENCH", "1") == "1":
        benchmark_cuda()
