// Restoration profiles, targets and encoder settings. Shared with the browser via /api/presets.

const TARGETS = {
  1080: { height: 1080, maxW: 1920, label: 'Full HD', short: '1080p' },
  1440: { height: 1440, maxW: 2560, label: 'QHD', short: '1440p' },
  2160: { height: 2160, maxW: 3840, label: '4K UHD', short: '2160p' },
};

const AI_MODELS = {
  'realesrgan-x4plus': { label: 'Real-ESRGAN x4plus', desc: 'Live action & film. Strongest texture and edge rebuild (slow without an NVIDIA GPU).', scales: [4] },
  'realesr-general-x4v3': { label: 'Fast General v3', desc: 'Photos & film. About 30× quicker on laptop graphics, slightly softer fine detail.', scales: [4] },
  'realesr-animevideov3': { label: 'AnimeVideo v3', desc: 'Cartoons & anime. Clean lines, temporally stable, fastest.', scales: [2, 3, 4] },
  'realesrgan-x4plus-anime': { label: 'x4plus Anime', desc: 'Anime with very sharp line art.', scales: [4] },
};

// HDR10 metadata. Content light levels reflect restored SDR material placed at 203-nit white (ITU-R BT.2408).
const HDR_X265 = ':hdr10=1:repeat-headers=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc'
  + ':master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):max-cll=250,200';
const SDR_SVT = 'color-primaries=1:transfer-characteristics=1:matrix-coefficients=1:color-range=0';
const HDR_SVT = 'color-primaries=9:transfer-characteristics=16:matrix-coefficients=9:color-range=0:enable-hdr=1'
  + ':mastering-display=G(0.17,0.797)B(0.131,0.046)R(0.708,0.292)WP(0.3127,0.329)L(1000,0.0001):content-light=250,200';

const CODECS = {
  hevc: {
    label: 'HEVC / H.265 10-bit', desc: 'Best quality per GB. Plays on modern TVs.', encoder: 'libx265', pix: 'yuv420p10le', tenBit: true,
    q: { archive: 14, high: 17, balanced: 21 },
    args: (q, tenBit, hdr) => ['-c:v', 'libx265', '-preset', 'medium', '-crf', q, '-x265-params', 'aq-mode=3:no-sao=1:log-level=error' + (hdr ? HDR_X265 : '')],
  },
  av1: {
    label: 'AV1 10-bit', desc: 'Smallest files. Newer devices only.', encoder: 'libsvtav1', pix: 'yuv420p10le', tenBit: true,
    q: { archive: 16, high: 22, balanced: 28 },
    // SVT-AV1 ignores FFmpeg's colour tags: without these params the file has no primaries/transfer labels.
    args: (q, tenBit, hdr) => ['-c:v', 'libsvtav1', '-preset', '6', '-crf', q, '-svtav1-params', 'tune=0:' + (hdr ? HDR_SVT : SDR_SVT)],
  },
  h264: {
    label: 'H.264 8-bit', desc: 'Plays everywhere. Larger files.', encoder: 'libx264', pix: 'yuv420p', tenBit: false,
    q: { archive: 13, high: 16, balanced: 19 },
    args: (q) => ['-c:v', 'libx264', '-preset', 'slow', '-crf', q, '-profile:v', 'high'],
  },
  prores: {
    label: 'ProRes 422 HQ (editing master)', desc: '10-bit studio mezzanine for DaVinci / Premiere. Very large files (MKV/MOV).', encoder: 'prores_ks', pix: 'yuv422p10le', tenBit: true,
    q: { archive: 3, high: 3, balanced: 2 },
    args: (q) => ['-c:v', 'prores_ks', '-profile:v', q, '-vendor', 'apl0'],
  },
  hevc_amf: {
    label: 'HEVC 10-bit (AMD GPU)', desc: 'Hardware encoder: much faster, slightly larger files.', encoder: 'hevc_amf', pix: 'p010le', tenBit: true,
    q: { archive: 16, high: 19, balanced: 23 },
    args: (q, tenBit) => ['-c:v', 'hevc_amf', '-quality', 'quality', '-rc', 'cqp', '-qp_i', q, '-qp_p', q, '-profile:v', tenBit ? 'main10' : 'main'],
    hardware: true,
  },
  hevc_nvenc: {
    label: 'HEVC 10-bit (NVIDIA GPU)', desc: 'Hardware encoder: much faster, slightly larger files.', encoder: 'hevc_nvenc', pix: 'p010le', tenBit: true,
    q: { archive: 16, high: 19, balanced: 23 },
    args: (q, tenBit) => ['-c:v', 'hevc_nvenc', '-preset', 'p6', '-rc', 'constqp', '-qp', q, '-profile:v', tenBit ? 'main10' : 'main'],
    hardware: true,
  },
  av1_nvenc: {
    label: 'AV1 10-bit (NVIDIA RTX 40+)', desc: 'Hardware AV1 encoder: fast and compact.', encoder: 'av1_nvenc', pix: 'p010le', tenBit: true,
    q: { archive: 20, high: 24, balanced: 29 },
    args: (q) => ['-c:v', 'av1_nvenc', '-preset', 'p6', '-rc', 'constqp', '-qp', q],
    hardware: true,
  },
  hevc_qsv: {
    label: 'HEVC 10-bit (Intel QuickSync)', desc: 'Hardware encoder for Intel Arc / iGPU.', encoder: 'hevc_qsv', pix: 'p010le', tenBit: true,
    q: { archive: 17, high: 20, balanced: 24 },
    args: (q, tenBit) => ['-c:v', 'hevc_qsv', '-preset', 'slow', '-global_quality', q, '-profile:v', tenBit ? 'main10' : 'main'],
    hardware: true,
  },
  hevc_videotoolbox: {
    label: 'HEVC 10-bit (Apple Silicon)', desc: 'Hardware encoder on macOS.', encoder: 'hevc_videotoolbox', pix: 'p010le', tenBit: true,
    q: { archive: 70, high: 62, balanced: 52 },
    args: (q, tenBit) => ['-c:v', 'hevc_videotoolbox', '-q:v', q, '-profile:v', tenBit ? 'main10' : 'main', '-tag:v', 'hvc1'],
    hardware: true,
  },
};

const DEFAULTS = {
  profile: 'dvd',
  target: '2160',
  engine: 'ai', // ai (local Vulkan) | classic | remote (NVIDIA GPU worker)
  aiModel: 'realesrgan-x4plus',
  remoteEngine: 'spandrel', // spandrel (Real-ESRGAN/HAT/DAT/...) | seedvr2
  remoteModel: 'realesr-general-x4v3',
  faceRestore: 0, // GPU worker only: 0 off, 0.5 natural, 0.8 strong (GFPGAN v1.4)
  faceModel: 'gfpgan', // gfpgan (GFPGAN v1.4) | restoreformer (stronger repair of very blurry faces)
  aiStrength: 0.9, // 1 = pure AI; lower blends in a plain Lanczos upscale (keeps real texture, less 'waxy')
  deinterlace: 'auto', // auto | on | off
  ivtc: 'auto', // auto | on | off (inverse telecine / 3:2 pulldown removal for NTSC films)
  autoCrop: true,
  edgeTrim: false, // trim VHS head-switching noise (bottom) and ragged side edges
  stabilize: 0, // 0 off, 1 normal, 2 strong (FFmpeg deshake + fixed 3%/5% zoom)
  chromaShift: 0, // colour-bleed fix: move colour left (-) or right (+), in pixels
  deblock: 1, // 0 off, 1 normal, 2 strong
  denoise: 1, // 0..3
  deband: 0, // 0 off, 1 normal, 2 strong: smooths the stripy steps of low-bitrate skies and shadows
  dust: false,
  brightnessFlicker: false, // old-film brightness pulsing (deflicker)
  shimmer: 1, // AI texture shimmer reduction: 0 off, 1 normal, 2 strong
  colorFix: 0, // 0 off, 1 gentle, 2 full fade + colour-cast repair
  saturation: 1.05,
  contrast: 1,
  brightness: 0,
  gamma: 1,
  sharpen: 0.35, // 0..1 (contrast-adaptive sharpening)
  grain: 1, // 0 none, 1 fine, 2 filmic
  motion: 'original', // original | smooth
  hdr: false, // HDR10 delivery (BT.2408: SDR white at 203 nits). 10-bit codecs, local engines only
  colorize: 'auto', // auto | on | off
  colorStyle: 'natural', // natural (DDColor ModelScope) | vivid (DDColor Artistic)
  colorAmount: 1, // 0.5..1.3: scales the added colour; brightness and detail are never changed
  colorPins: [],
  audioClean: 'off', // off | light | film
  humRemove: 'off', // off | 50 | 60 (mains hum notch filter + harmonics)
  audioOffset: 0, // seconds, -10..10: + plays the sound later (it came too early), - plays it earlier
  audioDrift: 'off', // off | fast01 | slow01 | fast4 | slow4: sound that slowly runs out of sync (frame-rate conversions)
  audioLoud: 'off', // off | normal (EBU R128, -23 LUFS) | even (-20 LUFS, smaller loud/quiet range)
  audioDeclip: false, // repair distortion from sound recorded too loud
  audioTracks: [], // audio track numbers to keep; empty = all
  codec: 'hevc',
  quality: 'high',
  container: 'mkv',
};

const PROFILES = {
  faithful: {
    label: 'Faithful', icon: 'film',
    desc: 'Masters and clean HD. Keeps the original grade, colour and texture exactly: only resolution changes, with a gentle AI mix so nothing is invented.',
    settings: { deinterlace: 'auto', ivtc: 'auto', autoCrop: true, deblock: 0, denoise: 0, dust: false, colorFix: 0, saturation: 1, contrast: 1, brightness: 0, gamma: 1, sharpen: 0, grain: 0, brightnessFlicker: false, shimmer: 1, aiStrength: 0.6, aiModel: 'realesrgan-x4plus' },
  },
  bw: {
    label: 'Black & White Film', icon: 'bw',
    desc: 'Black-and-white classics. Cleans the print (dust, flicker, grain), adds colour automatically and upscales. Colour runs on the NVIDIA GPU worker; picture detail is never changed.',
    settings: { deinterlace: 'auto', ivtc: 'auto', autoCrop: true, deblock: 0, denoise: 2, dust: true, colorFix: 1, saturation: 1, contrast: 1.02, brightness: 0, gamma: 1, sharpen: 0.3, grain: 1, brightnessFlicker: true, shimmer: 1, aiStrength: 0.8, aiModel: 'realesrgan-x4plus', colorize: 'auto', colorStyle: 'natural', colorAmount: 1 },
  },
  film: {
    label: 'Old Film', icon: 'reel',
    desc: 'Classic movies & scanned reels. Repairs faded or colour-shifted prints, removes dust and speckle, keeps natural film grain.',
    settings: { deinterlace: 'auto', ivtc: 'auto', autoCrop: true, deblock: 0, denoise: 2, dust: true, colorFix: 2, saturation: 1.08, contrast: 1.04, brightness: 0, gamma: 1, sharpen: 0.4, grain: 1, brightnessFlicker: true, shimmer: 1, aiStrength: 0.8, aiModel: 'realesrgan-x4plus' },
  },
  analog: {
    label: 'VHS / Tape', icon: 'tape',
    desc: 'VHS, Betamax, Hi8 and TV recordings. Deinterlaces, removes tape noise and chroma noise, revives washed-out colour.',
    settings: { edgeTrim: true, deinterlace: 'on', ivtc: 'off', autoCrop: true, deblock: 0, denoise: 3, dust: false, colorFix: 1, saturation: 1.15, contrast: 1.05, brightness: 0, gamma: 1, sharpen: 0.5, grain: 1, brightnessFlicker: false, shimmer: 1, aiStrength: 0.85, aiModel: 'realesrgan-x4plus' },
  },
  dvd: {
    label: 'DVD / SD', icon: 'disc',
    desc: 'DVDs and SD broadcasts. Light MPEG-2 cleanup and careful detail reconstruction.',
    settings: { deinterlace: 'auto', ivtc: 'auto', autoCrop: true, deblock: 1, denoise: 1, dust: false, colorFix: 0, saturation: 1.05, contrast: 1, brightness: 0, gamma: 1, sharpen: 0.35, grain: 1, brightnessFlicker: false, shimmer: 1, aiStrength: 0.9, aiModel: 'realesrgan-x4plus' },
  },
  compressed: {
    label: 'Compressed HD', icon: 'down',
    desc: 'Blurry, heavily compressed HD and web downloads. Removes blocking and banding, then rebuilds detail with full-strength AI. Keeps the original colours.',
    settings: { deinterlace: 'auto', ivtc: 'auto', autoCrop: true, deblock: 1, denoise: 1, deband: 1, dust: false, colorFix: 0, saturation: 1, contrast: 1, brightness: 0, gamma: 1, sharpen: 0.45, grain: 0, brightnessFlicker: false, shimmer: 1, aiStrength: 1, aiModel: 'realesrgan-x4plus' },
  },
  web: {
    label: 'Early Digital', icon: 'web',
    desc: 'Low-bitrate 240p–480p web videos, old phones and camcorders. Removes blocking and mosquito noise.',
    settings: { deinterlace: 'auto', ivtc: 'off', autoCrop: true, deblock: 2, denoise: 2, dust: false, colorFix: 1, saturation: 1.05, contrast: 1.02, brightness: 0, gamma: 1, sharpen: 0.45, grain: 0, brightnessFlicker: false, shimmer: 1, aiStrength: 0.9, aiModel: 'realesrgan-x4plus' },
  },
  animation: {
    label: 'Animation', icon: 'pen',
    desc: 'Cartoons and anime. Clean line art and flat colour, no added grain.',
    settings: { deinterlace: 'auto', ivtc: 'auto', autoCrop: true, deblock: 1, denoise: 1, dust: false, colorFix: 0, saturation: 1.08, contrast: 1, brightness: 0, gamma: 1, sharpen: 0.2, grain: 0, brightnessFlicker: false, shimmer: 0, aiStrength: 1, aiModel: 'realesr-animevideov3' },
  },
};

const ENUMS = {
  profile: [...Object.keys(PROFILES), 'custom'],
  target: Object.keys(TARGETS),
  engine: ['ai', 'classic', 'remote'],
  remoteEngine: ['spandrel', 'seedvr2'],
  faceModel: ['gfpgan', 'restoreformer'],
  aiModel: Object.keys(AI_MODELS),
  deinterlace: ['auto', 'on', 'off'],
  ivtc: ['auto', 'on', 'off'],
  motion: ['original', 'smooth'],
  codec: Object.keys(CODECS),
  quality: ['archive', 'high', 'balanced'],
  container: ['mkv', 'mp4', 'mov'],
  colorize: ['auto', 'on', 'off'],
  colorStyle: ['natural', 'vivid'],
  audioClean: ['off', 'light', 'film'],
  humRemove: ['off', '50', '60'],
  audioDrift: ['off', 'fast01', 'slow01', 'fast4', 'slow4'],
  audioLoud: ['off', 'normal', 'even'],
};
const NUMS = {
  stabilize: [0, 2, true], chromaShift: [-10, 10, true], deblock: [0, 2, true], denoise: [0, 3, true], deband: [0, 2, true], colorFix: [0, 2, true], grain: [0, 2, true], shimmer: [0, 2, true],
  faceRestore: [0, 1], aiStrength: [0.5, 1], colorAmount: [0.5, 1.3], saturation: [0.5, 1.6], contrast: [0.7, 1.4], brightness: [-0.15, 0.15], gamma: [0.7, 1.4], sharpen: [0, 1], audioOffset: [-10, 10],
};

/** Validate and fill user settings. Unknown values fall back to defaults. */
function normalizeSettings(input = {}) {
  const s = { ...DEFAULTS };
  for (const [k, allowed] of Object.entries(ENUMS)) {
    if (input[k] != null && allowed.includes(String(input[k]))) s[k] = String(input[k]);
  }
  for (const [k, [lo, hi, int]] of Object.entries(NUMS)) {
    const v = Number(input[k]);
    if (input[k] != null && Number.isFinite(v)) s[k] = Math.min(hi, Math.max(lo, int ? Math.round(v) : v));
  }
  s.audioOffset = Math.round(s.audioOffset * 100) / 100;
  if (Array.isArray(input.audioTracks)) s.audioTracks = [...new Set(input.audioTracks.map(Number).filter((i) => Number.isInteger(i) && i >= 0 && i < 64))].sort((a, b) => a - b);
  for (const k of ['autoCrop', 'dust', 'brightnessFlicker', 'edgeTrim', 'hdr', 'audioDeclip']) if (input[k] != null) s[k] = !!input[k];
  if (/^[A-Za-z0-9_.-]{1,120}$/.test(String(input.remoteModel || ''))) s.remoteModel = String(input.remoteModel);
  if (s.codec === 'prores' && s.container === 'mp4') s.container = 'mov';
  s.colorPins = normalizePins(input.colorPins);
  return s;
}

const MAX_PINS = 200;
const PIN_SHOT_MAX = 600; // seconds: a pin never reaches further than this
/** Colour pins: drop anything malformed rather than failing the whole request. */
function normalizePins(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const p of list.slice(0, MAX_PINS)) {
    if (!p || typeof p !== 'object') continue;
    const [t, x, y, from, to] = [p.t, p.x, p.y, p.from, p.to].map(Number);
    if (![t, x, y, from, to].every(Number.isFinite)) continue;
    if (!/^#[0-9a-fA-F]{6}$/.test(String(p.color))) continue;
    if (x < 0 || x > 1 || y < 0 || y > 1 || t < 0 || from < 0 || from > t || to <= t || to - from > PIN_SHOT_MAX) continue;
    const pin = { t, x, y, color: String(p.color).toLowerCase(), from, to };
    const name = String(p.name || '').replace(/[\u0000-\u001f<>"&]/g, '').trim().slice(0, 40);
    if (name) pin.name = name;
    const [x2, y2] = [p.x2, p.y2].map(Number);
    if (p.x2 != null && Number.isFinite(x2) && Number.isFinite(y2) && x2 >= 0 && x2 <= 1 && y2 >= 0 && y2 <= 1 &&
      Math.abs(x2 - x) > 0.005 && Math.abs(y2 - y) > 0.005) Object.assign(pin, { x2, y2 });
    if (Array.isArray(p.neg)) {
      const neg = p.neg.slice(0, 20)
        .filter((pt) => Array.isArray(pt) && pt.length === 2 && Number.isFinite(Number(pt[0])) && Number.isFinite(Number(pt[1])))
        .map(([nx, ny]) => [Math.min(1, Math.max(0, Number(nx))), Math.min(1, Math.max(0, Number(ny)))]);
      if (neg.length) pin.neg = neg;
    }
    out.push(pin);
  }
  return out;
}

module.exports = { TARGETS, AI_MODELS, CODECS, DEFAULTS, PROFILES, normalizeSettings, normalizePins };
