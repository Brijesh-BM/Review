"""Model files are checked against their recorded SHA-256 before use. Nothing is downloaded here.
    python -m unittest discover -s tests -v
"""
import os
import pickle
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "gpu-worker"))
import colorize  # noqa: E402
import engines  # noqa: E402

try:
    import torch
except ImportError:
    torch = None


def serve_junk(url, dest):
    Path(dest).write_bytes(b"not the model")


class TempDir(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        for p in (mock.patch.object(engines, "MODELS", self.dir), mock.patch("urllib.request.urlretrieve", serve_junk)):
            p.start()
            self.addCleanup(p.stop)

    def files(self):
        return [p.name for p in self.dir.rglob("*") if p.is_file()]


class ModelFiles(TempDir):
    def test_wrong_download_is_refused_and_removed(self):
        for get in (lambda: engines.ensure_model_file("BSRGAN"), lambda: engines.ensure_model_file(engines.FACE_MODEL_ID),
                    lambda: engines.ensure_model_file(engines.RBVSR_ID), lambda: colorize.model_file(self.dir, "ddcolor_artistic")):
            with self.assertRaisesRegex(RuntimeError, "SHA-256"):
                get()
            self.assertEqual(self.files(), [])

    def test_changed_file_on_disk_is_refused(self):
        (self.dir / "color").mkdir()
        for f in (self.dir / "BSRGAN.pth", self.dir / "color" / "ddcolor_artistic.pth"):
            f.write_bytes(b"changed")
        with self.assertRaisesRegex(RuntimeError, "SHA-256"):
            engines.ensure_model_file("BSRGAN")
        with self.assertRaisesRegex(RuntimeError, "SHA-256"):
            colorize.model_file(self.dir, "ddcolor_artistic")

    def test_your_own_models_still_work(self):
        mine = self.dir / "my-model.pth"
        mine.write_bytes(b"anything")
        self.assertEqual(engines.ensure_model_file("my-model"), mine)

    def test_every_download_has_a_hash(self):
        for registry in (engines.KNOWN_MODELS, engines.FACE_MODELS, engines.FACE_TOOLS, colorize.COLOR_MODELS):
            for name, entry in registry.items():
                self.assertRegex(entry[-1], r"^[0-9a-f]{64}$", name)


@unittest.skipIf(torch is None, "needs torch")
class RealBasicVsrFile(TempDir):
    def test_checkpoint_cannot_run_code(self):
        import realbasicvsr
        hit = self.dir / "ran"

        class Evil:
            def __reduce__(self):
                return (Path.touch, (hit,))

        bad = self.dir / "bad.pth"
        torch.save({"state_dict": {"generator_ema.x": torch.zeros(1)}, "meta": Evil()}, bad)
        with self.assertRaises(pickle.UnpicklingError):
            realbasicvsr.slim_weights(bad, self.dir / "slim.pth")
        self.assertFalse(hit.exists())

    def test_changed_slim_file_is_refused(self):
        import realbasicvsr
        f = self.dir / "RealBasicVSR_x4.pth"
        torch.save(realbasicvsr.RealBasicVSRNet().state_dict(), f)  # right shapes, other weights
        with self.assertRaisesRegex(RuntimeError, "SHA-256"):
            realbasicvsr.VideoUpscaler(f, torch.device("cpu"))


@unittest.skipUnless(os.name == "posix" and shutil.which("bash") and shutil.which("unzip"), "needs bash and unzip")
class InstallScripts(TempDir):
    def test_wrong_archive_is_refused_and_the_old_install_kept(self):
        for script, folder in (("install-ai-engine.sh", "realesrgan"), ("install-rife.sh", "rife")):
            with self.subTest(script):
                (self.dir / "scripts").mkdir(exist_ok=True)
                (self.dir / "bin").mkdir(exist_ok=True)
                shutil.copy(ROOT / "scripts" / script, self.dir / "scripts")
                old = self.dir / "tools" / folder / "old-install"
                old.parent.mkdir(parents=True)
                old.touch()
                curl = self.dir / "bin" / "curl"  # stands in for curl: writes junk to the file after -o
                curl.write_text('#!/bin/bash\nwhile [ "$1" != "-o" ]; do shift; done\necho junk > "$2"\n')
                curl.chmod(0o755)
                r = subprocess.run(["bash", str(self.dir / "scripts" / script)], capture_output=True, text=True,
                                   env={**os.environ, "PATH": f"{self.dir / 'bin'}:{os.environ['PATH']}"})
                self.assertNotEqual(r.returncode, 0)
                self.assertIn("SHA-256", r.stderr)
                self.assertTrue(old.exists())

    def test_every_archive_url_has_a_hash(self):
        for f in ("scripts/install-ai-engine.sh", "scripts/install-rife.sh", "scripts/install-ai-engine.ps1", "scripts/install-rife.ps1", "Dockerfile"):
            text = (ROOT / f).read_text(encoding="utf-8")
            urls = len(re.findall(r"https://\S+ncnn-vulkan-\S+\.zip", text))
            self.assertGreater(urls, 0, f)
            self.assertEqual(len(set(re.findall(r"\b[0-9a-f]{64}\b", text))), urls, f)


if __name__ == "__main__":
    unittest.main()
