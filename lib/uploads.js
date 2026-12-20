// Resumable chunked uploads: each chunk streams straight to disk (no 16 MB RAM buffer), enforces max size
// and per-user quotas, runs video analysis asynchronously (no Cloudflare 524 timeouts), and cleans up stale partials.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const cfg = require('./config');
const auth = require('./auth');
const { newId, httpError, writeJson, readJson, rmrf } = require('./util');
const { analyze, generateFilmstrip, detectShots } = require('./probe');

const cache = new Map();
const saveChains = new Map();
const analyzingIds = new Set();

const dirOf = (id) => path.join(cfg.UPLOADS, id);
const metaFile = (id) => path.join(dirOf(id), 'meta.json');
const filmstripFile = (id) => path.join(dirOf(id), 'filmstrip.jpg');
const shotsFile = (id) => path.join(dirOf(id), 'shots.json');

async function load(id) {
  if (!/^[a-f0-9]{16}$/.test(id)) throw httpError(404, 'Upload not found');
  if (cache.has(id)) return cache.get(id);
  const m = await readJson(metaFile(id), null);
  if (!m) throw httpError(404, 'Upload not found');
  cache.set(id, m);
  return m;
}

function save(m) {
  const prev = saveChains.get(m.id) || Promise.resolve();
  const next = prev.then(() => writeJson(metaFile(m.id), m)).catch(() => {});
  saveChains.set(m.id, next);
  return next;
}

function view(m) {
  const received = m.received.reduce((a, b) => a + b, 0);
  return {
    id: m.id, owner: m.owner || null, name: m.name, size: m.size, chunkSize: m.chunkSize, chunks: m.chunks, createdAt: m.createdAt,
    complete: m.complete, analyzing: !!m.analyzing, error: m.error || null,
    receivedChunks: received,
    received: m.complete ? undefined : m.received.join(''),
    hasFilmstrip: !!m.hasFilmstrip,
    info: m.info || null, analysis: m.analysis || null,
  };
}

/** Total disk bytes claimed by a user's uploads (for optional QUOTA_GB_PER_USER). */
async function userBytes(ownerId) {
  const ids = await fsp.readdir(cfg.UPLOADS).catch(() => []);
  let total = 0;
  for (const id of ids) {
    try {
      const m = await load(id);
      if (m.owner === ownerId) total += m.size || 0;
    } catch { /* ignore */ }
  }
  return total;
}

async function create({ name, size }, owner) {
  size = Number(size);
  if (!name || !Number.isFinite(size) || size <= 0) throw httpError(400, 'name and size are required');
  const maxBytes = cfg.MAX_UPLOAD_GB * 2 ** 30;
  if (size > maxBytes) throw httpError(413, `Video exceeds the ${cfg.MAX_UPLOAD_GB} GB upload limit.`);
  if (cfg.QUOTA_GB_PER_USER > 0 && owner) {
    const used = await userBytes(owner);
    if (used + size > cfg.QUOTA_GB_PER_USER * 2 ** 30) {
      throw httpError(413, `Storage quota exceeded (${cfg.QUOTA_GB_PER_USER} GB per user). Delete old videos first.`);
    }
  }
  const id = newId();
  const ext = (path.extname(String(name)).toLowerCase().match(/^\.[a-z0-9]{1,8}$/) || ['.bin'])[0];
  const chunks = Math.ceil(size / cfg.CHUNK_SIZE);
  const m = {
    id, owner, name: String(name).slice(0, 255), size, chunkSize: cfg.CHUNK_SIZE, chunks,
    received: new Array(chunks).fill(0), complete: false, createdAt: Date.now(), updatedAt: Date.now(), file: 'source' + ext,
  };
  await fsp.mkdir(dirOf(id), { recursive: true });
  await fsp.writeFile(path.join(dirOf(id), m.file), '');
  cache.set(id, m);
  await save(m);
  return view(m);
}

/** Streams incoming chunk bytes straight to disk at the exact byte offset (low RAM usage). */
async function writeChunk(id, index, req) {
  const m = await load(id);
  index = Number(index);
  if (m.complete) throw httpError(409, 'Upload already complete');
  if (!Number.isInteger(index) || index < 0 || index >= m.chunks) throw httpError(400, 'Bad chunk index');
  const expected = index === m.chunks - 1 ? m.size - index * m.chunkSize : m.chunkSize;
  const baseOffset = index * m.chunkSize;

  const fh = await fsp.open(path.join(dirOf(id), m.file), 'r+');
  let len = 0;
  try {
    for await (const c of req) {
      if (len + c.length > expected) throw httpError(400, 'Chunk too large');
      let off = 0;
      while (off < c.length) {
        const { bytesWritten } = await fh.write(c, off, c.length - off, baseOffset + len + off);
        off += bytesWritten;
      }
      len += c.length;
    }
  } finally {
    await fh.close();
  }
  if (len !== expected) throw httpError(400, `Chunk ${index} incomplete (${len}/${expected} bytes)`);
  m.received[index] = 1;
  m.updatedAt = Date.now();
  save(m);
  return { index, receivedChunks: m.received.reduce((a, b) => a + b, 0) };
}

async function runAnalysis(m) {
  const src = path.join(dirOf(m.id), m.file);
  try {
    const { info, analysis } = await analyze(src);
    Object.assign(m, { info, analysis, complete: true, error: null });
    await save(m);
    // Generate visual filmstrip & shot markers in the background (best-effort).
    generateFilmstrip(src, info, filmstripFile(m.id)).then(async () => {
      m.hasFilmstrip = true;
      await save(m);
    }).catch(() => {});
    detectShots(src, info).then((s) => writeJson(shotsFile(m.id), s)).catch(() => {});
  } catch (e) {
    m.error = e.message;
  } finally {
    m.analyzing = false;
    analyzingIds.delete(m.id);
    await save(m);
  }
}

/** Finalize upload. Async by default (never trips proxy timeouts); pass sync=true when a caller wants inline completion. */
async function complete(id, { sync = false } = {}) {
  const m = await load(id);
  if (m.complete) return view(m);
  const missing = m.received.indexOf(0);
  if (missing !== -1) throw httpError(400, `Chunk ${missing} has not been uploaded yet`);
  if (m.analyzing || analyzingIds.has(m.id)) return view(m);
  m.analyzing = true;
  m.error = null;
  analyzingIds.add(m.id);
  await save(m);
  if (sync) {
    await runAnalysis(m);
    if (!m.complete) throw httpError(422, 'Could not read this video: ' + (m.error || 'unknown error'));
    return view(m);
  }
  setImmediate(() => runAnalysis(m));
  return view(m);
}

async function get(id) {
  const m = await load(id);
  return { ...view(m), file: path.join(dirOf(id), m.file) };
}

async function getShots(id) {
  const m = await load(id);
  if (!m.complete) throw httpError(400, 'Upload is not complete');
  const existing = await readJson(shotsFile(m.id), null);
  if (existing) return existing;
  const s = await detectShots(path.join(dirOf(m.id), m.file), m.info);
  await writeJson(shotsFile(m.id), s);
  return s;
}

async function getFilmstrip(id) {
  const m = await load(id);
  if (!m.complete) throw httpError(400, 'Upload is not complete');
  const f = filmstripFile(m.id);
  try {
    await fsp.access(f);
    return f;
  } catch {
    await generateFilmstrip(path.join(dirOf(m.id), m.file), m.info, f);
    m.hasFilmstrip = true;
    await save(m);
    return f;
  }
}

/** Videos visible to this user: their own, or everyone's for an admin (unless STRICT_PRIVACY=1). */
async function list(user) {
  const ids = await fsp.readdir(cfg.UPLOADS).catch(() => []);
  const out = [];
  for (const id of ids) {
    try {
      const m = await load(id);
      if (auth.canAccessOwner(user, m.owner)) out.push(view(m));
    } catch { /* ignore broken entries */ }
  }
  return out.sort((a, b) => b.createdAt - a.createdAt).map((u) => ({ ...u, received: undefined }));
}

async function remove(id) {
  await load(id);
  cache.delete(id);
  await rmrf(dirOf(id));
}

async function removeAllForUser(ownerId) {
  const ids = await fsp.readdir(cfg.UPLOADS).catch(() => []);
  for (const id of ids) {
    try {
      const m = await load(id);
      if (m.owner === ownerId) {
        cache.delete(id);
        await rmrf(dirOf(id));
      }
    } catch { /* ignore */ }
  }
}

/** Clean up abandoned partial uploads (and expired uploads when RETENTION_DAYS > 0). */
async function cleanupStale(isSourceInUse = () => false) {
  const ids = await fsp.readdir(cfg.UPLOADS).catch(() => []);
  const now = Date.now();
  const incompleteMs = cfg.INCOMPLETE_UPLOAD_HOURS * 3600e3;
  const retentionMs = cfg.RETENTION_DAYS > 0 ? cfg.RETENTION_DAYS * 86400e3 : 0;
  for (const id of ids) {
    try {
      const m = await load(id);
      const age = now - (m.updatedAt || m.createdAt || now);
      if (!m.complete && !m.analyzing && age > incompleteMs) {
        cache.delete(id);
        await rmrf(dirOf(id));
      } else if (retentionMs && m.complete && age > retentionMs && !isSourceInUse(id)) {
        cache.delete(id);
        await rmrf(dirOf(id));
      }
    } catch { /* ignore */ }
  }
}

/** Videos uploaded before accounts existed belong to the first admin. */
async function adoptOrphans(ownerId) {
  const ids = await fsp.readdir(cfg.UPLOADS).catch(() => []);
  for (const id of ids) {
    try {
      const m = await load(id);
      if (!m.owner) { m.owner = ownerId; await save(m); }
    } catch { /* ignore broken entries */ }
  }
}

module.exports = {
  create, writeChunk, complete, get, list, remove, removeAllForUser, adoptOrphans,
  getShots, getFilmstrip, cleanupStale, userBytes,
};
