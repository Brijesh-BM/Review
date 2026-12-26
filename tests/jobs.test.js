'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Own data folder: must be set before the config module is loaded.
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'revive-jobs-'));
process.env.REVIVE_DATA = DATA;
const jobs = require('../lib/jobs');

const doneJob = (id, createdAt) => ({
  id, owner: 'u1', uploadId: '0000000000000001', name: `${id}.mp4`, kind: 'full', status: 'done', createdAt,
  info: { width: 320, height: 240, fps: 24, duration: 1 }, workDir: path.join(DATA, 'work', id),
  plan: { W: 640, H: 480, outFps: '24/1', totalFrames: 24, segSeconds: 60, segments: [] },
  settings: { engine: 'classic', codec: 'h264', container: 'mp4', profile: 'dvd' },
  output: { name: 'out.mp4', path: path.join(DATA, 'output', id, 'out.mp4'), size: 3 },
});
const user = { id: 'u1', role: 'user' };
const ids = () => jobs.list(user).map((j) => j.id);

describe('render queue', () => {
  before(async () => {
    fs.mkdirSync(path.join(DATA, 'jobs'), { recursive: true });
    ['a1', 'a2', 'a3'].forEach((id, i) => {
      fs.writeFileSync(path.join(DATA, 'jobs', `${id}.json`), JSON.stringify(doneJob(id, i + 1)));
      fs.mkdirSync(path.join(DATA, 'output', id), { recursive: true });
      fs.writeFileSync(path.join(DATA, 'output', id, 'out.mp4'), 'abc');
    });
    await jobs.init();
  });
  after(() => fs.rmSync(DATA, { recursive: true, force: true }));

  it('deletes only the requested job when two deletes arrive together', async () => {
    assert.deepEqual(ids(), ['a1', 'a2', 'a3']);
    const r = await Promise.allSettled([jobs.remove('a1'), jobs.remove('a1')]);
    assert.deepEqual(ids(), ['a2', 'a3']);
    assert.equal(r[0].status, 'fulfilled');
    assert.equal(r[1].reason?.status, 404); // same answer as deleting it a second time later
    assert.equal(fs.existsSync(path.join(DATA, 'jobs', 'a1.json')), false);
    assert.equal(fs.existsSync(path.join(DATA, 'output', 'a1')), false);
    assert.equal(fs.existsSync(path.join(DATA, 'output', 'a3', 'out.mp4')), true);
  });
});
