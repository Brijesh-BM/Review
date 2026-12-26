"""CI check: every local module the GPU worker can import is copied into its Docker image.

Follows imports from worker.py through the local modules, including imports inside functions, which would
otherwise only fail in the middle of a render.
    python scripts/check-worker-image.py
"""
import ast
import re
import sys
from pathlib import Path


def local_imports(worker: Path, entry: str = "worker") -> set[str]:
    """Names of the modules in the worker folder that `entry` needs, directly or through another one."""
    found, todo = set(), [entry]
    while todo:
        name = todo.pop()
        if name in found:
            continue
        found.add(name)
        for node in ast.walk(ast.parse((worker / f"{name}.py").read_text(encoding="utf-8"))):
            names = []
            if isinstance(node, ast.Import):
                names = [a.name for a in node.names]
            elif isinstance(node, ast.ImportFrom) and node.module:
                names = [node.module]
            todo += [n.split(".")[0] for n in names if (worker / f"{n.split('.')[0]}.py").exists()]
    return found


def copied_files(dockerfile: Path) -> set[str]:
    text = re.sub(r"\\\r?\n", " ", dockerfile.read_text(encoding="utf-8"))
    out = set()
    for line in text.splitlines():
        words = line.split()
        if words and words[0].upper() == "COPY":
            out.update(Path(w).name for w in words[1:-1] if not w.startswith("--"))
    return out


def missing(worker: Path) -> list[str]:
    return sorted(f"{m}.py" for m in local_imports(worker) if f"{m}.py" not in copied_files(worker / "Dockerfile"))


if __name__ == "__main__":
    gone = missing(Path(__file__).resolve().parent.parent / "gpu-worker")
    if gone:
        sys.exit(f"gpu-worker/Dockerfile does not COPY: {', '.join(gone)}")
    print("[PASS] gpu-worker/Dockerfile copies every local module the worker imports")
