"""The worker's Python packages must fit the PyTorch in its image, and every install hint must say the same.
    python -m unittest discover -s tests -v
"""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WORKER = ROOT / "gpu-worker"


class Transformers(unittest.TestCase):
    """transformers 5.x switches PyTorch off below 2.6, and colour pins then cannot run. The image has 2.5.1."""

    def pinned(self):
        lines = (WORKER / "requirements.txt").read_text(encoding="utf-8").splitlines()
        line = next(x.split("#")[0].strip() for x in lines if x.startswith("transformers"))
        m = re.fullmatch(r"transformers==(\d+)\.(\d+)\.(\d+)", line)
        self.assertIsNotNone(m, f"not pinned to one version: {line}")
        return line, tuple(map(int, m.groups()))

    def test_version_fits_the_pytorch_of_the_image(self):
        torch = re.search(r"^FROM pytorch/pytorch:(\d+)\.(\d+)", (WORKER / "Dockerfile").read_text(encoding="utf-8"), re.M)
        _, version = self.pinned()
        self.assertGreaterEqual(version, (4, 56, 0), "SAM 2 came with transformers 4.56")
        if tuple(map(int, torch.groups())) < (2, 6):
            self.assertLess(version, (5, 0, 0), "transformers 5.x needs PyTorch 2.6 or newer")

    def test_install_hints_name_the_same_version(self):
        line, _ = self.pinned()
        files = [*WORKER.glob("*.py"), *WORKER.glob("*.md"), *WORKER.glob("setup-*"), *(ROOT / "lib").glob("*.js"), *(ROOT / "public").glob("*.js"), ROOT / "README.md"]
        for f in files:
            for hint in re.findall(r"transformers[=<>~!]=?[\d.]+", f.read_text(encoding="utf-8")):
                self.assertEqual(hint, line, f.relative_to(ROOT))


if __name__ == "__main__":
    unittest.main()
