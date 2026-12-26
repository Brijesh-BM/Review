'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'revive-images-'));
process.env.REVIVE_DATA = DATA;
const images = require('../lib/images');

const user = { id: 'u1', role: 'user' };
const [A, B, OTHERS] = ['aaaaaaaaaaaaaaa1', 'aaaaaaaaaaaaaaa2', 'aaaaaaaaaaaaaaa3'];

describe('photo queue', () => {
  before(async () => {
    for (const id of [A, B, OTHERS]) {
      fs.mkdirSync(path.join(DATA, 'images', id), { recursive: true });
      fs.writeFileSync(path.join(DATA, 'images', id, 'meta.json'), JSON.stringify({
        id, owner: id === OTHERS ? 'u2' : 'u1', name: 'a.png', bytes: 1, createdAt: 1, v: 1, info: { width: 64, height: 64 },
        // "document" renders with Classic, "photo" keeps the engine asked for
        recommended: id === A ? 'document' : 'photo', status: 'ready', settings: null, result: null,
      }));
    }
    await images.init();
  });
  after(() => fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const untouched = () => {
    for (const id of [A, B]) {
      const v = images.view(id, user);
      assert.deepEqual([v.status, v.settings, v.queuedAt], ['ready', null, null]);
    }
  };

  it('queues nothing when one picture of the batch does not exist or belongs to someone else', () => {
    for (const bad of [OTHERS, 'ffffffffffffffff']) {
      assert.throws(() => images.enqueue([A, B, bad], { engine: 'classic' }, user), { status: 404 });
      untouched();
    }
  });

  it('queues nothing when one picture of the batch cannot be rendered', () => {
    // No GPU worker is online: A could run with Classic, B could not.
    assert.throws(() => images.enqueue([A, B], { engine: 'remote' }, user, { useRecommended: true }), { status: 400 });
    untouched();
  });

  it('counts a picture that is listed twice once', () => {
    assert.deepEqual(images.enqueue([A, A, B], { engine: 'classic' }, user), { queued: 2 });
    images.cancel(A, user);
    images.cancel(B, user);
  });
});
