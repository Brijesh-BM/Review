'use strict';
/**
 * Colour profiles (ICC) of uploaded pictures.
 *
 * Phones save in Display P3, scanners and cameras often in Adobe RGB or ProPhoto, and B&W scans in a grey
 * profile (gamma 2.2, dot gain). The numbers in such a file only look right when the profile is applied;
 * read as plain sRGB they come out dull (wide gamut) or too dark/light (grey). FFmpeg reads the profile
 * but does not apply it, so this module turns a matrix/curve profile into an exact FFmpeg filter chain to sRGB:
 * curves to linear light (1D LUT) → 3×3 matrix → sRGB curve (1D LUT), all in 32-bit float.
 * Profiles that are already sRGB give no filter at all, so ordinary pictures are not touched.
 */
const fsp = require('fs/promises');
const path = require('path');
const zlib = require('zlib');

/**
 * What a PNG written by FFmpeg carries besides pixels: the ICC profile (or null) and whether it holds
 * camera metadata or text (EXIF with GPS location, camera make, comments).
 */
async function readPngInfo(file) {
  const res = { icc: null, metadata: false };
  const fh = await fsp.open(file, 'r');
  try {
    const size = (await fh.stat()).size;
    const h = Buffer.alloc(8);
    await fh.read(h, 0, 8, 0);
    if (h.readUInt32BE(0) !== 0x89504e47) return res;
    let o = 8; // only chunk headers are read: the picture data is skipped
    while (o + 8 <= size) {
      await fh.read(h, 0, 8, o);
      const len = h.readUInt32BE(0);
      const type = h.toString('latin1', 4, 8);
      if (type === 'iCCP' && len < 16 << 20) {
        const d = Buffer.alloc(len);
        await fh.read(d, 0, len, o + 8);
        const z = d.indexOf(0);
        if (z >= 0 && d[z + 1] === 0) { try { res.icc = zlib.inflateSync(d.subarray(z + 2)); } catch { /* unreadable profile */ } }
      }
      if (/^(eXIf|tEXt|zTXt|iTXt)$/.test(type)) res.metadata = true;
      if (type === 'IEND') break;
      o += 12 + len;
    }
    return res;
  } finally {
    await fh.close();
  }
}
const readPngIcc = async (file) => (await readPngInfo(file)).icc;

const s15 = (b, o) => b.readInt32BE(o) / 65536;

/** Reads the parts of a profile needed for the conversion. Returns null if it is not a usable RGB/grey profile. */
function parse(buf) {
  if (!buf || buf.length < 132 || buf.toString('latin1', 36, 40) !== 'acsp') return null;
  const space = buf.toString('latin1', 16, 20);
  const pcs = buf.toString('latin1', 20, 24);
  const n = buf.readUInt32BE(128);
  const tags = {};
  for (let i = 0; i < n && 132 + i * 12 + 12 <= buf.length; i++) {
    const p = 132 + i * 12;
    const off = buf.readUInt32BE(p + 4);
    const size = buf.readUInt32BE(p + 8);
    if (off + size <= buf.length) tags[buf.toString('latin1', p, p + 4)] = buf.subarray(off, off + size);
  }
  return { space, pcs, tags, name: describe(tags.desc) };
}

function describe(t) {
  if (!t || t.length < 12) return '';
  const type = t.toString('latin1', 0, 4);
  let s = '';
  if (type === 'desc') {
    const len = t.readUInt32BE(8);
    s = t.toString('latin1', 12, 12 + Math.max(0, Math.min(len, t.length - 12)));
  } else if (type === 'mluc' && t.length >= 28) {
    const len = t.readUInt32BE(20);
    const off = t.readUInt32BE(24);
    const u = t.subarray(off, Math.min(t.length, off + len));
    for (let i = 0; i + 1 < u.length; i += 2) s += String.fromCharCode(u.readUInt16BE(i));
  }
  return s.replace(/\0+$/g, '').replace(/[^\x20-\x7e\u00a0-\uffff]/g, '').trim().slice(0, 80);
}

function xyz(t) {
  if (!t || t.length < 20 || t.toString('latin1', 0, 4) !== 'XYZ ') return null;
  return [s15(t, 8), s15(t, 12), s15(t, 16)];
}

/** A tone curve tag (curv or para) as a function: encoded value 0..1 → linear light 0..1. */
function curve(t) {
  if (!t || t.length < 12) return null;
  const type = t.toString('latin1', 0, 4);
  if (type === 'curv') {
    const cnt = t.readUInt32BE(8);
    if (cnt === 0) return (x) => x;
    if (cnt === 1) {
      const g = t.readUInt16BE(12) / 256;
      return (x) => Math.pow(x, g);
    }
    if (t.length < 12 + cnt * 2) return null;
    const tab = Array.from({ length: cnt }, (_, i) => t.readUInt16BE(12 + i * 2) / 65535);
    return (x) => {
      const f = Math.min(Math.max(x, 0), 1) * (cnt - 1);
      const i = Math.min(Math.floor(f), cnt - 2);
      return tab[i] + (tab[i + 1] - tab[i]) * (f - i);
    };
  }
  if (type === 'para') {
    const fn = t.readUInt16BE(8);
    const need = [1, 3, 4, 5, 7][fn];
    if (need == null || t.length < 12 + need * 4) return null;
    const [g, a, b, c, d, e, f] = Array.from({ length: 7 }, (_, i) => (i < need ? s15(t, 12 + i * 4) : 0));
    const pw = (v) => (v > 0 ? Math.pow(v, g) : 0);
    if (fn === 0) return (x) => pw(x);
    if (fn === 1) return (x) => (x >= -b / a ? pw(a * x + b) : 0);
    if (fn === 2) return (x) => (x >= -b / a ? pw(a * x + b) + c : c);
    if (fn === 3) return (x) => (x >= d ? pw(a * x + b) : c * x);
    return (x) => (x >= d ? pw(a * x + b) + e : c * x + f);
  }
  return null;
}

const srgbToLinear = (v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
const linearToSrgb = (v) => (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);

// sRGB's red, green and blue in the D50 profile connection space (the values the standard sRGB profile carries).
const SRGB = [[0.4360747, 0.3850649, 0.1430804], [0.2225045, 0.7168786, 0.0606169], [0.0139322, 0.0971045, 0.7141733]];

function inv3(m) {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-9) return null;
  return [[A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
    [C / det, -(a * h - b * g) / det, (a * e - b * d) / det]];
}
const mul3 = (x, y) => x.map((r) => [0, 1, 2].map((j) => r[0] * y[0][j] + r[1] * y[1][j] + r[2] * y[2][j]));

/**
 * Works out how to bring a profile to sRGB.
 * Returns { kind: 'srgb' } (nothing to do), { kind: 'convert', curves, matrix, name } or { kind: 'unsupported', name }.
 */
function plan(buf) {
  const p = parse(buf);
  if (!p) return { kind: 'unsupported', name: '' };
  const { tags, name } = p;
  if (p.pcs !== 'XYZ ' && p.pcs !== 'Lab ') return { kind: 'unsupported', name };
  if (p.space === 'GRAY') {
    const k = curve(tags.kTRC);
    if (!k) return { kind: 'unsupported', name };
    const curves = [k, k, k];
    const matrix = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    return isSrgb(curves, matrix) ? { kind: 'srgb', name } : { kind: 'convert', curves, matrix, name, grey: true };
  }
  if (p.space !== 'RGB ') return { kind: 'unsupported', name };
  const cols = [xyz(tags.rXYZ), xyz(tags.gXYZ), xyz(tags.bXYZ)];
  const curves = [curve(tags.rTRC), curve(tags.gTRC), curve(tags.bTRC)];
  if (cols.some((c) => !c) || curves.some((c) => !c)) return { kind: 'unsupported', name }; // table-only (LUT) profile
  const src = [0, 1, 2].map((i) => cols.map((c) => c[i])); // columns = red, green, blue
  const toSrgb = inv3(SRGB);
  if (!toSrgb) return { kind: 'unsupported', name };
  const matrix = mul3(toSrgb, src);
  return isSrgb(curves, matrix) ? { kind: 'srgb', name } : { kind: 'convert', curves, matrix, name };
}

/** True when converting would change no 8-bit value by more than about half a step. */
function isSrgb(curves, matrix) {
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) if (Math.abs(matrix[i][j] - (i === j ? 1 : 0)) > 0.002) return false;
  for (const c of curves) {
    for (let v = 0; v <= 255; v++) if (Math.abs(linearToSrgb(Math.max(0, c(v / 255))) * 255 - v) > 0.5) return false;
  }
  return true;
}

const fmt = (v) => (Math.abs(v) < 1e-12 ? '0' : v.toFixed(9));

/**
 * Writes the two 1D LUT files for a conversion into dir and returns the FFmpeg filter text
 * (input must be float RGB: gbrpf32le or gbrapf32le).
 */
async function writeFilters(pl, dir) {
  const N = 4096;
  const lin = ['LUT_1D_SIZE ' + N];
  for (let i = 0; i < N; i++) lin.push(pl.curves.map((c) => fmt(c(i / (N - 1)))).join(' '));
  const enc = ['LUT_1D_SIZE ' + N];
  for (let i = 0; i < N; i++) { const v = fmt(linearToSrgb(i / (N - 1))); enc.push(`${v} ${v} ${v}`); }
  const a = path.join(dir, 'icc_in.cube');
  const b = path.join(dir, 'icc_out.cube');
  await fsp.writeFile(a, lin.join('\n') + '\n');
  await fsp.writeFile(b, enc.join('\n') + '\n');
  // colorchannelmixer takes -2..2 per value: a very wide profile (ProPhoto) is split into a smaller matrix and plain gains.
  let k = 1;
  const big = Math.max(...pl.matrix.flat().map(Math.abs));
  while (big / k > 1.99) k *= 2;
  const m = pl.matrix.map((r) => r.map((v) => v / k));
  let mix = `colorchannelmixer=rr=${fmt(m[0][0])}:rg=${fmt(m[0][1])}:rb=${fmt(m[0][2])}:gr=${fmt(m[1][0])}:gg=${fmt(m[1][1])}:gb=${fmt(m[1][2])}:br=${fmt(m[2][0])}:bg=${fmt(m[2][1])}:bb=${fmt(m[2][2])}`;
  for (; k > 1; k /= 2) mix += ',colorchannelmixer=rr=2:gg=2:bb=2';
  // lut1d reads its input clamped to 0..1, which also clips colours outside sRGB (relative colorimetric).
  return `lut1d=file='${esc(a)}':interp=linear,${mix},lut1d=file='${esc(b)}':interp=linear`;
}

const esc = (p) => p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "'\\''");

module.exports = { readPngInfo, readPngIcc, parse, plan, writeFilters, curve, linearToSrgb, srgbToLinear };
