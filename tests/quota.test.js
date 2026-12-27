'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'revive-quota-'));
process.env.REVIVE_DATA = DATA;
const cfg = require('../lib/config');
const jobs = require('../lib/jobs');
const uploads = require('../lib/uploads');
const images = require('../lib/images');

const MB = 2 ** 20;
const quota = (bytes) => { cfg.QUOTA_GB_PER_USER = bytes / 2 ** 30; };
const video = (owner, size) => uploads.create({ name: 'a.mp4', size }, owner);
let png;
/** A photo upload the way the server passes it on: a stream, with or without a known length. */
const photo = (owner, { length = true, body = png } = {}) => images.create(
  Object.assign(Readable.from([body.subarray(0, 1000), body.subarray(1000)]), { headers: length ? { 'content-length': String(body.length) } : {} }),
  'a.png', { id: owner, role: 'user' });
const outcome = async (tasks) => {
  const r = await Promise.allSettled(tasks);
  for (const x of r) if (x.status === 'rejected') assert.equal(x.reason.status, 413, x.reason.stack);
  return r.filter((x) => x.status === 'fulfilled').length;
};

describe('storage quota', { timeout: 60_000 }, () => {
  before(async () => {
    const f = path.join(DATA, 'noise.png');
    const r = cp.spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'nullsrc=s=200x200,geq=random(1)*255:128:128', '-frames:v', '1', f], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    png = fs.readFileSync(f);
    fs.mkdirSync(path.join(DATA, 'jobs'), { recursive: true });
    fs.writeFileSync(path.join(DATA, 'jobs', 'a1.json'), JSON.stringify({
      id: 'a1', owner: 'renderer', uploadId: '0000000000000001', name: 'a.mp4', kind: 'full', status: 'done', createdAt: 1,
      info: { width: 320, height: 240, fps: 24, duration: 1 }, workDir: path.join(DATA, 'work', 'a1'),
      plan: { W: 640, H: 480, outFps: '24/1', totalFrames: 24, segSeconds: 60, segments: [] },
      settings: { engine: 'classic', codec: 'h264', container: 'mp4' }, output: { name: 'o.mp4', path: 'o.mp4', size: 7 * MB },
    }));
    await jobs.init();
    await images.init();
  });
  after(() => fs.rmSync(DATA, { recursive: true, force: true }));

  it('holds for videos that start uploading together', async () => {
    quota(10 * MB);
    assert.equal(await outcome([1, 2, 3, 4].map(() => video('v', 4 * MB))), 2);
    assert.equal(await outcome([video('v', 2 * MB)]), 1); // exactly full; refused uploads hold nothing
    assert.equal(await outcome([video('v', 1)]), 0);
    assert.equal(await outcome([video('someone-else', 4 * MB)]), 1);
  });

  it('holds for photos that upload together, with and without a known length', async () => {
    for (const length of [true, false]) {
      quota(png.length * 2.5);
      assert.equal(await outcome([1, 2, 3, 4].map(() => photo(`p${length}`, { length }))), 2);
    }
  });

  it('counts videos, photos and rendered outputs together', async () => {
    quota(10 * MB);
    assert.equal(await outcome([video('renderer', 4 * MB)]), 0); // 7 MB of renders
    assert.equal(await outcome([video('renderer', 3 * MB)]), 1);
    assert.equal(await outcome([photo('renderer')]), 0);
    quota(png.length + 100);
    assert.equal(await outcome([photo('mix')]), 1);
    assert.equal(await outcome([video('mix', 200)]), 0);
    assert.equal(await outcome([video('mix', 100)]), 1);
  });

  it('holds for a photo and a video together, and gives space back after a failed upload', async () => {
    quota(png.length * 1.5);
    assert.equal(await outcome([photo('both'), video('both', png.length)]), 1);
    await assert.rejects(photo('bad', { body: Buffer.alloc(png.length, 1) }), { status: 422 });
    assert.equal(await outcome([photo('bad')]), 1);
  });

  it('frees space when a video is deleted', async () => {
    quota(MB);
    const v = await video('d', MB);
    assert.equal(await outcome([video('d', MB)]), 0);
    await Promise.all([uploads.remove(v.id), uploads.list({ id: 'd', role: 'user' })]);
    assert.equal(await outcome([video('d', MB)]), 1);
  });
});
