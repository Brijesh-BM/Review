// Learns render speed and file size from finished jobs, so estimates come from this machine's real numbers.
const path = require('path');
const cfg = require('./config');
const P = require('./presets');
const { writeJson, readJson } = require('./util');

const FILE = path.join(cfg.DATA, 'stats.json');
const KEEP = 300;
let records = [];
let saveChain = Promise.resolve();

async function init() {
  records = await readJson(FILE, []);
}

/** What makes two renders comparable for speed: the expensive parts of the pipeline. */
function speedKey(s, plan) {
  return [s.engine, s.engine === 'ai' ? s.aiModel : s.engine === 'remote' ? `${s.remoteEngine}/${s.remoteModel}` : '-',
    s.engine === 'remote' ? '-' : s.codec, plan.interp || '-', s.stabilize ? 'stab' : '-', s.faceRestore > 0 ? 'face' : '-'].join('|');
}
/** What makes two renders comparable for size: how the encoder spends bits. */
const sizeKey = (s) => [s.codec === 'hevc_amf' && s.engine === 'remote' ? 'hevc_nvenc' : s.codec, s.quality, s.grain].join('|');

/** Called when a job finishes. */
function record(job) {
  const { plan, settings: s } = job;
  if (!job.output || !job.processingSeconds || job.processingSeconds < 1) return;
  const frames = plan.totalFrames;
  const outFrames = frames * (plan.factor || 1);
  // video bytes only: segments, excluding audio
  const videoBytes = plan.segments.reduce((a, g) => a + (g.bytes || 0), 0) || job.output.size;
  records.push({
    at: Date.now(), uploadId: job.uploadId, kind: job.kind,
    speedKey: speedKey(s, plan), sizeKey: sizeKey(s),
    outPixels: plan.W * plan.H, srcPixels: plan.srcW * plan.srcH,
    frames, segments: plan.segments.length, seconds: job.processingSeconds,
    engine: s.engine,
    bytesPerUnit: videoBytes / ((plan.W * plan.H) ** SIZE_EXP * outFrames),
    settingsHash: JSON.stringify([speedKey(s, plan), sizeKey(s), s.target, s.profile, s.denoise, s.deblock]),
  });
  records = records.slice(-KEEP);
  saveChain = saveChain.then(() => writeJson(FILE, records)).catch(() => {});
}

// Bigger frames compress better per pixel: size grows ~ pixels^0.8 (keeps 1080p tests honest for 4K).
const SIZE_EXP = 0.8;
// Speed: AI engines work at the source size (fixed 4x upscale); Classic work grows with the output size.
const costPixels = (engine, src, out) => (engine === 'classic' ? out : src);

// Fixed costs that do not scale with length: starting each segment (process start + 5 s lead-in decode)
// and joining the segments at the end. Without this, a 3-second test clip makes a movie look much slower.
const SEG_OVERHEAD = 2.5;
const JOB_OVERHEAD = 1.5;
/** Frames per second of real work, with the fixed costs taken out. */
const coreFps = (r) => r.frames / Math.max(0.25 * r.seconds, r.seconds - SEG_OVERHEAD * r.segments - JOB_OVERHEAD);

const median = (a) => { const v = [...a].sort((x, y) => x - y); return v.length ? v[v.length >> 1] : null; };

/**
 * Estimate render time and output size for a plan. Uses, in order: a test clip of this very video with the
 * same settings, similar past renders (scaled by output pixels), then a rough built-in guess.
 */
function estimate(upload, s, plan) {
  const frames = plan.totalFrames;
  const outPixels = plan.W * plan.H;
  const outFrames = frames * (plan.factor || 1);
  const sk = speedKey(s, plan);
  const hash = JSON.stringify([sk, sizeKey(s), s.target, s.profile, s.denoise, s.deblock]);

  // ---- time
  let fps = null;
  let timeBasis = 'rough guess (no past renders like this yet: run a test clip)';
  const same = records.filter((r) => r.uploadId === upload.id && r.settingsHash === hash).slice(-3);
  if (same.length) {
    fps = median(same.map(coreFps));
    timeBasis = 'measured on this video';
  } else {
    const similar = records.filter((r) => r.speedKey === sk).slice(-20);
    if (similar.length) {
      // Cost grows roughly with the number of pixels the AI/scaler produces.
      const mine = costPixels(s.engine, plan.srcW * plan.srcH, outPixels);
      fps = median(similar.map((r) => coreFps(r) * (costPixels(r.engine, r.srcPixels, r.outPixels) / mine)));
      timeBasis = `from ${similar.length} similar render${similar.length > 1 ? 's' : ''} on this setup`;
    }
  }
  if (!fps) {
    // Built-in rough figures (source frames/s at 4K output) for this kind of laptop; scaled by pixels.
    const at4k = { classic: P.CODECS[s.codec]?.hardware ? 15 : 1.4, ai: 0.25, remote: 3 }[s.engine] || 1;
    const ref = s.engine === 'classic' ? (3840 * 2160) / outPixels : (720 * 480) / (plan.srcW * plan.srcH); // AI figures are for SD sources
    fps = (at4k * ref) / (plan.interp === 'rife' ? 1.6 : 1);
  }

  // ---- size
  let bpp = null;
  let sizeBasis = 'rough guess';
  // Size depends heavily on the picture (grain and noise cost bits), so this video's own renders come first.
  const sameSize = records.filter((r) => r.uploadId === upload.id && r.sizeKey === sizeKey(s)).slice(-5);
  const sizeRecs = records.filter((r) => r.sizeKey === sizeKey(s)).slice(-20);
  if (sameSize.length) {
    bpp = median(sameSize.map((r) => r.bytesPerUnit));
    sizeBasis = 'measured on this video';
  } else if (sizeRecs.length) {
    bpp = median(sizeRecs.map((r) => r.bytesPerUnit));
    sizeBasis = 'from other videos (size depends a lot on the picture: a test clip measures it)';
  }
  if (!bpp) {
    // ~24 Mbit/s for 4K at 24 fps (HEVC, high), adjusted per codec/quality/grain
    const base = { archive: 40, high: 24, balanced: 14 }[s.quality] * ({ hevc: 1, av1: 0.75, h264: 1.7, hevc_amf: 1.35, hevc_nvenc: 1.35 }[s.codec] || 1);
    bpp = ((base * 1e6) / 8 / 24 / (3840 * 2160) ** SIZE_EXP) * [1, 1.12, 1.35][s.grain || 0];
  }
  const audioBytes = (upload.info.audio || []).length * 32_000 * (frames / upload.info.fps); // ~256 kbit/s per track
  return {
    seconds: frames / fps + SEG_OVERHEAD * plan.segments.length + JOB_OVERHEAD,
    bytes: bpp * outPixels ** SIZE_EXP * outFrames + audioBytes,
    timeBasis, sizeBasis,
  };
}

module.exports = { init, record, estimate };
