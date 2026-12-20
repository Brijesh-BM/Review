"""Revive GPU worker.

Runs on any machine with an NVIDIA GPU (rented cloud GPU, gaming PC, lab machine). The Revive
server sends it restored segments; it upscales them with AI models and returns encoded 4K video.

    WORKER_TOKEN=some-long-secret python worker.py --port 7860

One worker process uses one GPU. For several GPUs, start one process per GPU:
    CUDA_VISIBLE_DEVICES=1 WORKER_TOKEN=... python worker.py --port 7861
"""
from __future__ import annotations

import argparse
import os
import re
import secrets
import shutil
import threading
import time
import queue
from pathlib import Path

import uvicorn
from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import FileResponse

import engines

VERSION = 1
ROOT = Path(__file__).resolve().parent
DATA = Path(os.environ.get("WORKER_DATA", ROOT / "tasks"))
TOKEN = os.environ.get("WORKER_TOKEN", "")
MAX_INPUT = int(os.environ.get("WORKER_MAX_INPUT_GB", "20")) * 2**30
TASK_TTL = 6 * 3600

app = FastAPI(title="Revive GPU worker", version=str(VERSION))
tasks: dict[str, dict] = {}
work: queue.Queue = queue.Queue()
state = {"running": None, "started": time.time(), "done": 0}
TID = re.compile(r"^[a-f0-9]{8,32}$")


def auth(authorization: str = Header(default="")):
    if TOKEN and not secrets.compare_digest(authorization.encode(), f"Bearer {TOKEN}".encode()):
        raise HTTPException(401, "Bad or missing worker token")


def task_dir(tid: str) -> Path:
    if not TID.match(tid):
        raise HTTPException(400, "bad task id")
    return DATA / tid


def view(t: dict) -> dict:
    return {k: t.get(k) for k in ("id", "status", "progress", "frames", "error", "seconds")}


@app.get("/health", dependencies=[Depends(auth)])
def health():
    return {"service": "revive4k-worker", "version": VERSION, **engines.describe(),
            "queued": work.qsize(), "running": state["running"], "completed": state["done"]}


@app.put("/tasks/{tid}/input", dependencies=[Depends(auth)])
async def upload(tid: str, request: Request):
    d = task_dir(tid)
    d.mkdir(parents=True, exist_ok=True)
    size = 0
    with open(d / "input.mkv", "wb") as f:
        async for chunk in request.stream():
            size += len(chunk)
            if size > MAX_INPUT:
                raise HTTPException(413, "input too large")
            f.write(chunk)
    tasks[tid] = {"id": tid, "status": "uploaded", "progress": 0.0, "created": time.time()}
    return {"bytes": size}


@app.post("/tasks/{tid}/start", dependencies=[Depends(auth)])
async def start(tid: str, request: Request):
    t = tasks.get(tid)
    if not t or not (task_dir(tid) / "input.mkv").exists():
        raise HTTPException(404, "upload the input first")
    try:
        t["params"] = engines.validate(await request.json())
    except (ValueError, TypeError) as e:
        raise HTTPException(400, str(e))
    t["status"] = "queued"
    work.put(tid)
    return view(t)


@app.get("/tasks/{tid}", dependencies=[Depends(auth)])
def status(tid: str):
    t = tasks.get(tid)
    if not t:
        raise HTTPException(404, "unknown task")
    return view(t)


@app.get("/tasks/{tid}/output", dependencies=[Depends(auth)])
def output(tid: str):
    t = tasks.get(tid)
    f = task_dir(tid) / "output.mkv"
    if not t or t["status"] != "done" or not f.exists():
        raise HTTPException(404, "output not ready")
    return FileResponse(f, media_type="video/x-matroska")


@app.delete("/tasks/{tid}", dependencies=[Depends(auth)])
def delete(tid: str):
    t = tasks.pop(tid, None)
    if t:
        t["cancel"] = True
    if t is None or t.get("status") != "running":
        shutil.rmtree(task_dir(tid), ignore_errors=True)
    return {"ok": True}


def runner():
    while True:
        tid = work.get()
        t = tasks.get(tid)
        if not t or t.get("cancel") or t["status"] != "queued":
            continue
        t["status"], state["running"] = "running", tid
        t0 = time.time()
        d = task_dir(tid)
        try:
            t["frames"] = engines.run(t["params"], d / "input.mkv", d / "output.mkv",
                                      progress=lambda v: t.__setitem__("progress", v),
                                      cancelled=lambda: bool(t.get("cancel")))
            t["status"], t["progress"] = "done", 1.0
            state["done"] += 1
        except engines.Cancelled:
            t["status"] = "cancelled"
        except Exception as e:  # report every failure to the client
            t["status"], t["error"] = "error", str(e)[-3000:]
        finally:
            t["seconds"] = round(time.time() - t0, 2)
            state["running"] = None
            (d / "input.mkv").unlink(missing_ok=True)
            if t.get("cancel"):
                shutil.rmtree(d, ignore_errors=True)


def janitor():
    while True:
        time.sleep(600)
        now = time.time()
        for tid, t in list(tasks.items()):
            if now - t["created"] > TASK_TTL and t["status"] != "running":
                tasks.pop(tid, None)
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
        name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "revive4k-worker")])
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
    print(f"Revive GPU worker on {scheme}://{args.host}:{args.port}\n  device: {gpu}\n"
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
