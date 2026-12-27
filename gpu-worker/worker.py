"""Revive GPU worker.

Runs on any machine with an NVIDIA GPU (rented cloud GPU, gaming PC, lab machine). The Revive
server sends it restored segments; it upscales them with AI models and returns encoded 4K video.

    WORKER_TOKEN=some-long-secret python worker.py --port 7860

One worker process uses one GPU. For several GPUs, start one process per GPU:
    CUDA_VISIBLE_DEVICES=1 WORKER_TOKEN=... python worker.py --port 7861
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import io
import json
import os
import queue
import re
import secrets
import shutil
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import uvicorn
from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import FileResponse, Response

import colorize
import engines

VERSION = 2
ROOT = Path(__file__).resolve().parent
DATA = Path(os.environ.get("WORKER_DATA", ROOT / "tasks"))
TOKEN = os.environ.get("WORKER_TOKEN", "")
MAX_INPUT = int(os.environ.get("WORKER_MAX_INPUT_GB", "20")) * 2**30
MAX_MASK_INPUT = 25 * 2**20
TASK_TTL = 6 * 3600

app = FastAPI(title="Revive GPU worker", version=str(VERSION))
tasks: dict[str, dict] = {}
tasks_lock = threading.Lock()
work: queue.Queue = queue.Queue()
state = {"running": None, "started": time.time(), "done": 0}
TID = re.compile(r"^[a-f0-9]{8,32}$")
mask_pool = ThreadPoolExecutor(1, thread_name_prefix="mask")  # own thread: one preview at a time, shared pool stays free


def auth(authorization: str = Header(default="")):
    if TOKEN and not secrets.compare_digest(authorization.encode(), f"Bearer {TOKEN}".encode()):
        raise HTTPException(401, "Bad or missing worker token")


def task_dir(tid: str) -> Path:
    if not TID.match(tid):
        raise HTTPException(400, "bad task id")
    return DATA / tid


def view(t: dict) -> dict:
    return {k: t.get(k) for k in ("id", "status", "progress", "frames", "error", "seconds")}


@app.get("/healthz")
def healthz():
    """Lightweight unauthenticated liveness probe for Docker / load balancers."""
    return {"ok": True, "version": VERSION}


@app.get("/health", dependencies=[Depends(auth)])
def health():
    with tasks_lock:
        running = state["running"]
        done = state["done"]
    return {
        "service": "revive4k-worker",  # kept for backwards compatibility with older servers
        "version": VERSION,
        "features": ["mask_preview", "single_frame_pins", "shared_flow", "neg_points", "shot_tracking"],
        **engines.describe(),
        "queued": work.qsize(),
        "running": running,
        "completed": done,
    }


@app.put("/tasks/{tid}/input", dependencies=[Depends(auth)])
async def upload(tid: str, request: Request):
    d = task_dir(tid)
    d.mkdir(parents=True, exist_ok=True)
    inp = d / "input.mkv"
    size = 0
    try:
        with open(inp, "wb") as f:
            async for chunk in request.stream():
                size += len(chunk)
                if size > MAX_INPUT:
                    raise HTTPException(413, "input too large")
                f.write(chunk)
    except HTTPException:
        inp.unlink(missing_ok=True)
        shutil.rmtree(d, ignore_errors=True)
        raise
    except Exception:
        inp.unlink(missing_ok=True)
        shutil.rmtree(d, ignore_errors=True)
        raise
    with tasks_lock:
        tasks[tid] = {"id": tid, "status": "uploaded", "progress": 0.0, "created": time.time()}
    return {"bytes": size}


@app.post("/tasks/{tid}/start", dependencies=[Depends(auth)])
async def start(tid: str, request: Request):
    with tasks_lock:
        t = tasks.get(tid)
        if not t or not (task_dir(tid) / "input.mkv").exists():
            raise HTTPException(404, "upload the input first")
    try:
        params = engines.validate(await request.json())
    except (ValueError, TypeError) as e:
        raise HTTPException(400, str(e))
    with tasks_lock:
        t = tasks.get(tid)
        if not t:
            raise HTTPException(404, "task disappeared")
        t["params"] = params
        t["status"] = "queued"
        snap = view(t)
    work.put(tid)
    return snap


@app.get("/tasks/{tid}", dependencies=[Depends(auth)])
def status(tid: str):
    with tasks_lock:
        t = tasks.get(tid)
        if not t:
            raise HTTPException(404, "unknown task")
        return view(t)


@app.get("/tasks/{tid}/output", dependencies=[Depends(auth)])
def output(tid: str):
    with tasks_lock:
        t = tasks.get(tid)
        ready = bool(t and t["status"] == "done")
    f = task_dir(tid) / "output.mkv"
    if not ready or not f.exists():
        raise HTTPException(404, "output not ready")
    return FileResponse(f, media_type="video/x-matroska")


@app.delete("/tasks/{tid}", dependencies=[Depends(auth)])
def delete(tid: str):
    with tasks_lock:
        t = tasks.pop(tid, None)
        if t:
            t["cancel"] = True
        running = t is not None and t.get("status") == "running"
    if not running:
        shutil.rmtree(task_dir(tid), ignore_errors=True)
    return {"ok": True}


@app.post("/pins/mask", dependencies=[Depends(auth)])
async def pin_mask(request: Request):
    """Interactive ~1s SAM 2 single-frame mask preview for Colour Pins.

    Accepts multipart/form-data with field `image` (PNG/JPEG) and `prompt` (JSON: x, y, x2?, y2?, neg_points?),
    or raw JSON with `image_b64` + `prompt`. Returns PNG grayscale mask (255 = selected object).
    """
    if "application/json" in request.headers.get("content-type", ""):
        job = (_mask_from_json, await request.body())
    else:
        async with request.form() as form:
            up = form.get("image")
            if up is None or isinstance(up, str):
                raise HTTPException(400, "missing image")
            job = (_mask_png, await up.read(), str(form.get("prompt") or "{}"))
    # SAM 2 takes a second or more (much longer on first use): run it off the event loop, so that uploads,
    # progress checks and downloads of the running render keep being answered.
    return await asyncio.get_running_loop().run_in_executor(mask_pool, *job)


def _mask_from_json(body: bytes) -> Response:
    try:
        data = json.loads(body)
        if not isinstance(data, dict) or not isinstance(data.get("image_b64", ""), str):
            raise ValueError("expected an object with image_b64 and prompt")
        raw = base64.b64decode(data.get("image_b64", ""), validate=True)
    except (ValueError, RecursionError) as e:  # includes JSON, UTF-8 and base64 errors
        raise HTTPException(400, f"bad request body: {e}")
    return _mask_png(raw, data.get("prompt") or {})


def _mask_png(raw: bytes, prompt) -> Response:
    if not colorize.pins_available():
        raise HTTPException(501, 'Colour pin mask preview needs SAM 2 (pip install "transformers==4.57.1")')
    import numpy as np
    from PIL import Image

    if not raw or len(raw) > MAX_MASK_INPUT:
        raise HTTPException(413, "image empty or too large")
    try:
        prompt = json.loads(prompt) if isinstance(prompt, str) else prompt
        if not isinstance(prompt, dict):
            raise ValueError("expected an object")
    except (ValueError, RecursionError) as e:
        raise HTTPException(400, f"bad prompt: {e}")
    try:
        arr = np.array(Image.open(io.BytesIO(raw)).convert("RGB"))
    except Exception as e:
        raise HTTPException(400, f"cannot read the image: {e}")
    try:
        mask = colorize.predict_single_mask(arr, prompt, engines.MODELS, engines.torch_device())
        out_img = Image.fromarray((mask * 255).clip(0, 255).astype(np.uint8), mode="L")
        buf = io.BytesIO()
        out_img.save(buf, format="PNG")
    except ValueError as e:
        raise HTTPException(400, str(e))
    except Exception as e:
        raise HTTPException(500, f"mask preview failed: {e}")
    coverage = float(mask.mean()) if mask.size else 0.0
    return Response(content=buf.getvalue(), media_type="image/png",
                    headers={"X-Mask-Coverage": f"{coverage:.4f}"})


def runner():
    while True:
        tid = work.get()
        with tasks_lock:
            t = tasks.get(tid)
            if not t or t.get("cancel") or t["status"] != "queued":
                continue
            t["status"] = "running"
            params = t["params"]
            state["running"] = tid
        t0 = time.time()
        d = task_dir(tid)

        def set_progress(v: float):
            with tasks_lock:
                if tid in tasks:
                    tasks[tid]["progress"] = v

        def is_cancelled() -> bool:
            with tasks_lock:
                return tid not in tasks or bool(tasks[tid].get("cancel"))

        try:
            frames = engines.run(params, d / "input.mkv", d / "output.mkv",
                                 progress=set_progress, cancelled=is_cancelled)
            with tasks_lock:
                if tid in tasks:
                    tasks[tid]["frames"] = frames
                    tasks[tid]["status"] = "done"
                    tasks[tid]["progress"] = 1.0
                state["done"] += 1
        except engines.Cancelled:
            with tasks_lock:
                if tid in tasks:
                    tasks[tid]["status"] = "cancelled"
        except Exception as e:  # report every failure to the client
            with tasks_lock:
                if tid in tasks:
                    tasks[tid]["status"] = "error"
                    tasks[tid]["error"] = str(e)[-3000:]
        finally:
            cancelled = False
            with tasks_lock:
                if tid in tasks:
                    tasks[tid]["seconds"] = round(time.time() - t0, 2)
                    cancelled = bool(tasks[tid].get("cancel"))
                else:
                    cancelled = True
                state["running"] = None
            (d / "input.mkv").unlink(missing_ok=True)
            if cancelled:
                shutil.rmtree(d, ignore_errors=True)


def janitor():
    while True:
        time.sleep(600)
        now = time.time()
        stale: list[str] = []
        with tasks_lock:
            for tid, t in list(tasks.items()):
                if now - t["created"] > TASK_TTL and t["status"] != "running":
                    tasks.pop(tid, None)
                    stale.append(tid)
        for tid in stale:
            shutil.rmtree(task_dir(tid), ignore_errors=True)


CERT_DIR = Path(os.environ.get("WORKER_CERT_DIR", ROOT / "tls"))


def ensure_certificate() -> tuple[Path, Path, str]:
    """Self-signed TLS certificate (created once, reused). Returns (cert, key, SHA-256 fingerprint).

    Revive pins this exact certificate by its fingerprint, so no certificate authority is needed and a
    man-in-the-middle with any other certificate is refused.
    """
    import datetime
    import hashlib
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID

    cert_path, key_path = CERT_DIR / "worker-cert.pem", CERT_DIR / "worker-key.pem"
    if not (cert_path.exists() and key_path.exists()):
        CERT_DIR.mkdir(parents=True, exist_ok=True)
        key = ec.generate_private_key(ec.SECP256R1())
        name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "revive-worker")])
        now = datetime.datetime.now(datetime.timezone.utc)
        cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
                .serial_number(x509.random_serial_number()).not_valid_before(now - datetime.timedelta(days=1))
                .not_valid_after(now + datetime.timedelta(days=3650))
                .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
                .sign(key, hashes.SHA256()))
        key_path.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                               serialization.NoEncryption()))
        os.chmod(key_path, 0o600)
        cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    der = x509.load_pem_x509_certificate(cert_path.read_bytes()).public_bytes(serialization.Encoding.DER)
    fp = hashlib.sha256(der).hexdigest().upper()
    return cert_path, key_path, ":".join(fp[i:i + 2] for i in range(0, len(fp), 2))


def main():
    ap = argparse.ArgumentParser(description="Revive GPU worker")
    ap.add_argument("--host", default=os.environ.get("WORKER_HOST", "0.0.0.0"))
    ap.add_argument("--port", type=int, default=int(os.environ.get("WORKER_PORT", "7860")))
    ap.add_argument("--no-tls", action="store_true", default=os.environ.get("WORKER_TLS", "1") == "0",
                    help="plain HTTP (only behind your own HTTPS proxy, or on a trusted LAN)")
    args = ap.parse_args()
    if not TOKEN and args.host not in ("127.0.0.1", "localhost"):
        raise SystemExit("Set WORKER_TOKEN to a long random secret before exposing the worker to a network.")
    shutil.rmtree(DATA, ignore_errors=True)  # tasks do not survive a restart; the server re-sends them
    DATA.mkdir(parents=True, exist_ok=True)
    info = engines.describe()
    gpu = ", ".join(f"{g['name']} ({g['vram_gb']} GB)" for g in info["gpus"]) or f"no CUDA GPU - running on {info['device']}"
    tls = {}
    scheme = "http"
    if not args.no_tls:
        cert, key, fingerprint = ensure_certificate()
        tls = {"ssl_certfile": str(cert), "ssl_keyfile": str(key)}
        scheme = "https"
    print(f"Revive GPU worker v{VERSION} on {scheme}://{args.host}:{args.port}\n  device: {gpu}\n"
          f"  SeedVR2: {'ready' if info['engines']['seedvr2']['available'] else 'not installed'}")
    if tls:
        print(f"  Encrypted (HTTPS). In Revive > GPU workers, paste this certificate fingerprint:\n    {fingerprint}")
    else:
        print("  WARNING: plain HTTP. Video and token travel unencrypted.")
    threading.Thread(target=runner, daemon=True).start()
    threading.Thread(target=janitor, daemon=True).start()
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning", **tls)


if __name__ == "__main__":
    main()
