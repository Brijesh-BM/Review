'use strict';
// Runs the real Caddyfile in the official Caddy image and sends uploads through it. Skipped without Docker.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const IMAGE = 'caddy:2';
const MiB = 2 ** 20;
const docker = (...args) => spawnSync('docker', args, { encoding: 'utf8' });

function dockerReady() {
  if (docker('info').status !== 0) return false;
  return docker('image', 'inspect', IMAGE).status === 0 || docker('pull', '-q', IMAGE).status === 0;
}

/** POST/PUT `size` bytes; resolves with the status, or 'closed' when the proxy hangs up mid-upload. */
function send(port, method, url, size, chunked = false) {
  return new Promise((resolve) => {
    const headers = chunked ? {} : { 'Content-Length': size };
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', () => resolve('closed'));
    const block = Buffer.alloc(MiB);
    let left = size;
    const pump = () => {
      while (left > 0) {
        const n = Math.min(left, MiB);
        left -= n;
        if (!req.write(n === MiB ? block : block.subarray(0, n))) { req.once('drain', pump); return; }
      }
      req.end();
    };
    pump();
  });
}

describe('Caddyfile upload limits', { skip: dockerReady() ? false : 'needs Docker and the caddy:2 image', timeout: 180_000 }, () => {
  let backend;
  const containers = [];
  let received = 0;

  async function startCaddy(env = {}) {
    const name = `revive-caddy-test-${process.pid}-${containers.length}`;
    const conf = fs.readFileSync(path.join(__dirname, '..', 'Caddyfile'), 'utf8')
      .replace('revive:4000', `host.docker.internal:${backend.address().port}`);
    const p = spawn('docker', ['run', '--rm', '-i', '--name', name, '--add-host', 'host.docker.internal:host-gateway',
      '-p', '127.0.0.1::8080', '-e', 'DOMAIN=:8080', ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
      IMAGE, 'caddy', 'run', '--config', '-', '--adapter', 'caddyfile'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let log = '';
    p.stderr.on('data', (d) => (log += d));
    containers.push(name);
    p.stdin.end(conf);
    for (let i = 0; i < 100; i++) {
      const m = /:(\d+)\s*$/.exec(docker('port', name, '8080').stdout.trim());
      if (m && (await send(Number(m[1]), 'POST', '/ready', 1)) === 200) return Number(m[1]);
      if (p.exitCode != null) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`Caddy did not start:\n${log.slice(-2000)}`);
  }

  before(async () => {
    backend = http.createServer((req, res) => {
      received = 0;
      req.on('data', (d) => (received += d.length));
      req.on('error', () => {});
      req.on('end', () => res.end('ok'));
    });
    await new Promise((r) => backend.listen(0, '0.0.0.0', r));
  });
  after(() => {
    if (containers.length) docker('rm', '-f', ...containers);
    backend.closeAllConnections();
    backend.close();
  });

  it('accepts photos up to 200 MB, and only on the photo upload route', async () => {
    const port = await startCaddy();
    assert.equal(await send(port, 'POST', '/api/images?name=a.png', 40 * MiB), 200);
    assert.equal(received, 40 * MiB);
    assert.equal(await send(port, 'POST', '/api/images?name=a.png', 200 * MiB), 200);
    assert.equal(received, 200 * MiB);
    assert.notEqual(await send(port, 'POST', '/api/images?name=a.png', 200 * MiB + 1), 200);

    // A video chunk is 16 MB and passes; everything else stays at 32 MB.
    assert.equal(await send(port, 'PUT', '/api/uploads/ab/chunks/0', 16 * MiB), 200);
    for (const [method, url] of [['PUT', '/api/uploads/ab/chunks/0'], ['PUT', '/api/images'], ['POST', '/api/images/render'], ['POST', '/api/auth/login'], ['POST', '/']]) {
      assert.notEqual(await send(port, method, url, 33 * MiB), 200, `${method} ${url} let 33 MB through`);
      assert.notEqual(await send(port, method, url, 33 * MiB, true), 200, `${method} ${url} let 33 MB through (chunked)`);
    }
  });

  it('follows IMAGE_MAX_MB', async () => {
    const port = await startCaddy({ IMAGE_MAX_MB: '50' });
    assert.equal(await send(port, 'POST', '/api/images?name=a.png', 50 * MiB), 200);
    assert.notEqual(await send(port, 'POST', '/api/images?name=a.png', 50 * MiB + 1), 200);
  });
});
