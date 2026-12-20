// Revive server: zero npm dependencies, needs Node 18+ and FFmpeg on PATH.
const dns = require('dns');
dns.setDefaultResultOrder('ipv4first'); // avoids broken IPv6 paths to remote GPU workers / tunnels
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const cfg = require('./lib/config');
const P = require('./lib/presets');
const uploads = require('./lib/uploads');
const jobs = require('./lib/jobs');
const engine = require('./lib/engine');
const remote = require('./lib/remote');
const auth = require('./lib/auth');
const notify = require('./lib/notify');
const stats = require('./lib/stats');
const probe = require('./lib/probe');
const images = require('./lib/images');
const { httpError, run } = require('./lib/util');

const PUBLIC = path.join(cfg.ROOT, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon',
  '.mkv': 'video/x-matroska', '.mp4': 'video/mp4', '.webp': 'image/webp', '.tif': 'image/tiff',
  '.woff2': 'font/woff2',
};

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 1e6) throw httpError(413, 'Body too large');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw httpError(400, 'Invalid JSON');
  }
}

/** Static/large file streaming with HTTP Range support (resumable downloads of big movies). */
async function sendFile(req, res, file, { download, cache } = {}) {
  let st;
  try {
    st = await fsp.stat(file);
    if (!st.isFile()) throw new Error();
  } catch {
    return sendJson(res, 404, { error: 'Not found' });
  }
  const headers = {
    'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': cache || 'no-cache',
  };
  if (download) headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(download)}`;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let start = 0;
  let end = st.size - 1;
  let code = 200;
  if (m && st.size > 0) {
    start = m[1] ? Number(m[1]) : Math.max(0, st.size - Number(m[2]));
    end = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
    if (start > end || start >= st.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    code = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
  }
  headers['Content-Length'] = st.size ? end - start + 1 : 0;
  res.writeHead(code, headers);
  if (req.method === 'HEAD' || st.size === 0) return res.end();
  fs.createReadStream(file, { start, end }).pipe(res);
}

function safeJoin(root, rel) {
  const p = path.normalize(path.join(root, decodeURIComponent(rel)));
  return p.startsWith(root + path.sep) || p === root ? p : null;
}

async function systemInfo() {
  const enc = await engine.availableEncoders();
  let free = null;
  try {
    const s = await fsp.statfs(cfg.DATA);
    free = s.bavail * s.bsize;
  } catch { /* older node */ }
  return {
    ai: engine.aiStatus(), rife: engine.rifeStatus(), remote: remote.capabilities(), encoders: enc, freeBytes: free, dataDir: cfg.DATA,
    segmentSeconds: cfg.SEGMENT_SECONDS, aiSegmentSeconds: cfg.AI_SEGMENT_SECONDS, remoteSegmentSeconds: cfg.REMOTE_SEGMENT_SECONDS,
  };
}

/** A video the user may use: their own, or any for an admin. Others look like "not found". */
async function uploadFor(id, user) {
  const u = await uploads.get(id);
  if (user.role !== 'admin' && u.owner !== user.id) throw httpError(404, 'Upload not found');
  return u;
}
const withOwnerNames = (list, user) => (user.role === 'admin' ? list.map((x) => ({ ...x, ownerName: x.owner ? auth.userName(x.owner) : null })) : list);
const ok = { ok: true };

// [method, path, handler(req, match, url, user), access: public | user | admin]
const routes = [
  // ----- accounts -----
  ['GET', /^\/api\/auth\/state$/, async (req, m, url, user) => ({ setup: auth.needsSetup(), codeRequired: auth.needsSetup() && !auth.isLocalDirect(req), user: auth.publicUser(user) }), 'public'],
  ['POST', /^\/api\/auth\/setup$/, async (req) => {
    const r = await auth.setup(await readJsonBody(req), req);
    await uploads.adoptOrphans(r.user.id); // videos and jobs from before accounts existed
    jobs.adoptOrphans(r.user.id);
    return { user: r.user, setCookie: r.cookie };
  }, 'public'],
  ['POST', /^\/api\/auth\/login$/, async (req) => {
    const r = await auth.login(await readJsonBody(req), req);
    return { user: r.user, setCookie: r.cookie };
  }, 'public'],
  ['GET', /^\/api\/site$/, async () => ({ contact: cfg.CONTACT_EMAIL || null }), 'public'],
  ['POST', /^\/api\/auth\/logout$/, async (req) => ({ ok: true, setCookie: auth.clearCookie(req) }), 'public'],
  ['POST', /^\/api\/auth\/password$/, async (req, m, url, user) => {
    // The session version bump signs out every other device; this one gets a fresh cookie.
    const u = await auth.changePassword(user, await readJsonBody(req));
    return { ok: true, setCookie: auth.sessionCookie(u, req) };
  }, 'user'],
  ['POST', /^\/api\/me\/notify$/, async (req, m, url, user) => notify.setWebhook(user, (await readJsonBody(req)).webhook), 'user'],
  ['POST', /^\/api\/me\/notify\/test$/, async (req, m, url, user) => { await notify.test(user); return ok; }, 'user'],
  ['GET', /^\/api\/users$/, async () => auth.listUsers(), 'admin'],
  ['POST', /^\/api\/users$/, async (req) => auth.publicUser(await auth.createUser(await readJsonBody(req))), 'admin'],
  ['POST', /^\/api\/users\/([a-f0-9]+)\/password$/, async (req, m) => auth.resetPassword(m[1], await readJsonBody(req)), 'admin'],
  ['DELETE', /^\/api\/users\/([a-f0-9]+)$/, async (req, m, url, user) => { await auth.removeUser(m[1], user); return ok; }, 'admin'],

  // ----- studio -----
  ['GET', /^\/api\/system$/, async () => systemInfo(), 'user'],
  ['GET', /^\/api\/presets$/, async () => ({
    targets: P.TARGETS, aiModels: P.AI_MODELS, defaults: P.DEFAULTS, profiles: P.PROFILES,
    codecs: Object.fromEntries(Object.entries(P.CODECS).map(([k, c]) => [k, { label: c.label, desc: c.desc, encoder: c.encoder, tenBit: c.tenBit }])),
  }), 'user'],

  ['GET', /^\/api\/uploads$/, async (req, m, url, user) => withOwnerNames(await uploads.list(user), user), 'user'],
  ['POST', /^\/api\/uploads$/, async (req, m, url, user) => uploads.create(await readJsonBody(req), user.id), 'user'],
  ['GET', /^\/api\/uploads\/([a-f0-9]+)$/, async (req, m, url, user) => { const u = await uploadFor(m[1], user); delete u.file; return u; }, 'user'],
  ['PUT', /^\/api\/uploads\/([a-f0-9]+)\/chunks\/(\d+)$/, async (req, m, url, user) => { await uploadFor(m[1], user); return uploads.writeChunk(m[1], m[2], req); }, 'user'],
  ['POST', /^\/api\/uploads\/([a-f0-9]+)\/complete$/, async (req, m, url, user) => { await uploadFor(m[1], user); return uploads.complete(m[1]); }, 'user'],
  ['DELETE', /^\/api\/uploads\/([a-f0-9]+)$/, async (req, m, url, user) => {
    await uploadFor(m[1], user);
    if (jobs.sourceInUse(m[1])) throw httpError(409, 'A job is still using this video');
    await uploads.remove(m[1]);
    return ok;
  }, 'user'],

  ['POST', /^\/api\/estimate$/, async (req, m, url, user) => {
    const b = await readJsonBody(req);
    const up = await uploadFor(b.uploadId, user);
    if (!up.complete) throw httpError(400, 'Upload is not complete');
    const s = P.normalizeSettings(b.settings);
    const plan = engine.makePlan(up, s, null);
    return { ...stats.estimate(up, s, plan), W: plan.W, H: plan.H, segments: plan.segments.length, frames: plan.totalFrames };
  }, 'user'],
  ['POST', /^\/api\/preview$/, async (req, m, url, user) => {
    const b = await readJsonBody(req);
    const up = await uploadFor(b.uploadId, user);
    if (!up.complete) throw httpError(400, 'Upload is not complete');
    return engine.renderPreview(up, P.normalizeSettings(b.settings), b.time);
  }, 'user'],
  // Colour pins: the shot a pin at this time belongs to (the pin holds its colour for that shot).
  ['POST', /^\/api\/shot$/, async (req, m, url, user) => {
    const b = await readJsonBody(req);
    const up = await uploadFor(b.uploadId, user);
    if (!up.complete) throw httpError(400, 'Upload is not complete');
    return probe.shotRange(up.file, up.info, Number(b.time) || 0);
  }, 'user'],

  // ----- Revive Images (still pictures) -----
  ['GET', /^\/api\/images\/presets$/, async () => images.presets(), 'user'],
  ['GET', /^\/api\/images$/, async (req, m, url, user) => withOwnerNames(images.list(user), user), 'user'],
  ['POST', /^\/api\/images$/, async (req, m, url, user) => images.create(req, url.searchParams.get('name'), user), 'user'],
  ['POST', /^\/api\/images\/render$/, async (req, m, url, user) => {
    const b = await readJsonBody(req);
    return images.enqueue(Array.isArray(b.ids) ? b.ids.slice(0, 500) : [], b.settings, user);
  }, 'user'],
  ['GET', /^\/api\/images\/([a-f0-9]{16})$/, async (req, m, url, user) => images.view(m[1], user), 'user'],
  ['POST', /^\/api\/images\/([a-f0-9]{16})\/rotate$/, async (req, m, url, user) => images.rotate(m[1], user, (await readJsonBody(req)).dir), 'user'],
  ['POST', /^\/api\/images\/([a-f0-9]{16})\/cancel$/, async (req, m, url, user) => images.cancel(m[1], user), 'user'],
  ['DELETE', /^\/api\/images\/([a-f0-9]{16})$/, async (req, m, url, user) => { await images.remove(m[1], user); return ok; }, 'user'],

  // ----- GPU workers (shared by everyone, managed by admins) -----
  ['GET', /^\/api\/workers$/, async () => remote.list(), 'admin'],
  ['POST', /^\/api\/workers$/, async (req) => remote.add(await readJsonBody(req)), 'admin'],
  ['POST', /^\/api\/workers\/refresh$/, async () => { await remote.refreshAll(); return remote.list(); }, 'admin'],
  ['POST', /^\/api\/workers\/([a-f0-9]+)\/test$/, async (req, m) => remote.test(m[1]), 'admin'],
  ['DELETE', /^\/api\/workers\/([a-f0-9]+)$/, async (req, m) => { await remote.remove(m[1]); return ok; }, 'admin'],

  // ----- render queue -----
  ['GET', /^\/api\/jobs$/, async (req, m, url, user) => withOwnerNames(jobs.list(user), user), 'user'],
  ['POST', /^\/api\/jobs$/, async (req, m, url, user) => {
    const b = await readJsonBody(req);
    await uploadFor(b.uploadId, user);
    return jobs.create(b, user.id);
  }, 'user'],
  ['GET', /^\/api\/jobs\/([a-f0-9]+)$/, async (req, m, url, user) => { jobs.assertAccess(m[1], user); return jobs.get(m[1]); }, 'user'],
  ['POST', /^\/api\/jobs\/([a-f0-9]+)\/pause$/, async (req, m, url, user) => { jobs.assertAccess(m[1], user); return jobs.pause(m[1]); }, 'user'],
  ['POST', /^\/api\/jobs\/([a-f0-9]+)\/resume$/, async (req, m, url, user) => { jobs.assertAccess(m[1], user); return jobs.resume(m[1]); }, 'user'],
  ['POST', /^\/api\/jobs\/([a-f0-9]+)\/cancel$/, async (req, m, url, user) => { jobs.assertAccess(m[1], user); return jobs.cancel(m[1]); }, 'user'],
  ['POST', /^\/api\/jobs\/([a-f0-9]+)\/proxy$/, async (req, m, url, user) => { jobs.assertAccess(m[1], user); return jobs.startProxy(m[1]); }, 'user'],
  ['DELETE', /^\/api\/jobs\/([a-f0-9]+)$/, async (req, m, url, user) => { jobs.assertAccess(m[1], user); await jobs.remove(m[1]); return ok; }, 'user'],
];

function requireAccess(access, user) {
  if (access === 'public') return;
  if (!user) throw httpError(401, auth.needsSetup() ? 'Create the admin account first.' : 'Please sign in.');
  if (access === 'admin' && user.role !== 'admin') throw httpError(403, 'Only an admin can do that.');
}

// Browser hardening for every response: only this site's own scripts, no framing (clickjacking),
// no MIME sniffing, no referrer leaks to other sites.
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
    + "media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

const server = http.createServer(async (req, res) => {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  const url = new URL(req.url, 'http://local');
  const p = url.pathname;
  try {
    const user = auth.userFrom(req);
    if (p.startsWith('/api/')) auth.checkOrigin(req);
    for (const [method, re, fn, access] of routes) {
      const m = re.exec(p);
      if (m && req.method === method) {
        requireAccess(access, user);
        const result = await fn(req, m, url, user);
        if (result && result.setCookie) {
          res.setHeader('Set-Cookie', result.setCookie);
          delete result.setCookie;
        }
        return sendJson(res, 200, result);
      }
    }
    let m;
    if ((m = /^\/api\/jobs\/([a-f0-9]+)\/(download|stream)$/.exec(p)) && ['GET', 'HEAD'].includes(req.method)) {
      requireAccess('user', user);
      jobs.assertAccess(m[1], user);
      const out = jobs.outputPath(m[1]);
      return sendFile(req, res, out.path, { download: m[2] === 'download' ? out.name : null });
    }
    if ((m = /^\/api\/jobs\/([a-f0-9]+)\/media\/(after|before)\.mp4$/.exec(p)) && ['GET', 'HEAD'].includes(req.method)) {
      requireAccess('user', user);
      jobs.assertAccess(m[1], user);
      return sendFile(req, res, jobs.proxyFile(m[1], m[2]), { cache: 'private, max-age=3600' });
    }
    if ((m = /^\/api\/images\/([a-f0-9]{16})\/(src|thumb|view|before|result|download)$/.exec(p)) && ['GET', 'HEAD'].includes(req.method)) {
      requireAccess('user', user);
      const f = images.filePath(m[1], user, m[2] === 'download' ? 'result' : m[2]);
      return sendFile(req, res, f.path, { download: m[2] === 'download' ? f.name : null, cache: 'private, max-age=60' });
    }
    if (p === '/api/images/zip' && req.method === 'GET') {
      requireAccess('user', user);
      return images.sendZip(res, String(url.searchParams.get('ids') || '').split(',').filter((x) => /^[a-f0-9]{16}$/.test(x)).slice(0, 500), user);
    }
    if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'Unknown endpoint' });
    if (p.startsWith('/previews/')) {
      requireAccess('user', user);
      const f = safeJoin(cfg.PREVIEWS, p.slice('/previews/'.length));
      return f ? sendFile(req, res, f, { cache: 'private, max-age=3600' }) : sendJson(res, 400, { error: 'Bad path' });
    }
    let f = safeJoin(PUBLIC, p === '/' ? 'index.html' : p.slice(1));
    if (!f) return sendJson(res, 400, { error: 'Bad path' });
    if (!path.extname(f) && fs.existsSync(f + '.html')) f += '.html'; // /terms, /privacy, /faq
    if (!fs.existsSync(f) && /text\/html/.test(req.headers.accept || '')) { // a page that does not exist: friendly page, not JSON
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return fs.createReadStream(path.join(PUBLIC, '404.html')).pipe(res);
    }
    return sendFile(req, res, f);
  } catch (e) {
    if (!e.status) console.error(e);
    if (!res.headersSent) sendJson(res, e.status || 500, { error: e.message });
    else res.destroy();
  }
});
server.requestTimeout = 0; // big chunk uploads on slow links

(async () => {
  try {
    await run(cfg.FFMPEG, ['-hide_banner', '-version']);
  } catch {
    console.error('FFmpeg was not found. Install it (winget install Gyan.FFmpeg) or set FFMPEG/FFPROBE.');
    process.exit(1);
  }
  await auth.init();
  await stats.init();
  await jobs.init();
  if (!auth.needsSetup()) { await uploads.adoptOrphans(auth.firstAdminId()); jobs.adoptOrphans(auth.firstAdminId()); }
  await engine.availableEncoders();
  await remote.init();
  await images.init();
  const ai = engine.aiStatus();
  server.listen(cfg.PORT, cfg.HOST, () => {
    console.log(`\n  Revive running at http://${cfg.HOST === '0.0.0.0' ? 'localhost' : cfg.HOST}:${cfg.PORT}`);
    console.log(`  AI engine: ${ai.available ? 'Real-ESRGAN ready (' + ai.models.join(', ') + ')' : 'not installed - Classic engine only (run scripts\\install-ai-engine.ps1)'}`);
    console.log(`  Data folder: ${cfg.DATA}`);
    console.log(auth.needsSetup()
      ? `  First visit: create the admin account in the browser.\n  From another computer you will need this one-time setup code: ${auth.setupCode()}\n`
      : '');
  });
})();
