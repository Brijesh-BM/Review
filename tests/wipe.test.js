'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Count FFmpeg starts. Must wrap spawn, and set the data folder, before the app's modules are loaded.
let runs = 0;
const realSpawn = cp.spawn;
cp.spawn = (...a) => { runs++; return realSpawn(...a); };
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'revive-wipe-'));
process.env.REVIVE_DATA = DATA;
const jobs = require('../lib/jobs');
const images = require('../lib/images');

const ffmpeg = (...args) => {
  const r = cp.spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
};
const user = { id: 'u1', role: 'user' };
const JOB = 'a1';
const IMG = 'aaaaaaaaaaaaaaa1';

describe('wipe exports', { timeout: 60_000 }, () => {
  before(async () => {
    for (const d of ['jobs', `output/${JOB}`, `images/${IMG}`]) fs.mkdirSync(path.join(DATA, d), { recursive: true });
    const source = path.join(DATA, 'source.mp4');
    const out = path.join(DATA, 'output', JOB, 'out.mp4');
    for (const f of [source, out]) ffmpeg('testsrc2=size=320x240:rate=24:duration=1', '-pix_fmt', 'yuv420p', f);
    fs.writeFileSync(path.join(DATA, 'jobs', `${JOB}.json`), JSON.stringify({
      id: JOB, owner: 'u1', uploadId: '0000000000000001', name: 'a.mp4', kind: 'full', status: 'done', createdAt: 1,
      info: { width: 320, height: 240, fps: 24, duration: 1 }, workDir: path.join(DATA, 'work', JOB), source,
      plan: { W: 320, H: 240, outFps: '24/1', totalFrames: 24, segSeconds: 60, segments: [] },
      settings: { engine: 'classic', codec: 'h264', container: 'mp4', profile: 'dvd' },
      output: { name: 'out.mp4', path: out, size: 3 },
    }));
    for (const f of ['before.png', 'view.png']) ffmpeg('testsrc2=size=128x128:rate=1', '-frames:v', '1', path.join(DATA, 'images', IMG, f));
    fs.writeFileSync(path.join(DATA, 'images', IMG, 'meta.json'), JSON.stringify({
      id: IMG, owner: 'u1', name: 'a.png', bytes: 1, createdAt: 1, v: 1, info: { width: 128, height: 128 }, status: 'done',
      result: { name: 'a.png', W: 128, H: 128, before: 'before.png', view: 'view.png', v: 1 },
    }));
    await jobs.init();
    await images.init();
  });
  after(() => fs.rmSync(DATA, { recursive: true, force: true }));

  it('video: requests arriving together share one FFmpeg run', async () => {
    runs = 0;
    const files = await Promise.all([1, 2, 3].map(() => jobs.ensureWipeVideo(JOB)));
    assert.equal(runs, 1);
    assert.equal(new Set(files).size, 1);
    assert.ok(fs.statSync(files[0]).size > 1000);
    await jobs.ensureWipeVideo(JOB);
    assert.equal(runs, 1); // finished earlier: served from disk
  });

  it('photo: requests arriving together share one FFmpeg run, later ones still work', async () => {
    runs = 0;
    const files = await Promise.all([1, 2, 3].map(() => images.makeWipeClip(IMG, user)));
    assert.equal(runs, 1);
    assert.ok(fs.statSync(files[0].path).size > 1000);
    assert.equal(files[2].name, 'a [Revive wipe].mp4');
    await images.makeWipeClip(IMG, user);
    assert.equal(runs, 2);
    await assert.rejects(images.makeWipeClip(IMG, { id: 'someone-else', role: 'user' }), { status: 404 });
  });

  it('video: a failed run is not remembered', async () => {
    fs.rmSync(path.join(DATA, 'output', JOB, 'wipe.mp4'));
    const source = path.join(DATA, 'source.mp4');
    fs.renameSync(source, source + '.away');
    const r = await Promise.allSettled([jobs.ensureWipeVideo(JOB), jobs.ensureWipeVideo(JOB)]);
    assert.deepEqual(r.map((x) => x.status), ['rejected', 'rejected']);
    fs.renameSync(source + '.away', source);
    assert.ok(fs.existsSync(await jobs.ensureWipeVideo(JOB)));
  });
});
