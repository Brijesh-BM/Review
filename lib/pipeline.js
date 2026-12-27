// Turns restoration settings into FFmpeg filter chains.
//
// Order of operations (the standard restoration order for old footage):
//   deinterlace -> crop borders -> deblock -> denoise -> dust cleanup -> colour repair
//   -> colour-matrix conversion (SD BT.601 -> HD BT.709) -> motion interpolation
//   -> UPSCALE (AI or Lanczos) -> sharpen edges -> add fine grain -> encode 10-bit
const P = require('./presets');
const G = require('../public/geometry.js');

function srcMatrix(info) {
  const cs = (info.colorSpace || '').toLowerCase();
  const cp = (info.colorPrimaries || '').toLowerCase();
  if (cs.includes('2020') || cp.includes('2020')) return 'bt2020';
  if (cs.includes('709')) return 'bt709';
  if (cs.includes('170m') || cs.includes('601') || cs.includes('470bg')) return 'bt601';
  return info.height <= 576 ? 'bt601' : 'bt709';
}

function isHdrSource(info) {
  return !!info.isHdr || /smpte2084|arib-std-b67/.test((info.colorTransfer || '').toLowerCase());
}

/** Tone-map HDR10/HLG/BT.2020 sources cleanly to SDR BT.709 so colours never look washed out. */
function hdrSourceToSdrFilter(info) {
  if (!isHdrSource(info)) return null;
  const tin = /arib-std-b67/.test((info.colorTransfer || '').toLowerCase()) ? 'arib-std-b67' : 'smpte2084';
  return `zscale=t=linear:npl=100:tin=${tin}:pin=bt2020:min=bt2020_ncl,format=gbrpf32le,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:p=bt709:r=limited,format=yuv420p10le`;
}

function isPal(info) {
  return Math.abs(info.fps - 25) < 0.6 || Math.abs(info.fps - 50) < 0.6 || info.height === 576;
}

const { cropFor } = G;

/**
 * Frame-exact start: seek `preroll` seconds early (temporal filters get real history, seek losses are absorbed),
 * then trim by TIMESTAMP up to the wanted frame (half a frame of tolerance). Fast seeking in MPEG-PS/TS/AVI can
 * silently drop frames after the seek point, but the frames that survive keep exact timestamps.
 * Used by both render segments and previews, so a preview frame is the very frame the render makes.
 */
function seekTrim(startSec, fps, preroll) {
  const ss = Math.max(0, startSec - preroll);
  const trimAt = startSec - ss - 0.5 / fps;
  return { ss, trim: trimAt > 0 ? [`trim=start=${trimAt.toFixed(6)}`, 'setpts=PTS-STARTPTS'] : [] };
}

/** Inverse telecine (3:2 pulldown removal) runs: 5 frames of the file become 4 film pictures. */
function ivtcActive(s, analysis) {
  return s.ivtc === 'on' || (s.ivtc === 'auto' && !!(analysis && analysis.telecine) && s.deinterlace !== 'on');
}

// Restored pictures are counted in "slots": one per source frame, or 4 per 5 source frames with inverse telecine.
// Everything after the restore pass (context, colour pins, segment lengths, RIFE) must count slots, not source frames.
const slotRatio = (s, analysis) => (ivtcActive(s, analysis) ? 0.8 : 1);
const slotAt = (srcFrame, ratio) => Math.round(srcFrame * ratio);

/**
 * seekTrim for a slot. With inverse telecine the filters look at the file in cycles of 5 frames, so every segment has
 * to start on the same cycle, or a picture is doubled or lost where two segments join. `lead` goes in front of all
 * other filters and drops the frames before the cycle; the seek lands a second earlier, because it may lose frames.
 * Cuts are a quarter frame early, not half: trim rounds to the stream's timebase, which is one whole picture after
 * decimate (and in AVI files), and a half can round to the picture before.
 * step: finer than one slot when the chain also doubles the frame rate.
 */
const LEAD_SECONDS = 1;
function seekSlot(slot, info, s, analysis, preroll, step = 1) {
  const ratio = slotRatio(s, analysis);
  const start = slot / ratio / info.fps;
  if (ratio === 1) return { ...seekTrim(start, info.fps * step, preroll), lead: [] };
  const first = info.videoStart || 0;
  const cycle = Math.floor((start - preroll - first) * info.fps / 5) * 5; // source frame the pre-roll starts on
  const from = cycle > 0 ? first + (cycle - 0.25) / info.fps : 0;
  const ss = Math.max(0, from - LEAD_SECONDS);
  const trimAt = start - ss - 0.25 / (info.fps * ratio * step);
  return {
    ss,
    lead: from > ss ? [`trim=start=${(from - ss).toFixed(6)}`] : [],
    trim: trimAt > 0 ? [`trim=start=${trimAt.toFixed(6)}`, 'setpts=PTS-STARTPTS'] : [],
  };
}

// Stabilisation: FFmpeg deshake (single pass, deterministic). vid.stab was tested and rejected: in this
// FFmpeg build its transform pass gives different output on every run. A fixed zoom hides the moving edges and
// is identical in every segment, so framing never jumps at segment joins.
const STAB = { 1: { search: 16, zoom: 3 }, 2: { search: 48, zoom: 5 } }; // search must be a multiple of 16 (max 64)
const stabZoom = (z) => `crop=trunc(iw*100/${100 + z}/2)*2:trunc(ih*100/${100 + z}/2)*2`;

/** Output size (shared with the browser: public/geometry.js). */
function geometry(info, analysis, s) {
  return G.geometry(info, analysis, s, P.TARGETS[s.target]);
}

function motionFactor(info, s) {
  return s.motion === 'smooth' && info.fps <= 31 ? 2 : 1;
}

function outFps(info, s, analysis = null) {
  const ivtcOn = ivtcActive(s, analysis);
  const [rawA, rawB] = info.fpsStr.split('/').map(Number);
  const a = ivtcOn ? Math.round(rawA * 4) : rawA;
  const b = ivtcOn ? Math.round((rawB || 1) * 5) : (rawB || 1);
  if (motionFactor(info, s) === 1) return `${a}/${b}`;
  return `${a * 2}/${b}`;
}

function aiScale(s, geo) {
  const scales = P.AI_MODELS[s.aiModel].scales;
  return scales.find((x) => x >= geo.factor - 0.05) || scales[scales.length - 1];
}

/**
 * Cleanup + colour stage, run at the source resolution.
 * Every caller (render segments AND previews) decodes a pre-roll before the wanted frame and trims it off
 * afterwards, so the temporal filters here always see real neighbouring frames: a preview frame is the exact
 * frame the render produces. noInterp: skip 2x motion interpolation (RIFE path, and single-frame previews).
 * lead: filters from seekSlot that must see the file's own frames first.
 */
function restoreFilters(info, analysis, s, { noInterp = false, noDust = false, lead = [] } = {}) {
  const f = [...lead];
  const useIvtc = ivtcActive(s, analysis);
  const deint = !useIvtc && (s.deinterlace === 'on' || (s.deinterlace === 'auto' && analysis && analysis.interlaced));
  if (useIvtc) f.push('fieldmatch=order=auto:combmatch=full', 'bwdif=mode=send_frame:deint=interlaced', 'decimate');
  else if (deint) f.push('bwdif=mode=send_frame:parity=auto:deint=all');

  const crop = cropFor(info, analysis, s);
  if (crop) f.push(`crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}`);

  // Colour bleed: VHS/analog colour often sits a few pixels beside the picture. Move it back.
  if (s.chromaShift) f.push(`chromashift=cbh=${s.chromaShift}:crh=${s.chromaShift}:edge=smear`);

  if (s.stabilize && STAB[s.stabilize]) {
    const st = STAB[s.stabilize];
    f.push(`deshake=rx=${st.search}:ry=${st.search}:edge=mirror`, stabZoom(st.zoom));
  }

  if (s.deblock === 1) f.push('deblock=filter=weak:block=8');
  if (s.deblock === 2) f.push('deblock=filter=strong:block=8');

  // hqdn3d = luma spatial : chroma spatial : luma temporal : chroma temporal.
  // Chroma is cleaned harder: analog colour noise is the worst offender.
  const dn = { 1: 'hqdn3d=1.5:2:3:4', 2: 'hqdn3d=3:4.5:5:7', 3: 'hqdn3d=5:8:7:11' }[s.denoise];
  if (dn) f.push(dn);

  // Banding: low-bitrate files turn smooth skies, walls and shadows into stripy steps. Only nearly flat areas
  // are smoothed. Measured on a stepped sky next to fine texture and sharp bars: gradfun 2/32 is 32% closer to a
  // smooth ramp and changes texture by 0.1 level (3/32: 37%, 0.3 level); edges unchanged. FFmpeg's deband did
  // only 17%. gradfun is 8-bit only, so 10-bit sources use deband, which keeps their extra precision.
  const db = info.tenBit
    ? { 1: 'deband=1thr=0.02:2thr=0.02:3thr=0.02:range=32:blur=1', 2: 'deband=1thr=0.03:2thr=0.03:3thr=0.03:range=48:blur=1' }[s.deband]
    : { 1: 'gradfun=strength=2:radius=32', 2: 'gradfun=strength=3:radius=32' }[s.deband];
  if (db) f.push(db);

  // Removes single-frame specks, dust and scratches (3-frame temporal median).
  // FFmpeg's tmedian drops the first and last frame and stamps every output with the PREVIOUS frame's
  // timestamp: the whole video ran one frame early (audio drift, wrong frame at scene cuts). Cloning one
  // frame at each end gives it neighbours there, and the one-frame offset cancels out exactly.
  // With the GPU worker (noDust) the worker repairs dust instead, motion-compensated: it leaves moving edges,
  // grain and flashes alone, which a plain median cannot.
  if (s.dust && !noDust) f.push('tpad=start=1:start_mode=clone:stop=1:stop_mode=clone', 'tmedian=radius=1');

  // Old film "breathes": exposure varies frame to frame. Even it out with a 7-frame power mean.
  if (s.brightnessFlicker) f.push('deflicker=size=7:mode=pm');

  if (s.colorFix > 0) {
    // Temporal auto-levels per channel: stretches faded contrast and neutralises colour casts
    // (red/magenta-shifted film, yellowed tape) with smoothing to avoid flicker.
    const [ind, str] = s.colorFix === 1 ? [0.5, 0.55] : [1, 0.9];
    const smooth = Math.round(info.fps * 1.5);
    f.push(`normalize=smoothing=${smooth}:independence=${ind}:strength=${str}`);
  }

  if (s.contrast !== 1 || s.brightness !== 0 || s.saturation !== 1 || s.gamma !== 1) {
    f.push(`eq=contrast=${s.contrast}:brightness=${s.brightness}:saturation=${s.saturation}:gamma=${s.gamma}`);
  }

  // SD video uses BT.601; HDR10/HLG BT.2020 sources are tone-mapped cleanly to BT.709 for SDR/AI restoration.
  const hdrToSdr = hdrSourceToSdrFilter(info);
  if (hdrToSdr) {
    f.push(hdrToSdr);
  } else if (srcMatrix(info) === 'bt601') {
    f.push(`colorspace=all=bt709:iall=${isPal(info) ? 'bt601-6-625' : 'bt601-6-525'}:fast=1`);
  } else if (srcMatrix(info) === 'bt2020') {
    f.push('colorspace=all=bt709:iall=bt2020:fast=1');
  }

  if (!noInterp && motionFactor(info, s) === 2) { // RIFE path interpolates later, from frames
    f.push(`minterpolate=fps=${outFps(info, s, analysis)}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1`);
  }
  return f;
}

/** Detail stage, run at the output resolution. */
const SHIMMER = {
  // Adaptive temporal averaging: a pixel is averaged over neighbouring frames only while it barely
  // changes, so AI "boiling" textures settle down but real motion is left alone.
  1: 'atadenoise=0a=0.02:0b=0.04:1a=0.02:1b=0.04:2a=0.02:2b=0.04:s=5',
  2: 'atadenoise=0a=0.03:0b=0.06:1a=0.03:1b=0.06:2a=0.03:2b=0.06:s=9',
};

function finishFilters(s) {
  const f = [];
  if (SHIMMER[s.shimmer]) f.push(SHIMMER[s.shimmer]); // before sharpening and grain, which must stay per-frame
  if (s.sharpen > 0) f.push(`cas=strength=${s.sharpen.toFixed(2)}`); // contrast-adaptive: crisp edges, few halos
  if (s.grain === 1) f.push('noise=c0s=3:c0f=t+u'); // fine temporal grain avoids the "plastic" AI look
  if (s.grain === 2) f.push('noise=c0s=6:c0f=t+u');
  return f;
}

function codecOf(s) {
  return P.CODECS[s.codec];
}

/** HDR10 needs a 10-bit codec; the GPU worker path does not support it yet. */
function hdrActive(s) {
  return !!s.hdr && codecOf(s).tenBit && s.engine !== 'remote';
}

// ITU-R BT.2408 "SDR in HDR": SDR reference white -> 203 nits in PQ / BT.2020. Plays correctly on HDR TVs
// without inventing highlights that were never filmed. Runs last, after sharpening and grain.
const HDR_CHAIN = 'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,'
  + 'zscale=tin=bt709:pin=bt709:min=bt709:rin=limited:t=smpte2084:p=bt2020:m=2020_ncl:r=limited:npl=203:dither=ordered';
const hdrTail = (s) => (hdrActive(s) ? [HDR_CHAIN] : []);

function midFormat(s) {
  return codecOf(s).tenBit ? 'yuv420p10le' : 'yuv420p';
}

/** Classic engine: one FFmpeg pass. */
function classicChain(info, analysis, s, geo, extra = [], opts = {}) {
  return [
    ...restoreFilters(info, analysis, s, opts),
    ...extra,
    `scale=${geo.W}:${geo.H}:flags=lanczos+accurate_rnd+full_chroma_int`,
    `format=${midFormat(s)}`,
    'setsar=1',
    ...finishFilters(s),
    ...hdrTail(s),
    `format=${codecOf(s).pix}`,
  ].join(',');
}

/** AI engine, step 1: restored frames as RGB images for the neural upscaler. */
function aiPreChain(info, analysis, s, extra = [], opts = {}) {
  return [...restoreFilters(info, analysis, s, opts), ...extra, 'scale=in_color_matrix=bt709:flags=accurate_rnd+full_chroma_int', 'format=rgb24'].join(',');
}

/** Remote GPU engine: restored frames at source size, stored losslessly (FFV1) for upload. */
function remotePreChain(info, analysis, s, extra = [], opts = {}) {
  return [...restoreFilters(info, analysis, s, opts), ...extra, 'format=yuv444p'].join(',');
}

/**
 * Sound restoration for old soundtracks, deliberately mild: timing (sync) and level are unchanged and a clean
 * track is barely touched. Measured on a real soundtrack with added hiss (-40 dB) and crackle:
 *   light (afftdn nr 12)            hiss -4.2 dB; change to a clean track 38 dB below the sound
 *   film  (adeclick + afftdn nr 18) hiss -4.4 dB, isolated clicks; clean track change 38 dB below the sound
 * A low-cut against rumble was dropped: it removed real bass. Heavy crackle needs an AI audio model (roadmap).
 * afftdn outputs its sound AUDIO_DELAY seconds late without moving the timestamps (measured: 1102 samples at
 * 44.1 kHz, 1200 at 48 kHz). The sound is therefore read AUDIO_DELAY early (-itsoffset) and the filter's
 * warm-up is cut at the track's own start time, so every track keeps its exact original timing (also tracks
 * that start after the picture); apad restores the length.
 */
const AUDIO_DELAY = 0.025;
const AUDIO_CLEAN = {
  light: 'afftdn=nr=12:nf=-40',
  film: 'adeclick=w=10:o=75:t=1.5:b=4,afftdn=nr=18:nf=-40',
};
function humNotch(hz) {
  if (hz !== '50' && hz !== '60') return '';
  const f = Number(hz);
  // Attenuate fundamental + 2nd & 3rd harmonics without thinning voice/music.
  return `equalizer=f=${f}:t=q:w=10:g=-18,equalizer=f=${f * 2}:t=q:w=10:g=-14,equalizer=f=${f * 3}:t=q:w=12:g=-10`;
}
/**
 * Sound fixes for modern but damaged soundtracks (web downloads, re-encodes). All measured with a click at
 * exactly 1.000 s: adeclip and loudnorm keep the timing to the sample; the speed and offset fixes move it by
 * exactly the amount asked.
 *   drift: frame-rate conversions change the sound's speed (and pitch) slightly, so it slowly runs out of sync.
 *          The exact factor (24/23.976 or 25/23.976) is put back with a sample-rate change, pitch included.
 *   loud:  EBU R128 loudness. Normal = -23 LUFS (broadcast and film), Even = -20 LUFS with a smaller
 *          loud/quiet range, so whispers are heard without the action scenes blasting.
 */
const DRIFT = { fast01: 1.001, slow01: 1 / 1.001, fast4: 25 / 23.976, slow4: 23.976 / 25 };
const LOUD = { normal: 'loudnorm=I=-23:TP=-2:LRA=11', even: 'loudnorm=I=-20:TP=-2:LRA=7' };
const driftFactor = (s) => DRIFT[s.audioDrift] || 1;
/** True when the sound is changed at all (it is then re-encoded; otherwise copied untouched). */
function audioActive(s) {
  return !!(AUDIO_CLEAN[s.audioClean] || humNotch(s.humRemove) || s.audioDeclip || DRIFT[s.audioDrift] || LOUD[s.audioLoud] || s.audioOffset);
}
/**
 * Filter chain for one audio track, or null. start: the track's start time relative to where the sound is read.
 * rate: the track's sample rate. withOffset: false when the offset is already applied by where the sound is read
 * (test clips), true for the whole film. lead: silence to put first (a test clip whose sound starts before 0).
 */
function audioFilters(s, start = 0, { rate = 48000, withOffset = true, lead = 0 } = {}) {
  if (!audioActive(s)) return null;
  const parts = [];
  if (s.audioDeclip) parts.push('adeclip'); // first: the other repairs work better on undistorted sound
  const clean = [AUDIO_CLEAN[s.audioClean], humNotch(s.humRemove)].filter(Boolean);
  if (clean.length) parts.push(clean.join(','));
  if (AUDIO_CLEAN[s.audioClean]) parts.push(`atrim=start=${Math.max(0, start).toFixed(6)}`, `apad=pad_dur=${AUDIO_DELAY}`);
  const k = driftFactor(s);
  if (k !== 1) parts.push(`asetrate=${(rate * k).toFixed(4)}`, `aresample=${rate}`);
  const shift = (withOffset ? s.audioOffset || 0 : 0) + lead;
  if (shift > 0) parts.push(`adelay=delays=${Math.round(shift * 1000)}:all=1`);
  if (shift < 0) parts.push(`asetpts=PTS-${(-shift).toFixed(4)}/TB`, 'atrim=start=0');
  if (LOUD[s.audioLoud]) parts.push(LOUD[s.audioLoud], `aresample=${rate}`); // loudnorm works at 192 kHz
  return parts.length ? parts.join(',') : 'anull'; // a test clip may need nothing beyond where its sound is read
}

/** Black-and-white colourisation (GPU worker): forced on, or automatic when the upload was detected as B&W. */
function colorizeActive(s, analysis) {
  return s.colorize === 'on' || (s.colorize === 'auto' && !!(analysis && analysis.monochrome));
}
const COLOR_MODELS = { natural: 'ddcolor_modelscope', vivid: 'ddcolor_artistic' };
// Frames sent on each side of a colour segment and then dropped by the worker. The worker's motion tracking
// carries colour with a memory of about 1/0.03 = 33 frames, so 48 frames (2 s) of real neighbours make a
// segment's first and last frames as steady as its middle and the segments join without a colour step.
// (The worker accepts up to 64; ~2 s per side on 20 s segments.)
const COLOR_CONTEXT = 48;

/**
 * What the GPU worker needs to know. AMD hardware HEVC maps to NVIDIA hardware HEVC on the worker.
 * colour = { head, tail } context frames when colourising, or null.
 */
function remoteParams(s, geo, fps, frames, colour = null, dust = null) {
  const codec = s.codec === 'hevc_amf' ? 'hevc_nvenc' : s.codec;
  if (colour && colour.keys) {
    // pass through pin metadata (including optional neg points & key_offset)
  }
  return {
    engine: s.remoteEngine, model: s.remoteModel, width: geo.W, height: geo.H, fps, frames,
    codec, quality: P.CODECS[codec].q[s.quality], sharpen: s.sharpen, grain: s.grain, shimmer: s.shimmer,
    strength: s.aiStrength == null ? 1 : s.aiStrength,
    face: s.remoteEngine === 'spandrel' ? s.faceRestore || 0 : 0,
    ...(s.faceRestore > 0 && s.faceModel && s.faceModel !== 'gfpgan' ? { face_model: s.faceModel } : {}),
    ...(colour ? {
      colorize: true, color_model: COLOR_MODELS[s.colorStyle] || COLOR_MODELS.natural, color_amount: s.colorAmount ?? 1,
      skip_head: colour.head || 0, skip_tail: colour.tail || 0,
      ...(colour.keys ? { keys: colour.keys, pins: colour.pins } : {}),
    } : {}),
    // Dust repair on the worker; dust = context frames { head, tail } (shared with colour when both run).
    ...(dust ? { dust: true, ...(colour ? {} : { skip_head: dust.head || 0, skip_tail: dust.tail || 0 }) } : {}),
  };
}

/** AI engine, step 2: fit AI output to the exact target size, sharpen, grain, encode format. */
function aiPostChain(s, geo, { preview = false } = {}) {
  const f = [
    `scale=${geo.W}:${geo.H}:flags=lanczos+accurate_rnd:out_color_matrix=bt709:out_range=tv`,
    `format=${preview ? 'yuv444p' : midFormat(s)}`,
    'setsar=1',
    ...finishFilters(s),
  ];
  // Previews stay SDR: browsers show JPEGs in SDR. The render adds the HDR conversion last.
  f.push(...(preview ? ['scale=in_color_matrix=bt709:in_range=tv,format=rgb24'] : [...hdrTail(s), `format=${codecOf(s).pix}`]));
  return f.join(',');
}

/**
 * AI engine, step 2 as a filter graph. Input 0 = AI frames, input 1 = the restored frames at source size.
 * With AI strength below 100%, a plain Lanczos enlargement of input 1 is mixed in: it keeps the
 * original's real texture and tames "waxy" skin and invented detail. Output pad: [out].
 */
function aiPostGraph(s, geo, opts = {}) {
  const w = s.aiStrength == null ? 1 : s.aiStrength;
  const tail = aiPostChain(s, geo, opts);
  if (w >= 0.999) return { graph: `[0:v]${tail}[out]`, needsBase: false };
  const fit = `scale=${geo.W}:${geo.H}:flags=lanczos+accurate_rnd+full_chroma_int,format=gbrp`;
  return {
    graph: `[0:v]${fit}[ai];[1:v]${fit}[base];[ai][base]blend=all_mode=normal:all_opacity=${w.toFixed(3)},${tail}[out]`,
    needsBase: true,
  };
}

/** Preview of the classic engine (single still, ends as RGB for an accurate JPEG). extra = the pre-roll trim. */
function classicPreviewChain(info, analysis, s, geo, extra = [], opts = {}) {
  return [
    ...restoreFilters(info, analysis, s, { ...opts, noInterp: true }),
    ...extra,
    `scale=${geo.W}:${geo.H}:flags=lanczos+accurate_rnd+full_chroma_int`,
    'format=yuv444p',
    'setsar=1',
    ...finishFilters(s),
    'scale=in_color_matrix=bt709:in_range=tv,format=rgb24',
  ].join(',');
}

/** Same framing as the render: crop, plus the stabilisation zoom, so the compare slider lines up. */
function beforeFraming(info, analysis, s) {
  const crop = cropFor(info, analysis, s);
  return [
    ...(crop ? [`crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}`] : []),
    ...(s.stabilize && STAB[s.stabilize] ? [stabZoom(STAB[s.stabilize].zoom)] : []),
  ];
}

/** "Before" image: the same frame, plainly resized like a TV would, same framing for the slider. extra = the pre-roll trim. */
function beforeChain(info, analysis, s, geo, extra = []) {
  return [
    ...extra,
    ...beforeFraming(info, analysis, s),
    `scale=${geo.W}:${geo.H}:flags=bicubic:in_color_matrix=${srcMatrix(info)}`,
    'setsar=1',
    'format=rgb24',
  ].join(',');
}

/** "Before" video for the compare player (H.264, BT.709, exact size of the restored playback copy). */
function beforeProxyChain(info, analysis, s, size) {
  return [
    ...beforeFraming(info, analysis, s),
    ...(srcMatrix(info) === 'bt601' ? [`colorspace=all=bt709:iall=${isPal(info) ? 'bt601-6-625' : 'bt601-6-525'}:fast=1`] : []),
    `scale=${size.W}:${size.H}:flags=bicubic`, 'setsar=1', 'format=yuv420p',
  ].join(',');
}

/** Restored video -> browser playback copy. HDR10 renders are mapped back to SDR (exact inverse of BT.2408). */
function proxyChain(s, size) {
  const toSdr = hdrActive(s)
    ? ['zscale=tin=smpte2084:pin=bt2020:min=2020_ncl:rin=limited:t=bt709:p=bt709:m=bt709:r=limited:npl=203:dither=ordered']
    : [];
  return [...toSdr, `scale=${size.W}:${size.H}:flags=bicubic`, 'setsar=1', 'format=yuv420p'].join(',');
}

function encoderArgs(s) {
  const c = codecOf(s);
  const hdr = hdrActive(s);
  const tags = hdr ? ['bt2020', 'smpte2084', 'bt2020nc'] : ['bt709', 'bt709', 'bt709'];
  return [...c.args(c.q[s.quality], c.tenBit, hdr), '-color_primaries', tags[0], '-color_trc', tags[1], '-colorspace', tags[2], '-color_range', 'tv'];
}

/** Animated left->right before/after wipe filter graph (single-pass blend with 4px white divider, no drawbox issues). */
function wipeFilterGraph(W, H, seconds = 5) {
  const s = Math.max(2, Number(seconds) || 5);
  const t1 = (s * 0.45).toFixed(2);
  const t2 = (s * 0.85).toFixed(2);
  const tSpan = (s * 0.40).toFixed(2);
  const pos = `if(lt(T,${t1}),0.12+0.76*(T/${t1}),if(lt(T,${t2}),0.88-0.38*((T-${t1})/${tSpan}),0.50))`;
  return `[0:v]scale=${W}:${H}:flags=bicubic,setsar=1,format=rgb24[b];` +
    `[1:v]scale=${W}:${H}:flags=bicubic,setsar=1,format=rgb24[a];` +
    `[b][a]blend=all_expr='if(lt(abs(X-W*(${pos})),2),255,if(gte(X,W*(${pos})),B,A))',format=yuv420p[out]`;
}

module.exports = {
  geometry, motionFactor, outFps, aiScale, seekTrim, seekSlot, slotAt, slotRatio, restoreFilters, classicChain, aiPreChain, aiPostChain, aiPostGraph, remotePreChain, remoteParams,
  classicPreviewChain, beforeChain, beforeProxyChain, proxyChain, encoderArgs, hdrActive, isHdrSource, colorizeActive, COLOR_CONTEXT, audioFilters, audioActive, driftFactor, AUDIO_DELAY,
  wipeFilterGraph,
};
