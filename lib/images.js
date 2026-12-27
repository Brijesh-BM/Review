// Revive Images: restore and upscale still pictures (old prints, phone photos, portraits, art, anime, logos)
// to 2x / 4x / 4K / 8K / print sizes. Uses the same engines as the video studio: the NVIDIA GPU worker
// (Real-ESRGAN, face restoration, colourisation with colour pins), the local Vulkan AI, or Classic (Lanczos).
//
// Order of operations, all at the picture's own size first:
//   deblock (JPEG 8x8 grid) -> [fit to what the AI needs] -> denoise -> fade/cast repair -> tone
//   -> colourise (worker) -> AI upscale -> exact size, AI strength mix -> sharpen -> grain -> transparency -> encode
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const cfg = require('./config');
const auth = require('./auth');
const quota = require('./quota');
const P = require('./presets');
const pl = require('./pipeline');
const remote = require('./remote');
const probe = require('./probe');
const icc = require('./icc');
const engine = require('./engine');
const { run, newId, httpError, userMessage, withUserMessage, cleanMessage, writeJson, readJson, rmrf, shared, safeName, round2 } = require('./util');

// Pure-JS CRC32 fallback for Node versions < 20.15 / < 22.2 (where zlib.crc32 does not exist).
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();
function crc32(buf, prev = 0) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf, prev);
  let c = (prev ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

let dpiFlagCache = null;
async function supportsDpiFlag(codec) {
  if (dpiFlagCache === null) {
    try {
      const { out } = await run(cfg.FFMPEG, ['-hide_banner', '-h', 'encoder=png'], { capture: true });
      dpiFlagCache = /\s-dpi\s/.test(out);
    } catch {
      dpiFlagCache = false;
    }
  }
  return dpiFlagCache && (codec === 'png' || codec === 'tiff');
}

const MAX_BYTES = cfg.IMAGE_MAX_MB * 2 ** 20;
const MAX_SIDE = 16384; // source picture
const MAX_PIXELS = 150e6;
const OUT_MAX = 8192; // output side limit (the GPU worker's limit; 8K = 7680)
const AI_IN_MAX = 4096; // the AI never gets more than this on the long side (memory/time), nor more than the target needs
const VIEW_MAX = 2560; // compare images in the browser
const PRINT_DPI = 300; // resolution written into PNG, JPEG and TIFF results (photo-quality print)

/**
 * JPEG resolution (JFIF APP0 density) set to dpi. FFmpeg writes "no unit, 1:1", or leaves the JFIF header out
 * altogether when the source had no pixel shape (PNG, TIFF): then one is put in right after the start marker.
 */
async function setJpegDpi(file, dpi) {
  const b = await fsp.readFile(file);
  if (b.length < 4 || b.readUInt16BE(0) !== 0xffd8) return;
  if (b.readUInt16BE(2) === 0xffe0 && b.length >= 18 && b.toString('latin1', 6, 11) === 'JFIF\0') {
    b[13] = 1; // dots per inch
    b.writeUInt16BE(dpi, 14);
    b.writeUInt16BE(dpi, 16);
    await fsp.writeFile(file, b);
    return;
  }
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02, 0x01, dpi >> 8, dpi & 255, dpi >> 8, dpi & 255, 0x00, 0x00]);
  await fsp.writeFile(file, Buffer.concat([b.subarray(0, 2), app0, b.subarray(2)]));
}

// ---------- presets (sent to the browser) ----------
const SIZES = {
  x2: { label: '2×', factor: 2, desc: 'Twice the width and height.' },
  x4: { label: '4×', factor: 4, desc: 'Four times the width and height.' },
  '4k': { label: '4K', long: 3840, desc: 'Long side 3840 px (4K UHD screens).' },
  '8k': { label: '8K', long: 7680, desc: 'Long side 7680 px (8K screens, large prints).' },
  a4: { label: 'Print A4', long: 3508, desc: 'A4 at 300 dpi (photo quality print).' },
  a3: { label: 'Print A3', long: 4961, desc: 'A3 at 300 dpi.' },
  custom: { label: 'Custom', desc: 'Your own long side in pixels (up to 8192).' },
};

const FORMATS = {
  png: { label: 'PNG', ext: 'png', desc: 'Lossless. Best for archiving and editing. Keeps transparency.' },
  jpg: { label: 'JPEG', ext: 'jpg', desc: 'Small file that opens everywhere (quality 95, full colour detail).' },
  webp: { label: 'WebP', ext: 'webp', desc: 'Smaller than JPEG at the same quality, for websites. Keeps transparency.' },
  tiff: { label: 'TIFF', ext: 'tif', desc: 'Lossless, for print shops and photo labs. Keeps transparency.' },
};

// kind: which AI model family suits the picture (real = photos, anime = flat colour and line art)
const MODELS_FOR = {
  // On this computer the fast compact model is the default (seconds, not minutes, on laptop graphics);
  // Real-ESRGAN x4plus stays one click away in the model list for the finest detail.
  real: { remote: 'RealESRGAN_x4plus', ai: 'realesr-general-x4v3' },
  anime: { remote: 'realesr-animevideov3', ai: 'realesrgan-x4plus-anime' },
};

const GENRES = {
  photo: {
    label: 'Everyday photo', icon: '📷', kind: 'real',
    desc: 'Phone and camera pictures. Light clean-up, natural detail, nothing invented that was not there.',
    settings: { denoise: 1, deblock: 1, colorFix: 0, saturation: 1, contrast: 1, sharpen: 0.25, grain: 0, aiStrength: 0.85, faceRestore: 0, colorize: 'off' },
  },
  old: {
    label: 'Old photo', icon: '🖼', kind: 'real',
    desc: 'Scanned prints and family albums. Removes scan noise, repairs fading and colour casts, restores faces gently. Black-and-white photos get colour automatically (GPU worker).',
    settings: { denoise: 2, deblock: 1, colorFix: 1, saturation: 1, contrast: 1.02, sharpen: 0.3, grain: 1, aiStrength: 0.8, faceRestore: 0.5, colorize: 'auto' },
  },
  bw: {
    label: 'Black & white → colour', icon: '🎨', kind: 'real',
    desc: 'Adds natural colour to a black-and-white or sepia photo. Pin the true colour of a saree, shirt or car if you know it. Needs the GPU worker.',
    settings: { denoise: 2, deblock: 1, colorFix: 0, saturation: 1, contrast: 1, sharpen: 0.3, grain: 0, aiStrength: 0.8, faceRestore: 0.5, colorize: 'on' },
  },
  portrait: {
    label: 'Portrait & people', icon: '🙂', kind: 'real',
    desc: 'Faces first: rebuilds eyes, skin and hair with the face model, keeps the person recognisable (Natural).',
    settings: { denoise: 1, deblock: 1, colorFix: 0, saturation: 1, contrast: 1, sharpen: 0.2, grain: 0, aiStrength: 0.85, faceRestore: 0.5, colorize: 'off' },
  },
  lowlight: {
    label: 'Night & low light', icon: '🌙', kind: 'real',
    desc: 'Grainy indoor, night and concert shots. Strong noise removal before upscaling.',
    settings: { denoise: 3, deblock: 1, colorFix: 0, saturation: 1, contrast: 1, sharpen: 0.2, grain: 0, aiStrength: 0.9, faceRestore: 0, colorize: 'off' },
  },
  landscape: {
    label: 'Landscape & nature', icon: '🏞', kind: 'real',
    desc: 'Scenery, buildings and travel. Rebuilds leaves, rock and texture; keeps colour natural.',
    settings: { denoise: 1, deblock: 1, colorFix: 0, saturation: 1.03, contrast: 1, sharpen: 0.35, grain: 0, aiStrength: 0.85, faceRestore: 0, colorize: 'off' },
  },
  web: {
    label: 'Small web image', icon: '🌐', kind: 'real',
    desc: 'Thumbnails, WhatsApp-forwarded and heavily compressed pictures. Removes JPEG blocks and ringing first.',
    settings: { denoise: 2, deblock: 2, colorFix: 0, saturation: 1, contrast: 1, sharpen: 0.3, grain: 0, aiStrength: 0.9, faceRestore: 0, colorize: 'off' },
  },
  anime: {
    label: 'Anime & cartoon', icon: '✏️', kind: 'anime',
    desc: 'Anime, cartoons, comics and digital drawings. Clean lines and flat colour, no grain.',
    settings: { denoise: 1, deblock: 1, colorFix: 0, saturation: 1, contrast: 1, sharpen: 0.15, grain: 0, aiStrength: 1, faceRestore: 0, colorize: 'off' },
  },
  art: {
    label: 'Painting & artwork', icon: '🖌', kind: 'real',
    desc: 'Paintings, sketches and scanned art. Keeps brush strokes and paper texture; a gentle AI mix so the style is not changed.',
    settings: { denoise: 0, deblock: 1, colorFix: 0, saturation: 1, contrast: 1, sharpen: 0.2, grain: 0, aiStrength: 0.7, faceRestore: 0, colorize: 'off' },
  },
  graphics: {
    label: 'Logo & graphics', icon: '🔷', kind: 'anime',
    desc: 'Logos, icons, posters and flat graphics. Crisp edges; transparency is kept (PNG, WebP, TIFF).',
    settings: { denoise: 0, deblock: 1, colorFix: 0, saturation: 1, contrast: 1, sharpen: 0.1, grain: 0, aiStrength: 1, faceRestore: 0, colorize: 'off' },
  },
  document: {
    label: 'Document & text', icon: '📄', kind: 'real', engine: 'classic',
    desc: 'Letters, certificates, newspapers, screenshots. Uses Classic scaling: AI upscalers can change letters and numbers, Classic never invents them.',
    settings: { denoise: 1, deblock: 2, colorFix: 0, saturation: 1, contrast: 1.03, sharpen: 0.45, grain: 0, aiStrength: 1, faceRestore: 0, colorize: 'off' },
  },
  faithful: {
    label: 'Faithful (only bigger)', icon: '🎯', kind: 'real',
    desc: 'Clean, good pictures. Keeps colour and texture exactly; only the size changes, with a gentle AI mix.',
    settings: { denoise: 0, deblock: 0, colorFix: 0, saturation: 1, contrast: 1, sharpen: 0, grain: 0, aiStrength: 0.6, faceRestore: 0, colorize: 'off' },
  },
};

const DEFAULTS = {
  genre: 'photo', size: '4k', customLong: 3840, format: 'png',
  engine: 'remote', // remote (NVIDIA GPU worker) | ai (this computer) | classic
  remoteModel: MODELS_FOR.real.remote, aiModel: MODELS_FOR.real.ai,
  aiStrength: 0.85, faceRestore: 0,
  colorize: 'off', colorStyle: 'natural', colorAmount: 1, colorPins: [],
  denoise: 1, deblock: 1, colorFix: 0, saturation: 1, contrast: 1, brightness: 0, gamma: 1, sharpen: 0.25, grain: 0,
};

const ENUMS = {
  genre: Object.keys(GENRES), size: Object.keys(SIZES), format: Object.keys(FORMATS), engine: ['remote', 'ai', 'classic'],
  aiModel: Object.keys(P.AI_MODELS), colorize: ['auto', 'on', 'off'], colorStyle: ['natural', 'vivid'],
};
const NUMS = {
  customLong: [64, OUT_MAX, true], aiStrength: [0.5, 1], faceRestore: [0, 1], colorAmount: [0.5, 1.3],
  denoise: [0, 3, true], deblock: [0, 2, true], colorFix: [0, 2, true], saturation: [0.5, 1.6], contrast: [0.7, 1.4],
  brightness: [-0.15, 0.15], gamma: [0.7, 1.4], sharpen: [0, 1], grain: [0, 2, true],
};

function normalizeSettings(input = {}) {
  const s = { ...DEFAULTS };
  for (const [k, allowed] of Object.entries(ENUMS)) if (input[k] != null && allowed.includes(String(input[k]))) s[k] = String(input[k]);
  for (const [k, [lo, hi, int]] of Object.entries(NUMS)) {
    const v = Number(input[k]);
    if (input[k] != null && Number.isFinite(v)) s[k] = Math.min(hi, Math.max(lo, int ? Math.round(v) : v));
  }
  if (/^[A-Za-z0-9_.-]{1,120}$/.test(String(input.remoteModel || ''))) s.remoteModel = String(input.remoteModel);
  s.colorPins = normalizePins(input.colorPins);
  return s;
}

/** Colour pins on a still: { x, y, (x2, y2), color, name } with x/y 0..1 across the picture. */
function normalizePins(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const p of list.slice(0, 50)) {
    if (!p || typeof p !== 'object') continue;
    const [x, y] = [p.x, p.y].map(Number);
    if (![x, y].every(Number.isFinite) || x < 0 || x > 1 || y < 0 || y > 1) continue;
    if (!/^#[0-9a-fA-F]{6}$/.test(String(p.color))) continue;
    const pin = { x, y, color: String(p.color).toLowerCase() };
    const name = String(p.name || '').replace(/[\u0000-\u001f<>"&]/g, '').trim().slice(0, 40);
    if (name) pin.name = name;
    const [x2, y2] = [p.x2, p.y2].map(Number);
    if (p.x2 != null && Number.isFinite(x2) && Number.isFinite(y2) && x2 >= 0 && x2 <= 1 && y2 >= 0 && y2 <= 1 &&
      Math.abs(x2 - x) > 0.005 && Math.abs(y2 - y) > 0.005) Object.assign(pin, { x2, y2 });
    out.push(pin);
  }
  return out;
}

/** Output size for a picture of w x h. Shared logic with the browser (images.js shows the same numbers). */
function outSize(w, h, s) {
  const long = Math.max(w, h);
  const sz = SIZES[s.size] || SIZES['4k'];
  let f = sz.factor || (sz.long || s.customLong || 3840) / long;
  let capped = false;
  if (Math.max(w, h) * f > OUT_MAX) { f = OUT_MAX / long; capped = true; }
  const W = Math.max(16, round2(w * f));
  const H = Math.max(16, round2(h * f));
  return { W: Math.min(W, OUT_MAX), H: Math.min(H, OUT_MAX), factor: f, capped };
}

const colourActive = (s, info) => s.colorize === 'on' || (s.colorize === 'auto' && !!info.monochrome);

function presets() {
  return {
    genres: GENRES, sizes: SIZES, formats: FORMATS, defaults: DEFAULTS, modelsFor: MODELS_FOR,
    limits: { outMax: OUT_MAX, aiInMax: AI_IN_MAX, maxMB: cfg.IMAGE_MAX_MB, maxSide: MAX_SIDE },
  };
}

const RENDER_FAILED = 'This picture could not be rendered. Try again, or choose another engine or a smaller size.';

// ---------- records ----------
const recs = new Map(); // id -> record
const dirOf = (id) => path.join(cfg.IMAGES, id);
const metaOf = (id) => path.join(dirOf(id), 'meta.json');
const saveChains = new Map();
function save(rec) {
  const next = (saveChains.get(rec.id) || Promise.resolve()).then(() => writeJson(metaOf(rec.id), rec)).catch(() => {});
  saveChains.set(rec.id, next);
  return next;
}

function view(rec) {
  const L = live.get(rec.id);
  return {
    id: rec.id, owner: rec.owner, name: rec.name, bytes: rec.bytes, createdAt: rec.createdAt, v: rec.v,
    info: rec.info, recommended: rec.recommended, status: rec.status, error: rec.error || null,
    progress: L ? L.progress : rec.status === 'done' ? 1 : 0, stage: L ? L.stage : null,
    settings: rec.settings, queuedAt: rec.queuedAt || null,
    result: rec.result ? { name: rec.result.name, W: rec.result.W, H: rec.result.H, bytes: rec.result.bytes, format: rec.result.format,
      engine: rec.result.engine, model: rec.result.model, ms: rec.result.ms, notes: rec.result.notes || [], v: rec.result.v } : null,
  };
}

async function init() {
  await fsp.mkdir(cfg.IMAGES, { recursive: true });
  for (const id of await fsp.readdir(cfg.IMAGES).catch(() => [])) {
    if (!/^[a-f0-9]{16}$/.test(id)) continue;
    const rec = await readJson(metaOf(id), null);
    if (!rec || !rec.info) { await rmrf(dirOf(id)); continue; } // an upload that never finished
    if (rec.status === 'queued' || rec.status === 'running') { rec.status = 'queued'; queue.push(id); }
    rec.error = cleanMessage(rec.error, RENDER_FAILED); // versions before the beta stored the raw error
    recs.set(id, rec);
  }
  queue.sort((a, b) => (recs.get(a).queuedAt || 0) - (recs.get(b).queuedAt || 0));
  pump();
}

function get(id, user) {
  const rec = /^[a-f0-9]{16}$/.test(id) ? recs.get(id) : null;
  if (!rec || !auth.canAccessOwner(user, rec.owner)) throw httpError(404, 'Image not found');
  return rec;
}

function list(user) {
  return [...recs.values()].filter((r) => auth.canAccessOwner(user, r.owner))
    .sort((a, b) => b.createdAt - a.createdAt).map(view);
}

const IMAGE_FORMATS = /(^|,)(image2|png_pipe|apng|jpeg_pipe|jpegls_pipe|webp_pipe|tiff_pipe|bmp_pipe|gif|gif_pipe|jpegxl_pipe|jxl|j2k_pipe|jpeg2000|dpx_pipe|exr_pipe|pcx_pipe|psd_pipe|qoi_pipe|sgi_pipe|tga|xbm_pipe|xpm_pipe|ppm_pipe|pgm_pipe|pam_pipe|pbm_pipe|hdr_pipe|photocd_pipe|svg_pipe|heif|avif)(,|$)/;

quota.register({
  bytes(ownerId) {
    let total = 0;
    for (const r of recs.values()) if (r.owner === ownerId) total += (r.bytes || 0) + (r.result?.bytes || 0);
    return total;
  },
});

/** Upload: the raw image body, streamed to disk with a size limit and quota check, then checked and prepared. */
async function create(req, rawName, user) {
  const name = String(rawName || 'image').slice(0, 200);
  const ext = (path.extname(name).toLowerCase().match(/^\.[a-z0-9]{1,6}$/) || ['.img'])[0];
  const id = newId();
  const dir = dirOf(id);
  const space = await quota.reserve(user.id, Math.min(Number(req.headers['content-length']) || 0, MAX_BYTES));
  const orig = path.join(dir, 'original' + ext);
  try {
    await fsp.mkdir(dir, { recursive: true });
    let size = 0;
    const fh = await fsp.open(orig, 'w');
    try {
      for await (const c of req) {
        size += c.length;
        if (size > MAX_BYTES) throw httpError(413, `Images up to ${cfg.IMAGE_MAX_MB} MB, please.`);
        space.grow(size); // sent without a length: checked as it arrives
        await fh.write(c);
      }
    } finally {
      await fh.close();
    }
    if (!size) throw httpError(400, 'The file is empty.');
    const info = await prepare(dir, orig);
    const rec = {
      id, owner: user.id, name, bytes: size, createdAt: Date.now(), original: path.basename(orig), v: 1, info,
      recommended: info.hasAlpha ? 'graphics' : info.monochrome ? 'old' : 'photo', status: 'ready', settings: null, result: null,
    };
    recs.set(id, rec);
    space.release(); // counted in recs from here on
    await save(rec);
    return view(rec);
  } catch (e) {
    space.release();
    await rmrf(dir);
    if (e.status) throw e;
    console.error(`image upload "${name}" unreadable:`, String(e.message).split('\n').slice(-1)[0]);
    throw httpError(422, 'Could not read this picture. The file may be damaged, or it is not a picture. Try saving it again as JPEG or PNG.');
  }
}

/** Animated WebP (stickers, short loops): FFmpeg cannot decode these, so say so plainly. */
async function isAnimatedWebp(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const b = Buffer.alloc(32);
    await fh.read(b, 0, 32, 0);
    return b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' && b.toString('latin1', 12, 16) === 'VP8X' && (b[20] & 0x02) !== 0;
  } finally {
    await fh.close();
  }
}

/** Checks the file and makes src.png (first frame, turned upright from the camera's EXIF tag), thumb and facts. */
async function prepare(dir, orig) {
  if (await isAnimatedWebp(orig)) throw httpError(422, 'Animated WebP pictures (stickers, short loops) are not supported. Save one frame as PNG or JPEG and upload that.');
  const { out } = await run(cfg.FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', orig], { capture: true });
  const j = JSON.parse(out);
  const v = (j.streams || []).find((x) => x.codec_type === 'video');
  if (!v) throw httpError(422, 'This file has no picture in it.');
  const fmt = String(j.format?.format_name || '');
  const dur = Number(j.format?.duration) || 0;
  if (!IMAGE_FORMATS.test(fmt) && dur > 1) throw httpError(422, 'This looks like a video. Use the Video studio for videos.');
  if (v.width > MAX_SIDE || v.height > MAX_SIDE || v.width * v.height > MAX_PIXELS) {
    throw httpError(422, `This picture is ${v.width} × ${v.height}: up to ${MAX_SIDE} px per side and 150 megapixels, please.`);
  }
  const hasAlpha = /a|pal/.test(v.pix_fmt || '') ? await probe.stillHasAlpha(orig) : false; // a format that can hold it: check the pixels
  const src = path.join(dir, 'src.png');
  // FFmpeg turns camera pictures upright from their EXIF orientation while decoding.
  const dec = await run(cfg.FFMPEG, ['-hide_banner', '-nostdin', '-y', '-loglevel', 'warning', '-i', orig, '-map', '0:v:0', '-frames:v', 1,
    '-vf', `format=${hasAlpha ? 'rgba' : 'rgb24'}`, src]);
  // A cut-off or corrupted file still decodes, with the missing part grey: tell the user instead of hiding it.
  // Only the decoders' own messages count (the muxer and scaler print harmless notes on every file).
  const damaged = String(dec.err || '').split(/\r?\n/).filter((l) => !/^\[(image2|swscaler|out#|vost|graph|Parsed_|auto_scale)/.test(l))
    .some((l) => /premature|truncat|corrupt|EOI missing|invalid|overread|error|damaged/i.test(l));
  const profile = await applyProfile(dir, orig, src, hasAlpha);
  const [width, height] = await dims(src);
  await makeThumb(dir, hasAlpha);
  // Transparent pictures (logos, cut-outs) are graphics: the hidden pixels under the transparency make a
  // colourful logo look grey to the test, so it is not run on them.
  const mono = hasAlpha ? { monochrome: false, score: null } : await probe.stillMonochrome(src).catch(() => ({ monochrome: false, score: null }));
  // Pure grey (not sepia or toned): it must come back exactly grey unless it is colourised.
  const grey = mono.monochrome && mono.chroma != null && mono.chroma < 1.5;
  return { width, height, hasAlpha, monochrome: mono.monochrome, grey, monoScore: mono.score, damaged, codec: v.codec_name, pixFmt: v.pix_fmt, animated: Number(v.nb_frames) > 1, profile };
}

/**
 * Colour profile: phone (Display P3), scanner/camera (Adobe RGB, ProPhoto) and grey-scan profiles are converted
 * to standard sRGB here, once, so every engine, the preview and the result show the colours as the owner saw them.
 * src.png never keeps a profile (everything after this point is plain sRGB), nor the camera's EXIF: FFmpeg
 * would copy it, GPS location included, into every result.
 * Returns null (no profile, or already sRGB) or { name, converted }.
 */
async function applyProfile(dir, orig, src, hasAlpha) {
  const { icc: buf, metadata } = await icc.readPngInfo(src).catch(() => ({ icc: null, metadata: true }));
  if (!buf && !metadata) return null;
  const pl = buf ? icc.plan(buf) : { kind: 'srgb' };
  const tmp = path.join(dir, 'src.icc.png');
  const strip = 'sidedata=mode=delete';
  let converted = false;
  try {
    if (pl.kind === 'convert') {
      try {
        const filt = await icc.writeFilters(pl, dir);
        await run(cfg.FFMPEG, ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-i', orig, '-map', '0:v:0', '-frames:v', 1,
          '-vf', `format=${hasAlpha ? 'gbrapf32le' : 'gbrpf32le'},${filt},format=${hasAlpha ? 'rgba' : 'rgb24'},${strip}`, tmp]);
        converted = true;
      } catch (e) {
        console.error('colour profile conversion failed, keeping the plain decode:', String(e.message).split('\n').slice(-1)[0]);
      }
    }
    if (!converted) await run(cfg.FFMPEG, ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-i', src, '-vf', strip, '-frames:v', 1, tmp]);
    await fsp.rename(tmp, src);
  } finally {
    await Promise.all(['icc_in.cube', 'icc_out.cube', 'src.icc.png'].map((f) => fsp.rm(path.join(dir, f), { force: true })));
  }
  if (pl.kind === 'srgb') return null;
  return { name: pl.name || (pl.grey ? 'grey profile' : 'colour profile'), converted };
}

async function dims(file) {
  const { out } = await run(cfg.FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file], { capture: true });
  const [w, h] = out.trim().split(',').map(Number);
  if (!(w > 0 && h > 0)) throw new Error('could not read the picture size');
  return [w, h];
}

const thumbName = (hasAlpha) => (hasAlpha ? 'thumb.png' : 'thumb.jpg');
async function makeThumb(dir, hasAlpha) {
  await run(cfg.FFMPEG, ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-i', path.join(dir, 'src.png'),
    '-vf', `scale='min(480,iw)':'min(480,ih)':force_original_aspect_ratio=decrease:flags=area${hasAlpha ? '' : ',format=rgb24'}`,
    ...(hasAlpha ? [] : ['-q:v', 3]), '-frames:v', 1, path.join(dir, thumbName(hasAlpha))]);
}

/** Turn the picture a quarter turn (cw/ccw). Colour pins of the old orientation no longer apply. */
async function rotate(id, user, dirn) {
  return turn(id, user, dirn).catch((e) => { throw withUserMessage(e, 'This picture could not be turned. Try again, or upload it again.'); });
}

async function turn(id, user, dirn) {
  const rec = get(id, user);
  if (live.has(id) || rec.status === 'queued') throw httpError(409, 'Wait until this picture has finished rendering.');
  const dir = dirOf(id);
  const tmp = path.join(dir, 'src.rot.png');
  await run(cfg.FFMPEG, ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-i', path.join(dir, 'src.png'),
    '-vf', `transpose=${dirn === 'ccw' ? 2 : 1}`, '-frames:v', 1, tmp]);
  await fsp.rename(tmp, path.join(dir, 'src.png'));
  const [w, h] = await dims(path.join(dir, 'src.png'));
  Object.assign(rec.info, { width: w, height: h });
  await makeThumb(dir, rec.info.hasAlpha);
  if (rec.settings) rec.settings.colorPins = [];
  rec.v = (rec.v || 1) + 1;
  await save(rec);
  return view(rec);
}

async function remove(id, user) {
  const rec = get(id, user);
  cancel(id, user);
  recs.delete(rec.id);
  await rmrf(dirOf(rec.id));
}

// ---------- queue ----------
const queue = []; // ids waiting
const live = new Map(); // id -> { children:Set, cancelled, progress, stage, remote }

function enqueue(ids, settings, user, { useRecommended = false } = {}) {
  const s = normalizeSettings(settings);
  const list = [...new Set((ids || []).map(String))];
  const ready = []; // [record, its settings]: every picture is checked before the first one is queued
  for (const id of list) {
    const rec = get(id, user);
    if (live.has(rec.id) || rec.status === 'queued') continue;
    let eff = { ...s, colorPins: (list.length === 1) ? s.colorPins : (rec.settings?.colorPins || []) };
    if (useRecommended && list.length > 1 && GENRES[rec.recommended]) {
      const g = GENRES[rec.recommended];
      const fam = MODELS_FOR[g.kind];
      eff = normalizeSettings({
        ...eff, ...g.settings, genre: rec.recommended,
        remoteModel: fam.remote, aiModel: fam.ai,
        ...(g.engine ? { engine: g.engine } : {}),
        colorPins: rec.settings?.colorPins || [],
      });
    }
    checkEngine(eff);
    ready.push([rec, eff]);
  }
  for (const [rec, eff] of ready) {
    rec.settings = eff;
    rec.status = 'queued';
    rec.error = null;
    rec.queuedAt = Date.now();
    queue.push(rec.id);
    save(rec);
  }
  pump();
  return { queued: ready.length };
}

/** Fail early, with a clear reason, when the chosen engine cannot run anywhere. */
function checkEngine(s) {
  if (s.engine === 'remote') {
    const caps = remote.capabilities();
    if (!caps.workers) throw httpError(400, 'No GPU worker is online. Start your worker (Colab, Kaggle, …) or choose "This computer" or "Classic".');
    if (!caps.models.some((m) => m.engine === 'spandrel' && m.id === s.remoteModel)) throw httpError(400, `No online GPU worker has the model ${s.remoteModel}.`);
    if (s.faceRestore > 0 && !caps.faces) throw httpError(400, 'Face restoration is not installed on the GPU worker.');
    if (s.colorize === 'on' && !caps.colorize) throw httpError(400, 'Colourisation is not installed on the online GPU workers.');
  } else {
    if (s.engine === 'ai' && !engine.aiStatus().available) throw httpError(400, 'The AI engine is not installed on this computer (scripts\\install-ai-engine.ps1). Choose the GPU worker or Classic.');
    if (s.colorize === 'on') throw httpError(400, 'Colourisation runs on the NVIDIA GPU worker: choose the GPU worker engine.');
  }
}

function cancel(id, user) {
  const rec = get(id, user);
  stop(rec);
  if (rec.status === 'queued' || rec.status === 'running') {
    rec.status = 'cancelled';
    save(rec);
  }
  return view(rec);
}

function stop(rec) {
  const k = queue.indexOf(rec.id);
  if (k !== -1) queue.splice(k, 1);
  const L = live.get(rec.id);
  if (L) {
    L.cancelled = true;
    for (const c of L.children) { c.killedByUs = true; try { c.kill(); } catch { /* gone */ } }
  }
}

function pump() {
  for (let k = 0; k < queue.length; k++) {
    const rec = recs.get(queue[k]);
    if (!rec) { queue.splice(k--, 1); continue; }
    const isRemote = rec.settings.engine === 'remote';
    const limit = isRemote ? Math.max(1, remote.slots()) : 1; // local AI: one picture at a time on this GPU
    const busy = [...live.values()].filter((l) => l.remote === isRemote).length;
    if (busy >= limit) continue;
    queue.splice(k--, 1);
    start(rec, isRemote);
  }
}

function start(rec, isRemote) {
  const L = { children: new Set(), cancelled: false, progress: 0, stage: 'Starting', remote: isRemote };
  live.set(rec.id, L);
  rec.status = 'running';
  save(rec);
  const t0 = Date.now();
  render(rec, L)
    .then((result) => {
      if (L.cancelled) return;
      rec.result = { ...result, ms: Date.now() - t0, v: (rec.result?.v || 0) + 1 };
      rec.status = 'done';
    })
    .catch((e) => {
      if (L.cancelled || e.killed) { rec.status = 'cancelled'; return; }
      console.error(`image ${rec.id}:`, e.message);
      rec.status = 'error';
      rec.error = userMessage(e, RENDER_FAILED);
    })
    .finally(async () => {
      live.delete(rec.id);
      if (recs.has(rec.id)) await save(rec);
      else await rmrf(dirOf(rec.id)); // deleted while rendering: files that were still in use then
      pump();
    });
}
// Workers come and go: a waiting remote picture starts as soon as a slot is free.
setInterval(() => { if (queue.length) pump(); }, 5000).unref();

// ---------- rendering ----------
const DENOISE = { // still pictures: non-local means (much better than a video denoiser on a single frame)
  1: 'nlmeans=s=1.5:p=5:r=9',
  2: 'nlmeans=s=3:p=5:r=9',
  3: 'nlmeans=s=5:p=7:r=11',
};

const EXACT = 'accurate_rnd+full_chroma_int+bitexact'; // RGB <-> YUV round trips without a colour cast

/** Clean-up at the picture's own size (RGB in, RGB out). pre: the size the AI gets, or null. */
function restoreChain(s, pre) {
  const f = ['format=gbrp'];
  if (s.deblock === 1) f.push('deblock=filter=weak:block=8'); // on the original 8x8 JPEG grid, before any resize
  if (s.deblock === 2) f.push('deblock=filter=strong:block=8');
  if (pre) f.push(`scale=${pre.w}:${pre.h}:flags=area`);
  if (DENOISE[s.denoise]) f.push(DENOISE[s.denoise]);
  if (s.colorFix > 0) {
    const [ind, str] = s.colorFix === 1 ? [0.5, 0.55] : [1, 0.9];
    f.push(`normalize=smoothing=0:independence=${ind}:strength=${str}`);
  }
  if (s.contrast !== 1 || s.brightness !== 0 || s.saturation !== 1 || s.gamma !== 1) {
    f.push(`scale=out_color_matrix=bt709:out_range=pc:flags=${EXACT},format=yuv444p`,
      `eq=contrast=${s.contrast}:brightness=${s.brightness}:saturation=${s.saturation}:gamma=${s.gamma}`,
      `scale=in_color_matrix=bt709:in_range=pc:flags=${EXACT},format=gbrp`);
  }
  f.push('format=gbrp');
  return f;
}

/** Sharpen and grain at the output size (local engines; the GPU worker does the same itself). */
function finishChain(s) {
  const f = [];
  if (s.sharpen > 0) f.push(`cas=strength=${s.sharpen.toFixed(2)}`);
  if (s.grain === 1 || s.grain === 2) {
    // Grain on brightness only. 8-bit with exact rounding: a grey photo stays exactly grey (measured: no tint),
    // where the 10-bit round trip left a 1-level colour cast.
    f.push(`scale=out_color_matrix=bt709:out_range=pc:flags=${EXACT},format=yuv444p`, `noise=c0s=${s.grain === 1 ? 3 : 6}:c0f=u`,
      `scale=in_color_matrix=bt709:in_range=pc:flags=${EXACT},format=gbrp`);
  }
  return f;
}

const fitScale = (W, H) => `scale=${W}:${H}:flags=lanczos+accurate_rnd+full_chroma_int`;

async function countFrames(file) {
  const { out } = await run(cfg.FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', file], { capture: true });
  return parseInt(out, 10);
}

async function render(rec, L) {
  const s = rec.settings;
  const dir = dirOf(rec.id);
  const work = path.join(dir, 'work');
  await rmrf(work);
  await fsp.mkdir(work, { recursive: true });
  const src = path.join(dir, 'src.png');
  const { width: w, height: h, hasAlpha } = rec.info;
  const { W, H, factor, capped } = outSize(w, h, s);
  const ffOpts = { onSpawn: (c) => { L.children.add(c); c.on('close', () => L.children.delete(c)); } };
  const ff = (args) => run(cfg.FFMPEG, ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', ...args], ffOpts);
  const notes = [];
  if (capped) notes.push(`Limited to ${OUT_MAX} px on the long side.`);
  if (rec.info.damaged) notes.push('This file looks damaged or cut off: part of the picture may be grey or garbled. If you have the original, upload that.');
  if (Math.min(w, h) < 100 && factor > 8) notes.push(`This picture is only ${w} × ${h} pixels: there is very little detail to rebuild, so a big enlargement will look soft.`);
  let eng = s.engine;
  let model = null;
  let colour = colourActive(s, rec.info);
  // "Auto" colour (a black-and-white picture found) and face restoration need the GPU worker: without it the
  // picture is still restored and upscaled, and the note says what was left out.
  if (colour && s.colorize === 'auto' && (eng !== 'remote' || !remote.capabilities().colorize)) {
    colour = false;
    notes.push('This is a black-and-white picture: colour needs the GPU worker, so it stayed black and white.');
  }
  if (eng !== 'remote' && s.faceRestore > 0) notes.push('Face restoration needs the GPU worker: it was skipped.');
  checkEngine({ ...s, colorize: colour ? 'on' : 'off' });
  // Already at least this big: an AI upscaler adds nothing a clean reduction does not (it would build a 4x
  // larger picture only to shrink it). Faces and colour still need the GPU worker, so those keep it.
  if (eng !== 'classic' && factor <= 1.001 && !colour && !(eng === 'remote' && s.faceRestore > 0)) {
    eng = 'classic';
    notes.push('Your picture is already this big or bigger: it was cleaned and reduced. No AI was needed.');
  }

  // The AI gets the picture at most at the size the target needs (and at most AI_IN_MAX), never bigger.
  const inLong = Math.min(Math.max(w, h), Math.max(W, H), AI_IN_MAX);
  const k = inLong / Math.max(w, h);
  const pre = eng !== 'classic' && k < 0.999 ? { w: round2(w * k), h: round2(h * k) } : null;
  const inW = pre ? pre.w : w;
  const aiFactor = W / inW;
  let rgb; // path of the finished RGB picture at W x H (before transparency and encoding) + how to read it
  try {
    if (eng === 'remote') {
      L.stage = 'Preparing';
      const caps = remote.capabilities();
      const pins = colour && caps.colorPins ? s.colorPins : [];
      if (colour && s.colorPins.length && !caps.colorPins) notes.push('Colour pins were skipped: the GPU worker has no SAM 2 (pip install "transformers==4.57.1").');
      const restored = path.join(work, 'restored.mkv');
      // With pins, the picture goes in twice: once as the key frame the pins are placed on, once to colourise.
      await ff(['-i', src, '-vf', [...restoreChain(s, pre), ...(pins.length ? ['loop=loop=1:size=1:start=0'] : []), 'setpts=N/(25*TB)'].join(','),
        '-frames:v', pins.length ? 2 : 1, '-fps_mode', 'cfr', '-r', 25, '-c:v', 'ffv1', '-level', 3, '-g', 1, '-slices', 4, '-slicecrc', 0, restored]);
      if (pins.length && (await countFrames(restored)) !== 2) throw new Error('could not prepare the colour pin frame');
      L.progress = 0.08;
      const lossless = !!caps.lossless;
      if (!lossless) notes.push('Your GPU worker runs older files, so the picture came back through near-lossless video compression. Copy the new worker files for fully lossless results.');
      model = s.remoteModel;
      const params = {
        engine: 'spandrel', model, width: W, height: H, fps: '25/1', frames: 1,
        codec: lossless ? 'ffv1' : 'hevc', quality: lossless ? 0 : 6, sharpen: s.sharpen, grain: s.grain, shimmer: 0,
        strength: s.aiStrength, face: s.faceRestore || 0,
        single_frame: !!caps.singleFramePins,
        ...(colour ? {
          colorize: true, color_model: s.colorStyle === 'vivid' ? 'ddcolor_artistic' : 'ddcolor_modelscope', color_amount: s.colorAmount, skip_head: 0, skip_tail: 0,
          ...(pins.length ? { keys: 1, pins: pins.map((p) => ({ key: 0, x: p.x, y: p.y, ...(p.x2 != null ? { x2: p.x2, y2: p.y2 } : {}), ...(p.neg ? { neg: p.neg } : {}), color: p.color, from: 0, to: 1 })) } : {}),
        } : {}),
      };
      L.stage = colour ? 'Colourising and upscaling on the GPU worker' : 'Upscaling on the GPU worker';
      const up = path.join(work, 'up.mkv');
      await remote.runTask(restored, up, params, { onProgress: (v) => { L.progress = 0.08 + 0.8 * v; }, isCancelled: () => L.cancelled });
      rgb = { inputs: ['-i', up], head: lossless ? '[0:v]format=gbrp' : '[0:v]scale=in_color_matrix=bt709:in_range=tv:flags=accurate_rnd+full_chroma_int,format=gbrp' };
      if (aiFactor > 4.05) notes.push(`The AI rebuilt detail up to 4×; the last ${(aiFactor / 4).toFixed(1)}× is a smooth enlargement.`);
    } else if (eng === 'ai') {
      L.stage = 'Cleaning up';
      const restored = path.join(work, 'restored.png');
      await ff(['-i', src, '-vf', [...restoreChain(s, pre), 'format=rgb24'].join(','), '-frames:v', 1, restored]);
      L.progress = 0.15;
      model = s.aiModel;
      const scales = P.AI_MODELS[model].scales;
      const scale = scales.find((x) => x >= aiFactor - 0.05) || scales[scales.length - 1];
      L.stage = 'Upscaling with AI on this computer';
      const upPng = path.join(work, 'up.png');
      await run(path.join(cfg.AI_DIR, cfg.AI_BIN_NAME), ['-i', restored, '-o', upPng, '-n', model, '-s', scale, '-f', 'png', '-m', path.join(cfg.AI_DIR, 'models'),
        ...(cfg.AI_GPU !== 'auto' ? ['-g', cfg.AI_GPU] : [])], {
        ...ffOpts, cwd: cfg.AI_DIR,
        // The upscaler prints "12.50%" as it works through the picture's tiles: move the bar with it (15% → 80%).
        onStderr: (t) => {
          const all = t.match(/(\d+(?:\.\d+)?)%/g);
          if (all) L.progress = Math.max(L.progress, 0.15 + 0.65 * Math.min(1, parseFloat(all[all.length - 1]) / 100));
        },
      });
      L.progress = 0.8;
      const blend = s.aiStrength < 0.999;
      const fin = finishChain(s);
      rgb = {
        inputs: ['-i', upPng, ...(blend ? ['-i', restored] : [])],
        head: blend
          ? `[0:v]${fitScale(W, H)},format=gbrp[ai];[1:v]${fitScale(W, H)},format=gbrp[base];[ai][base]blend=all_mode=normal:all_opacity=${s.aiStrength.toFixed(3)}${fin.length ? ',' + fin.join(',') : ''}`
          : `[0:v]${fitScale(W, H)},format=gbrp${fin.length ? ',' + fin.join(',') : ''}`,
      };
      if (aiFactor > scale + 0.05) notes.push(`The AI rebuilt detail up to ${scale}×; the last ${(aiFactor / scale).toFixed(1)}× is a smooth enlargement.`);
    } else {
      L.stage = 'Cleaning up and enlarging';
      const fin = finishChain(s);
      // Making it smaller: reduce first (clean, sharp reduction), so the clean-up works on the pixels that remain.
      const shrink = factor < 0.999 ? { w: W, h: H } : null;
      rgb = { inputs: ['-i', src], head: `[0:v]${restoreChain(s, shrink).join(',')},${fitScale(W, H)},format=gbrp${fin.length ? ',' + fin.join(',') : ''}` };
      eng = 'classic';
      model = 'Lanczos';
    }

    // ---- transparency, encode ----
    L.stage = 'Saving';
    const fmt = FORMATS[s.format];
    const out = path.join(work, `out.${fmt.ext}`);
    const alphaIn = hasAlpha ? rgb.inputs.length / 2 : -1; // index of the extra src.png input
    // A pure grey picture that was not colourised comes back exactly grey: AI models work on red, green and
    // blue separately and add a faint colour noise (measured 1.7 levels) that a black-and-white print never had.
    if (rec.info.grey && !colour) rgb.head += `,scale=out_color_matrix=bt709:out_range=pc:flags=${EXACT},format=gray,format=gbrp`;
    let graph = `${rgb.head}[rgb]`;
    let last = '[rgb]';
    if (hasAlpha) {
      // The AI works on colour only; the transparency mask is enlarged on its own and put back.
      graph += `;[${alphaIn}:v]format=rgba,alphaextract,scale=${W}:${H}:flags=lanczos[al];[rgb]format=gbrap[rgbx];[rgbx][al]alphamerge[rgba]`;
      last = '[rgba]';
      if (s.format === 'jpg') { // JPEG has no transparency: put it on white
        graph += `;color=c=white:s=${W}x${H}:r=1,format=gbrp[bg];[bg][rgba]overlay=format=auto:shortest=1,format=gbrp[flat]`;
        last = '[flat]';
      }
    }
    const alpha = hasAlpha && s.format !== 'jpg';
    const hasDpi = await supportsDpiFlag(s.format);
    const enc = {
      // 300 dpi in the file when FFmpeg supports -dpi: print shops read A4 as A4, not 72 dpi.
      png: ['-c:v', 'png', '-pix_fmt', alpha ? 'rgba' : 'rgb24', ...(hasDpi ? ['-dpi', PRINT_DPI] : [])],
      jpg: ['-c:v', 'mjpeg', '-q:v', 2, '-pix_fmt', 'yuvj444p'],
      webp: ['-c:v', 'libwebp', '-quality', 92, '-pix_fmt', alpha ? 'yuva420p' : 'yuv420p'],
      tiff: ['-c:v', 'tiff', '-compression_algo', 'deflate', '-pix_fmt', alpha ? 'rgba' : 'rgb24', ...(hasDpi ? ['-dpi', PRINT_DPI] : [])],
    }[s.format];
    await ff([...rgb.inputs, ...(hasAlpha ? ['-i', src] : []), '-filter_complex', graph, '-map', last, '-frames:v', 1, ...enc, out]);
    if (s.format === 'jpg') await setJpegDpi(out, PRINT_DPI);
    L.progress = 0.95;

    // ---- compare images: the result and a plain enlargement of the original, at one size ----
    const kv = Math.min(1, VIEW_MAX / Math.max(W, H));
    const vw = round2(W * kv), vh = round2(H * kv);
    const vext = hasAlpha ? 'png' : 'jpg';
    const q = hasAlpha ? [] : ['-q:v', 3];
    await ff(['-i', out, '-vf', `scale=${vw}:${vh}:flags=lanczos${hasAlpha ? '' : ',format=rgb24'}`, ...q, '-frames:v', 1, path.join(work, `view.${vext}`)]);
    await ff(['-i', src, '-vf', `scale=${vw}:${vh}:flags=bicubic${hasAlpha ? '' : ',format=rgb24'}`, ...q, '-frames:v', 1, path.join(work, `before.${vext}`)]);

    // Move the new files in place of the previous result.
    for (const f of await fsp.readdir(dir)) if (/^(result\.|view\.|before\.)/.test(f)) await fsp.rm(path.join(dir, f), { force: true });
    const resultFile = `result.${fmt.ext}`;
    await fsp.rename(out, path.join(dir, resultFile));
    await fsp.rename(path.join(work, `view.${vext}`), path.join(dir, `view.${vext}`));
    await fsp.rename(path.join(work, `before.${vext}`), path.join(dir, `before.${vext}`));
    const st = await fsp.stat(path.join(dir, resultFile));
    const base = safeName(rec.name.replace(/\.[^.]+$/, '')) || 'image';
    return {
      file: resultFile, view: `view.${vext}`, before: `before.${vext}`, name: `${base} [Revive ${W}x${H}].${fmt.ext}`,
      W, H, bytes: st.size, format: s.format, engine: eng, model, notes, factor: +factor.toFixed(3),
    };
  } finally {
    await rmrf(work);
  }
}

// ---------- files ----------
/** Path of one of a picture's files: src | thumb | view | before | result. */
function filePath(id, user, kind) {
  const rec = get(id, user);
  const dir = dirOf(rec.id);
  if (kind === 'src') return { path: path.join(dir, 'src.png') };
  if (kind === 'thumb') return { path: path.join(dir, thumbName(rec.info.hasAlpha)) };
  if (!rec.result) throw httpError(404, 'This picture has not been rendered yet.');
  if (kind === 'view') return { path: path.join(dir, rec.result.view) };
  if (kind === 'before') return { path: path.join(dir, rec.result.before) };
  if (kind === 'result') return { path: path.join(dir, rec.result.file), name: rec.result.name };
  throw httpError(404, 'Not found');
}

// ---------- ZIP (several results in one download; stored, no compression: pictures are already compressed) ----------
function dosStamp(d) {
  return [((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff,
    (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff];
}

async function sendZip(res, ids, user) {
  const entries = [];
  const used = new Set();
  let total = 0;
  for (const id of ids) {
    const rec = get(id, user);
    if (!rec.result) continue;
    let name = rec.result.name;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = rec.result.name.replace(/(\.[^.]+)$/, ` (${n})$1`);
    used.add(name.toLowerCase());
    const p = path.join(dirOf(rec.id), rec.result.file);
    total += (await fsp.stat(p)).size;
    entries.push({ name, path: p });
  }
  if (!entries.length) throw httpError(404, 'None of these pictures has been rendered yet.');
  if (total > 3.9 * 2 ** 30) throw httpError(413, 'Over 4 GB: download these pictures one by one, or in smaller groups.');
  res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="Revive images.zip"`, 'Cache-Control': 'no-store' });
  let offset = 0;
  const write = (buf) => new Promise((ok) => { offset += buf.length; if (res.write(buf)) ok(); else res.once('drain', ok); });
  const central = [];
  const [time, date] = dosStamp(new Date());
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0808, 6); // sizes in a data descriptor after the data; UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt16LE(name.length, 26);
    const start = offset;
    await write(local);
    await write(name);
    let crc = 0;
    let size = 0;
    for await (const chunk of fs.createReadStream(e.path)) {
      crc = crc32(chunk, crc);
      size += chunk.length;
      await write(chunk);
    }
    const dd = Buffer.alloc(16);
    dd.writeUInt32LE(0x08074b50, 0);
    dd.writeUInt32LE(crc >>> 0, 4);
    dd.writeUInt32LE(size, 8);
    dd.writeUInt32LE(size, 12);
    await write(dd);
    central.push({ name, crc, size, start });
  }
  const cdStart = offset;
  for (const c of central) {
    const hdr = Buffer.alloc(46);
    hdr.writeUInt32LE(0x02014b50, 0);
    hdr.writeUInt16LE(20, 4);
    hdr.writeUInt16LE(20, 6);
    hdr.writeUInt16LE(0x0808, 8);
    hdr.writeUInt16LE(0, 10);
    hdr.writeUInt16LE(time, 12);
    hdr.writeUInt16LE(date, 14);
    hdr.writeUInt32LE(c.crc >>> 0, 16);
    hdr.writeUInt32LE(c.size, 20);
    hdr.writeUInt32LE(c.size, 24);
    hdr.writeUInt16LE(c.name.length, 28);
    hdr.writeUInt32LE(c.start, 42);
    await write(hdr);
    await write(c.name);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(offset - cdStart, 12);
  end.writeUInt32LE(cdStart, 16);
  await write(end);
  res.end();
}

async function makeWipeClip(id, user) {
  const rec = get(id, user);
  if (!rec.result) throw httpError(404, 'Render this picture first.');
  const dir = dirOf(rec.id);
  const out = path.join(dir, 'wipe.mp4');
  const before = path.join(dir, rec.result.before);
  const after = path.join(dir, rec.result.view);
  const k = Math.min(1, 1080 / Math.max(rec.result.W, rec.result.H));
  const W = Math.max(64, round2(rec.result.W * k));
  const H = Math.max(64, round2(rec.result.H * k));
  const dur = 4;
  await shared(`wipe:${out}:${rec.result.v}`, () => run(cfg.FFMPEG, [
    '-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-xerror', // or -loop retries a damaged picture forever
    '-loop', '1', '-t', String(dur), '-framerate', '30', '-i', before,
    '-loop', '1', '-t', String(dur), '-framerate', '30', '-i', after,
    '-filter_complex', pl.wipeFilterGraph(W, H, dur),
    '-map', '[out]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-profile:v', 'high',
    '-movflags', '+faststart', out,
  ])).catch((e) => { throw withUserMessage(e, 'The before/after clip could not be made. The finished picture is not affected.'); });
  return { path: out, name: `${safeName(rec.name.replace(/\.[^.]+$/, ''))} [Revive wipe].mp4` };
}

async function removeAllForUser(ownerId) {
  for (const r of [...recs.values()]) {
    if (r.owner === ownerId) {
      stop(r);
      recs.delete(r.id);
      await rmrf(dirOf(r.id));
    }
  }
}

async function cleanupExpired() {
  if (!(cfg.RETENTION_DAYS > 0)) return;
  const cutoff = Date.now() - cfg.RETENTION_DAYS * 86400e3;
  for (const r of [...recs.values()]) {
    if (!live.has(r.id) && r.status !== 'queued' && (r.createdAt || 0) < cutoff) {
      recs.delete(r.id);
      await rmrf(dirOf(r.id));
    }
  }
}

module.exports = {
  init, presets, list, create, rotate, remove, removeAllForUser, cleanupExpired,
  enqueue, cancel, filePath, sendZip, makeWipeClip, view: (id, user) => view(get(id, user)),
  outSize, normalizeSettings, _crc32: crc32,
};
