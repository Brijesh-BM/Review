'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function freePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
    s.on('error', rej);
  });
}

function runCmd(cmd, args) {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args, { stdio: 'pipe' });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => (code === 0 ? res() : rej(new Error(`${cmd} ${code}: ${err}`))));
  });
}

async function reqJson(base, p, { method = 'GET', body, cookie, raw, headers = {} } = {}) {
  const h = { ...headers };
  if (cookie) h.Cookie = cookie;
  let payload;
  if (body !== undefined) {
    if (raw) payload = body;
    else { payload = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
  }
  const r = await fetch(base + p, { method, headers: h, body: payload });
  const setCookie = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
  const data = await r.json().catch(() => null);
  return { status: r.status, data, cookie: setCookie.map((c) => c.split(';')[0]).join('; ') };
}

describe('HTTP end-to-end integration', { timeout: 120_000 }, () => {
  let tmp, port, base, proc, videoPath, pngPath;
  let adminCookie, aliceCookie, bobCookie;
  let bobUploadId, bobPreviewUrl, bobJobId, bobImageId;

  before(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'revive-test-'));
    port = await freePort();
    base = `http://127.0.0.1:${port}`;
    videoPath = path.join(tmp, 'syn.mp4');
    pngPath = path.join(tmp, 'syn.png');

    // Create synthetic 3s 320x240 video + audio and a 256x256 PNG via FFmpeg
    await runCmd('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24:duration=3',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', videoPath]);
    await runCmd('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=256x256:rate=1', '-frames:v', '1', pngPath]);

    // Seed a legacy jobs.json to verify auto-migration on boot
    await fsp.writeFile(path.join(tmp, 'jobs.json'), JSON.stringify([{
      id: 'deadbeef00000001', owner: 'legacy', uploadId: '0000000000000001', name: 'old.mp4',
      kind: 'full', status: 'cancelled', createdAt: 1000,
      info: { width: 320, height: 240, fps: 24, duration: 1 },
      plan: { W: 640, H: 480, outFps: '24/1', totalFrames: 24, segSeconds: 60, segments: [] },
      settings: { engine: 'classic', codec: 'h264', container: 'mp4', profile: 'dvd' },
    }]));

    proc = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', REVIVE_DATA: tmp, ALLOW_SIGNUP: '1', STRICT_PRIVACY: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(base + '/healthz');
        if (r.ok) return;
      } catch { /* waiting */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error('Server did not become healthy in time');
  });

  after(async () => {
    if (proc && !proc.killed) {
      proc.kill('SIGTERM');
      await new Promise((r) => proc.once('exit', r));
    }
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  });

  it('migrated legacy jobs.json to data/jobs/<id>.json', () => {
    assert.equal(fs.existsSync(path.join(tmp, 'jobs', 'deadbeef00000001.json')), true);
    assert.equal(fs.existsSync(path.join(tmp, 'jobs.json.migrated')), true);
  });

  it('serves healthz and readyz', async () => {
    const h = await reqJson(base, '/healthz');
    assert.equal(h.status, 200);
    assert.equal(h.data.ok, true);
    const rd = await reqJson(base, '/readyz');
    assert.equal(rd.status, 200);
  });

  it('answers malformed URLs with 400 and keeps running', async () => {
    // fetch() repairs URLs before sending them, so write the request by hand.
    const raw = (target) => new Promise((resolve, reject) => {
      const s = net.connect(port, '127.0.0.1', () => s.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
      let out = '';
      s.on('data', (d) => (out += d));
      s.on('error', reject);
      s.on('close', () => resolve(Number(out.split(' ')[1])));
    });
    for (const target of ['/%', '/%zz', '/%E0%A4%A', '//', 'http://[bad/']) {
      assert.equal(await raw(target), 400, target);
    }
    assert.equal((await reqJson(base, '/healthz')).status, 200);
  });

  it('creates admin, registers bob & alice via ALLOW_SIGNUP=1', async () => {
    const a = await reqJson(base, '/api/auth/setup', { method: 'POST', body: { username: 'admin1', password: 'password123' } });
    assert.equal(a.status, 200);
    adminCookie = a.cookie;
    const b = await reqJson(base, '/api/auth/register', { method: 'POST', body: { username: 'bob', password: 'password123' } });
    assert.equal(b.status, 200);
    bobCookie = b.cookie;
    const al = await reqJson(base, '/api/auth/register', { method: 'POST', body: { username: 'alice', password: 'password123' } });
    assert.equal(al.status, 200);
    aliceCookie = al.cookie;
  });

  it('uploads video in chunks, runs async analysis, serves filmstrip & shots', async () => {
    const buf = await fsp.readFile(videoPath);
    const up = await reqJson(base, '/api/uploads', { method: 'POST', cookie: bobCookie, body: { name: 'syn.mp4', size: buf.length } });
    assert.equal(up.status, 200);
    bobUploadId = up.data.id;
    const ch = await reqJson(base, `/api/uploads/${bobUploadId}/chunks/0`, { method: 'PUT', cookie: bobCookie, body: buf, raw: true });
    assert.equal(ch.status, 200);
    const comp = await reqJson(base, `/api/uploads/${bobUploadId}/complete`, { method: 'POST', cookie: bobCookie });
    assert.equal(comp.status, 200);
    let st = comp.data;
    for (let i = 0; i < 40 && !st.complete && !st.error; i++) {
      await new Promise((r) => setTimeout(r, 250));
      st = (await reqJson(base, `/api/uploads/${bobUploadId}`, { cookie: bobCookie })).data;
    }
    assert.equal(st.complete, true);
    assert.equal(st.info.width, 320);

    const fsResp = await fetch(`${base}/api/uploads/${bobUploadId}/filmstrip`, { headers: { Cookie: bobCookie } });
    assert.equal(fsResp.status, 200);
    assert.equal(fsResp.headers.get('content-type'), 'image/jpeg');

    const sh = await reqJson(base, `/api/uploads/${bobUploadId}/shots`, { cookie: bobCookie });
    assert.equal(sh.status, 200);
    assert.ok(Array.isArray(sh.data.cuts));
  });

  it('enforces STRICT_PRIVACY on uploads and owner-scoped previews', async () => {
    const prev = await reqJson(base, '/api/preview', {
      method: 'POST', cookie: bobCookie,
      body: { uploadId: bobUploadId, time: 1, settings: { engine: 'classic', target: '1080', codec: 'h264' } },
    });
    assert.equal(prev.status, 200);
    bobPreviewUrl = prev.data.after;
    assert.equal((await fetch(base + bobPreviewUrl, { headers: { Cookie: bobCookie } })).status, 200);
    assert.equal((await fetch(base + bobPreviewUrl, { headers: { Cookie: aliceCookie } })).status, 404);
    assert.equal((await fetch(base + bobPreviewUrl, { headers: { Cookie: adminCookie } })).status, 404);
    assert.equal((await reqJson(base, `/api/uploads/${bobUploadId}`, { cookie: adminCookie })).status, 404);
  });

  it("keeps one user out of another's previews however the path is written", async () => {
    const aliceId = (await reqJson(base, '/api/auth/state', { cookie: aliceCookie })).data.user.id;
    const [, , bobId, previewId, file] = bobPreviewUrl.split('/');
    // The address starts in Alice's own folder and climbs into Bob's.
    const tricks = ['..%2f', '..%5c', '../'].map((up) => `/previews/${aliceId}/${up}${bobId}/${previewId}/${file}`);
    tricks.push(`/previews/${aliceId}/x/..%2f..%2f${bobId}/${previewId}/${file}`);
    const rawGet = (target, cookie) => new Promise((resolve, reject) => { // fetch() would tidy up "/../" first
      http.get({ host: '127.0.0.1', port, path: target, headers: { Cookie: cookie } }, (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      }).on('error', reject);
    });
    const mask = (body, cookie) => reqJson(base, '/api/pins/mask', { method: 'POST', cookie, body: { ...body, prompt: { x: 0.5, y: 0.5 } } });
    const wrong = [];
    for (const t of tricks) {
      const r = await rawGet(t, aliceCookie);
      if (r.status !== 404) wrong.push(`GET ${t}: ${r.status}`);
      const m = await mask({ previewUrl: t }, aliceCookie);
      if (m.status !== 404) wrong.push(`mask ${t}: ${m.status}`);
    }
    // Files that do not exist: 404, and nothing about where the server keeps its data.
    for (const p of [`/previews/${bobId}/${previewId}/nothing.jpg`, `/previews/${bobId}/${previewId}/`, `/previews/${bobId}/${previewId}/a%00.jpg`]) {
      const answers = [await rawGet(p, bobCookie), await mask({ previewUrl: p }, bobCookie)];
      for (const a of answers) {
        const text = a.body ?? JSON.stringify(a.data);
        if (a.status !== 404 || /ENOENT|EISDIR|[\\/]previews|revive-test/i.test(text)) wrong.push(`${p}: ${a.status} ${text}`);
      }
    }
    assert.deepEqual(wrong, []);
    // The owner still gets through: the file is read, and only then is the missing GPU worker noticed.
    assert.equal((await rawGet(bobPreviewUrl, bobCookie)).status, 200);
    assert.equal((await mask({ previewUrl: bobPreviewUrl }, bobCookie)).status, 501);
  });

  it('renders a custom trimmed clip and exports an animated before/after wipe reel', async () => {
    const j = await reqJson(base, '/api/jobs', {
      method: 'POST', cookie: bobCookie,
      body: { uploadId: bobUploadId, range: { start: 0.2, duration: 2 }, settings: { engine: 'classic', target: '1080', codec: 'h264', container: 'mp4' } },
    });
    assert.equal(j.status, 200);
    bobJobId = j.data.id;
    let st = j.data;
    for (let i = 0; i < 80 && !['done', 'error'].includes(st.status); i++) {
      await new Promise((r) => setTimeout(r, 300));
      st = (await reqJson(base, `/api/jobs/${bobJobId}`, { cookie: bobCookie })).data;
    }
    assert.equal(st.status, 'done', st.error || 'render failed');

    const dl = await fetch(`${base}/api/jobs/${bobJobId}/download`, { headers: { Cookie: bobCookie } });
    assert.equal(dl.status, 200);
    assert.ok((await dl.arrayBuffer()).byteLength > 1000);

    const wp = await fetch(`${base}/api/jobs/${bobJobId}/wipe`, { headers: { Cookie: bobCookie } });
    assert.equal(wp.status, 200);
    assert.equal(wp.headers.get('content-type'), 'video/mp4');
    assert.ok((await wp.arrayBuffer()).byteLength > 1000);
  });

  it('uploads photo, renders Classic, exports ZIP and wipe MP4', async () => {
    const imgBuf = await fsp.readFile(pngPath);
    const up = await reqJson(base, '/api/images?name=sample.png', { method: 'POST', cookie: bobCookie, body: imgBuf, raw: true });
    assert.equal(up.status, 200);
    bobImageId = up.data.id;
    const enq = await reqJson(base, '/api/images/render', {
      method: 'POST', cookie: bobCookie,
      body: { ids: [bobImageId], settings: { engine: 'classic', size: 'x2', format: 'png' }, useRecommended: true },
    });
    assert.equal(enq.status, 200);
    let st = (await reqJson(base, `/api/images/${bobImageId}`, { cookie: bobCookie })).data;
    for (let i = 0; i < 60 && ['queued', 'running'].includes(st.status); i++) {
      await new Promise((r) => setTimeout(r, 250));
      st = (await reqJson(base, `/api/images/${bobImageId}`, { cookie: bobCookie })).data;
    }
    assert.equal(st.status, 'done', st.error || 'image failed');

    const z = await fetch(`${base}/api/images/zip?ids=${bobImageId}`, { headers: { Cookie: bobCookie } });
    assert.equal(z.status, 200);
    const zb = Buffer.from(await z.arrayBuffer());
    assert.equal(zb.readUInt32LE(0), 0x04034b50); // ZIP local header magic

    const wp = await fetch(`${base}/api/images/${bobImageId}/wipe`, { headers: { Cookie: bobCookie } });
    assert.equal(wp.status, 200);
    assert.equal(wp.headers.get('content-type'), 'video/mp4');
  });

  it('allows self-deleting account and purges user files', async () => {
    const del = await reqJson(base, '/api/me', { method: 'DELETE', cookie: aliceCookie, body: { password: 'password123' } });
    assert.equal(del.status, 200);
    const me = await reqJson(base, '/api/auth/state', { cookie: aliceCookie });
    assert.equal(me.data.user, null);
  });
});
