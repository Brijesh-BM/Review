// Segment-based processing engine. A 3-hour movie becomes hundreds of independent segments:
// each one can run in parallel, survive a crash/restart, and be retried on its own.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const cfg = require('./config');
const P = require('./presets');
const pl = require('./pipeline');
const remote = require('./remote');

/**
 * How a restored piece travels to a GPU worker. On your own network: lossless FFV1. Over the internet:
 * H.264 4:4:4 at CRF 12, measured at about 51 dB against the lossless file (no visible difference) and
 * about 12x smaller, which home uploads and Cloudflare tunnels (100 MB limit per upload) can carry.
 */
const transportArgs = () => (remote.compactTransport()
  ? ['-c:v', 'libx264', '-preset', 'faster', '-crf', 12, '-pix_fmt', 'yuv444p', '-g', 48, '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv']
  : ['-c:v', 'ffv1', '-level', '3', '-g', '1', '-slices', '4', '-slicecrc', '0']);
const { run, rmrf, pad, newId, progressParser, safeName, httpError, publicError, withUserMessage } = require('./util');

// ---------- capabilities ----------
let encoderCache = null;
async function testEncode(c, pix, tenBit) {
  try {
    await run(cfg.FFMPEG, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30',
      '-frames:v', 5, '-vf', `format=${pix}`, ...c.args(c.q.high, tenBit), '-f', 'null', '-']);
    return true;
  } catch {
    return false;
  }
}

/**
 * Which encoders really work here. Hardware encoders are compiled into most FFmpeg builds even
 * without the GPU, so each one gets a tiny real test encode: 10-bit first, then 8-bit fallback.
 */
async function availableEncoders() {
  if (encoderCache) return encoderCache;
  const res = {};
  let list = '';
  try {
    list = (await run(cfg.FFMPEG, ['-hide_banner', '-encoders'], { capture: true })).out;
  } catch { /* leave empty */ }
  for (const [k, c] of Object.entries(P.CODECS)) {
    res[k] = new RegExp(`\\s${c.encoder}\\s`).test(list);
    if (!res[k] || !c.hardware) continue;
    if (await testEncode(c, c.pix, true)) continue;
    if (await testEncode(c, 'nv12', false)) {
      Object.assign(c, { pix: 'nv12', tenBit: false, label: c.label.replace('10-bit', '8-bit') });
    } else {
      res[k] = false;
    }
  }
  encoderCache = res;
  return res;
}

function aiBin() {
  return path.join(cfg.AI_DIR, cfg.AI_BIN_NAME);
}
function aiStatus() {
  const bin = aiBin();
  if (!fs.existsSync(bin)) return { available: false, models: [] };
  let models = [];
  try {
    const files = fs.readdirSync(path.join(cfg.AI_DIR, 'models'));
    models = Object.keys(P.AI_MODELS).filter((m) => files.some((f) => f === `${m}.param` || f.startsWith(`${m}-x`)));
  } catch { /* no models dir */ }
  return { available: models.length > 0, models };
}

function rifeBin() {
  return path.join(cfg.RIFE_DIR, cfg.RIFE_BIN_NAME);
}
function rifeStatus() {
  return { available: fs.existsSync(rifeBin()) && fs.existsSync(path.join(cfg.RIFE_DIR, cfg.RIFE_MODEL)), model: cfg.RIFE_MODEL };
}

function workerCount(s) {
  if (s.engine === 'remote') return remote.slots(); // scales with the number of GPU workers online
  if (cfg.WORKERS > 0) return cfg.WORKERS;
  return s.engine === 'ai' ? 2 : 1;
}

// ---------- planning ----------
function makePlan(upload, s, range) {
  const { info, analysis } = upload;
  const fps = info.fps;
  const geo = pl.geometry(info, analysis, s);
  // 2x smooth motion: RIFE (AI) when installed, otherwise FFmpeg minterpolate. Decided once per job.
  const interp = pl.motionFactor(info, s) === 2 ? (rifeStatus().available ? 'rife' : 'minterpolate') : null;
  let segSeconds = { ai: cfg.AI_SEGMENT_SECONDS, remote: cfg.REMOTE_SEGMENT_SECONDS }[s.engine] || cfg.SEGMENT_SECONDS;
  if (interp === 'rife') segSeconds = Math.min(segSeconds, cfg.AI_SEGMENT_SECONDS); // frame folders: keep disk use bounded
  const segFrames = Math.max(1, Math.round(segSeconds * fps));

  let offset = 0;
  let total = info.totalFrames;
  let openEnd = true;
  if (range) {
    offset = Math.min(Math.max(0, Math.round(range.start * fps)), Math.max(0, total - 1));
    total = Math.max(1, Math.min(Math.round(range.duration * fps), total - offset));
    openEnd = false;
  }
  const segments = [];
  for (let start = 0; start < total; start += segFrames) {
    segments.push({ i: segments.length, start, frames: Math.min(segFrames, total - start), status: 'pending' });
  }
  // Fold a tiny tail into the previous segment.
  if (segments.length > 1 && segments[segments.length - 1].frames < fps) {
    const tail = segments.pop();
    segments[segments.length - 1].frames += tail.frames;
  }
  if (openEnd) segments[segments.length - 1].open = true; // decode to the real end of file

  const rateRatio = pl.slotRatio(s, analysis);
  return {
    fps, fpsStr: info.fpsStr, outFps: pl.outFps(info, s, analysis), factor: pl.motionFactor(info, s), rateRatio, interp,
    offsetFrames: offset, totalFrames: total, segSeconds, W: geo.W, H: geo.H, srcW: geo.srcW, srcH: geo.srcH,
    aiScale: s.engine === 'ai' ? pl.aiScale(s, geo) : null, segments,
    // Dust repair on the GPU worker (motion-compensated) instead of the plain median; decided once per job.
    workerDust: workerDust(s) && interp !== 'rife',
    range: range ? { start: offset / fps, duration: total / fps } : null,
  };
}

/** Dust repair runs on the GPU worker when it can: it keeps moving edges, grain and flashes intact. */
function workerDust(s) {
  return s.engine === 'remote' && !!s.dust && !!remote.capabilities().dust;
}

// ---------- one segment ----------
function segPath(job, seg) {
  return path.join(job.workDir, `seg_${pad(seg.i)}.mkv`);
}

/**
 * Runs one segment. ctx = { onSpawn(child), onProgress(sourceFramesDone) }.
 * Each segment starts decoding a few seconds early (pre-roll) and trims those frames,
 * so temporal filters (denoise, colour smoothing, deinterlace) have no visible seams.
 * Counted in slots (see pipeline.js): with inverse telecine 5 source frames give 4 slots.
 */
async function runSegment(job, seg, ctx) {
  const { plan, settings: s, info, analysis } = job;
  const out = segPath(job, seg);
  const tmp = out.replace(/\.mkv$/, '.part.mkv');
  const absStart = plan.offsetFrames + seg.start;
  const ratio = plan.rateRatio || 1;
  const firstSlot = pl.slotAt(absStart, ratio); // from the start of the film, so rounding never adds up
  const slots = Math.max(1, pl.slotAt(absStart + seg.frames, ratio) - firstSlot);
  const useRife = plan.interp === 'rife';
  const restoreFactor = useRife ? 1 : plan.factor; // with RIFE the restore pass stays at one frame per slot
  const seekTo = (slot) => pl.seekSlot(slot, info, s, analysis, cfg.PREROLL_SECONDS, restoreFactor);
  const { ss, lead, trim } = seekTo(firstSlot);
  const outFrames = slots * plan.factor;
  const limit = seg.open ? [] : ['-frames:v', outFrames];
  const input = ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-ss', ss.toFixed(6), '-i', job.source, '-map', '0:v:0', '-an', '-sn', '-dn'];
  const progress = ['-progress', 'pipe:1', '-nostats'];
  const geo = { W: plan.W, H: plan.H };
  const inWork = { onSpawn: ctx.onSpawn, cwd: job.workDir };
  const report = (from, span) => (frac) => ctx.onProgress(seg.frames * (from + span * Math.min(1, frac)));

  const base = path.join(job.workDir, `seg_${pad(seg.i)}`);
  const rawDir = `${base}_raw`;
  const midDir = `${base}_mid`;
  const upDir = `${base}_up`;
  const restored = `${base}_restored.mkv`;
  const cleanup = () => Promise.all([rawDir, midDir, upDir, restored].map(rmrf));

  try {
    if (s.engine === 'classic' && !useRife) {
      // One FFmpeg pass: restore -> Lanczos -> finish -> encode.
      await run(cfg.FFMPEG, [
        ...input, '-vf', pl.classicChain(info, analysis, s, geo, trim, { lead }), '-fps_mode', 'cfr', '-r', plan.outFps, ...limit,
        ...pl.encoderArgs(s), ...progress, tmp,
      ], { ...inWork, onStdout: progressParser((f) => ctx.onProgress(f / plan.factor / ratio)) });
    } else if (s.engine === 'remote' && !useRife) {
      // Restore locally (cheap at source resolution) (lossless, or compact for internet workers), then the GPU worker.
      // Colourising: up to COLOR_CONTEXT extra slots on each side (where the file has them) let the
      // worker steady the colour of this segment's first and last frames; the worker drops them again.
      // Worker dust repair: one neighbour frame on each side, so the segment's first and last frames are repaired too.
      const colour = pl.colorizeActive(s, analysis);
      const dust = !!plan.workerDust;
      const reach = colour ? pl.COLOR_CONTEXT : dust ? 1 : 0;
      const before = Math.min(reach, firstSlot);
      const after = reach && !seg.open ? reach : 0;
      const at = before ? seekTo(firstSlot - before) : { ss, lead, trim };
      const cin = before ? input.map((a, k) => (input[k - 1] === '-ss' ? at.ss.toFixed(6) : a)) : input;
      const want = seg.open ? [] : ['-frames:v', outFrames + (before + after) * plan.factor];
      await run(cfg.FFMPEG, [
        ...cin, '-vf', pl.remotePreChain(info, analysis, s, at.trim, { noDust: dust, lead: at.lead }), '-fps_mode', 'cfr', '-r', plan.outFps, ...want,
        ...transportArgs(), ...progress, restored,
      ], { ...inWork, onStdout: progressParser((f) => report(0, 0.05)(f / outFrames)) });
      let ctxFrames = null;
      if (colour || dust) {
        // Count what was really decoded: near the end of a file there may be fewer frames after the segment.
        const n = await countFrames(restored);
        const head = before * plan.factor;
        const tail = seg.open ? 0 : n - head - outFrames;
        if (tail < 0) throw new Error(`Restore produced ${n} frames, expected at least ${head + outFrames}.`);
        const pins = colour ? await addPinFrames({ file: job.source, info, analysis }, s, restored, firstSlot - before, n, plan.factor, plan.outFps, { ...inWork, noDust: dust }) : {};
        ctxFrames = { head, tail, ...pins };
      }
      await remoteFinish(job, seg, ctx, restored, tmp, seg.open ? 1 : outFrames, report(0.05, 0.95), colour ? ctxFrames : null, dust ? ctxFrames : null);
    } else {
      // Frames-folder path (local AI and/or RIFE smooth motion).
      // A) restore -> RGB PNG frames. With RIFE: half the output rate, plus ONE look-ahead frame from the next
      //    segment, so this segment's last in-between frame is interpolated towards it (seamless joins).
      await fsp.mkdir(rawDir, { recursive: true });
      const want = useRife ? (seg.open ? [] : ['-frames:v', slots + 1]) : limit;
      await run(cfg.FFMPEG, [
        ...input, '-vf', pl.aiPreChain(info, analysis, s, trim, { noInterp: useRife, lead }), '-fps_mode', 'cfr',
        '-r', useRife ? pl.outFps(info, { ...s, motion: 'original' }, analysis) : plan.outFps, ...want, ...progress, path.join(rawDir, '%08d.png'),
      ], { ...inWork, onStdout: progressParser((f) => report(0, 0.05)(f / (slots * restoreFactor))) });
      let framesDir = rawDir;
      let n = (await fsp.readdir(rawDir)).length;
      if (!n) throw new Error('No frames were decoded for this segment.');
      let from = 0.05;

      if (useRife) {
        // B) RIFE: with `count` inputs and -n 2*count, output i sits at time i/2. Keep 2 frames per slot
        //    of this segment (t = 0, 0.5, ... N-0.5); the look-ahead frame is only used for the last in-between.
        const count = n;
        const keepIn = !seg.open && count > slots ? slots : count;
        await fsp.mkdir(midDir, { recursive: true });
        await withDirProgress(midDir, 2 * count, report(from, 0.2), () => run(rifeBin(), [
          '-i', rawDir, '-o', midDir, '-m', path.join(cfg.RIFE_DIR, cfg.RIFE_MODEL), '-n', 2 * count, '-f', '%08d.png',
          ...(cfg.AI_GPU !== 'auto' ? ['-g', cfg.AI_GPU] : []),
        ], { onSpawn: ctx.onSpawn, cwd: cfg.RIFE_DIR }));
        const outs = (await fsp.readdir(midDir)).sort();
        if (outs.length < 2 * keepIn) throw new Error(`RIFE produced ${outs.length} of ${2 * keepIn} frames.`);
        await Promise.all(outs.slice(2 * keepIn).map((f) => fsp.rm(path.join(midDir, f))));
        // RIFE also re-renders the original frames (t = 0, 1, 2...) through its network, which alters them
        // slightly. Put the untouched originals back so only the new in-between frames are AI-made.
        for (let k = 1; k <= keepIn; k++) {
          await fsp.copyFile(path.join(rawDir, `${pad(k, 8)}.png`), path.join(midDir, `${pad(2 * k - 1, 8)}.png`));
        }
        await rmrf(rawDir);
        framesDir = midDir;
        n = 2 * keepIn;
        from += 0.2;
      }

      // C) finish with the chosen engine
      const rest = report(from, 1 - from);
      if (s.engine === 'ai') {
        await aiFinish(job, ctx, framesDir, upDir, n, tmp, rest);
      } else if (s.engine === 'remote') {
        await run(cfg.FFMPEG, [
          '-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-framerate', plan.outFps, '-i', path.join(framesDir, '%08d.png'),
          '-vf', 'scale=out_color_matrix=bt709:out_range=tv:flags=accurate_rnd+full_chroma_int,format=yuv444p',
          ...transportArgs(), restored,
        ], { onSpawn: ctx.onSpawn });
        await rmrf(framesDir);
        // RIFE path: colour (if on) without context frames; the in-between frames are already joined seamlessly.
        const colour = pl.colorizeActive(s, analysis)
          ? { head: 0, tail: 0, ...(await addPinFrames({ file: job.source, info, analysis }, s, restored, firstSlot, n, 2, plan.outFps, inWork)) } : null;
        await remoteFinish(job, seg, ctx, restored, tmp, n, rest, colour);
      } else {
        // classic + RIFE: Lanczos to the target size, finish, encode
        await run(cfg.FFMPEG, [
          '-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-framerate', plan.outFps, '-i', path.join(framesDir, '%08d.png'),
          '-vf', pl.aiPostChain(s, geo), ...pl.encoderArgs(s), ...progress, tmp,
        ], { onSpawn: ctx.onSpawn, onStdout: progressParser((f) => rest(f / n)) });
      }
    }
  } finally {
    await cleanup();
  }
  await fsp.rename(tmp, out);
  const st = await fsp.stat(out);
  return { bytes: st.size };
}

/** Report progress from the number of files a GPU tool has written so far. */
async function withDirProgress(dir, total, onFrac, fn) {
  const poll = setInterval(async () => {
    try { onFrac((await fsp.readdir(dir)).length / total); } catch { /* dir gone */ }
  }, 2000);
  try {
    return await fn();
  } finally {
    clearInterval(poll);
  }
}

/** Local AI: Real-ESRGAN on a folder of frames, then fit/blend/finish/encode. */
async function aiFinish(job, ctx, framesDir, upDir, n, tmp, onFrac) {
  const { plan, settings: s } = job;
  const geo = { W: plan.W, H: plan.H };
  await fsp.mkdir(upDir, { recursive: true });
  // Neural upscale on the GPU (Vulkan: works on AMD, NVIDIA and Intel).
  await withDirProgress(upDir, n, (f) => onFrac(0.9 * f), () => run(aiBin(), [
    '-i', framesDir, '-o', upDir, '-n', s.aiModel, '-s', plan.aiScale, '-f', 'png', '-m', path.join(cfg.AI_DIR, 'models'),
    '-j', '1:2:2', ...(cfg.AI_GPU !== 'auto' ? ['-g', cfg.AI_GPU] : []),
  ], { onSpawn: ctx.onSpawn, cwd: cfg.AI_DIR }));
  const post = pl.aiPostGraph(s, geo);
  if (!post.needsBase) await rmrf(framesDir); // free disk early unless the strength blend needs the originals
  const m = (await fsp.readdir(upDir)).length;
  if (m < n) throw publicError('The AI upscaler did not finish every frame. The graphics card may have run out of memory: try a smaller output size.', `${m} of ${n} frames`);
  // Fit to target, blend with the original (AI strength), shimmer, sharpen, grain, encode.
  const seq = (dir) => ['-framerate', plan.outFps, '-i', path.join(dir, '%08d.png')];
  await run(cfg.FFMPEG, [
    '-hide_banner', '-nostdin', '-y', '-loglevel', 'error', ...seq(upDir), ...(post.needsBase ? seq(framesDir) : []),
    '-filter_complex', post.graph, '-map', '[out]', ...pl.encoderArgs(s), '-progress', 'pipe:1', '-nostats', tmp,
  ], { onSpawn: ctx.onSpawn, onStdout: progressParser((f) => onFrac(0.9 + 0.1 * (f / n))) });
}

/** Frames in a file, counted (not estimated from its duration). */
async function countFrames(file) {
  const { out } = await run(cfg.FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', file], { capture: true });
  const n = parseInt(out, 10);
  if (!Number.isFinite(n)) throw new Error(`Could not count the frames of ${path.basename(file)}.`);
  return n;
}

/**
 * Colour pins (reference keyframes). For the pins whose shot overlaps this worker task, the pinned frames are
 * restored exactly as the segment is (same chain, same neighbours) and put in front of the task's frames, so the
 * worker can find each pinned object on its own frame and follow it through the shot. Returns the extra colour
 * params { keys, pins } (empty when no pin applies); `restored` is rewritten in place.
 *   src: { file, info, analysis }; s: settings; firstSlot: slot of the task's first frame;
 *   count: frames in `restored`; factor: task frames per slot; rate: the task's frame rate.
 */
async function addPinFrames(src, s, restored, firstSlot, count, factor, rate, { onSpawn, noDust = false } = {}) {
  const ratio = pl.slotRatio(s, src.analysis);
  const slotOf = (sec) => pl.slotAt(Math.round(sec * src.info.fps), ratio);
  const endOf = (p) => Math.max(slotOf(p.to), slotOf(p.from) + 1); // a one-frame shot keeps its frame
  const pins = (s.colorPins || []).filter((p) => slotOf(p.from) < firstSlot + count / factor && endOf(p) > firstSlot);
  if (!pins.length) return {};
  const times = [...new Set(pins.map((p) => slotOf(p.t)))]; // one key frame per pinned picture
  const keyFiles = times.map((_, k) => restored.replace(/\.mkv$/, `_key${k}.mkv`));
  const keyed = restored.replace(/\.mkv$/, '_keyed.mkv');
  try {
    for (const [k, f] of keyFiles.entries()) {
      const { ss, lead, trim } = pl.seekSlot(times[k], src.info, s, src.analysis, cfg.PREROLL_SECONDS);
      await run(cfg.FFMPEG, ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-ss', ss.toFixed(6), '-i', src.file, '-map', '0:v:0',
        '-vf', pl.remotePreChain(src.info, src.analysis, s, trim, { noInterp: true, noDust, lead }), '-frames:v', 1, '-c:v', 'ffv1', f], { onSpawn });
    }
    const all = [...keyFiles, restored];
    const graph = all.map((_, k) => `[${k}:v]setsar=1,format=yuv444p[v${k}]`).join(';') +
      `;${all.map((_, k) => `[v${k}]`).join('')}concat=n=${all.length}:v=1:a=0,setpts=N/((${rate})*TB)[out]`;
    await run(cfg.FFMPEG, ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', ...all.flatMap((f) => ['-i', f]),
      '-filter_complex', graph, '-map', '[out]', '-fps_mode', 'cfr', '-r', rate, ...transportArgs(), keyed], { onSpawn });
    const n = await countFrames(keyed);
    if (n !== count + times.length) throw new Error(`Colour pins: expected ${count + times.length} frames, got ${n}.`);
    await fsp.rename(keyed, restored);
  } finally {
    await Promise.all([...keyFiles, keyed].map(rmrf));
  }
  // Shot limits as task frame indices (after the key frames), clipped to the task.
  const idx = (slot) => Math.min(count, Math.max(0, (slot - firstSlot) * factor));
  return {
    keys: times.length,
    pins: pins.map((p) => {
      const kf = slotOf(p.t);
      return {
        key: times.indexOf(kf), x: p.x, y: p.y,
        ...(p.x2 != null ? { x2: p.x2, y2: p.y2 } : {}),
        ...(Array.isArray(p.neg) && p.neg.length ? { neg: p.neg } : {}),
        key_offset: firstSlot - kf,
        color: p.color, from: idx(slotOf(p.from)), to: idx(endOf(p)),
      };
    }),
  };
}

/** NVIDIA GPU worker: upload the restored lossless segment, wait, download the encoded result. colour = context frames or null. */
async function remoteFinish(job, seg, ctx, restored, tmp, frames, onFrac, colour = null, dust = null) {
  const { plan, settings: s } = job;
  const r = await remote.runTask(restored, tmp, pl.remoteParams(s, { W: plan.W, H: plan.H }, plan.outFps, frames, colour, dust), {
    onProgress: onFrac, isCancelled: ctx.isCancelled, avoid: seg.lastWorker,
  }).catch((e) => { seg.lastWorker = e.workerId; throw e; });
  seg.worker = r.worker;
}

// ---------- assembly ----------
async function assemble(job, ctx) {
  const { plan, settings: s, info } = job;
  const list = plan.segments.map((seg) => `file '${segPath(job, seg).replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n');
  const listFile = path.join(job.workDir, 'segments.txt');
  await fsp.writeFile(listFile, list);

  const mkv = s.container === 'mkv';
  const mov = s.container === 'mov';
  const base = safeName(job.name.replace(/\.[^.]+$/, ''));
  const tag = plan.range ? ` [${job.kind === 'clip' ? 'clip' : 'sample'} ${Math.round(plan.range.start)}s]` : '';
  const fileName = `${base} [Revive ${plan.H}p]${tag}.${s.container}`;
  const outDir = path.join(cfg.OUTPUT, job.id);
  await fsp.mkdir(outDir, { recursive: true });
  const outPath = path.join(outDir, fileName);

  // Which audio tracks to keep (empty = all), and whether the sound is changed at all.
  const nTracks = (info.audio || []).length;
  const keep = (s.audioTracks || []).filter((i) => i < nTracks);
  const pick = keep.length && keep.length < nTracks ? keep : null;
  const af = pl.audioActive(s); // sound fixes: apply to every kept track
  const k = pl.driftFactor(s);
  // Where the sound is read. Test clips fold the sync offset and drift fix into the read position, so the clip
  // carries the sound that belongs to its picture; sound that would start before the file becomes silence.
  let aStart = 0;
  let aLead = 0;
  if (plan.range) {
    const want = (plan.range.start - (s.audioOffset || 0)) * k;
    aStart = Math.max(0, want);
    aLead = want < 0 ? -want / k : 0;
  }
  const audioIn = plan.range ? ['-ss', aStart.toFixed(6), '-t', Math.max(0.1, (plan.range.duration - aLead) * k).toFixed(6)] : [];
  let clean = [];
  if (af) {
    // Each track's own start time (relative to where its sound is read) and sample rate, so timing stays exact.
    const { out } = await run(cfg.FFPROBE, ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=start_time,sample_rate', '-of', 'json', job.source], { capture: true });
    const rows = (JSON.parse(out || '{}').streams || []);
    clean = (pick || rows.map((_, i) => i)).flatMap((si, j) => {
      const r = rows[si] || {};
      const t = (Number(r.start_time) || 0) - aStart;
      return [`-filter:a:${j}`, pl.audioFilters(s, t, { rate: Number(r.sample_rate) || 48000, withOffset: !plan.range, lead: aLead })];
    });
  }
  const src = af ? 2 : 1;
  const audioMap = pick ? pick.flatMap((i) => ['-map', `${src}:a:${i}`]) : ['-map', `${src}:a?`];
  const hasDelay = s.audioClean && s.audioClean !== 'off';
  const soundIn = af ? [...(hasDelay ? ['-itsoffset', (-pl.AUDIO_DELAY).toFixed(3)] : []), ...audioIn, '-i', job.source] : [];
  const args = ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listFile, ...audioIn, '-i', job.source,
    ...soundIn, '-map', '0:v:0', ...audioMap, '-c:v', 'copy'];
  if (mov) {
    args.push(...clean, '-c:a', 'pcm_s16le', '-movflags', '+faststart');
  } else if (plan.range) {
    // Test/trimmed clips: a stream copy can only cut audio at packet boundaries, so re-encode for an exact cut.
    args.push(...clean, '-c:a', 'aac', '-b:a', '256k');
    if (!mkv) args.push('-movflags', '+faststart', ...(s.codec.startsWith('hevc') ? ['-tag:v', 'hvc1'] : []));
  } else if (mkv) {
    // Restored sound is stored lossless (FLAC); otherwise the original track is copied untouched.
    args.push('-map', '1:s?', '-map', '1:t?', ...(af ? [...clean, '-c:a', 'flac'] : ['-c:a', 'copy']), '-c:s', 'copy', '-c:t', 'copy', '-max_interleave_delta', '0');
    // mov_text (MP4 subtitles) cannot be stored in MKV: convert those to SRT.
    info.subtitles.forEach((sub, i) => { if (sub.codec === 'mov_text') args.push(`-c:s:${i}`, 'srt'); });
  } else {
    args.push(...clean, '-c:a', 'aac', '-b:a', '320k', '-movflags', '+faststart');
    if (s.codec.startsWith('hevc')) args.push('-tag:v', 'hvc1');
  }
  args.push('-map_metadata', '1', '-map_chapters', plan.range ? '-1' : '1', '-metadata', 'comment=Restored with Revive', outPath);
  await run(cfg.FFMPEG, args, { onSpawn: ctx.onSpawn });
  const st = await fsp.stat(outPath);
  return { path: outPath, name: fileName, size: st.size };
}

// ---------- browser playback copies ----------
// The master file (4K HEVC/AV1 in MKV, maybe HDR) often will not play in a browser. A light H.264 MP4
// (max 1080p, SDR, fast-start) does. Test clips also get a matching "before" clip for the compare player.
let proxyChainP = Promise.resolve();

function proxySize(plan) {
  const k = Math.min(1, 1920 / plan.W, 1080 / plan.H);
  return { W: Math.max(2, Math.round((plan.W * k) / 2) * 2), H: Math.max(2, Math.round((plan.H * k) / 2) * 2) };
}

let hwH264Pick = undefined;
const HW_H264_CANDIDATES = [
  { enc: 'h264_nvenc', args: ['-c:v', 'h264_nvenc', '-preset', 'p5', '-rc', 'constqp', '-qp', 22] },
  { enc: 'h264_qsv', args: ['-c:v', 'h264_qsv', '-global_quality', 22] },
  { enc: 'h264_amf', args: ['-c:v', 'h264_amf', '-quality', 'balanced', '-rc', 'cqp', '-qp_i', 21, '-qp_p', 23] },
  { enc: 'h264_videotoolbox', args: ['-c:v', 'h264_videotoolbox', '-q:v', 62] },
];

/** Probe NVIDIA, Intel, AMD, and Apple hardware H.264 encoders once; return working config or null. */
async function hwH264() {
  if (hwH264Pick !== undefined) return hwH264Pick;
  for (const c of HW_H264_CANDIDATES) {
    try {
      await run(cfg.FFMPEG, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30',
        '-frames:v', 5, '-vf', 'format=nv12', '-c:v', c.enc, '-f', 'null', '-']);
      hwH264Pick = c;
      return c;
    } catch { /* try next */ }
  }
  hwH264Pick = null;
  return null;
}

async function encodeH264(input, vf, out, { onSpawn } = {}) {
  const common = ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', ...input, '-map', '0:v:0', '-map', '0:a:0?', '-vf', vf,
    '-c:a', 'aac', '-b:a', '160k', '-ac', '2', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
    '-color_range', 'tv', '-movflags', '+faststart'];
  const tmp = out + '.part.mp4';
  try {
    const hw = await hwH264();
    if (!hw) throw new Error('no hardware H.264');
    await run(cfg.FFMPEG, [...common, ...hw.args, tmp], { onSpawn });
  } catch (e) {
    if (e.killed) throw e; // stopped on purpose: not a reason to try the other encoder
    await run(cfg.FFMPEG, [...common, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', 20, '-profile:v', 'high', tmp], { onSpawn });
  }
  await fsp.rename(tmp, out);
}

/** Generate a single pre-composited animated before/after wipe clip (works cleanly on mobile/Safari & social sharing). */
async function makeWipeVideo(job, outFile, { onSpawn } = {}) {
  const size = proxySize(job.plan);
  const start = job.plan.range ? job.plan.range.start : Math.min(Math.max(0, job.info.duration * 0.2), Math.max(0, job.info.duration - 6));
  const dur = Math.min(8, job.plan.range ? job.plan.range.duration : job.info.duration - start);
  const afterSeek = job.plan.range ? 0 : start;
  const tmp = outFile + '.part.mp4';
  await run(cfg.FFMPEG, [
    '-hide_banner', '-nostdin', '-y', '-loglevel', 'error',
    '-ss', start.toFixed(6), '-t', dur.toFixed(3), '-i', job.source,
    '-ss', afterSeek.toFixed(6), '-t', dur.toFixed(3), '-i', job.output.path,
    '-filter_complex', pl.wipeFilterGraph(size.W, size.H, dur),
    '-map', '[out]', '-map', '1:a:0?',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-profile:v', 'high',
    '-c:a', 'aac', '-b:a', '160k', '-ac', '2',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv',
    '-movflags', '+faststart', '-shortest', tmp,
  ], { onSpawn });
  await fsp.rename(tmp, outFile);
  return outFile;
}

/** Makes preview.mp4 (and before.mp4 for test clips) next to the output. Runs one at a time. */
function makeProxies(job, { onSpawn } = {}) {
  const task = proxyChainP.then(async () => {
    const dir = path.join(cfg.OUTPUT, job.id);
    const size = proxySize(job.plan);
    await encodeH264(['-i', job.output.path], pl.proxyChain(job.settings, size), path.join(dir, 'preview.mp4'), { onSpawn });
    let before = false;
    if (job.plan.range) {
      await encodeH264(['-ss', job.plan.range.start.toFixed(6), '-t', job.plan.range.duration.toFixed(6), '-i', job.source],
        pl.beforeProxyChain(job.info, job.analysis, job.settings, size), path.join(dir, 'before.mp4'), { onSpawn });
      before = true;
    }
    return { after: 'preview.mp4', before: before ? 'before.mp4' : null, W: size.W, H: size.H };
  });
  proxyChainP = task.catch(() => {});
  return task;
}

// ---------- preview ----------
let previewChain = Promise.resolve();
const previewsGone = new Set(); // deleted accounts: a preview still in the queue must not leave pictures behind

/** Delete the previews of a deleted account. One being made right now is deleted when it is finished. */
async function removePreviews(ownerId) {
  if (!/^[a-f0-9]+$/.test(ownerId)) return;
  previewsGone.add(ownerId);
  await rmrf(path.join(cfg.PREVIEWS, ownerId));
}

/** Renders one frame as a before/after pair of JPEGs, scoped to ownerId so previews stay private. */
function renderPreview(upload, s, time, ownerId = null) {
  const task = previewChain.then(async () => {
    if (previewsGone.has(ownerId)) throw httpError(404, 'Upload not found');
    try {
      return await doPreview(upload, s, time, ownerId);
    } finally {
      if (previewsGone.has(ownerId)) await rmrf(path.join(cfg.PREVIEWS, ownerId));
    }
  })
    .catch((e) => { throw withUserMessage(e, 'This preview could not be made. Try another moment of the video or other settings.'); });
  previewChain = task.catch(() => {});
  return task;
}

/**
 * Colour runs only on the GPU worker. Refuse a job or preview that would colourise but cannot, instead of
 * quietly rendering black and white.
 */
function checkColour(upload, s) {
  if (!pl.colorizeActive(s, upload.analysis)) return;
  const why = upload.analysis?.monochrome && s.colorize === 'auto' ? 'This video is black and white, so it will be colourised. ' : '';
  if (s.engine !== 'remote') {
    throw httpError(400, `${why}Colourisation runs on the NVIDIA GPU worker: choose the GPU worker engine, or set Colourise to Off.`);
  }
  if (!remote.capabilities().colorize) {
    throw httpError(400, `${why}No online GPU worker has colourisation installed (spandrel_extra_arches). Update the worker, or set Colourise to Off.`);
  }
  if ((s.colorPins || []).length && !remote.capabilities().colorPins) {
    throw httpError(400, 'Colour pins need SAM 2 on the GPU worker (pip install "transformers==4.57.1"). Update the worker, or remove the pins.');
  }
}

async function doPreview(upload, s, time, ownerId = null) {
  const { info, analysis } = upload;
  checkColour(upload, s);
  const t0 = Date.now();
  const geo = pl.geometry(info, analysis, s);
  const id = newId();
  const ownerBucket = ownerId && /^[a-f0-9]+$/.test(ownerId) ? ownerId : 'shared';
  const dir = path.join(cfg.PREVIEWS, ownerBucket, id);
  await fsp.mkdir(dir, { recursive: true });
  // Snap to an exact source frame, then decode it the way a render segment would (pre-roll + trim). The
  // "before" and "after" images are therefore the same frame, and "after" is exactly what the render makes:
  // dust, deflicker, colour smoothing and stabilisation all see the same neighbouring frames.
  const t = Math.min(Math.max(0, Number(time) || 0), Math.max(0, info.duration - 0.5));
  const at = Math.round(t * info.fps) / info.fps;
  const { ss, trim } = pl.seekTrim(at, info.fps, cfg.PREROLL_SECONDS);
  const seek = ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-ss', ss.toFixed(6), '-i', upload.file, '-map', '0:v:0'];
  const jpg = ['-frames:v', 1, '-q:v', 2];
  // The restored picture is found the way a render finds it (with inverse telecine: its slot, not the source frame).
  const slot = pl.slotAt(Math.round(at * info.fps), pl.slotRatio(s, analysis));
  const seekTo = (n) => {
    const to = pl.seekSlot(n, info, s, analysis, cfg.PREROLL_SECONDS);
    return { ...to, seek: seek.map((a, k) => (seek[k - 1] === '-ss' ? to.ss.toFixed(6) : a)) };
  };
  const pic = seekTo(slot);

  await run(cfg.FFMPEG, [...seek, '-vf', pl.beforeChain(info, analysis, s, geo, trim), ...jpg, path.join(dir, 'before.jpg')]);
  let engine = s.engine;
  if (engine === 'ai' && !aiStatus().available) engine = 'classic';
  if (engine === 'remote') {
    const restored = path.join(dir, 'restored.mkv');
    const up = path.join(dir, 'upscaled.mkv');
    // Worker dust repair needs the frames either side, exactly as a render segment gives it.
    const dust = workerDust(s);
    const before = dust && slot > 0 ? 1 : 0;
    const p0 = before ? seekTo(slot - before) : pic;
    await run(cfg.FFMPEG, [...p0.seek, '-vf', pl.remotePreChain(info, analysis, s, p0.trim, { noInterp: true, noDust: dust, lead: p0.lead }),
      '-frames:v', 1 + before + (dust ? 1 : 0), '-c:v', 'ffv1', restored]);
    const n = dust ? await countFrames(restored) : 1;
    const around = { head: before, tail: Math.max(0, n - before - 1) };
    const colour = pl.colorizeActive(s, analysis)
      ? { ...around, ...(await addPinFrames(upload, s, restored, slot - before, n, 1, info.fpsStr)) } : null;
    const params = { ...pl.remoteParams(s, geo, info.fpsStr, 1, colour, dust ? around : null), codec: 'hevc', quality: 10 };
    await remote.runTask(restored, up, params);
    await run(cfg.FFMPEG, ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-i', up, '-vf', 'scale=in_color_matrix=bt709:in_range=tv,format=rgb24', ...jpg, path.join(dir, 'after.jpg')]);
    await rmrf(restored);
    await rmrf(up);
  } else if (engine === 'classic') {
    await run(cfg.FFMPEG, [...pic.seek, '-vf', pl.classicPreviewChain(info, analysis, s, geo, pic.trim, { lead: pic.lead }), ...jpg, path.join(dir, 'after.jpg')]);
  } else {
    const src = path.join(dir, 'restored.png');
    const up = path.join(dir, 'upscaled.png');
    await run(cfg.FFMPEG, [...pic.seek, '-vf', pl.aiPreChain(info, analysis, s, pic.trim, { noInterp: true, lead: pic.lead }), '-frames:v', 1, src]);
    await run(aiBin(), ['-i', src, '-o', up, '-n', s.aiModel, '-s', pl.aiScale(s, geo), '-m', path.join(cfg.AI_DIR, 'models'),
      ...(cfg.AI_GPU !== 'auto' ? ['-g', cfg.AI_GPU] : [])], { cwd: cfg.AI_DIR });
    const post = pl.aiPostGraph(s, geo, { preview: true });
    await run(cfg.FFMPEG, ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-i', up, ...(post.needsBase ? ['-i', src] : []),
      '-filter_complex', post.graph, '-map', '[out]', ...jpg, path.join(dir, 'after.jpg')]);
    await rmrf(src);
    await rmrf(up);
  }
  cleanupOldPreviews().catch(() => {});
  return { id, owner: ownerBucket, before: `/previews/${ownerBucket}/${id}/before.jpg`, after: `/previews/${ownerBucket}/${id}/after.jpg`, width: geo.W, height: geo.H, engine, ms: Date.now() - t0, time: Number(at) };
}

async function cleanupOldPreviews() {
  const owners = await fsp.readdir(cfg.PREVIEWS).catch(() => []);
  const cutoff = Date.now() - 2 * 3600 * 1000;
  for (const o of owners) {
    const op = path.join(cfg.PREVIEWS, o);
    const st = await fsp.stat(op).catch(() => null);
    if (!st) continue;
    if (!st.isDirectory()) { continue; }
    const children = await fsp.readdir(op).catch(() => []);
    if (!children.length && st.mtimeMs < cutoff) { await rmrf(op); continue; }
    // Handle both legacy flat previews/<id>/ and owner-scoped previews/<owner>/<id>/
    if (children.includes('before.jpg') || children.includes('after.jpg')) {
      if (st.mtimeMs < cutoff) await rmrf(op);
      continue;
    }
    for (const d of children) {
      const p = path.join(op, d);
      const dst = await fsp.stat(p).catch(() => null);
      if (dst && dst.mtimeMs < cutoff) await rmrf(p);
    }
  }
}

module.exports = { makeProxies, makeWipeVideo, availableEncoders, aiStatus, rifeStatus, workerCount, makePlan, runSegment, segPath, assemble, renderPreview, removePreviews, checkColour };
