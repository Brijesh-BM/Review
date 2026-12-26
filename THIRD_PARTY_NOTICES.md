# Third-Party Notices

Revive integrates or downloads the following third-party open-source software and models.
Always verify the licence of any **custom** `.pth` / `.safetensors` weights you add from OpenModelDB or elsewhere — many community weights are non-commercial (`CC-BY-NC`).

| Component | Upstream Licence | Notes |
|---|---|---|
| **FFmpeg** | LGPL-2.1+ or GPL-2+/3+ (depends on build) | `Dockerfile` defaults to `FFMPEG_FLAVOR=gpl` (includes `libx264`/`libx265`). Switch to `FFMPEG_FLAVOR=lgpl` if redistributing binaries without GPL obligations. |
| **Real-ESRGAN** & `realesr-general-x4v3` / `realesr-general-wdn-x4v3` | BSD-3-Clause | Xintao Wang et al. Retain copyright notice; do not imply endorsement. |
| **BSRGAN** (`BSRGAN`, `BSRGANx2`) | Apache-2.0 | Kai Zhang et al. (cszn/BSRGAN; weights from cszn/KAIR, MIT). |
| **SwinIR** (`SwinIR_RealSR_x2`) | Apache-2.0 | Jingyun Liang et al. |
| **RealBasicVSR** | Apache-2.0 | Kelvin C.K. Chan et al. Network re-written in plain PyTorch in `gpu-worker/realbasicvsr.py`; official weights. |
| **RIFE ncnn-vulkan** | MIT | nihui (binary) / Huang et al. (model). |
| **DDColor** | Apache-2.0 | piddnad et al. |
| **SAM 2.1** (`facebook/sam2.1-hiera-small`) | Apache-2.0 | Meta AI open weights. |
| **SeedVR2** | Apache-2.0 | ByteDance Seed official weights/code. Verify forks/wrappers separately. |
| **RestoreFormer** | Apache-2.0 | Zhouxia Wang et al. Optional face model. |
| **GFPGAN v1.4** | Apache-2.0 / BSD-style | Tencent ARC. Do **not** swap in CodeFormer (S-Lab 1.0 non-commercial) without a commercial licence. |
| **facexlib / RetinaFace** | MIT | Avoid optional GPL components such as SORT if distributing closed-source builds. |
| **torchvision RAFT** | BSD-3-Clause | PyTorch optical flow weights. |
| **FastAPI / Uvicorn / Cryptography / Pillow / NumPy** | MIT / BSD / Apache-2.0 | GPU worker Python dependencies. |
