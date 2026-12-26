"""Checked model downloads: a file is used only when its SHA-256 matches the one recorded in the code.

The recorded hashes were calculated from the official files (2026-12-26). To change a model's URL, download the
new file, calculate its hash and update both together.
"""
from __future__ import annotations

import hashlib
import threading
import urllib.request
from pathlib import Path

_lock = threading.Lock()
_checked = set()  # (path, size, time) already verified by this process


def verify(path: Path, sha256: str) -> None:
    st = path.stat()
    key = (str(path), st.st_size, st.st_mtime_ns, sha256)
    if key in _checked:
        return
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while block := f.read(2**20):
            h.update(block)
    if h.hexdigest() != sha256:
        raise RuntimeError(f"{path.resolve()} is damaged or is not the official file (SHA-256 {h.hexdigest()}, expected {sha256}). "
                           "Delete it to download it again. To use a model of your own, give the file another name.")
    _checked.add(key)


def fetch(url: str, dest: Path, sha256: str) -> Path:
    """dest, downloaded first if it is missing. Raises RuntimeError when the content is not the expected one."""
    with _lock:
        if dest.exists():
            verify(dest, sha256)
            return dest
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_name(dest.name + ".part")
        try:
            urllib.request.urlretrieve(url, tmp)
            verify(tmp, sha256)
            tmp.replace(dest)
        finally:
            tmp.unlink(missing_ok=True)
        return dest
