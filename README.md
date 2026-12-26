# Revive

Restore and upscale old, low-quality video (film, VHS, DVD, early digital) up to **4K UHD**, and **colourise black-and-white films** automatically. Built for **full-length movies** (2–3+ hours).

It's a website you run on your own machine, or [put online](docs/HOSTING.md) for others:
- **Upload** a video and pick a restoration profile.
- **Compare** before and after on a frame, or as side-by-side video.
- **Render** the whole film in the background, and get an alert when it's done.

Everyone signs in with their own account and sees only their own videos.

**Revive Images** (`/images.html`, the **Images** tab) does the same for still pictures. It shares the same accounts, engines, navigation, and theme. See [Revive Images (photos)](#revive-images-photos).

## Quick start (Windows)

Requirements: **Node.js 20.15+** (22+ recommended) and **FFmpeg** on PATH (`winget install Gyan.FFmpeg`).

```powershell
cd Revive
powershell -ExecutionPolicy Bypass -File scripts\install-ai-engine.ps1   # one time (Windows): AI upscaler (~45 MB)
powershell -ExecutionPolicy Bypass -File scripts\install-rife.ps1        # optional (Windows): AI smooth motion (~430 MB)
# On Linux / macOS:
# bash scripts/install-ai-engine.sh
# bash scripts/install-rife.sh
node server.js                                                          # or double-click start.bat
```

Open **http://localhost:4000** and create the admin account. On this computer no code is needed. From another computer, enter the one-time setup code the server prints.

There's nothing to `npm install`: the server uses only Node's standard library.

## Three upscaling engines

| Engine | Where it runs | Models | When to use |
|---|---|---|---|
| **NVIDIA GPU worker** | Any NVIDIA machine: cloud GPU, gaming PC, lab PC. See [gpu-worker/](gpu-worker/README.md) | SeedVR2 3B/7B, Real-ESRGAN General v3 / x4plus, any HAT/DAT/SwinIR model | Best quality and speed. Use it for full movies |
| **AI on this computer** | Your own GPU via Vulkan (AMD/Intel/NVIDIA) | Real-ESRGAN General v3 (fast, default for photos), x4plus, AnimeVideo v3 | Previews, short clips, or a strong local GPU |
| **Classic** | CPU / hardware encoder | Filters + Lanczos | Fast, with no invented detail |

How the GPU worker engine splits the work:
- **This computer:** decoding, deinterlacing, cleanup and colour repair, which are cheap at the source resolution. It also builds the final file.
- **Workers:** only the expensive AI upscale and 4K encode.

You can add as many workers as you like on the **GPU workers** page:
- **Load balancing:** segments are spread across all of them.
- **Failover:** a worker that goes offline mid-movie has its segments moved to another worker.
- **Short outages:** if every worker is briefly down, segments wait up to 15 minutes (`REMOTE_OUTAGE_SECONDS`) before counting as failed, time enough to restart a Kaggle worker and paste its new address.

## What it does to the footage

The steps run in this order:

| Stage | What | Filter |
|---|---|---|
| Deinterlace | Removes comb lines from analog/TV video (detected automatically) | `bwdif` |
| Crop | Removes letterbox bars (detected automatically) | `crop` |
| VHS edge trim | Removes the head-switching noise band at the bottom and ragged side edges | `crop` |
| Colour bleed fix | Moves VHS colour that sits beside the picture back into place | `chromashift` |
| Stabilise | Removes hand-held and tape jitter but keeps deliberate pans (fixed 3–5 % zoom) | `deshake` |
| Compression repair | Smooths MPEG/JPEG blocking and mosquito noise | `deblock` |
| Noise reduction | Spatial and temporal. Colour noise gets stronger treatment than luma | `hqdn3d` |
| Dust & speckle | Removes single-frame dirt and specks on film. On the GPU worker it is motion-compensated: it repairs only the specks and keeps moving edges, grain and real flashes (tested: same dust removal, damage at moving edges 0.40 vs 14.85 levels, grain untouched, flash frame kept 99 % vs 6 %). The local engines use a plain 3-frame median, which also softens fast motion and removes flash frames | worker: RAFT + speck detection; local: `tpad` + `tmedian` |
| Brightness flicker | Evens out the exposure pulsing of old film (about 90 % less in tests) | `deflicker` |
| Fade & colour-cast repair | Per-channel auto-levels, smoothed over time (no flicker) | `normalize` |
| Colour grade | Saturation, contrast, brightness, gamma | `eq` |
| Colour standard | SD BT.601 → HD BT.709 so skin tones stay correct on 4K TVs | `colorspace` |
| **Upscale** | **AI:** Real-ESRGAN rebuilds edges and texture (Vulkan: AMD / NVIDIA / Intel). **Classic:** Lanczos | `realesrgan-ncnn-vulkan` / `scale` |
| AI strength | Mixes a plain enlargement back in (50–100 %) against waxy skin and invented detail | `blend` |
| Face restoration | GPU worker only: GFPGAN v1.4 rebuilds faces, blended at Natural or Strong | GFPGAN + facexlib |
| AI shimmer reduction | Settles the frame-to-frame "boiling" of AI textures without blurring motion | `atadenoise` |
| Edges | Contrast-adaptive sharpening (crisp, few halos) | `cas` |
| Texture | Optional fine grain, to avoid the waxy "AI look" | `noise` |
| Motion | 2× smooth motion. **RIFE AI** when installed (no warping; original frames kept untouched), otherwise basic interpolation | `rife-ncnn-vulkan` / `minterpolate` |
| HDR10 (optional) | ITU-R BT.2408: picture white at 203 nits in BT.2020/PQ. Plays right on HDR TVs; no invented highlights | `zscale` |
| Encode | HEVC 10-bit / AV1 10-bit / H.264 / AMD or NVIDIA hardware HEVC | |

**Frame accuracy.** Every output frame is the source frame at the same moment, and the audio stays in sync:
- Each segment (and each preview) starts decoding 5 s early so time-based filters see real neighbouring frames, then is cut to its exact first frame by timestamp.
- A preview frame is therefore the very frame the render produces, including dust removal, deflicker and colour smoothing. Only AI shimmer reduction, which needs several upscaled frames, is left out of single-frame previews.
- Sources whose video starts after the audio (common in DVD/TS rips) keep their offset.

**Profiles.** *Faithful* (suggested for HD sources) changes only the resolution: no colour, contrast or grain changes, and a 60 % AI mix so little detail is invented. The other profiles repair damage (fading, dust, tape noise) and change the look on purpose.

**Black-and-white films.** The upload scan detects black-and-white video (sepia and other toned prints too) and suggests the *Black & White Film* profile: clean the print, add colour, upscale. Colour videos are never recoloured on *Auto*. Colourisation runs on the [NVIDIA GPU worker](gpu-worker/README.md#colourisation-black-and-white-footage) with DDColor (Apache-2.0):
- **Detail is untouched:** only colour is added; every pixel keeps the source's brightness. Hair, faces, texture and motion are exactly as filmed.
- **Colour stays with the object:** optical flow tracks every pixel through the shot, and colour is carried along with the motion. A shirt or accessory keeps its colour as it moves instead of switching from frame to frame.
- **Steady colour:** no frame-to-frame flicker, no colour bleeding over edges, no mixing across scene cuts, no colour step where segments join.
- **Choices:** *Natural* or *Vivid* colour, and a colour amount.
- **Colour pins:** where the AI guesses wrong, set the true colour.
  - **How:** in the preview, click an object, or drag a box around it (best for clothes), and pick its colour.
  - **What happens:** the worker finds that object with SAM 2 and keeps it that colour for the whole shot, even as it moves. This works like professional colourisation, where artists colour keyframes and the software spreads them.
- **Limit:** grey alone does not say what colour something was. Skin, sky and plants usually come out right; clothes, cars and painted objects are a plausible guess and can be wrong. Colour pins fix those.

Other details it handles:

- **Picture shape:** Anamorphic DVD pixels are corrected, so the output keeps the true picture shape with square pixels.
- **Audio and subtitles:** All audio tracks, subtitles, chapters and metadata are copied from the source untouched (MKV). MP4 output converts audio to AAC and drops subtitles.
- **Sound restoration (optional, off by default):**
  - **Light:** lowers steady hiss.
  - **Old film:** also repairs isolated clicks.
  - **Mild on purpose:** lip sync is exact (tested to the sample, including tracks that start after the picture), and loudness and tone are kept. Restored sound is stored lossless (FLAC in MKV).
  - **Not removed:** heavy crackle. That needs an AI audio model.
- **Not included, on purpose:** scratch and tear repair. This needs video inpainting, and there's no reliable tool for it yet.

## Revive Images (photos)

A separate page (`/images.html`) for still pictures: old prints and albums, phone photos, portraits, art, anime and logos. It uses the same accounts, engines and GPU workers as the video studio.

- **Upload** many pictures at once (JPEG, PNG, WebP, TIFF, BMP, HEIC and more, up to 200 MB each). Phone pictures are turned upright from their EXIF tag. A video uploaded here is refused, with a pointer to the Video studio.
- **What kind of picture:** 12 types, each a starting point you can change:
  - Everyday photo, Old photo, Black & white → colour, Portrait & people, Night & low light, Landscape & nature
  - Small web image, Anime & cartoon, Painting & artwork, Logo & graphics, Document & text, Faithful
  - One is suggested from the picture: black and white found → Old photo; transparent → Logo & graphics.
- **Size:** 2×, 4×, 4K (3840), 8K (7680), print A4 / A3 at 300 dpi, or your own long side, up to 8192 px.
  - The AI rebuilds detail up to its own scale (4×). Anything beyond is a smooth enlargement, and the page says so.
- **Engines:**
  - **GPU worker:** every feature, including face restoration, colourising black-and-white or sepia photos, and colour pins. The worker returns pictures losslessly (RGB FFV1); older worker files fall back to near-lossless and say so.
  - **This computer:** Real-ESRGAN via Vulkan.
  - **Classic:** Lanczos. It never invents detail, so the Document type uses it: AI upscalers can change letters and numbers.
- **Clean-up and finish:** JPEG damage, noise (non-local means), fade and colour-cast repair, brightness/contrast/saturation/gamma, AI strength mix, sharpening and fine grain.
- **Transparency** is kept (PNG, WebP, TIFF). The AI works on colour; the mask is enlarged separately. JPEG puts the picture on white.
- **Colour profiles:** phone photos in Display P3, scanner and camera files in Adobe RGB or ProPhoto, and grey-scan profiles (Gray Gamma 2.2, Dot Gain) are converted to standard sRGB on upload (`lib/icc.js`, exact float maths, within 1–3 levels of LittleCMS). Without this, they come out dull or too dark. Plain sRGB pictures are not touched.
- **Output:** PNG, JPEG (quality 95, full colour detail), WebP or TIFF, in sRGB. PNG, JPEG and TIFF are marked 300 dpi, so an A4 result opens as A4 in print software, not as a 72-dpi poster. The page shows the print size of each result.
- **Privacy:** the camera's EXIF (GPS location, camera make and model) and text comments are removed on upload and never reach a result.
- **Compare and download:** a before/after slider shows the result against a plain enlargement, with a 100 % zoom. Download pictures one by one, or select several and get a ZIP.
- **Batch:** select pictures and render them all with the current settings. Colour pins stay with the picture they were placed on.
- **Not included yet:**
  - scratch and tear repair on photos (needs an AI inpainting model)
  - a second AI pass for very large enlargements
  - animated WebP: these are refused, with a message to save one frame as PNG or JPEG
- **Tested:** 93 automatic checks, all passing. They cover 19 file types, all 8 phone rotations, broken and hostile files, every size, format and picture type, extreme settings, batch, stop, delete, access by other users, a restart with a queue, the AI on this computer, and a CPU GPU-worker. A further 26 checks cover colour profiles (P3, Adobe RGB, ProPhoto, grey; JPEG, PNG, WebP, TIFF and HEIC) against LittleCMS, HEIC rotation, 300 dpi in every format, and the removal of GPS and camera data from every result.

## How it handles long movies

- **Resumable uploads.** Files go up in 16 MB chunks. If the browser closes, choose the same file again and the upload continues where it stopped.
- **Segments.** The film is cut into segments (60 s for Classic, 10 s for AI). Each segment starts decoding 5 s early and drops those frames by timestamp. The joins are frame-exact and the temporal filters leave no visible seams.
- **Crash-safe.** Progress is saved after every segment. Pausing, closing the browser or restarting the server loses only the segments that were in flight. Failed segments are retried once.
- **Bounded disk use.** AI frames are written as images per segment and deleted right after encoding. Make sure you have free space of about 2× the final file size.
- **Test clips.** Render 20 seconds first. You get a before/after video comparison, and the estimates switch to numbers measured on this video.
- **Several jobs at once, fairly.** Up to 4 jobs share the machine:
  - **Free slots rotate between users**, so one person's movie can't block everyone else.
  - **Test clips always go first.**
- **Estimates that learn.** Every finished render records its real speed and size, and new estimates use the closest past renders. In tests, size was within 2 % after a test clip. Each estimate says what it's based on.
- **Watch in the browser.** The master file (4K HEVC/AV1 MKV, maybe HDR) often won't play in a browser, so Revive makes a light H.264 copy:
  - **Test clips** get one automatically.
  - **Full movies** get one on request.
- **Alerts.** Desktop notifications and progress in the tab title. Each user can also add a phone or chat alert link (ntfy, Discord, Slack or any webhook).

## Speed: what to expect

AI upscaling is heavy work. A 2-hour film at 24 fps is about 173,000 frames.

| Hardware | Real-ESRGAN x4plus (live action) | AnimeVideo v3 |
|---|---|---|
| Integrated GPU (laptop) | very slow: test clips only | slow |
| Mid-range GPU (RTX 3060 / RX 6700) | ~1–3 fps → ~1–2 days per movie | ~8–15 fps |
| High-end GPU (RTX 4090) | ~5–8 fps → ~6–10 h per movie | 30+ fps |

Measured on the development laptop (AMD Radeon integrated graphics, SD source → 3456×2160):

| Step | Speed |
|---|---|
| Classic engine + x265 (CPU) | ~1.4 fps |
| Classic engine + AMD hardware HEVC | ~20 fps (this GPU supports 8-bit only, which the app detects automatically) |
| AI AnimeVideo v3 | ~0.2 fps |
| AI x4plus, single preview frame | ~70 s |
| Revive Images, 1280×720 photo → 4K, AI General v3 (fast) | ~20 s (x4plus: ~8 min) |

On a machine like this, use AI for previews and test clips. Render full movies with Classic + AMD HEVC, or move the AI renders to a PC with a discrete GPU.

To go faster:
- Use the **AMD/NVIDIA hardware encoder** (HEVC GPU) instead of x265.
- Use the **Classic** engine.
- Set `WORKERS` and `AI_GPU` to spread segments across several GPUs.
- Run several servers on separate machines.

## Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` / `HOST` | `4000` / `127.0.0.1` | Set `HOST=0.0.0.0` to serve your network. See [docs/HOSTING.md](docs/HOSTING.md) for the internet |
| `TRUST_PROXY` | off | `1` behind Caddy, nginx or a Cloudflare Tunnel (HTTPS cookies, real visitor addresses) |
| `MAX_ACTIVE_JOBS` / `LOCAL_SLOTS` | `4` / `2` | Jobs sharing the machine / segments rendering at once on this computer |
| `REVIVE_DATA` | `./data` | Where uploads, work files and outputs are stored. Put it on a large drive |
| `SEGMENT_SECONDS` / `AI_SEGMENT_SECONDS` / `REMOTE_SEGMENT_SECONDS` | `60` / `10` / `20` | Segment length per engine |
| `REMOTE_TRANSPORT` | `auto` | How pieces travel to GPU workers. `auto`: lossless on your own network; for a worker on the internet (Kaggle, cloud, Cloudflare tunnel) a visually lossless H.264 about 12× smaller, which fits Cloudflare’s 100 MB upload limit. Or force `lossless` / `compact` |
| `WORKERS` | auto (AI 2, Classic 1) | Segments one job may run in parallel |
| `AI_GPU` | `auto` | GPU id(s) for Real-ESRGAN, e.g. `0` or `0,1` |
| `FFMPEG` / `FFPROBE` | from PATH | Custom FFmpeg binaries |
| `IMAGE_MAX_MB` | `200` | Largest picture accepted by Revive Images. Behind Cloudflare use `95`: its free plan refuses uploads over 100 MB, and a picture is sent in one piece |
| `MAX_UPLOAD_GB` / `QUOTA_GB_PER_USER` | `100` / `0` | Video upload cap / per-user storage quota for videos, photos and rendered results together (`0` = unlimited). New uploads are refused when it is full; renders are not |
| `RETENTION_DAYS` / `INCOMPLETE_UPLOAD_HOURS` | `0` / `48` | Auto-delete finished files after N days (`0` = keep) / clean abandoned partial uploads |
| `ALLOW_SIGNUP` | off | `1` enables self-registration (`POST /api/auth/register`) |
| `STRICT_PRIVACY` | off | `1` prevents admins from browsing other users' private videos, photos, and previews |
| `BLOCK_PRIVATE_WORKERS` | off | `1` blocks loopback/RFC1918/metadata addresses when adding GPU workers |
| `SITE_URL` | (empty) | Public address, e.g. `https://video.example.com`. Fills in the sharing tags, `robots.txt` and `sitemap.xml`. Empty = search engines are asked not to list the site. With Docker it comes from `DOMAIN` |
| `CONTACT_EMAIL` | (empty) | Contact address shown in the footer, FAQ, Terms and Privacy pages; hidden when empty |

## Project layout

```
server.js            HTTP server + REST API, access rules, security headers
lib/auth.js          accounts, scrypt passwords, signed sessions, lockouts, setup code
lib/probe.js         ffprobe + interlace / border detection + profile recommendation
lib/pipeline.js      settings -> FFmpeg filter chains
lib/engine.js        segment planner, Classic / AI / GPU-worker / RIFE runners, assembly, previews, browser copies
lib/jobs.js          persistent fair-share scheduler (several jobs, pause / resume / cancel / retry)
lib/stats.js         learns real speed and file size from finished renders, for estimates
lib/notify.js        "render finished" alerts to ntfy / Discord / Slack / webhooks (SSRF-safe)
lib/uploads.js       resumable chunked uploads, per-user ownership
lib/presets.js       restoration profiles, targets, codecs
lib/remote.js        GPU worker registry, load balancing, failover, transfers
lib/images.js        Revive Images: photo uploads, picture types, sizes, rendering queue, ZIP downloads
lib/site.js          robots.txt, sitemap.xml and sharing tags (SITE_URL)
lib/icc.js           colour profiles of uploaded pictures (P3, Adobe RGB, ProPhoto, grey) to sRGB
gpu-worker/          Python worker for NVIDIA GPUs (SeedVR2, Real-ESRGAN, any spandrel model)
public/              the website (no build step); geometry.js is shared with the server
scripts/             AI engine installers (Real-ESRGAN, RIFE); make-demo-clip.js for the home page clip
docs/BETA_CHECKLIST.md  launching a small invite-only beta: settings, backups, updates, going back
docs/HOSTING.md      putting it online: Docker + Caddy, Cloudflare Tunnel, home network
Dockerfile, docker-compose.yml, Caddyfile   server image with automatic HTTPS
```

## Testing

Run the automated test suite (uses Node's built-in `node:test`, zero npm dependencies):

```bash
npm test
```

For the GPU worker (CPU validation + CUDA benchmark on NVIDIA hardware):

```bash
python gpu-worker/smoke_test.py
```

See [LICENSE](LICENSE), [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), [SECURITY.md](SECURITY.md), and [docs/CLOUD_ARCHITECTURE.md](docs/CLOUD_ARCHITECTURE.md).

## Licences

- Real-ESRGAN (ncnn-vulkan build): BSD-3-Clause, by Xintao Wang et al.
- RIFE ncnn-vulkan: MIT, by nihui; RIFE model by Huang et al.
- GFPGAN: Apache-2.0, by Tencent ARC (used by the GPU worker).
- FFmpeg: LGPL/GPL depending on your build.
