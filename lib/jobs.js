// Render queue: several jobs at once, sharing capacity fairly between users. State is saved to disk
// after every segment, so stopping the server (or a power cut) only loses the segments in flight.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const cfg = require('./config');
const auth = require('./auth');
const quota = require('./quota');
const P = require('./presets');
const engine = require('./engine');
const uploads = require('./uploads');
const remote = require('./remote');
const notify = require('./notify');
const stats = require('./stats');
const { newId, httpError, userMessage, withUserMessage, cleanMessage, writeJson, readJson, shared, rmrf } = require('./util');

const FAILED = {
  render: 'This part of the video could not be rendered. Press Retry: finished parts are kept.',
  assemble: 'The finished parts could not be joined into one file. Press Retry: finished parts are kept.',
  proxy: 'The playback copy could not be made. You can still download the finished video.',
  wipe: 'The before/after clip could not be made. The finished video is not affected.',
};

const jobs = [];
quota.register({ bytes: (ownerId) => jobs.reduce((sum, j) => sum + (j.owner === ownerId ? j.output?.size || 0 : 0), 0) });
const live = new Map(); // id -> { children:Set, partial:Map, runStart, runBase }
const running = new Map(); // job id -> segments running now
const saveTimers = new Map();
const saveChains = new Map();
const jobFile = (id) => path.join(cfg.JOBS_DIR, `${id}.json`);
const listeners = new Set(); // SSE subscribers

function emitUpdate(jobId) {
  for (const fn of listeners) {
    try { fn(jobId); } catch { /* ignore */ }
  }
}

/** Per-job atomic write: updating one segment only rewrites that job's small file, never all jobs. */
function saveJob(job, now = false) {
  const id = job.id;
  clearTimeout(saveTimers.get(id));
  const doSave = () => {
    saveTimers.delete(id);
    const prev = saveChains.get(id) || Promise.resolve();
    // A deleted job is never written again, whatever of it was still finishing.
    const next = prev.then(() => (jobs.includes(job) ? writeJson(jobFile(id), job) : null)).catch((e) => console.error(`save job ${id} failed`, e.message));
    saveChains.set(id, next);
    emitUpdate(id);
    return next;
  };
  if (now) return doSave();
  saveTimers.set(id, setTimeout(doSave, 800));
}

function saveAllNow() {
  return Promise.all(jobs.map((j) => saveJob(j, true)));
}

function liveOf(job) {
  if (!live.has(job.id)) live.set(job.id, { children: new Set(), partial: new Map(), runStart: 0, runBase: 0 });
  return live.get(job.id);
}

/** For onSpawn: remember a process of this job, so that it can be stopped. */
function track(job) {
  const L = liveOf(job);
  return (c) => { L.children.add(c); c.on('close', () => L.children.delete(c)); };
}

function doneFrames(job) {
  return job.plan.segments.reduce((a, s) => a + (s.status === 'done' ? s.frames : 0), 0);
}

function view(job) {
  const L = live.get(job.id);
  const total = job.plan.totalFrames;
  let done = doneFrames(job);
  if (L) for (const v of L.partial.values()) done += v;
  done = Math.min(done, total);
  let fps = 0;
  let eta = null;
  let etaBasis = null;
  if (job.status === 'processing' && L && L.runStart) {
    const elapsed = (Date.now() - L.runStart) / 1000;
    if (elapsed > 20 && done > L.runBase) {
      fps = (done - L.runBase) / elapsed;
      eta = (total - done) / fps;
      etaBasis = 'measured';
    }
  }
  if (eta == null && job.estimate && ['queued', 'processing'].includes(job.status)) {
    eta = job.estimate.seconds * (1 - (total ? done / total : 0));
    etaBasis = 'estimated';
  }
  // Expected final size from the real size of finished segments (video) once there is one.
  const doneSegs = job.plan.segments.filter((g) => g.status === 'done' && g.bytes);
  const segFrames = doneSegs.reduce((a, g) => a + g.frames, 0);
  const expectedBytes = segFrames ? (doneSegs.reduce((a, g) => a + g.bytes, 0) / segFrames) * total : job.estimate ? job.estimate.bytes : null;
  let progress = total ? done / total : 0;
  if (job.status === 'assembling') progress = 0.995;
  if (job.status === 'done') progress = 1;
  const code = { pending: 'p', running: 'r', done: 'd', error: 'e' };
  return {
    id: job.id, owner: job.owner || null, name: job.name, kind: job.kind, uploadId: job.uploadId, status: job.status, error: job.error || null,
    settings: job.settings, createdAt: job.createdAt, startedAt: job.startedAt || null, finishedAt: job.finishedAt || null,
    info: { width: job.info.width, height: job.info.height, fps: job.info.fps, duration: job.info.duration },
    plan: { W: job.plan.W, H: job.plan.H, outFps: job.plan.outFps, interp: job.plan.interp || null, totalFrames: total, segSeconds: job.plan.segSeconds, segments: job.plan.segments.length, range: job.plan.range },
    segMap: job.plan.segments.map((s) => code[s.status] || 'p').join(''),
    framesDone: Math.round(done), progress, fps, eta, etaBasis, expectedBytes, expectedBasis: segFrames ? 'measured' : 'estimated', processingSeconds: job.processingSeconds || 0,
    output: job.output ? { name: job.output.name, size: job.output.size } : null,
    proxy: job.proxy ? { status: job.proxy.status, before: !!job.proxy.before, W: job.proxy.W, H: job.proxy.H, error: job.proxy.error || null } : null,
    wipe: job.wipe ? { status: job.wipe.status, error: job.wipe.error || null } : null,
  };
}

async function init() {
  for (const d of [cfg.DATA, cfg.UPLOADS, cfg.WORK, cfg.OUTPUT, cfg.PREVIEWS, cfg.JOBS_DIR]) await fsp.mkdir(d, { recursive: true });
  const loaded = [];
  // One-time migration from legacy single jobs.json -> per-job atomic files.
  const legacy = await readJson(cfg.JOBS_FILE, null);
  if (Array.isArray(legacy) && legacy.length) {
    for (const j of legacy) {
      if (j && j.id && !fs.existsSync(jobFile(j.id))) await writeJson(jobFile(j.id), j);
    }
    await fsp.rename(cfg.JOBS_FILE, cfg.JOBS_FILE + '.migrated').catch(() => {});
  }
  const files = await fsp.readdir(cfg.JOBS_DIR).catch(() => []);
  for (const f of files) {
    if (!/^[a-f0-9]+\.json$/.test(f)) continue;
    const j = await readJson(path.join(cfg.JOBS_DIR, f), null);
    if (j && j.id) loaded.push(j);
  }
  loaded.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  for (const j of loaded) {
    if (['processing', 'assembling'].includes(j.status)) j.status = 'queued'; // interrupted: resume
    j.error = cleanMessage(j.error, FAILED.render); // versions before the beta stored the raw error
    if (j.proxy) j.proxy.error = cleanMessage(j.proxy.error, FAILED.proxy);
    if (j.wipe) j.wipe.error = cleanMessage(j.wipe.error, FAILED.wipe);
    if (j.proxy && j.proxy.status === 'making') j.proxy = null; // interrupted: can be requested again
    if (j.wipe && j.wipe.status === 'making') j.wipe = null;
    if (['done', 'cancelled'].includes(j.status)) { jobs.push(j); continue; } // segments already cleaned up
    for (const s of j.plan.segments) {
      if (s.status === 'running') s.status = 'pending';
      if (s.status === 'done' && !fs.existsSync(engine.segPath(j, s))) s.status = 'pending';
    }
    jobs.push(j);
  }
  await saveAllNow();
  tick();
}

async function create({ uploadId, settings, range }, owner) {
  const up = await uploads.get(uploadId);
  if (!up.complete) throw httpError(400, 'Upload is not complete yet');
  const s = P.normalizeSettings(settings);
  if (s.engine === 'ai' && !engine.aiStatus().available) throw httpError(400, 'The AI engine is not installed. Run scripts\\install-ai-engine.ps1 (or .sh) or choose the Classic engine.');
  if (s.engine === 'remote' && s.faceRestore > 0 && s.remoteEngine === 'spandrel' && !remote.capabilities().faces) {
    throw httpError(400, 'No online GPU worker has face restoration installed (facexlib). Turn face restoration off or update the worker.');
  }
  if (s.engine === 'remote' && !remote.capabilities().models.some((m) => m.engine === s.remoteEngine && m.id === s.remoteModel)) {
    throw httpError(400, 'No online GPU worker offers this model. Add or start a worker on the GPU workers page.');
  }
  engine.checkColour(up, s);
  const enc = await engine.availableEncoders();
  if (s.engine !== 'remote' && !enc[s.codec]) throw httpError(400, `Encoder ${P.CODECS[s.codec].encoder} is not available in your FFmpeg build.`);
  let kind = 'full';
  if (range) {
    const start = Math.max(0, Math.min(Number(range.start) || 0, Math.max(0, up.info.duration - 1)));
    const maxDur = Math.max(1, up.info.duration - start);
    const dur = Math.min(maxDur, Math.max(1, Number(range.duration) || 20));
    range = { start, duration: dur };
    kind = dur <= 30 ? 'sample' : 'clip';
  }
  const plan = engine.makePlan(up, s, range);
  const estimate = stats.estimate(up, s, plan);
  // Pre-flight disk check: ensure room for segments + final output.
  try {
    const st = await fsp.statfs(cfg.DATA);
    const free = st.bavail * st.bsize;
    const minNeed = Math.max(100 * 2 ** 20, estimate.bytes * 2.1);
    if (free < minNeed && estimate.bytes > 10 * 2 ** 20) {
      throw httpError(507, `Not enough disk space (free: ${(free / 2 ** 30).toFixed(1)} GB, estimated need: ${(minNeed / 2 ** 30).toFixed(1)} GB). Free space or render a shorter clip.`);
    }
  } catch (e) {
    if (e.status === 507) throw e;
  }
  const id = newId();
  const job = {
    id, owner: up.owner || owner || null, uploadId, name: up.name, source: up.file, info: up.info, analysis: up.analysis, settings: s,
    kind, status: 'queued', createdAt: Date.now(),
    workDir: path.join(cfg.WORK, id),
    plan,
    estimate,
  };
  jobs.push(job); // the scheduler puts test clips first
  await saveJob(job, true);
  tick();
  return view(job);
}

function find(id) {
  const j = jobs.find((x) => x.id === id);
  if (!j) throw httpError(404, 'Job not found');
  return j;
}

/** Throws 404 (not 403) when the job belongs to someone else, so other users' jobs stay invisible. */
function assertAccess(id, user) {
  const j = find(id);
  if (!auth.canAccessOwner(user, j.owner)) throw httpError(404, 'Job not found');
  return j;
}

function adoptOrphans(ownerId) {
  for (const j of jobs) if (!j.owner) { j.owner = ownerId; saveJob(j, true); }
}

function killAll(job) {
  const L = live.get(job.id);
  if (!L) return;
  for (const c of L.children) {
    c.killedByUs = true;
    try { c.kill(); } catch { /* already gone */ }
  }
}

const runningCount = (job) => running.get(job.id) || 0;

/** Stop the job's render clock (idempotent): adds the elapsed time to processingSeconds. */
function stopClock(job) {
  const L = live.get(job.id);
  if (L && L.runStart) {
    job.processingSeconds = (job.processingSeconds || 0) + (Date.now() - L.runStart) / 1000;
    L.runStart = 0;
    L.partial.clear();
  }
}

function pause(id) {
  const j = find(id);
  if (!['queued', 'processing'].includes(j.status)) throw httpError(409, `Cannot pause a ${j.status} job`);
  j.status = 'paused';
  killAll(j);
  if (!runningCount(j)) stopClock(j);
  saveJob(j, true);
  tick();
  return view(j);
}

function resume(id) {
  const j = find(id);
  if (!['paused', 'error'].includes(j.status)) throw httpError(409, `Cannot resume a ${j.status} job`);
  for (const s of j.plan.segments) if (s.status === 'error') { s.status = 'pending'; s.retries = 0; }
  j.status = 'queued';
  j.error = null;
  j.finishedAt = null;
  saveJob(j, true);
  tick();
  return view(j);
}

async function cancel(id) {
  const j = find(id);
  if (['done', 'cancelled'].includes(j.status)) return view(j);
  j.status = 'cancelled';
  killAll(j);
  if (!runningCount(j)) { stopClock(j); await rmrf(j.workDir); } // otherwise cleaned when its segments stop
  await saveJob(j, true);
  tick();
  return view(j);
}

async function remove(id) {
  const j = find(id);
  if (runningCount(j) || ['processing', 'assembling'].includes(j.status)) throw httpError(409, 'Cancel the job before deleting it');
  // Out of the list before the first await: a second delete arriving meanwhile gets a 404, and never a stale index.
  jobs.splice(jobs.indexOf(j), 1);
  await erase(j);
}

const eraseFiles = (job) => Promise.all([rmrf(job.workDir), rmrf(path.join(cfg.OUTPUT, job.id))]);

/** Delete the record and files of a job that is already out of the list. */
async function erase(job) {
  killAll(job); // a playback copy or wipe export may still be running
  clearTimeout(saveTimers.get(job.id));
  saveTimers.delete(job.id);
  await saveChains.get(job.id); // a write under way would put the record back
  saveChains.delete(job.id);
  await fsp.rm(jobFile(job.id), { force: true }).catch(() => {});
  await eraseFiles(job);
  live.delete(job.id);
  emitUpdate(job.id);
}

/** What was still running for a job when it was deleted has stopped: remove what it left behind. */
const sweep = (job) => (jobs.includes(job) ? null : eraseFiles(job));

/** For a deleted account. Jobs being rendered go too: their record now, and files still in use as soon as they stop. */
async function removeAllForUser(ownerId) {
  const mine = jobs.filter((j) => j.owner === ownerId);
  for (const j of mine) { // all out of the queue first, so that stopping one does not start the next
    jobs.splice(jobs.indexOf(j), 1);
    if (j.status !== 'done') j.status = 'cancelled';
  }
  await Promise.all(mine.map(erase));
  tick();
}

async function cleanupExpired() {
  if (!(cfg.RETENTION_DAYS > 0)) return;
  const cutoff = Date.now() - cfg.RETENTION_DAYS * 86400e3;
  const old = jobs.filter((j) => ['done', 'cancelled', 'error'].includes(j.status) && (j.finishedAt || j.createdAt) < cutoff);
  for (const j of old) await remove(j.id).catch(() => {});
}

function outputPath(id) {
  const j = find(id);
  if (j.status !== 'done' || !j.output) throw httpError(404, 'Output not ready');
  return j.output;
}

function sourceInUse(uploadId) {
  return jobs.some((j) => j.uploadId === uploadId && ['queued', 'processing', 'assembling', 'paused'].includes(j.status));
}

// ---------------------------------------------------------------- scheduler
// Several jobs run at once and share capacity. Capacity comes in pools: "local" (this computer's
// GPU/CPU) and "remote" (GPU workers). Whenever a slot frees up, the next segment is taken from the
// next *user* in rotation (fair share), test clips first. Each job keeps its own engine limit too
// (Classic 1 segment at a time, local AI 2, GPU worker = 2 per online worker).
let ownerTurn = 0;
const poolOf = (job) => (job.settings.engine === 'remote' ? 'remote' : 'local');
const poolSize = (pool) => (pool === 'remote' ? remote.slots() : cfg.LOCAL_SLOTS);
const poolUsed = (pool) => jobs.reduce((a, j) => a + (poolOf(j) === pool ? runningCount(j) : 0), 0);
const hasPending = (j) => j.plan.segments.some((s) => s.status === 'pending');

function pickSegment(pool) {
  const ready = jobs.filter((j) => j.status === 'processing' && poolOf(j) === pool && hasPending(j)
    && runningCount(j) < engine.workerCount(j.settings));
  if (!ready.length) return null;
  const byAge = (a, b) => a.createdAt - b.createdAt;
  // 1) test clips first: they are short and someone is waiting to judge settings
  let job = ready.filter((j) => j.kind === 'sample').sort(byAge)[0];
  // 2) otherwise fair share: rotate over users, oldest job first within a user
  if (!job) {
    const owners = [...new Set(ready.map((j) => j.owner || ''))].sort();
    const owner = owners[ownerTurn++ % owners.length];
    job = ready.filter((j) => (j.owner || '') === owner).sort(byAge)[0];
  }
  return { job, seg: job.plan.segments.find((s) => s.status === 'pending') };
}

function startJob(job) {
  job.status = 'processing';
  job.startedAt = job.startedAt || Date.now();
  job.error = null;
  fs.mkdirSync(job.workDir, { recursive: true });
  const L = liveOf(job);
  L.runStart = Date.now();
  L.runBase = doneFrames(job);
}

function launch(job, seg) {
  const L = liveOf(job);
  seg.status = 'running';
  running.set(job.id, runningCount(job) + 1);
  engine.runSegment(job, seg, {
    onSpawn: track(job),
    onProgress: (f) => L.partial.set(seg.i, Math.min(f, seg.frames)),
    isCancelled: () => job.status !== 'processing',
  })
    .then((r) => {
      seg.status = 'done';
      seg.bytes = r.bytes;
    })
    .catch((e) => {
      if (job.status !== 'processing' || e.killed) {
        seg.status = 'pending';
        return;
      }
      seg.retries = (seg.retries || 0) + 1;
      console.error(`[${job.id}] segment ${seg.i} failed (try ${seg.retries}): ${e.message}`);
      if (seg.retries < (job.settings.engine === 'remote' ? 4 : 2)) { // remote: another worker may take over
        seg.status = 'pending';
      } else {
        seg.status = 'error';
        job.status = 'error';
        job.error = `Segment ${seg.i + 1} failed: ${userMessage(e, FAILED.render)}`;
        job.finishedAt = Date.now(); // 'ended at' for done and failed jobs
        killAll(job);
        notify.jobEnded(job);
      }
    })
    .finally(async () => {
      L.partial.delete(seg.i);
      running.set(job.id, runningCount(job) - 1);
      if (job.status !== 'processing' && !runningCount(job)) {
        stopClock(job);
        if (job.status === 'cancelled') await rmrf(job.workDir);
        await sweep(job);
      }
      saveJob(job);
      tick();
    });
}

/** Browser playback copy (and "before" clip for test/trimmed clips), made in the background. */
function startProxy(job) {
  if (job.status !== 'done' || (job.proxy && ['making', 'ready'].includes(job.proxy.status))) return view(job);
  job.proxy = { status: 'making' };
  saveJob(job, true);
  engine.makeProxies(job, { onSpawn: track(job) })
    .then((p) => { job.proxy = { status: 'ready', ...p }; })
    .catch((e) => { job.proxy = { status: 'failed', error: userMessage(e, FAILED.proxy) }; console.error(`[${job.id}] playback copy failed: ${e.message}`); })
    .finally(async () => { await sweep(job); saveJob(job, true); });
  return view(job);
}

/** Shareable animated before/after wipe clip (MP4) for social/demo export. */
async function ensureWipeVideo(job) {
  if (job.status !== 'done') throw httpError(404, 'Output not ready');
  const out = path.join(cfg.OUTPUT, job.id, 'wipe.mp4');
  return shared(`wipe:${out}`, () => makeWipe(job, out));
}

async function makeWipe(job, out) {
  if (fs.existsSync(out)) return out;
  job.wipe = { status: 'making' };
  saveJob(job, true);
  try {
    await engine.makeWipeVideo(job, out, { onSpawn: track(job) });
    job.wipe = { status: 'ready' };
    saveJob(job, true);
    return out;
  } catch (e) {
    withUserMessage(e, FAILED.wipe);
    job.wipe = { status: 'failed', error: userMessage(e) };
    await sweep(job);
    saveJob(job, true);
    throw e;
  }
}

function finishJob(job) {
  job.status = 'assembling';
  saveJob(job, true);
  engine.assemble(job, { onSpawn: track(job) })
    .then(async (out) => {
      if (job.status !== 'assembling') return;
      job.output = out;
      job.status = 'done';
      job.finishedAt = Date.now();
      await rmrf(job.workDir);
      if (job.kind === 'sample') startProxy(job); // test clips: playable + comparable right away
    })
    .catch((e) => {
      if (job.status === 'assembling') {
        job.status = 'error';
        console.error(`[${job.id}] joining the parts failed: ${e.message}`);
        job.error = userMessage(e, FAILED.assemble);
        job.finishedAt = Date.now();
      }
    })
    .finally(async () => {
      stopClock(job); // render time is final from here on
      if (job.status === 'done') stats.record(job); // teaches the estimator this machine's real speed and file sizes
      if (job.status === 'cancelled') await rmrf(job.workDir);
      await sweep(job);
      if (['done', 'error'].includes(job.status)) notify.jobEnded(job);
      await saveJob(job, true);
      tick();
    });
}

function tick() {
  // 1) start queued jobs while there is room (test clips first, then oldest)
  const activeCount = jobs.filter((j) => ['processing', 'assembling'].includes(j.status)).length;
  const queued = jobs.filter((j) => j.status === 'queued')
    .sort((a, b) => (a.kind === 'sample' ? 0 : 1) - (b.kind === 'sample' ? 0 : 1) || a.createdAt - b.createdAt);
  const starting = queued.slice(0, Math.max(0, cfg.MAX_ACTIVE_JOBS - activeCount));
  starting.forEach((j) => { startJob(j); saveJob(j, true); });

  // 2) fill every free slot, fairly
  for (const pool of ['local', 'remote']) {
    while (poolUsed(pool) < poolSize(pool)) {
      const pick = pickSegment(pool);
      if (!pick) break;
      launch(pick.job, pick.seg);
    }
  }

  // 3) a job whose segments are all done gets assembled
  for (const j of jobs) {
    if (j.status === 'processing' && !runningCount(j) && j.plan.segments.every((s) => s.status === 'done')) finishJob(j);
  }
}

function proxyFile(id, which) {
  const j = find(id);
  const name = j.proxy && j.proxy.status === 'ready' && j.proxy[which];
  if (!name) throw httpError(404, 'Playback copy not ready');
  return path.join(cfg.OUTPUT, j.id, name);
}

function shutdown() {
  for (const j of jobs) {
    if (['processing', 'assembling'].includes(j.status)) killAll(j);
  }
  return saveAllNow();
}

module.exports = {
  startProxy: (id) => startProxy(find(id)), ensureWipeVideo: (id) => ensureWipeVideo(find(id)),
  proxyFile, init, create, assertAccess, adoptOrphans,
  list: (user) => jobs.filter((j) => auth.canAccessOwner(user, j.owner)).map(view),
  get: (id) => view(find(id)), pause, resume, cancel, remove, removeAllForUser, cleanupExpired,
  outputPath, sourceInUse, shutdown,
  onUpdate: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
};
