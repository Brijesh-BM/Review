"""Tests for the GPU worker that need no GPU and no real models.
    python -m unittest discover -s tests -v
"""
import base64
import io
import json
import sys
import threading
import time
import types
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest import mock

import numpy as np
import uvicorn
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "gpu-worker"))
import colorize  # noqa: E402
import engines  # noqa: E402
import worker  # noqa: E402

try:
    import torch
except ImportError:
    torch = None


def png_b64():
    buf = io.BytesIO()
    Image.new("RGB", (32, 24), (90, 90, 90)).save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode()


class PinMask(unittest.TestCase):
    """POST /pins/mask on a real server, with SAM 2 replaced by a stand-in."""

    @classmethod
    def setUpClass(cls):
        cls.server = uvicorn.Server(uvicorn.Config(worker.app, host="127.0.0.1", port=0, log_level="critical"))
        cls.thread = threading.Thread(target=cls.server.run, daemon=True)
        cls.thread.start()
        while not cls.server.started:
            time.sleep(0.02)
        cls.base = "http://127.0.0.1:%d" % cls.server.servers[0].sockets[0].getsockname()[1]

    @classmethod
    def tearDownClass(cls):
        cls.server.should_exit = True
        cls.thread.join(10)

    def setUp(self):
        self.predict = lambda arr, prompt, models, dev: np.ones(arr.shape[:2], np.float32)
        for p in (mock.patch.object(colorize, "pins_available", lambda: True),
                  mock.patch.object(engines, "torch_device", lambda: "cpu"),
                  mock.patch.object(colorize, "predict_single_mask", lambda *a: self.predict(*a))):
            p.start()
            self.addCleanup(p.stop)

    def post(self, body, ctype="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        req = urllib.request.Request(self.base + "/pins/mask", data=data, headers={"Content-Type": ctype}, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.read()

    def test_returns_a_mask(self):
        status, body = self.post({"image_b64": png_b64(), "prompt": {"x": 0.5, "y": 0.5}})
        self.assertEqual(status, 200)
        self.assertEqual(Image.open(io.BytesIO(body)).size, (32, 24))

    def test_multipart_upload(self):
        def form(prompt):
            return (b'--B\r\nContent-Disposition: form-data; name="image"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n'
                    + base64.b64decode(png_b64()) + b'\r\n--B\r\nContent-Disposition: form-data; name="prompt"\r\n\r\n' + prompt + b"\r\n--B--\r\n")
        self.assertEqual(self.post(form(b'{"x": 0.5, "y": 0.5}'), "multipart/form-data; boundary=B")[0], 200)
        self.assertEqual(self.post(form(b"{oops"), "multipart/form-data; boundary=B")[0], 400)

    def test_bad_input_is_a_400(self):
        good = png_b64()
        for name, body in {
            "broken JSON": b'{"image_b64": ',
            "JSON that is not text": b"\xff\xfe\x00",
            "JSON that is not an object": [1, 2],
            "base64 with bad padding": {"image_b64": "abcde"},
            "base64 with other characters": {"image_b64": "@@@@" + good},
            "image that is not a string": {"image_b64": 5},
            "prompt that is not an object": {"image_b64": good, "prompt": "here"},
            "bytes that are not a picture": {"image_b64": base64.b64encode(b"hello").decode()},
        }.items():
            with self.subTest(name):
                self.assertEqual(self.post(body)[0], 400)

    def test_other_requests_are_answered_while_sam_runs(self):
        busy = threading.Event()

        def slow(arr, prompt, models, dev):
            busy.set()
            time.sleep(2)
            return np.ones(arr.shape[:2], np.float32)

        self.predict = slow
        with ThreadPoolExecutor(1) as pool:
            job = pool.submit(self.post, {"image_b64": png_b64(), "prompt": {"x": 0.5, "y": 0.5}})
            self.assertTrue(busy.wait(10))
            t0 = time.time()
            with urllib.request.urlopen(self.base + "/healthz", timeout=10) as r:
                self.assertEqual(r.status, 200)
            waited = time.time() - t0
            self.assertEqual(job.result()[0], 200)
        self.assertLess(waited, 1.0, "the worker did not answer while SAM 2 was running")


class PinsAvailable(unittest.TestCase):
    """Colour pins are offered only when SAM 2 can run, not merely when the names can be imported."""

    def answer(self, torch_on=True, vision_on=True, placeholder=False, vision_loads=True):
        class DummyObject(type):  # what transformers hands out when it cannot use PyTorch: imports fine, fails when used
            is_dummy = True

        kind = DummyObject if placeholder else type
        tf, utils = types.ModuleType("transformers"), types.ModuleType("transformers.utils")
        for name in ("Sam2Model", "Sam2Processor", "Sam2VideoModel", "Sam2VideoProcessor"):
            setattr(tf, name, kind(name, (), {}))
        utils.is_torch_available, utils.is_torchvision_available = lambda: torch_on, lambda: vision_on
        tf.utils = utils
        mods = {"transformers": tf, "transformers.utils": utils, "torch": types.ModuleType("torch"),
                "torchvision": types.ModuleType("torchvision") if vision_loads else None}  # None: the import fails
        with mock.patch.dict(sys.modules, mods):
            return colorize.pins_available()

    def test_yes_when_everything_is_there(self):
        self.assertIs(self.answer(), True)

    def test_no_when_transformers_turned_pytorch_off(self):
        self.assertIs(self.answer(torch_on=False, placeholder=True), False)

    def test_no_when_a_class_is_only_a_placeholder(self):
        self.assertIs(self.answer(placeholder=True), False)

    def test_no_without_a_working_torchvision(self):
        self.assertIs(self.answer(vision_on=False), False)
        self.assertIs(self.answer(vision_loads=False), False)

    def test_no_without_transformers(self):
        with mock.patch.dict(sys.modules, {"transformers": None}):
            self.assertIs(colorize.pins_available(), False)


@unittest.skipIf(torch is None, "needs torch")
class SamAlongsideRender(unittest.TestCase):
    """transformers swaps process-wide torch settings while it builds a model, so two threads must not load at once."""

    def setUp(self):
        self.lock, self.active, self.peak, self.loads = threading.Lock(), 0, 0, []

        def enter(what):
            with self.lock:
                self.active += 1
                self.peak = max(self.peak, self.active)
                self.loads.append(what)
            time.sleep(0.2)
            with self.lock:
                self.active -= 1

        class Model:
            def __init__(self, what):
                self.what = what

            @classmethod
            def make(cls, what):
                def from_pretrained(*a, **k):
                    enter(what)
                    return cls(what)
                return types.SimpleNamespace(from_pretrained=from_pretrained)

            def to(self, dev):
                return self

            def eval(self):
                return self

            def __call__(self, **k):
                return types.SimpleNamespace(pred_masks=torch.ones(1, 1, 1, 4, 4))

        class Batch(dict):
            def to(self, dev):
                return self

        class Processor:
            @staticmethod
            def from_pretrained(*a, **k):
                return Processor()

            def __call__(self, **k):
                return Batch(original_sizes=[(4, 4)])

            def post_process_masks(self, masks, sizes):
                return [torch.ones(1, 1, 4, 4)]

        fake = types.ModuleType("transformers")
        fake.Sam2Model, fake.Sam2VideoModel = Model.make("image"), Model.make("video")
        fake.Sam2Processor = fake.Sam2VideoProcessor = Processor
        for p in (mock.patch.dict(sys.modules, {"transformers": fake}), mock.patch.object(colorize, "PIN_MODEL", "test/custom"),
                  mock.patch.dict(colorize._sam_img, {"model": None, "proc": None}), mock.patch.dict(colorize._sam, {"model": None, "proc": None})):
            p.start()
            self.addCleanup(p.stop)

    def test_models_load_one_at_a_time_and_once(self):
        arr, dev = np.zeros((4, 4, 3), np.uint8), torch.device("cpu")
        with ThreadPoolExecutor(3) as pool:
            jobs = [pool.submit(colorize.predict_single_mask, arr, {"x": 0.5, "y": 0.5}, Path("."), dev) for _ in range(2)]
            jobs.append(pool.submit(colorize._sam2, Path("."), dev))  # what a running render does
            for j in jobs:
                j.result()
        self.assertEqual(sorted(self.loads), ["image", "video"])
        self.assertEqual(self.peak, 1)


if __name__ == "__main__":
    unittest.main()
