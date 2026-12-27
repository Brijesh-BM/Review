// Reads a source video and works out what kind of restoration it needs.
const { spawn } = require('child_process');
const cfg = require('./config');
const { run, parseRate, publicError } = require('./util');

function validRate(r) {
  const v = parseRate(r);
  return v > 1 && v <= 240;
}

async function probe(file) {
  const { out } = await run(cfg.FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-show_chapters', file], { capture: true });
  const j = JSON.parse(out);
  const streams = j.streams || [];
  const v = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  if (!v) throw publicError('No video stream found in this file.');

  const avgFps = parseRate(v.avg_frame_rate);
  const rFps = parseRate(v.r_frame_rate);
  const fpsStr = validRate(v.avg_frame_rate) ? v.avg_frame_rate : validRate(v.r_frame_rate) ? v.r_frame_rate : '25/1';
  const fps = parseRate(fpsStr);
  const vfr = avgFps > 1 && rFps > 1 && Math.abs(avgFps - rFps) / Math.max(avgFps, rFps) > 0.02;

  // Rotation metadata from smartphone videos (FFmpeg auto-rotates on decode).
  let rotation = 0;
  const sdRot = (v.side_data_list || []).find((sd) => sd.rotation != null);
  if (sdRot) rotation = Number(sdRot.rotation) || 0;
  else if (v.tags && v.tags.rotate != null) rotation = Number(v.tags.rotate) || 0;
  const swapped = Math.abs(Math.round(rotation) % 180) === 90;
  const width = swapped ? v.height : v.width;
  const height = swapped ? v.width : v.height;

  let sar = 1;
  if (/^\d+:\d+$/.test(v.sample_aspect_ratio || '')) {
    const [a, b] = v.sample_aspect_ratio.split(':').map(Number);
    if (a > 0 && b > 0) sar = a / b;
  }
  const duration = Number(j.format.duration) || Number(v.duration) || 0;
  if (!duration) throw publicError('Could not read the video duration.');

  const colorTransfer = v.color_transfer || '';
  const colorPrimaries = v.color_primaries || '';
  const colorSpace = v.color_space || '';
  const isHdr = /smpte2084|arib-std-b67/.test(colorTransfer) || /bt2020/.test(colorPrimaries);
  const tenBit = /10|12|16|p010|p016/.test(v.pix_fmt || '');

  return {
    width,
    height,
    rotation,
    sar,
    dar: (width * sar) / height,
    fps,
    fpsStr: fpsStr.includes('/') ? fpsStr : `${fpsStr}/1`,
    vfr,
    duration,
    videoStart: Math.max(0, Number(v.start_time) - Number(j.format.start_time)) || 0, // seconds the picture starts after the sound
    totalFrames: Math.floor(duration * fps),
    codec: v.codec_name,
    pixFmt: v.pix_fmt,
    tenBit,
    fieldOrder: v.field_order || 'unknown',
    colorSpace,
    colorPrimaries,
    colorTransfer,
    isHdr,
    bitrate: Number(j.format.bit_rate) || 0,
    size: Number(j.format.size) || 0,
    container: j.format.format_long_name || j.format.format_name,
    audio: streams.filter((s) => s.codec_type === 'audio').map((s) => ({
      codec: s.codec_name, channels: s.channels, lang: (s.tags && s.tags.language) || '',
    })),
    subtitles: streams.filter((s) => s.codec_type === 'subtitle').map((s) => ({
      codec: s.codec_name, lang: (s.tags && s.tags.language) || '',
    })),
    chapters: Array.isArray(j.chapters) ? j.chapters.length : 0,
  };
}

/** Interlace detection (idet) on ~400 frames from the middle of the video. */
async function detectInterlace(file, info) {
  const at = info.duration > 30 ? info.duration * 0.4 : 0;
  try {
    const { err } = await run(cfg.FFMPEG, ['-hide_banner', '-nostdin', '-ss', at.toFixed(2), '-i', file, '-map', '0:v:0', '-frames:v', 400, '-vf', 'idet', '-an', '-f', 'null', '-']);
    // FFmpeg may print the summary more than once (graph re-init); the last one holds the counts.
    const all = [...err.matchAll(/Multi frame detection:\s*TFF:\s*(\d+)\s*BFF:\s*(\d+)\s*Progressive:\s*(\d+)/g)];
    const m = all[all.length - 1];
    if (!m) return null;
    const [tff, bff, prog] = m.slice(1).map(Number);
    return { tff, bff, progressive: prog, interlaced: tff + bff > 30 && tff + bff > prog * 0.6 };
  } catch {
    return null;
  }
}

/**
 * Black-and-white detection. In any monochrome picture, toned or not (sepia, blue-tone), colour depends only on
 * brightness. For frames sampled across the film: fit "colour as a function of brightness" (64 brightness
 * bands, at 320x180 where texture barely blurs that relation), then average what is left over 8x8 blocks, so
 * random analog colour noise cancels while real colour in objects remains. Calibrated on grey, sepia,
 * grey + heavy VHS colour noise (0-1.4) against colour and 60 %-saturation colour (2.0-4.0). When unsure it
 * says "colour": wrongly colourising a muted colour film is worse than leaving a B&W one for the user to switch on.
 */
const MONO = { W: 320, H: 180, BINS: 64, BLOCK: 8, SAMPLES: 12, MEDIAN: 1.6, P90: 2.0 };

function unexplainedColour(buf) {
  const { W, H, BINS, BLOCK } = MONO;
  const px = W * H;
  const sum = new Float64Array(BINS * 2);
  const cnt = new Float64Array(BINS);
  let luma = 0;
  for (let i = 0; i < px; i++) {
    const b = (buf[i] * BINS) >> 8;
    cnt[b]++;
    sum[b * 2] += buf[px + i];
    sum[b * 2 + 1] += buf[2 * px + i];
    luma += buf[i];
  }
  if (luma / px < 20) return null; // near-black frames (fades, titles on black) say nothing about colour
  const gw = Math.floor(W / BLOCK), gh = Math.floor(H / BLOCK);
  let tot = 0;
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      let ru = 0, rv = 0;
      for (let y = gy * BLOCK; y < (gy + 1) * BLOCK; y++) {
        for (let x = gx * BLOCK; x < (gx + 1) * BLOCK; x++) {
          const i = y * W + x;
          const b = (buf[i] * BINS) >> 8;
          ru += buf[px + i] - sum[b * 2] / cnt[b];
          rv += buf[2 * px + i] - sum[b * 2 + 1] / cnt[b];
        }
      }
      ru /= BLOCK * BLOCK;
      rv /= BLOCK * BLOCK;
      tot += ru * ru + rv * rv;
    }
  }
  return Math.sqrt(tot / (gw * gh));
}

async function detectMonochrome(file, info) {
  const { W, H, SAMPLES } = MONO;
  const vals = [];
  for (let k = 0; k < SAMPLES; k++) {
    const t = info.duration * (0.05 + (0.9 * k) / (SAMPLES - 1));
    const buf = await rawFrame(file, t, `scale=${W}:${H}:flags=area,format=yuv444p`).catch(() => null);
    if (!buf || buf.length < W * H * 3) continue;
    const v = unexplainedColour(buf);
    if (v != null) vals.push(v);
  }
  if (vals.length < 3) return null;
  vals.sort((a, b) => a - b);
  const q = (p) => vals[Math.min(vals.length - 1, Math.floor(p * vals.length))];
  const median = q(0.5);
  const p90 = q(0.9);
  return { monochrome: median < MONO.MEDIAN && p90 < MONO.P90, median: +median.toFixed(2), p90: +p90.toFixed(2), samples: vals.length };
}

/** Black-and-white test for one still image (Revive Images): the same measure and limit as for a film. */
async function stillMonochrome(file) {
  const { W, H } = MONO;
  const buf = await rawFrame(file, 0, `scale=${W}:${H}:flags=area,format=yuv444p`);
  const v = buf.length >= W * H * 3 ? unexplainedColour(buf) : null;
  // A graphic of a few strong flat colours also has "colour set by brightness" (pure red and pure blue differ
  // in brightness), but it is far too colourful for a toned print: sepia and blue-tone stay below ~30.
  let chroma = 0;
  const px = W * H;
  for (let i = 0; i < px && buf.length >= px * 3; i++) chroma += Math.hypot(buf[px + i] - 128, buf[2 * px + i] - 128);
  chroma /= px;
  // A very dark picture says nothing reliable: treat it as colour (it is never colourised by mistake).
  return { monochrome: v != null && v < MONO.MEDIAN && chroma < 40, score: v == null ? null : +v.toFixed(2), chroma: +chroma.toFixed(1) };
}

/** Whether a still really uses transparency (not just a format that could hold it). */
async function stillHasAlpha(file) {
  const buf = await rawFrame(file, 0, 'scale=w=256:h=256:force_original_aspect_ratio=decrease:flags=area,format=rgba');
  for (let i = 3; i < buf.length; i += 4) if (buf[i] < 250) return true;
  return false;
}

function rawFrame(file, t, vf) {
  return new Promise((resolve, reject) => {
    const p = spawn(cfg.FFMPEG, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-ss', t.toFixed(2), '-i', file, '-map', '0:v:0',
      '-frames:v', '1', '-vf', vf, '-f', 'rawvideo', '-'], { windowsHide: true });
    const chunks = [];
    p.stdout.on('data', (c) => chunks.push(c));
    p.stderr.resume();
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`ffmpeg exit ${code}`))));
  });
}

/** Detect black borders / letterboxing at a few points; keep the most conservative crop. */
async function detectCrop(file, info) {
  const points = info.duration > 60 ? [0.2, 0.45, 0.7] : [0.5];
  const boxes = [];
  for (const p of points) {
    try {
      const { err } = await run(cfg.FFMPEG, ['-hide_banner', '-nostdin', '-ss', (info.duration * p).toFixed(2), '-i', file, '-map', '0:v:0', '-frames:v', 40, '-vf', 'cropdetect=round=2:reset=0', '-an', '-f', 'null', '-']);
      const all = [...err.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)];
      if (!all.length) continue;
      const [w, h, x, y] = all[all.length - 1].slice(1).map(Number);
      // Ignore samples from dark scenes where almost everything looks "black".
      if (w * h < info.width * info.height * 0.4) continue;
      boxes.push({ x1: x, y1: y, x2: x + w, y2: y + h });
    } catch { /* skip sample */ }
  }
  if (!boxes.length) return null;
  const x1 = Math.min(...boxes.map((b) => b.x1));
  const y1 = Math.min(...boxes.map((b) => b.y1));
  const x2 = Math.max(...boxes.map((b) => b.x2));
  const y2 = Math.max(...boxes.map((b) => b.y2));
  const even = (n) => n - (n % 2);
  const crop = { x: even(x1), y: even(y1), w: even(x2 - even(x1)), h: even(y2 - even(y1)) };
  const removed = 1 - (crop.w * crop.h) / (info.width * info.height);
  if (removed < 0.015) return null; // nothing meaningful to trim
  return crop;
}

function recommendProfile(info, interlaced, monochrome) {
  if (monochrome) return 'bw'; // black-and-white film: restore, colourise, upscale
  const bpp = info.bitrate / Math.max(1, info.width * info.height * info.fps);
  const sd = info.height <= 576;
  if (sd && interlaced && /^(rawvideo|dvvideo|huffyuv|ffv1|mjpeg|utvideo|v210|prores)/.test(info.codec)) return 'analog';
  if (sd && interlaced && info.codec !== 'mpeg2video') return 'analog';
  if (/^(h264|mpeg4|hevc|vp8|vp9|wmv\d|flv1|h263|msmpeg4.*)$/.test(info.codec) && info.height <= 480 && bpp < 0.12) return 'web';
  if (info.codec === 'mpeg2video' || sd) return 'dvd';
  // HD that was squeezed hard (web downloads, streaming rips): soft and blocky even though the colour is fine.
  if (info.height >= 600 && ((/^(h264|mpeg4|vp8)$/.test(info.codec) && bpp < 0.1) || (/^(hevc|vp9|av1)$/.test(info.codec) && bpp < 0.06))) return 'compressed';
  // HD and up: nothing in the file says "faded film print", and colour repair / added grain on a clean or
  // graded source changes its look. Change only the resolution; Old Film stays one click away for scans.
  return 'faithful';
}

async function analyze(file) {
  const info = await probe(file);
  const det = await detectInterlace(file, info);
  const flagged = ['tt', 'bb', 'tb', 'bt'].includes(info.fieldOrder);
  const interlaced = flagged || (det ? det.interlaced : false);
  // Heuristic 3:2 pulldown / telecine hint: NTSC ~29.97/30 fps where interlaced and progressive frames mix (~2:3 ratio).
  const isNtsc30 = Math.abs(info.fps - 29.97) < 0.1 || Math.abs(info.fps - 30) < 0.1;
  const telecine = !!(isNtsc30 && det && det.tff + det.bff > 30 && det.progressive > 30 && (det.tff + det.bff) / Math.max(1, det.tff + det.bff + det.progressive) >= 0.25 && (det.tff + det.bff) / Math.max(1, det.tff + det.bff + det.progressive) <= 0.72);
  const crop = await detectCrop(file, info);
  const mono = await detectMonochrome(file, info);
  const analysis = {
    interlaced: interlaced && !telecine,
    telecine,
    interlaceStats: det,
    crop,
    monochrome: !!(mono && mono.monochrome),
    monochromeStats: mono,
    recommended: recommendProfile(info, interlaced, mono && mono.monochrome),
  };
  return { info, analysis };
}

/** Generate a horizontal contact-sheet sprite (12 evenly spaced thumbnails) for the visual timeline scrubber. */
async function generateFilmstrip(file, info, outFile, count = 12) {
  const fps = Math.max(0.01, count / Math.max(1, info.duration));
  await run(cfg.FFMPEG, [
    '-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-i', file, '-map', '0:v:0',
    '-vf', `fps=${fps.toFixed(6)},scale=160:90:force_original_aspect_ratio=decrease,pad=160:90:(ow-iw)/2:(oh-ih)/2,tile=${count}x1`,
    '-frames:v', '1', '-q:v', '4', outFile,
  ]);
  return { count, width: 160, height: 90 };
}

/** Sample scene cut timestamps across the video (capped for fast response on long movies). */
async function detectShots(file, info, maxSeconds = 600) {
  const span = Math.min(info.duration, maxSeconds);
  const { out } = await run(cfg.FFMPEG, [
    '-hide_banner', '-nostdin', '-loglevel', 'error', '-t', span.toFixed(3), '-i', file,
    '-map', '0:v:0', '-an', '-sn', '-dn',
    '-vf', `scale=160:-2,select='gt(scene,${SHOT_SCENE})',metadata=print:file=-`,
    '-f', 'null', '-',
  ], { capture: true });
  const cuts = [...out.matchAll(/pts_time:([\d.]+)/g)].map((m) => Number(m[1])).filter(Number.isFinite);
  return { duration: info.duration, scannedSeconds: span, cuts: cuts.slice(0, 500) };
}

// ---------- shots (for colour pins) ----------
const SHOT_WINDOW = 90; // seconds searched on each side of a pin; a pin never reaches further
const SHOT_SCENE = 0.3; // FFmpeg scene-change score that counts as a cut
const shotCache = new Map();

/**
 * The shot that contains time t: [from, to) in seconds, snapped to frames. Cuts are found with FFmpeg's
 * scene score on a small decode of +-SHOT_WINDOW seconds; with no cut in reach the window edge is used.
 */
async function shotRange(file, info, t) {
  const fps = info.fps;
  const at = Math.round(Math.min(Math.max(0, t), Math.max(0, info.duration - 1 / fps)) * fps) / fps;
  const key = `${file}|${at.toFixed(4)}`;
  if (shotCache.has(key)) return shotCache.get(key);
  const start = Math.max(0, at - SHOT_WINDOW);
  const { out } = await run(cfg.FFMPEG, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-ss', start.toFixed(6), '-t', (2 * SHOT_WINDOW).toFixed(3),
    '-i', file, '-map', '0:v:0', '-an', '-sn', '-dn', '-vf', `scale=160:-2,select='gt(scene,${SHOT_SCENE})',metadata=print:file=-`,
    '-f', 'null', '-'], { capture: true });
  // Cut times, as the first frame of each new shot (timestamps restart at 0 after an input seek).
  const cuts = [...out.matchAll(/pts_time:([\d.]+)/g)].map((m) => Math.round((start + Number(m[1])) * fps) / fps);
  let from = Math.round(start * fps) / fps;
  let to = Math.round(Math.min(info.duration, at + SHOT_WINDOW) * fps) / fps;
  for (const c of cuts) {
    if (c <= at + 1e-6) from = Math.max(from, c);
    else to = Math.min(to, c);
  }
  if (to <= at) to = at + 1 / fps;
  const r = { from, to, t: at };
  if (shotCache.size > 500) shotCache.clear();
  shotCache.set(key, r);
  return r;
}

module.exports = { probe, analyze, detectMonochrome, shotRange, detectShots, generateFilmstrip, stillMonochrome, stillHasAlpha };
