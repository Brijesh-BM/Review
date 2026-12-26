'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'revive-uploads-'));
process.env.REVIVE_DATA = DATA;
const cfg = require('../lib/config');
const uploads = require('../lib/uploads');

/** An upload as a server that was stopped in the middle of its analysis left it. */
function interrupted(id, ageHours, content) {
  const dir = path.join(DATA, 'uploads', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'source.mp4'), content);
  const at = Date.now() - ageHours * 3600e3;
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    id, owner: 'u1', name: 'a.mp4', size: content.length, chunkSize: cfg.CHUNK_SIZE, chunks: 1, received: [1],
    complete: false, analyzing: true, createdAt: at, updatedAt: at, file: 'source.mp4',
  }));
  return dir;
}

describe('uploads after a restart', { timeout: 60_000 }, () => {
  let clip;
  before(() => {
    const f = path.join(DATA, 'clip.mp4');
    const r = cp.spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24:duration=1', '-pix_fmt', 'yuv420p', f], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    clip = fs.readFileSync(f);
  });
  after(() => fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

  it('analyses an interrupted upload again', async () => {
    const id = 'aaaaaaaaaaaaaaa1';
    interrupted(id, 0, clip);
    assert.equal((await uploads.get(id)).analyzing, false);
    const started = await uploads.complete(id);
    assert.equal(started.analyzing, true);
    let u;
    for (let i = 0; i < 200 && !(u = await uploads.get(id)).complete && !u.error; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(u.complete, true, u.error);
    assert.equal(u.info.width, 320);
  });

  it('cleans up an old interrupted upload, but not one being analysed now', async () => {
    const old = interrupted('aaaaaaaaaaaaaaa2', 1000, clip);
    const busy = interrupted('aaaaaaaaaaaaaaa3', 1000, clip);
    const running = uploads.complete('aaaaaaaaaaaaaaa3', { sync: true });
    await uploads.get('aaaaaaaaaaaaaaa3');
    await uploads.cleanupStale();
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.existsSync(busy), true);
    assert.equal((await running).complete, true);
  });
});
