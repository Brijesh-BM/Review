// Remote NVIDIA GPU workers (see gpu-worker/). The laptop does decoding, cleanup and colour work,
// a worker does the heavy AI upscale + encode, and segments are spread over every online worker.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { Readable } = require('stream');
const https = require('https');
const tls = require('tls');
const net = require('net');
const { pipeline } = require('stream/promises');
const dns = require('dns').promises;
const cfg = require('./config');
const { isPrivateIp } = require('./notify');
const { newId, httpError, publicError, cleanMessage, writeJson, readJson } = require('./util');

const FILE = path.join(cfg.DATA, 'workers.json');
let workers = [];
const health = new Map(); // id -> { ok, info, error, at }
const active = new Map(); // id -> tasks in flight from this server
const PER_WORKER = 2; // one running on the GPU + one uploading/queued, keeps the GPU busy

async function init() {
  workers = await readJson(FILE, []);
  refreshAll();
  setInterval(refreshAll, 60_000).unref();
}
const save = () => writeJson(FILE, workers);

function view(w) {
  const h = health.get(w.id) || {};
  return {
    id: w.id, name: w.name, url: w.url, enabled: w.enabled, tokenSet: !!w.token,
    encryption: w.certPem ? 'pinned' : w.url.startsWith('https:') ? 'https' : 'none', fingerprint: w.fingerprint || null,
    online: !!h.ok, error: h.error || null, checkedAt: h.at || null, active: active.get(w.id) || 0,
    info: h.info ? { device: h.info.device, gpus: h.info.gpus, engines: h.info.engines, encoders: h.info.encoders, queued: h.info.queued } : null,
  };
}

// ---------- transport: fetch for normal hosts, pinned HTTPS for self-signed workers ----------
const normFp = (s) => String(s || '').toUpperCase().replace(/[^0-9A-F]/g, '').replace(/(..)(?!$)/g, '$1:');

/** Read a server's TLS certificate without trusting it (used once, when the worker is added). */
function peekCertificate(url) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host: u.hostname, port: Number(u.port) || 443, servername: net.isIP(u.hostname) ? undefined : u.hostname, rejectUnauthorized: false }, () => {
      const c = sock.getPeerCertificate(true);
      sock.end();
      if (!c || !c.raw) return reject(new Error('no certificate'));
      const pem = `-----BEGIN CERTIFICATE-----\n${c.raw.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
      resolve({ fingerprint: normFp(c.fingerprint256), pem });
    });
    sock.setTimeout(10_000, () => sock.destroy(new Error('timeout')));
    sock.on('error', reject);
  });
}

/** Minimal response object shared by both transports. */
const wrapFetch = (r) => ({ ok: r.ok, status: r.status, statusText: r.statusText, json: () => r.json(), stream: () => Readable.fromWeb(r.body) });

function pinnedRequest(w, url, { method, headers, json, bodyFile, timeout }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const opts = {
      method, headers: { ...headers }, host: u.hostname, port: Number(u.port) || 443, path: u.pathname + u.search,
      ca: w.certPem, rejectUnauthorized: true, servername: net.isIP(u.hostname) ? undefined : u.hostname,
      // Trust is the pinned certificate itself (not a name or authority); double-check the fingerprint too.
      checkServerIdentity: (host, cert) => (normFp(cert.fingerprint256) === w.fingerprint ? undefined
        : Object.assign(new Error('certificate fingerprint changed'), { code: 'CERT_PIN_MISMATCH' })),
    };
    let size = null;
    if (json) { opts.headers['Content-Type'] = 'application/json'; }
    if (bodyFile) { size = fs.statSync(bodyFile).size; opts.headers['Content-Length'] = size; }
    const req = https.request(opts, (res) => {
      const chunks = [];
      resolve({
        ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, statusText: res.statusMessage,
        json: () => new Promise((ok, bad) => { res.on('data', (c) => chunks.push(c)); res.on('end', () => { try { ok(JSON.parse(Buffer.concat(chunks))); } catch (e) { bad(e); } }); res.on('error', bad); }),
        stream: () => res,
      });
    });
    req.setTimeout(timeout, () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
    req.on('error', reject);
    if (json) req.end(JSON.stringify(json));
    else if (bodyFile) fs.createReadStream(bodyFile).on('error', (e) => req.destroy(e)).pipe(req);
    else req.end();
  });
}

function explain(e) {
  const code = e.code || e.cause?.code || '';
  if (/CERT_PIN_MISMATCH|CERT_SIGNATURE_FAILURE|UNABLE_TO_VERIFY|SELF_SIGNED|CERT_UNTRUSTED|ERR_TLS_CERT/.test(code + e.message)) {
    return 'its certificate does not match the saved fingerprint. If you reinstalled the worker, remove and re-add it; otherwise someone may be intercepting the connection';
  }
  return code || e.message;
}

/** A failure on the worker. Its own words go to the log; users get `reason` if the worker refused a setting with it. */
function workerError(w, detail, reason = null) {
  const why = /out of memory/i.test(detail) ? 'ran out of graphics memory. Try a smaller output size or another model.'
    : 'could not process this. Try again, or choose another model.';
  const plain = `GPU worker "${w.name}" ${why}`;
  return Object.assign(new Error(`GPU worker "${w.name}": ${detail}`), { userMessage: reason ? cleanMessage(`GPU worker "${w.name}": ${reason}`, plain) : plain });
}

async function call(w, p, { method = 'GET', json, bodyFile, timeout = 30_000 } = {}) {
  const url = w.url.replace(/\/+$/, '') + p;
  const headers = { Authorization: `Bearer ${w.token}` };
  let r;
  try {
    if (w.certPem) {
      r = await pinnedRequest(w, url, { method, headers, json, bodyFile, timeout });
    } else {
      if (json) headers['Content-Type'] = 'application/json';
      const body = json ? JSON.stringify(json) : bodyFile ? Readable.toWeb(fs.createReadStream(bodyFile)) : undefined;
      r = wrapFetch(await fetch(url, { method, headers, body, duplex: bodyFile ? 'half' : undefined, signal: AbortSignal.timeout(timeout) }));
    }
  } catch (e) {
    const msg = `GPU worker "${w.name}" unreachable: ${explain(e)}`;
    // Take it out of rotation right away; the periodic health check brings it back when it answers.
    if (p !== '/health') health.set(w.id, { ...(health.get(w.id) || {}), ok: false, error: msg, at: Date.now() });
    throw Object.assign(new Error(msg), { userMessage: `GPU worker "${w.name}" did not answer. It may be switched off or restarting: try again in a minute.` });
  }
  if (!r.ok) {
    let detail = r.statusText;
    try { detail = (await r.json()).detail || detail; } catch { /* not json */ }
    throw workerError(w, `${r.status} ${detail}`, r.status < 500 && typeof detail === 'string' ? detail : null);
  }
  return r;
}

async function check(w) {
  try {
    const info = await (await call(w, '/health', { timeout: 15_000 })).json();
    if (info.service !== 'revive4k-worker') throw new Error('this URL is not a Revive GPU worker');
    health.set(w.id, { ok: true, info, at: Date.now() });
  } catch (e) {
    health.set(w.id, { ok: false, error: e.message, at: Date.now() });
  }
  return view(w);
}
const refreshAll = () => Promise.all(workers.map(check)).catch(() => {});
// Offline workers are re-checked often so they rejoin quickly after a restart.
setInterval(() => workers.filter((w) => !health.get(w.id)?.ok).forEach(check), 15_000).unref();

async function add({ url, token, name, fingerprint }) {
  let u;
  try {
    u = new URL(String(url || '').trim());
    if (!/^https?:$/.test(u.protocol)) throw new Error();
  } catch {
    throw httpError(400, 'Enter the worker address, e.g. https://203.0.113.10:7860');
  }
  if (!token || String(token).length < 8) throw httpError(400, 'Enter the worker token (shown when the worker was set up)');
  const w = { id: newId(), name: String(name || u.host).slice(0, 60), url: u.origin + u.pathname.replace(/\/+$/, ''), token: String(token).trim(), enabled: true };
  const fp = normFp(fingerprint);
  if (cfg.BLOCK_PRIVATE_WORKERS) {
    const h = u.hostname;
    if (net.isIP(h)) {
      if (isPrivateIp(h)) throw httpError(400, 'Private or loopback worker addresses are blocked on this server.');
    } else {
      const addrs = await dns.lookup(h, { all: true }).catch(() => []);
      if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) {
        throw httpError(400, 'Worker hostname resolves to a private or unreachable address.');
      }
    }
  }
  if (fp) {
    if (u.protocol !== 'https:') throw httpError(400, 'A certificate fingerprint only applies to https:// addresses.');
    if (fp.length !== 95) throw httpError(400, 'The fingerprint should be 64 hex characters (32 pairs), as printed by the worker.');
    let cert;
    try { cert = await peekCertificate(w.url); } catch (e) { throw httpError(400, `Could not reach ${u.host} over HTTPS: ${e.code || e.message}`); }
    if (cert.fingerprint !== fp) {
      throw httpError(400, 'The worker\'s certificate does not match that fingerprint. Copy it again from the worker window. If it is correct, something between you and the worker is intercepting the connection.');
    }
    Object.assign(w, { fingerprint: fp, certPem: cert.pem });
  } else if (u.protocol === 'https:') {
    // No fingerprint: the certificate must be publicly trusted (e.g. behind Caddy or a Cloudflare tunnel).
    try {
      await fetch(w.url + '/health', { method: 'HEAD', signal: AbortSignal.timeout(10_000) });
    } catch (e) {
      const code = e.cause?.code || '';
      if (/SELF_SIGNED|UNABLE_TO_VERIFY|CERT/.test(code)) {
        throw httpError(400, 'This worker uses its own certificate. Paste the fingerprint it printed when it started.');
      }
    }
  }
  workers.push(w);
  await save();
  return check(w);
}

async function remove(id) {
  workers = workers.filter((w) => w.id !== id);
  health.delete(id);
  await save();
}

async function test(id) {
  const w = workers.find((x) => x.id === id);
  if (!w) throw httpError(404, 'Worker not found');
  return check(w);
}

const online = () => workers.filter((w) => w.enabled && health.get(w.id)?.ok);

// Addresses on this computer or the local network: there, lossless pieces travel quickly.
const LOCAL_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[::1\]$|\[f[cd]|[^.]+$|.+\.(local|lan|home|internal)$)/i;
const hostOf = (w) => { try { return new URL(w.url).hostname; } catch { return ''; } };
/** True when restored pieces should be sent compressed: some worker is reached over the internet. */
function compactTransport() {
  if (cfg.REMOTE_TRANSPORT === 'lossless') return false;
  if (cfg.REMOTE_TRANSPORT === 'compact') return true;
  return online().some((w) => !LOCAL_HOST.test(hostOf(w)));
}
// Cloudflare (quick tunnels and free plans) refuses any single upload over 100 MB.
const CLOUDFLARE_LIMIT = 100 * 1000 * 1000;

function supports(w, engine, model, faces = false, colorModel = null, pins = false, dust = false, lossless = false) {
  const info = health.get(w.id)?.info;
  const engines = info?.engines;
  const e = engines?.[engine];
  if (!(e && e.available && e.models.some((m) => m.id === model) && (!faces || e.faces))) return false;
  if (dust && !engines.dust?.available) return false;
  if (lossless && !(info.encoders || []).includes('ffv1')) return false; // lossless still images (newer workers)
  if (!colorModel) return true;
  const c = engines.colorize; // older workers have no colour stage
  return !!(c && c.available && c.models.some((m) => m.id === colorModel) && (!pins || c.pins));
}
const needs = (params) => [params.engine, params.model, params.face > 0, params.colorize ? params.color_model : null, !!params.keys, !!params.dust, params.codec === 'ffv1'];

/** Everything the online workers can do, merged, for the Studio UI. */
function capabilities() {
  const out = { workers: online().length, spandrel: new Map(), seedvr2: new Map(), gpus: [] };
  for (const w of online()) {
    const info = health.get(w.id).info;
    out.gpus.push(...(info.gpus.length ? info.gpus.map((g) => `${g.name} (${g.vram_gb} GB)`) : [`${info.device.toUpperCase()} only`]));
    for (const k of ['spandrel', 'seedvr2']) {
      const e = info.engines[k];
      if (e?.available) e.models.forEach((m) => out[k].set(m.id, m.label));
    }
  }
  return {
    workers: out.workers, gpus: out.gpus,
    faces: online().some((w) => health.get(w.id).info.engines.spandrel?.faces),
    faceModels: [...new Set(online().flatMap((w) => health.get(w.id).info.engines.spandrel?.face_models || (health.get(w.id).info.engines.spandrel?.faces ? ['gfpgan'] : [])))],
    colorize: online().some((w) => health.get(w.id).info.engines.colorize?.available),
    colorPins: online().some((w) => health.get(w.id).info.engines.colorize?.pins),
    maskPreview: online().some((w) => (health.get(w.id).info.features || []).includes('mask_preview') && health.get(w.id).info.engines.colorize?.pins),
    singleFramePins: online().some((w) => (health.get(w.id).info.features || []).includes('single_frame_pins')),
    dust: online().some((w) => health.get(w.id).info.engines.dust?.available),
    lossless: online().some((w) => (health.get(w.id).info.encoders || []).includes('ffv1')),
    models: [
      ...[...out.seedvr2].map(([id, label]) => ({ engine: 'seedvr2', id, label })),
      ...[...out.spandrel].map(([id, label]) => ({ engine: 'spandrel', id, label })),
    ],
  };
}

function slots() {
  return Math.max(1, online().length * PER_WORKER);
}

function lease(engine, model, avoid, faces = false, colorModel = null, pins = false, dust = false, lossless = false) {
  const pool = online().filter((w) => supports(w, engine, model, faces, colorModel, pins, dust, lossless));
  if (!pool.length) {
    const extra = [faces && 'face restoration', colorModel && (pins ? 'colourisation with colour pins (SAM 2)' : 'colourisation'), dust && 'dust repair',
      lossless && 'lossless image output (copy the new worker files)']
      .filter(Boolean).join(' and ');
    throw publicError(`No online GPU worker offers ${engine}/${model}${extra ? ` with ${extra}` : ''}. Check Revive > GPU workers.`);
  }
  // Never hand a segment straight back to the worker that just failed it, unless it is the only one.
  const others = pool.filter((x) => x.id !== avoid);
  const w = (others.length ? others : pool).reduce((a, b) => ((active.get(b.id) || 0) < (active.get(a.id) || 0) ? b : a));
  active.set(w.id, (active.get(w.id) || 0) + 1);
  return { w, release: () => active.set(w.id, Math.max(0, (active.get(w.id) || 1) - 1)) };
}

/**
 * Upload a restored segment, let the worker upscale + encode it, download the result.
 * ctx: { onProgress(0..1), isCancelled(), avoid (worker id that failed last time) }
 */
async function runTask(localIn, localOut, params, ctx = {}) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Ride out short outages (worker restarting, network blip) instead of failing the segment at once.
  for (let waited = 0; !online().some((x) => supports(x, ...needs(params))) && waited < cfg.REMOTE_OUTAGE_SECONDS * 1000; waited += 5000) {
    if (ctx.isCancelled && ctx.isCancelled()) throw Object.assign(new Error('cancelled'), { killed: true });
    if (waited % 15_000 === 0) await refreshAll();
    await sleep(5000);
  }
  const [engine, model, faces, colorModel, pins, dust, lossless] = needs(params);
  const { w, release } = lease(engine, model, ctx.avoid, faces, colorModel, pins, dust, lossless);
  const tid = newId();
  try {
    const size = (await fsp.stat(localIn)).size;
    if (size > CLOUDFLARE_LIMIT && /(^|\.)(trycloudflare\.com|cfargotunnel\.com)$/i.test(hostOf(w))) {
      throw publicError(`GPU worker "${w.name}": this piece is ${Math.round(size / 1e6)} MB, but Cloudflare tunnels refuse uploads over 100 MB. `
        + 'Set REMOTE_TRANSPORT=compact, or shorten REMOTE_SEGMENT_SECONDS.');
    }
    await call(w, `/tasks/${tid}/input`, { method: 'PUT', bodyFile: localIn, timeout: 3_600_000 });
    await call(w, `/tasks/${tid}/start`, { method: 'POST', json: params });
    let misses = 0;
    for (;;) {
      if (ctx.isCancelled && ctx.isCancelled()) throw Object.assign(new Error('cancelled'), { killed: true });
      await sleep(1500);
      let t;
      try {
        t = await (await call(w, `/tasks/${tid}`, { timeout: 20_000 })).json();
        misses = 0;
      } catch (e) {
        if (++misses >= 5) throw e; // worker gone: the segment is retried on another worker
        continue;
      }
      if (ctx.onProgress) ctx.onProgress(t.progress || 0);
      if (t.status === 'done') break;
      if (t.status === 'error') throw workerError(w, String(t.error));
      if (t.status === 'cancelled') throw publicError(`GPU worker "${w.name}" cancelled the task.`);
    }
    const r = await call(w, `/tasks/${tid}/output`, { timeout: 3_600_000 });
    await pipeline(r.stream(), fs.createWriteStream(localOut));
    return { worker: w.id };
  } catch (e) {
    e.workerId = w.id;
    throw e;
  } finally {
    release();
    call(w, `/tasks/${tid}`, { method: 'DELETE', timeout: 10_000 }).catch(() => {});
  }
}

/** Interactive ~1s SAM 2 single-frame mask preview forwarded to a capable worker. Returns { png: Buffer, coverage }. */
async function predictMask(imageBuf, prompt) {
  const pool = online().filter((w) => {
    const info = health.get(w.id)?.info;
    return (info?.features || []).includes('mask_preview') && info?.engines?.colorize?.pins;
  });
  if (!pool.length) throw httpError(501, 'No online GPU worker supports interactive mask preview.');
  const w = pool.reduce((a, b) => ((active.get(b.id) || 0) < (active.get(a.id) || 0) ? b : a));
  const r = await call(w, '/pins/mask', {
    method: 'POST',
    json: { image_b64: imageBuf.toString('base64'), prompt },
    timeout: 60_000,
  });
  const chunks = [];
  for await (const c of r.stream()) chunks.push(c);
  return { png: Buffer.concat(chunks) };
}

module.exports = { init, list: () => workers.map(view), add, remove, test, capabilities, slots, online, compactTransport, runTask, refreshAll, predictMask };
