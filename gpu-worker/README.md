# Revive GPU worker

Runs the heavy AI models on an NVIDIA GPU, for a Revive server running anywhere else (for example a laptop).

The Revive server decodes each segment and does deinterlacing, cleanup and colour repair. It sends the restored segment here. The worker:
1. colourises it, if it is black and white and colourisation is on (see below),
2. upscales it with the chosen AI model,
3. applies the finishing steps (exact 4K size, BT.709, sharpening, grain),
4. encodes it and sends it back.

The server then joins the segments and adds the original audio and subtitles.

## Models

| Engine | Models | GPU memory | Notes |
|---|---|---|---|
| **spandrel** | `realesr-general-x4v3` (default), `RealESRGAN_x4plus`, `RealESRGAN_x2plus`, `realesr-animevideov3`; for blurry, compressed video: `realesr-general-wdn-x4v3`, `BSRGANx2`, `BSRGAN`, `SwinIR_RealSR_x2` | 2–6 GB | Downloaded automatically on first use. Frames stream through the GPU with nothing written to disk. Out-of-memory errors fall back to tiling automatically |
| **spandrel** (custom) | Any `.pth` / `.safetensors` super-resolution model, e.g. HAT, DAT, SwinIR, OmniSR from [OpenModelDB](https://openmodeldb.info) | varies | Drop the file into `models/` and it appears in Revive. Check each model's licence |
| **seedvr2** | SeedVR2 3B / 7B (FP16, FP8, GGUF) | 8 GB (GGUF + BlockSwap) to 24 GB+ | ByteDance's diffusion video restoration, temporally consistent and the strongest for old footage. Uses the standalone CLI from [numz/ComfyUI-SeedVR2_VideoUpscaler](https://github.com/numz/ComfyUI-SeedVR2_VideoUpscaler). Weights download on first run |
| **RealBasicVSR** | `RealBasicVSR_x4` (Apache-2.0) | 4–10 GB | Video-aware: lines up neighbouring frames with optical flow and carries their real detail through the clip, so detail is recovered rather than guessed and does not flicker. Built for SD and low-resolution sources; a full-HD source is better served by a 2x model. Plain-PyTorch network in `realbasicvsr.py`, official weights (210 MB download, kept as 25 MB). Works in windows of frames with real neighbours on each side; tested: window joins differ from a single window by about 1 level of 255 |
| **faces** | GFPGAN v1.4 or RestoreFormer (stronger repair of very blurry faces), both download on first use | +1–2 GB | Optional face restoration on top of the spandrel engines. Faces are found with facexlib, rebuilt, and blended back. Fixed noise means the same face looks identical frame to frame. SeedVR2 restores faces itself |

**Still pictures (Revive Images)** use the same engines, with the lossless codec `ffv1`. The picture stays RGB end to end: no 4:2:0 colour loss and no compression. Sharpening and grain are added the same way as for video. Older worker files lack it; Revive then uses near-lossless HEVC and tells the user to update.

## Dust repair (motion-compensated)

`dust.py` runs first when *Dust & speckle cleanup* is on. Revive then skips its own 3-frame median and sends one neighbour frame on each side of every segment.

How it works:
1. **Line up the neighbours.** RAFT optical flow aligns the previous and the next frame with this one.
2. **Find dirt.** A pixel counts as dirt only if all of these hold:
   - it differs sharply from both aligned neighbours, in the same direction;
   - the two neighbours agree with each other;
   - the motion there is trusted.
3. **Keep only specks.** Larger changes are real picture: a flash, a lamp, a door opening.
4. **Repair only the specks.** They are rebuilt from the neighbours, and every other pixel is left exactly as it was.

Tested against the median on a moving shot with grain, dust and a flash frame:
- **Dust removed:** about the same.
- **Damage at moving edges:** 0.40 vs 14.85 levels (0.25 with no repair at all).
- **Damage to grain:** 0.27 vs 3.07 (0.24 with no repair).
- **Flash frame kept:** 99 % vs 6 %.

The `DUST_THRESHOLD` setting (default `0.10`) is how strongly a speck must stand out.

## Colourisation (black-and-white footage)

`colorize.py` runs before the upscaler, with [DDColor](https://github.com/piddnad/DDColor) (Apache-2.0). Models download on first use into `models/color/`: **Natural** (`ddcolor_modelscope`, default) and **Vivid** (`ddcolor_artistic`), about 900 MB each, roughly 2–3 GB of GPU memory.

How it stays faithful to the film:
- **Detail is untouched.** Only colour comes from the model; the brightness of every pixel is the source's own (tested: within 0.5 of 256 levels, which is rounding). Hair, faces, texture and motion are exactly as filmed.
- **No colour bleeding.** The model works at 512×512; its colour is enlarged with a guided filter that follows the full-resolution picture's edges.
- **Colour stays with the object.** The model guesses each frame separately, so an object it is unsure about (a shirt, an accessory, a car) could switch colour from frame to frame, most of all while it moves. Optical flow (RAFT, from torchvision) tracks where every pixel moves. Colour is then carried along that motion through the whole shot, forwards and backwards, and each frame adds only a small share (3 %) of its own guess, so a whole shot settles on one colour per object.
  - **Where colour is not carried:** across a scene cut, and where the motion is not trustworthy (the forward and backward tracks disagree, the brightness doesn't match, or the point leaves the picture). Those spots keep their own guess.
  - **Strength:** colour strength is carried separately, so disagreeing guesses don't fade to grey.
  - **Segment joins:** segments carry 48 context frames (2 s) each side, so joins have no colour step.
  - **Fallback:** without torchvision, or with `COLOR_TEMPORAL=window`, the earlier method runs: each pixel is averaged with ±3 frames where the picture is unchanged.

**Colour pins (reference keyframes).** Where the AI's guess is wrong, the user pins the true colour in the Studio preview: click an object, or drag a box around it (best for clothes), and pick a colour.
- **On the worker:** [SAM 2.1](https://github.com/facebookresearch/sam2) (Apache-2.0, `facebook/sam2.1-hiera-small` through `transformers`, about 180 MB, downloads into `models/sam2/`) finds that object on the pinned frame and follows it through the shot. Inside it the pinned colour replaces the AI's guess; brightness and detail still come from the film.
- **On the Revive side:** it finds the shot (scene cuts up to 90 s each way) and sends the pinned frame with every segment of that shot.

This is how professional colourisations work (artists colour keyframes, software spreads them), here with one click per object.

What it cannot do: know the true colour of an object from grey alone. Skin, sky, foliage and similar come out right most of the time; clothes, cars and painted objects are a plausible guess and can be wrong.

The worker applies the same finishing steps as Revive:
1. **AI strength:** blends a plain enlargement back in.
2. **Shimmer reduction.**
3. **Sharpening.**
4. **Grain.**

These follow the user's settings, so local and remote renders match.

## Start a worker

**Cloud GPU with Docker** (RunPod, Vast.ai, Lambda, any NVIDIA VM):

```bash
docker build -t revive4k-worker .                              # add --build-arg WITH_SEEDVR2=1 for SeedVR2
docker run --gpus all -p 7860:7860 -e WORKER_TOKEN=$(openssl rand -hex 24) -v r4k-tls:/app/tls revive4k-worker
```

**Linux without Docker:** `bash setup-linux.sh` (or `bash setup-linux.sh --seedvr2`), then `./start-worker.sh`.

**Windows PC with an NVIDIA card:** `powershell -ExecutionPolicy Bypass -File setup-windows.ps1` (add `-SeedVR2` for SeedVR2), then run `start-worker.bat`.

To connect it to Revive:
1. **Get the token.** The setup scripts print it.
2. **Get the certificate fingerprint.** The worker prints it every time it starts.
3. **Add the worker.** In Revive, open **GPU workers** and add `https://<machine-ip>:7860` with the token and the fingerprint.

## Settings (environment variables)

| Variable | Default | |
|---|---|---|
| `WORKER_TOKEN` | required | Shared secret. Revive sends it as `Authorization: Bearer …` |
| `WORKER_PORT` / `WORKER_HOST` | `7860` / `0.0.0.0` | |
| `WORKER_MODELS` | `./models` | Model folder |
| `SEEDVR2_DIR` | not set | Path to the cloned SeedVR2 repo. Enables the seedvr2 engine |
| `SEEDVR2_BATCH` | `5` | Frames processed together (4n+1). Higher is steadier but needs more memory |
| `SEEDVR2_MAX_SHORT` | `2160` | Upper limit for SeedVR2's output short side |
| `SEEDVR2_EXTRA_ARGS` | | e.g. `--blocks_to_swap 16 --dit_offload_device cpu --vae_decode_tiled` for smaller GPUs |
| `CUDA_VISIBLE_DEVICES` | | One worker process per GPU: run several on different ports and add each one |
| `COLOR_TEMPORAL` | `flow` | Colourisation over time: `flow` (motion-tracked colour), `window` (earlier ±3-frame average), `off` |
| `COLOR_FLOW_ALPHA` | `0.03` | `flow`: share of each frame's own colour guess. Lower is steadier but slower to follow real colour changes |
| `COLOR_FLOW_SIZE` / `COLOR_FLOW_ITERS` | `256` / `12` | `flow`: tracking grid (multiple of 8) and RAFT refinement steps |
| `COLOR_PIN_MODEL` | `facebook/sam2.1-hiera-small` | Colour pins: SAM 2.1 model (`…-tiny` is faster, `…-large` more exact) |
| `COLOR_TEMPORAL_RADIUS` | `3` | `window`: frames on each side averaged against flicker (0 = off) |
| `COLOR_CUT_THRESHOLD` | `10` | Colourisation: picture change between frames (L\*, 0–100) treated as a scene cut |

## Security

- **Token:** the worker refuses to listen on a network without `WORKER_TOKEN`.
- **Accepted input:** only structured settings (model name, size, quality). No raw FFmpeg arguments are accepted.
- **Encryption:** HTTPS by default.
  - **The certificate:** the worker creates its own on first start (kept in `tls/`; mount it as a Docker volume so the fingerprint survives restarts).
  - **Pinning:** Revive trusts **only that certificate**. A different one at the same address is refused before the token is sent, so a man-in-the-middle can't read your video or steal the token.
  - **Other set-ups:** `--no-tls` / `WORKER_TLS=0` gives plain HTTP, only for use behind your own HTTPS proxy or on a trusted network.

## Testing status

- **Tested:** the Revive side of this protocol: uploads, polling, downloads, failover between workers, and frame-exact joins. It was tested against a stand-in worker.
- **Not yet run:** `worker.py` / `engines.py` on a real NVIDIA GPU, including face restoration (GFPGAN) and the self-signed certificate.
  - **What was checked instead:** face restoration's function calls against the facexlib and spandrel source; the certificate code against the fingerprint format Revive checks.
  - **Least proven:** the SeedVR2 adapter. Confirm with a 20-second test clip first.
- **Colourisation:** `colorize.py` was run with the real DDColor model and RAFT on CPU. Checked: frame count with context frames, brightness preserved, alignment, scene cut, and segment joins (a 3-segment render matches a single-segment one).
  - **Results on a moving-camera clip:** colour change along moving objects fell from 1.70 (earlier method) to 0.51 levels per frame. A car body kept one colour through the move instead of drifting from red to yellow.
  - **Not yet run on a CUDA GPU.**
