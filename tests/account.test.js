'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

// Deleting an account removes everything of that person, also what is being made at that moment, and nothing of others.
const ROOT = path.resolve(__dirname, '..');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'revive-account-'));
const settings = { engine: 'classic', target: '1080', codec: 'h264', container: 'mp4' };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

describe('deleting an account', { timeout: 400_000 }, () => {
  let base, proc, clip;
  let log = '';
  const api = async (p, cookie, { method = 'GET', body, raw } = {}) => {
    const r = await fetch(base + p, {
      method, headers: { Cookie: cookie || '', ...(raw || body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: raw || (body === undefined ? undefined : JSON.stringify(body)),
    });
    return { status: r.status, data: await r.json(), cookie: r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') };
  };
  const until = async (what, fn) => {
    for (let i = 0; i < 900; i++) { // CI runs this next to all other tests
      const v = await fn();
      if (v) return v;
      await wait(100);
    }
    throw new Error(`waited too long: ${what}\n${log}`);
  };
  const person = async (name) => {
    const r = await api(name === 'admin1' ? '/api/auth/setup' : '/api/auth/register', '', { method: 'POST', body: { username: name, password: 'password123' } });
    const { id } = (await api('/api/uploads', r.cookie, { method: 'POST', body: { name: `${name}.mp4`, size: clip.length } })).data;
    await api(`/api/uploads/${id}/chunks/0`, r.cookie, { method: 'PUT', raw: clip });
    await api(`/api/uploads/${id}/complete`, r.cookie, { method: 'POST' });
    await until('analysis', async () => (await api(`/api/uploads/${id}`, r.cookie)).data.complete);
    return { id: r.data.user.id, cookie: r.cookie, upload: id };
  };
  const preview = (p, time = 1) => api('/api/preview', p.cookie, { method: 'POST', body: { uploadId: p.upload, time, settings } });
  const render = (p) => api('/api/jobs', p.cookie, { method: 'POST', body: { uploadId: p.upload, settings: { ...settings, target: '2160' } } }); // slow on purpose
  /** Files and folders in the data folder that belong to this person, by name or by content. */
  const traces = (p, ids) => fs.readdirSync(DATA, { recursive: true }).map(String).filter((f) => {
    if ([p.id, p.upload, ...ids].some((x) => f.includes(x))) return true;
    return f.endsWith('.json') && fs.existsSync(path.join(DATA, f)) && fs.readFileSync(path.join(DATA, f), 'utf8').includes(p.id);
  });

  before(async () => {
    const f = path.join(DATA, 'clip.mp4');
    const r = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24:duration=20', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', f], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    clip = fs.readFileSync(f);
    const port = await new Promise((ok) => { const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
    base = `http://127.0.0.1:${port}`;
    proc = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', REVIVE_DATA: DATA, ALLOW_SIGNUP: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const s of [proc.stdout, proc.stderr]) s.on('data', (d) => { log += d; });
    await until('server', () => fetch(base + '/healthz').then((x) => x.ok, () => false));
  });
  after(async () => {
    if (proc) { proc.kill('SIGTERM'); await new Promise((r) => proc.once('exit', r)); }
    fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('removes the job being rendered, waiting jobs and previews, and leaves other people alone', async () => {
    const admin = await person('admin1');
    const alice = await person('alice');
    assert.equal((await preview(admin)).status, 200);
    assert.equal((await preview(alice)).status, 200);
    const ids = [(await render(alice)).data.id, (await render(alice)).data.id];
    await until('render under way', () => { // a part of the first job is being written
      const dir = path.join(DATA, 'work', ids[0]);
      return fs.existsSync(dir) && fs.readdirSync(dir, { recursive: true }).length > 0;
    });
    const late = preview(alice, 5); // being made while the account goes
    await until('second preview under way', () => fs.readdirSync(path.join(DATA, 'previews', alice.id)).length > 1);

    assert.equal((await api('/api/me', alice.cookie, { method: 'DELETE', body: { password: 'password123' } })).status, 200);
    const records = () => fs.readdirSync(path.join(DATA, 'jobs')).filter((f) => ids.some((id) => f.includes(id)));
    assert.deepEqual(records(), [], 'the records go with the account');
    await late;
    await until('nothing of the account left: ' + traces(alice, ids), () => !traces(alice, ids).length);
    await wait(1500); // longer than the delayed save of a job
    assert.deepEqual(traces(alice, ids), []);
    assert.deepEqual((await api('/api/jobs', admin.cookie)).data, []);
    assert.equal(fs.readdirSync(path.join(DATA, 'previews', admin.id)).length, 1);
    assert.equal((await api(`/api/uploads/${admin.upload}`, admin.cookie)).data.complete, true);
  });

  it('removes a photo that is being rendered', async () => {
    const carol = await person('carol');
    const f = path.join(DATA, 'pic.png');
    assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1600x1200', '-frames:v', '1', f]).status, 0);
    const { id } = (await api('/api/images?name=a.png', carol.cookie, { method: 'POST', raw: fs.readFileSync(f) })).data;
    await api('/api/images/render', carol.cookie, { method: 'POST', body: { ids: [id], settings: { engine: 'classic', size: 'x4', format: 'png' } } });
    await until('photo under way', () => fs.existsSync(path.join(DATA, 'images', id, 'work')));
    assert.equal((await api('/api/me', carol.cookie, { method: 'DELETE', body: { password: 'password123' } })).status, 200);
    await until('photo gone', () => !traces(carol, [id]).length);
    await wait(1500);
    assert.deepEqual(traces(carol, [id]), []);
  });

  it('removes a playback copy that is being made', async () => {
    const bob = await person('bob');
    const { id } = (await api('/api/jobs', bob.cookie, { method: 'POST', body: { uploadId: bob.upload, settings: settings, range: { start: 0, duration: 8 } } })).data;
    await until('playback copy under way', async () => {
      const j = (await api(`/api/jobs/${id}`, bob.cookie)).data;
      assert.notEqual(j.status, 'error', j.error);
      return j.proxy?.status === 'making' && fs.readdirSync(path.join(DATA, 'output', id)).some((f) => f.includes('.part'));
    });
    assert.equal((await api('/api/me', bob.cookie, { method: 'DELETE', body: { password: 'password123' } })).status, 200);
    await wait(4000);
    assert.deepEqual(traces(bob, [id]), []);
  });
});
