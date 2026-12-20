// Render queue: several jobs at once, sharing capacity fairly between users. State is saved to disk
// after every segment, so stopping the server (or a power cut) only loses the segments in flight.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const cfg = require('./config');
const P = require('./presets');
const engine = require('./engine');
const uploads = require('./uploads');
const remote = require('./remote');
const notify = require('./notify');
const stats = require('./stats');
const { newId, httpError, writeJson, readJson, rmrf } = require('./util');

const jobs = [];
const live = new Map(); // id -> { children:Set, partial:Map, runStart, runBase }
const running = new Map(); // job id -> segments running now
let saveTimer = null;

let saveChain = Promise.resolve();
function save(now = false) {
  clearTimeout(saveTimer);
  // Saves are serialised: two overlapping renames onto jobs.json fail on Windows.
  const doSave = () => (saveChain = saveChain.then(() => writeJson(cfg.JOBS_FILE, jobs)).catch((e) => console.error('save failed', e.message)));
  if (now) return doSave();
  saveTimer = setTimeout(doSave, 800);
}

function liveOf(job) {
  if (!live.has(job.id)) live.set(job.id, { children: new Set(), partial: new Map(), runStart: 0, runBase: 0 });
  return live.get(job.id);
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
  };
}

async function init() {
  for (const d of [cfg.DATA, cfg.UPLOADS, cfg.WORK, cfg.OUTPUT, cfg.PREVIEWS]) await fsp.mkdir(d, { recursive: true });
  const saved = await readJson(cfg.JOBS_FILE, []);
  for (const j of saved) {
    if (['processing', 'assembling'].includes(j.status)) j.status = 'queued'; // interrupted: resume
    if (j.proxy && j.proxy.status === 'making') j.proxy = null; // interrupted: can be requested again
    if (['done', 'cancelled'].includes(j.status)) { jobs.push(j); continue; } // segments already cleaned up
    for (const s of j.plan.segments) {
      if (s.status === 'running') s.status = 'pending';
      if (s.status === 'done' && !fs.existsSync(engine.segPath(j, s))) s.status = 'pending';
    }
    jobs.push(j);
  }
  save(true);
  tick();
}

async function create({ uploadId, settings, range }, owner) {
  const up = await uploads.get(uploadId);
  if (!up.complete) throw httpError(400, 'Upload is not complete yet');
  const s = P.normalizeSettings(settings);
  if (s.engine === 'ai' && !engine.aiStatus().available) throw httpError(400, 'The AI engine is not installed. Run scripts\\install-ai-engine.ps1 or choose the Classic engine.');
  if (s.engine === 'remote' && s.faceRestore > 0 && s.remoteEngine === 'spandrel' && !remote.capabilities().faces) {
    throw httpError(400, 'No online GPU worker has face restoration installed (facexlib). Turn face restoration off or update the worker.');
  }
  if (s.engine === 'remote' && !remote.capabilities().models.some((m) => m.engine === s.remoteEngine && m.id === s.remoteModel)) {
    throw httpError(400, 'No online GPU worker offers this model. Add or start a worker on the GPU workers page.');
  }
  engine.checkColour(up, s);
  const enc = await engine.availableEncoders();
  if (s.engine !== 'remote' && !enc[s.codec]) throw httpError(400, `Encoder ${P.CODECS[s.codec].encoder} is not available in your FFmpeg build.`);
  if (range) {
    range = { start: Math.max(0, Number(range.start) || 0), duration: Math.min(120, Math.max(1, Number(range.duration) || 20)) };
  }
  const id = newId();
  const job = {
    id, owner: up.owner || owner || null, uploadId, name: up.name, source: up.file, info: up.info, analysis: up.analysis, settings: s,
    kind: range ? 'sample' : 'full', status: 'queued', createdAt: Date.now(),
    workDir: path.join(cfg.WORK, id),
    plan: engine.makePlan(up, s, range),
  };
  job.estimate = stats.estimate(up, s, job.plan); // shown until the job has measured its own speed
  jobs.push(job); // the scheduler puts test clips first
  save(true);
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
  if (user.role !== 'admin' && j.owner !== user.id) throw httpError(404, 'Job not found');
  return j;
}

function adoptOrphans(ownerId) {
  let changed = false;
  for (const j of jobs) if (!j.owner) { j.owner = ownerId; changed = true; }
  if (changed) save(true);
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
  save(true);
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
  save(true);
  tick();
  return view(j);
}

async function cancel(id) {
  const j = find(id);
  if (['done', 'cancelled'].includes(j.status)) return view(j);
  j.status = 'cancelled';
  killAll(j);
  if (!runningCount(j)) { stopClock(j); await rmrf(j.workDir); } // otherwise cleaned when its segments stop
  save(true);
  tick();
  return view(j);
}

async function remove(id) {
  const j = find(id);
  if (runningCount(j) || ['processing', 'assembling'].includes(j.status)) throw httpError(409, 'Cancel the job before deleting it');
  await rmrf(j.workDir);
  await rmrf(path.join(cfg.OUTPUT, j.id));
  jobs.splice(jobs.indexOf(j), 1);
  live.delete(j.id);
  save(true);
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
    onSpawn: (c) => { L.children.add(c); c.on('close', () => L.children.delete(c)); },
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
        job.error = `Segment ${seg.i + 1} failed: ${e.message}`;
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
      }
      save();
      tick();
    });
}

/** Browser playback copy (and "before" clip for test clips), made in the background. */
function startProxy(job) {
  if (job.status !== 'done' || (job.proxy && ['making', 'ready'].includes(job.proxy.status))) return view(job);
  job.proxy = { status: 'making' };
  save(true);
  engine.makeProxies(job)
    .then((p) => { job.proxy = { status: 'ready', ...p }; })
    .catch((e) => { job.proxy = { status: 'failed', error: e.message }; console.error(`[${job.id}] playback copy failed: ${e.message}`); })
    .finally(() => save(true));
  return view(job);
}

function finishJob(job) {
  const L = liveOf(job);
  job.status = 'assembling';
  save(true);
  engine.assemble(job, { onSpawn: (c) => { L.children.add(c); c.on('close', () => L.children.delete(c)); } })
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
        job.error = e.message;
        job.finishedAt = Date.now();
      }
    })
    .finally(async () => {
      stopClock(job); // render time is final from here on
      if (job.status === 'done') stats.record(job); // teaches the estimator this machine's real speed and file sizes
      if (job.status === 'cancelled') await rmrf(job.workDir);
      if (['done', 'error'].includes(job.status)) notify.jobEnded(job);
      save(true);
      tick();
    });
}

function tick() {
  // 1) start queued jobs while there is room (test clips first, then oldest)
  const activeCount = jobs.filter((j) => ['processing', 'assembling'].includes(j.status)).length;
  const queued = jobs.filter((j) => j.status === 'queued')
    .sort((a, b) => (a.kind === 'sample' ? 0 : 1) - (b.kind === 'sample' ? 0 : 1) || a.createdAt - b.createdAt);
  queued.slice(0, Math.max(0, cfg.MAX_ACTIVE_JOBS - activeCount)).forEach(startJob);
  if (queued.length && activeCount < cfg.MAX_ACTIVE_JOBS) save(true);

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

module.exports = { startProxy: (id) => startProxy(find(id)), proxyFile, init, create, assertAccess, adoptOrphans, list: (user) => jobs.filter((j) => user.role === 'admin' || j.owner === user.id).map(view), get: (id) => view(find(id)), pause, resume, cancel, remove, outputPath, sourceInUse };
