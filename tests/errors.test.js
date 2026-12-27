'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

// What FFmpeg, the system and a GPU worker say goes to the server log. Users get a plain sentence without the
// folders of the server in it.
const ROOT = path.resolve(__dirname, '..');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'revive-errors-'));
const WORKER_ERROR = "ffmpeg failed (1): /srv/worker/tasks/abc/input.mkv: Invalid data found\nTraceback: /srv/worker/engines.py";
const junk = Buffer.from('this is not a video or a picture '.repeat(200));
const OLD_JOB = 'aaaaaaaaaaaaaa01', DONE_JOB = 'aaaaaaaaaaaaaa02', OLD_IMG = 'aaaaaaaaaaaaaa03', OLD_UP = 'aaaaaaaaaaaaaa04';
const leaked = (text) => /revive-errors-|srv|ENOENT|EINVAL|Traceback|\b(ffmpeg|ffprobe)(\.exe)? failed/i.test(text);

describe('errors shown to users', { timeout: 120_000 }, () => {
  let base, proc, worker, cookie, clip, picture;
  let log = '';
  const api = async (p, { method = 'GET', body, raw } = {}) => {
    const r = await fetch(base + p, {
      method, headers: { Cookie: cookie || '', ...(raw || body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: raw || (body === undefined ? undefined : JSON.stringify(body)),
    });
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* a file */ }
    return { status: r.status, text, data, cookie: r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') };
  };
  const until = async (p, ready) => {
    for (let i = 0; i < 150; i++) {
      const r = await api(p);
      if (ready(r.data)) return r;
      await new Promise((r2) => setTimeout(r2, 200));
    }
    throw new Error(`${p} did not finish`);
  };
  const upload = async (bytes) => {
    const { id } = (await api('/api/uploads', { method: 'POST', body: { name: 'a.mp4', size: bytes.length } })).data;
    await api(`/api/uploads/${id}/chunks/0`, { method: 'PUT', raw: bytes });
    await api(`/api/uploads/${id}/complete`, { method: 'POST' });
    return until(`/api/uploads/${id}`, (u) => u.complete || u.error);
  };
  /** The message is plain, and the log has what the message leaves out. */
  const plain = (text, message, where = 'failed (') => {
    assert.equal(leaked(text), false, text);
    assert.match(message || '', /^[A-Z].{20,}\.$/s, 'a full sentence');
    assert.ok(log.includes(where), `the server log should mention ${where}`);
  };

  before(async () => {
    const make = (f, ...args) => {
      const r = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24', ...args, path.join(DATA, f)], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return fs.readFileSync(path.join(DATA, f));
    };
    clip = make('clip.mp4', '-t', '1', '-pix_fmt', 'yuv420p');
    picture = make('pic.png', '-frames:v', '1');

    // Records as an earlier version stored them, with the raw error in them, and a finished job whose file is damaged.
    const raw = `Segment 1 failed: ffmpeg.exe failed (1): ${path.join(DATA, 'uploads', 'x', 'source.mp4')}: Invalid data`;
    const job = (id, more) => ({
      id, owner: 'old', uploadId: '0000000000000001', name: 'a.mp4', kind: 'full', createdAt: 1, workDir: path.join(DATA, 'work', id),
      info: { width: 320, height: 240, fps: 24, duration: 1 }, source: path.join(DATA, 'clip.mp4'),
      plan: { W: 320, H: 240, outFps: '24/1', totalFrames: 24, segSeconds: 60, segments: [] },
      settings: { engine: 'classic', codec: 'h264', container: 'mp4', profile: 'dvd' }, ...more,
    });
    const broken = path.join(DATA, 'output', DONE_JOB, 'out.mp4');
    const put = (f, data) => { fs.mkdirSync(path.dirname(path.join(DATA, f)), { recursive: true }); fs.writeFileSync(path.join(DATA, f), data); };
    put(`output/${DONE_JOB}/out.mp4`, junk);
    put(`jobs/${OLD_JOB}.json`, JSON.stringify(job(OLD_JOB, { status: 'error', error: raw, proxy: { status: 'failed', error: raw }, wipe: { status: 'failed', error: raw } })));
    put(`jobs/${DONE_JOB}.json`, JSON.stringify(job(DONE_JOB, { status: 'done', output: { name: 'out.mp4', path: broken, size: 3 } })));
    put(`images/${OLD_IMG}/meta.json`, JSON.stringify({ id: OLD_IMG, owner: 'old', name: 'a.png', bytes: 1, createdAt: 1, v: 1, info: { width: 64, height: 64 }, status: 'error', error: raw }));
    put(`uploads/${OLD_UP}/meta.json`, JSON.stringify({ id: OLD_UP, owner: 'old', name: 'a.mp4', size: 1, chunkSize: 1, chunks: 1, received: [1], complete: false, error: raw, createdAt: Date.now(), file: 'source.mp4' }));

    worker = http.createServer(async (q, s) => {
      for await (const c of q) void c; // read the request to its end
      const send = (o, code = 200) => { s.writeHead(code, { 'Content-Type': 'application/json' }); s.end(JSON.stringify(o)); };
      if (q.url === '/health') {
        return send({ service: 'revive4k-worker', version: 'test', device: 'cuda', gpus: [], encoders: ['ffv1', 'hevc'], features: ['mask_preview'],
          engines: { spandrel: { available: true, models: [{ id: 'realesr-general-x4v3', label: 'x' }] }, colorize: { available: true, pins: true, models: [] } } });
      }
      if (q.url === '/pins/mask') return send({ detail: `mask preview failed: ${WORKER_ERROR}` }, 500);
      if (q.method === 'GET') return send({ status: 'error', error: worker.oom ? 'CUDA out of memory. Tried to allocate 2 GiB at /srv/worker/engines.py' : WORKER_ERROR });
      return send({ ok: true });
    });
    await new Promise((r) => worker.listen(0, '127.0.0.1', r));

    const port = await new Promise((r) => { const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
    base = `http://127.0.0.1:${port}`;
    proc = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', REVIVE_DATA: DATA, STRICT_PRIVACY: '0', REMOTE_OUTAGE_SECONDS: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const s of [proc.stdout, proc.stderr]) s.on('data', (d) => { log += d; });
    for (let i = 0; !(await fetch(base + '/healthz').then((r) => r.ok, () => false)); i++) {
      assert.ok(i < 100, log);
      await new Promise((r) => setTimeout(r, 200));
    }
    cookie = (await api('/api/auth/setup', { method: 'POST', body: { username: 'admin1', password: 'password123' } })).cookie;
  });
  after(async () => {
    if (proc) { proc.kill('SIGTERM'); await new Promise((r) => proc.once('exit', r)); }
    worker.close();
    fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('an unreadable video', async () => {
    const r = await upload(junk);
    plain(r.text, r.data.error, 'ffprobe');
    assert.match(r.data.error, /could not be read/);
  });

  it('a file without a picture in it still says so', async () => {
    const f = path.join(DATA, 'sound.m4a');
    assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', f]).status, 0);
    assert.equal((await upload(fs.readFileSync(f))).data.error, 'No video stream found in this file.');
  });

  it('a preview and a render of a video that broke after the upload', async () => {
    const { id } = (await upload(clip)).data;
    const f = path.join(DATA, 'uploads', id, 'source.mp4');
    fs.writeFileSync(f, junk);
    const settings = { engine: 'classic', codec: 'h264', container: 'mp4' };
    const p = await api('/api/preview', { method: 'POST', body: { uploadId: id, time: 0, settings } });
    assert.equal(p.status, 500);
    plain(p.text, p.data.error);
    const j = await api('/api/jobs', { method: 'POST', body: { uploadId: id, settings } });
    const done = await until(`/api/jobs/${j.data.id}`, (x) => x.status === 'error');
    plain(done.text, done.data.error);
  });

  it('a playback copy and a wipe export of a damaged result', async () => {
    const w = await api(`/api/jobs/${DONE_JOB}/wipe`);
    assert.equal(w.status, 500);
    plain(w.text, w.data.error);
    await api(`/api/jobs/${DONE_JOB}/proxy`, { method: 'POST' });
    const r = await until(`/api/jobs/${DONE_JOB}`, (x) => x.proxy?.status === 'failed');
    plain(r.text, r.data.proxy.error);
    plain(r.text, r.data.wipe.error);
  });

  it('a photo: unreadable, render, turning and wipe export', async () => {
    const bad = await api('/api/images?name=a.png', { method: 'POST', raw: junk });
    assert.equal(bad.status, 422);
    plain(bad.text, bad.data.error);
    const { id } = (await api('/api/images?name=a.png', { method: 'POST', raw: picture })).data;
    const render = async () => {
      await api('/api/images/render', { method: 'POST', body: { ids: [id], settings: { engine: 'classic', size: 'x2', format: 'jpg' } } });
      return until(`/api/images/${id}`, (x) => ['done', 'error'].includes(x.status));
    };
    assert.equal((await render()).data.status, 'done');
    const dir = path.join(DATA, 'images', id);
    for (const f of ['src.png', ...fs.readdirSync(dir).filter((x) => x.startsWith('view.'))]) fs.writeFileSync(path.join(dir, f), junk);
    const w = await api(`/api/images/${id}/wipe`);
    assert.equal(w.status, 500);
    plain(w.text, w.data.error);
    const t = await api(`/api/images/${id}/rotate`, { method: 'POST', body: { dir: 'cw' } });
    assert.equal(t.status, 500);
    plain(t.text, t.data.error);
    const r = await render();
    assert.equal(r.data.status, 'error');
    plain(r.text, r.data.error);
  });

  it('what a GPU worker reports', async () => {
    const { id } = (await upload(clip)).data;
    const settings = { engine: 'remote', remoteEngine: 'spandrel', remoteModel: 'realesr-general-x4v3', codec: 'hevc', colorize: 'off' };
    const none = await api('/api/preview', { method: 'POST', body: { uploadId: id, time: 0, settings } });
    assert.match(none.data.error, /No online GPU worker offers/); // written for people: stays as it is
    await api('/api/workers', { method: 'POST', body: { name: 'rig', url: `http://127.0.0.1:${worker.address().port}`, token: 'a-test-token' } });
    const preview = () => api('/api/preview', { method: 'POST', body: { uploadId: id, time: 0, settings } });
    const p = await preview();
    assert.equal(p.status, 500);
    plain(p.text, p.data.error, 'srv/worker/engines.py');
    worker.oom = true;
    const o = await preview();
    plain(o.text, o.data.error, 'CUDA out of memory');
    assert.match(o.data.error, /ran out of graphics memory/);
    const { id: pic } = (await api('/api/images?name=a.png', { method: 'POST', raw: picture })).data;
    const m = await api('/api/pins/mask', { method: 'POST', body: { imageId: pic, prompt: { x: 0.5, y: 0.5 } } });
    plain(m.text, m.data.error, 'mask preview failed');
  });

  it('errors an earlier version stored', async () => {
    const j = await api(`/api/jobs/${OLD_JOB}`);
    for (const e of [j.data.error, j.data.proxy.error, j.data.wipe.error]) plain(j.text, e);
    const i = await api(`/api/images/${OLD_IMG}`);
    plain(i.text, i.data.error);
    const u = await api(`/api/uploads/${OLD_UP}`);
    plain(u.text, u.data.error);
  });

  it('the folder of the server is not part of what the studio loads', async () => {
    assert.equal(leaked((await api('/api/system')).text), false);
  });
});
