// Resumable chunked uploads: each chunk is written at its offset, progress is saved to disk,
// so a 40 GB movie upload can be resumed after a browser crash or network drop.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const cfg = require('./config');
const { newId, httpError, writeJson, readJson, rmrf } = require('./util');
const { analyze } = require('./probe');

const cache = new Map();
const saveChains = new Map();

const dirOf = (id) => path.join(cfg.UPLOADS, id);
const metaFile = (id) => path.join(dirOf(id), 'meta.json');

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
    info: m.info || null, analysis: m.analysis || null,
  };
}

async function create({ name, size }, owner) {
  size = Number(size);
  if (!name || !Number.isFinite(size) || size <= 0) throw httpError(400, 'name and size are required');
  const id = newId();
  const ext = (path.extname(String(name)).toLowerCase().match(/^\.[a-z0-9]{1,8}$/) || ['.bin'])[0];
  const chunks = Math.ceil(size / cfg.CHUNK_SIZE);
  const m = {
    id, owner, name: String(name).slice(0, 255), size, chunkSize: cfg.CHUNK_SIZE, chunks,
    received: new Array(chunks).fill(0), complete: false, createdAt: Date.now(), file: 'source' + ext,
  };
  await fsp.mkdir(dirOf(id), { recursive: true });
  await fsp.writeFile(path.join(dirOf(id), m.file), '');
  cache.set(id, m);
  await save(m);
  return view(m);
}

async function writeChunk(id, index, req) {
  const m = await load(id);
  index = Number(index);
  if (m.complete) throw httpError(409, 'Upload already complete');
  if (!Number.isInteger(index) || index < 0 || index >= m.chunks) throw httpError(400, 'Bad chunk index');
  const expected = index === m.chunks - 1 ? m.size - index * m.chunkSize : m.chunkSize;

  const parts = [];
  let len = 0;
  for await (const c of req) {
    len += c.length;
    if (len > expected) throw httpError(400, 'Chunk too large');
    parts.push(c);
  }
  if (len !== expected) throw httpError(400, `Chunk ${index} incomplete (${len}/${expected} bytes)`);
  const buf = Buffer.concat(parts, len);

  const fh = await fsp.open(path.join(dirOf(id), m.file), 'r+');
  try {
    let off = 0;
    while (off < len) {
      const { bytesWritten } = await fh.write(buf, off, len - off, index * m.chunkSize + off);
      off += bytesWritten;
    }
  } finally {
    await fh.close();
  }
  m.received[index] = 1;
  save(m);
  return { index, receivedChunks: m.received.reduce((a, b) => a + b, 0) };
}

async function complete(id) {
  const m = await load(id);
  if (m.complete) return view(m);
  const missing = m.received.indexOf(0);
  if (missing !== -1) throw httpError(400, `Chunk ${missing} has not been uploaded yet`);
  if (m.analyzing) return view(m);
  m.analyzing = true;
  m.error = null;
  try {
    const { info, analysis } = await analyze(path.join(dirOf(id), m.file));
    Object.assign(m, { info, analysis, complete: true });
  } catch (e) {
    m.error = e.message;
    throw httpError(422, 'Could not read this video: ' + e.message);
  } finally {
    m.analyzing = false;
    await save(m);
  }
  return view(m);
}

async function get(id) {
  const m = await load(id);
  return { ...view(m), file: path.join(dirOf(id), m.file) };
}

/** Videos visible to this user: their own, or everyone's for an admin. */
async function list(user) {
  const ids = await fsp.readdir(cfg.UPLOADS).catch(() => []);
  const out = [];
  for (const id of ids) {
    try {
      const m = await load(id);
      if (user.role === 'admin' || m.owner === user.id) out.push(view(m));
    } catch { /* ignore broken entries */ }
  }
  return out.sort((a, b) => b.createdAt - a.createdAt).map((u) => ({ ...u, received: undefined }));
}

async function remove(id) {
  await load(id);
  cache.delete(id);
  await rmrf(dirOf(id));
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

module.exports = { create, writeChunk, complete, get, list, remove, adoptOrphans };
