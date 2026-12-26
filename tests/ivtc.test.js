'use strict';
// Film on NTSC video (3:2 pulldown): 24 pictures a second stored as 30. Every picture of the test film carries its
// own number as a bar code, so the rendered film shows whether a picture is missing, doubled or moved at a join.
// The GPU worker and RIFE are stand-ins that only do what the real ones do to the frame count.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'revive-ivtc-'));
process.env.REVIVE_DATA = DATA;
const cfg = require('../lib/config');
const RIFE = path.join(DATA, 'rife');

// RIFE stand-in: 2 pictures per input. A real in-between picture lies between k and k+1; here it is k+1 itself, which
// also shows whether the last one of a segment was made from the next segment's first picture.
const RIFE_CODE = `const fs = require('fs'), path = require('path'), a = process.argv.slice(1);
const arg = (n) => a[a.indexOf(n) + 1], [i, o, n] = [arg('-i'), arg('-o'), Number(arg('-n'))];
const files = fs.readdirSync(i).sort();
for (let k = 0; k < n; k++) fs.copyFileSync(path.join(i, files[Math.min(files.length - 1, Math.ceil(k / 2))]), path.join(o, String(k + 1).padStart(8, '0') + '.png'));`;
const realSpawn = cp.spawn;
cp.spawn = (cmd, args, opts) => (cmd === path.join(RIFE, cfg.RIFE_BIN_NAME)
  ? realSpawn(process.execPath, ['-e', RIFE_CODE, '--', ...args], opts) : realSpawn(cmd, args, opts));

const engine = require('../lib/engine');
const remote = require('../lib/remote');
const probe = require('../lib/probe');
const { normalizeSettings } = require('../lib/presets');

const FILM = 24000 / 1001;
const ffmpeg = (...args) => new Promise((resolve, reject) => {
  const c = realSpawn('ffmpeg', ['-hide_banner', '-nostdin', '-y', '-v', 'error', ...args.map(String)], { windowsHide: true });
  const out = [];
  let err = '';
  c.stdout.on('data', (d) => out.push(d));
  c.stderr.on('data', (d) => (err += d));
  c.on('error', reject);
  c.on('close', (code) => (code ? reject(new Error(err)) : resolve(Buffer.concat(out))));
});

/** The numbers on the pictures of a video or still. */
async function numbers(file) {
  const px = await ffmpeg('-i', file, '-vf', 'scale=8:1:flags=area,format=gray', '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1');
  return Array.from({ length: px.length / 8 }, (_, i) => px.subarray(i * 8, i * 8 + 8).reduce((n, v, bit) => n + (v > 127 ? 2 ** bit : 0), 0));
}
const upTo = (n, from = 0) => Array.from({ length: n }, (_, i) => from + i);

/** Same pictures in the same order. The message lists where the order breaks ("59 > 58 at 60"), not hundreds of numbers. */
function samePictures(got, want, what = 'film') {
  const breaks = (a) => a.flatMap((n, i) => (i && n !== a[i - 1] + 1 && n !== a[i - 1] ? [`${a[i - 1]} > ${n} at ${i}`] : []));
  const at = want.findIndex((n, i) => n !== got[i]);
  if (got.length === want.length && at === -1) return;
  assert.fail(`${what}: ${got.length} pictures (${got[0]} to ${got[got.length - 1]}), expected ${want.length} (${want[0]} to ${want[want.length - 1]}); `
    + `first difference at ${at}; order breaks: ${breaks(got).slice(0, 8).join(', ') || 'none'}`);
}

/** A GPU worker that hands back the frames of the segment as they are, without the key and context frames. */
const tasks = new Map();
const worker = http.createServer((req, res) => {
  const json = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (req.url === '/health') {
    return json({ service: 'revive4k-worker', device: 'cpu', gpus: [], encoders: ['ffv1'], queued: 0, engines: {
      spandrel: { available: true, models: [{ id: 'RealESRGAN_x4plus', label: 'x' }] },
      colorize: { available: true, pins: true, models: [{ id: 'ddcolor_modelscope' }] }, dust: { available: true } } });
  }
  const [, , id, action] = req.url.split('/');
  const file = path.join(DATA, `task_${id}`);
  if (action === 'input') return req.pipe(fs.createWriteStream(`${file}.in.mkv`)).on('finish', () => json({}));
  if (action === 'output') return fs.createReadStream(`${file}.out.mkv`).pipe(res);
  if (action === 'start') {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', async () => {
      const t = { status: 'running', progress: 0, p: JSON.parse(body) };
      tasks.set(id, t);
      json({});
      try {
        t.input = await numbers(`${file}.in.mkv`);
        const first = (t.p.keys || 0) + (t.p.skip_head || 0);
        const end = t.input.length - (t.p.skip_tail || 0);
        await ffmpeg('-i', `${file}.in.mkv`, '-vf', `trim=start_frame=${first}:end_frame=${end},setpts=N/((${t.p.fps})*TB),scale=320:240,format=yuv420p`,
          '-fps_mode', 'cfr', '-r', t.p.fps, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', 12, `${file}.out.mkv`);
        t.status = 'done';
      } catch (e) {
        Object.assign(t, { status: 'error', error: e.message });
      }
    });
    return;
  }
  json({ status: tasks.get(id)?.status, progress: 0, error: tasks.get(id)?.error });
});

describe('film with 3:2 pulldown', { timeout: 240_000 }, () => {
  const sources = {};
  let jobNo = 0;

  before(async () => {
    const film = (extra) => ['-f', 'lavfi', '-i', `color=black:s=320x240:r=24000/1001:d=12,geq=lum='16+219*mod(floor(N/pow(2,floor(X/40))),2)':cb=128:cr=128,trim=end_frame=256${extra}`];
    const video = ['-pix_fmt', 'yuv420p', '-colorspace', 'smpte170m'];
    const file = (n) => path.join(DATA, n);
    await Promise.all([
      ffmpeg(...film(',telecine=pattern=23'), ...video, '-c:v', 'libx264', '-crf', 8, '-g', 24, '-flags', '+ildct+ilme', file('film.mkv')),
      ffmpeg(...film(',telecine=pattern=23'), ...video, '-c:v', 'mpeg2video', '-q:v', 2, '-g', 12, '-bf', 2, '-flags', '+ildct+ilme', file('film.mpg')),
      ffmpeg(...film(',telecine=pattern=23'), ...video, '-c:v', 'mpeg4', '-q:v', 2, '-g', 24, '-flags', '+ildct+ilme', file('film.avi')),
      ffmpeg(...film(''), ...video, '-c:v', 'libx264', '-crf', 8, '-g', 24, file('plain.mkv')),
    ]);
    // The picture starts 2 frames after the sound, as on many DVDs.
    await ffmpeg('-itsoffset', 2 * 1001 / 30000, '-i', file('film.mkv'), '-f', 'lavfi', '-i', 'sine=duration=10.7', '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'flac', file('film-late.mkv'));
    for (const n of ['film.mkv', 'film.mpg', 'film.avi', 'film-late.mkv', 'plain.mkv']) {
      // What the analysis would say (recognising pulldown is not what is tested here).
      sources[n] = { file: file(n), info: await probe.probe(file(n)), analysis: { interlaced: false, telecine: n.startsWith('film'), monochrome: false } };
    }
    fs.mkdirSync(path.join(RIFE, cfg.RIFE_MODEL), { recursive: true });
    fs.writeFileSync(path.join(RIFE, cfg.RIFE_BIN_NAME), '');
    await new Promise((r) => worker.listen(0, '127.0.0.1', r));
    const w = await remote.add({ url: `http://127.0.0.1:${worker.address().port}`, token: 'test-token' });
    assert.equal(w.online, true, w.error);
    Object.assign(cfg, { AI_SEGMENT_SECONDS: 2, REMOTE_SEGMENT_SECONDS: 2, SEGMENT_SECONDS: 2 });
  });
  after(() => {
    worker.closeAllConnections();
    worker.close();
    fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  /** Renders the film in 2-second segments. Returns the numbers in the finished film, per segment, and the worker's tasks. */
  async function render(source, settings, { range = null, rife = true } = {}) {
    const src = sources[source];
    cfg.RIFE_DIR = rife ? RIFE : path.join(DATA, 'none');
    const s = normalizeSettings({
      autoCrop: false, deblock: 0, denoise: 0, sharpen: 0, grain: 0, shimmer: 0, saturation: 1, colorize: 'off', dust: false,
      engine: 'classic', remoteEngine: 'spandrel', remoteModel: 'RealESRGAN_x4plus', codec: 'h264', container: 'mkv', ...settings,
    });
    const plan = engine.makePlan(src, s, range);
    Object.assign(plan, { W: 320, H: 240 });
    const job = { id: `j${++jobNo}`, kind: range ? 'clip' : 'full', name: 'film.mkv', source: src.file, info: src.info, analysis: src.analysis, settings: s, plan, workDir: path.join(DATA, 'work', `j${jobNo}`) };
    fs.mkdirSync(job.workDir, { recursive: true });
    tasks.clear();
    const progress = [];
    await Promise.all(plan.segments.map((seg) => engine.runSegment(job, seg, { onSpawn() {}, isCancelled: () => false, onProgress: (f) => { progress[seg.i] = f / seg.frames; } })));
    const parts = [];
    for (const seg of plan.segments) parts.push(await numbers(engine.segPath(job, seg)));
    const out = await engine.assemble(job, { onSpawn() {} });
    return { plan, parts, film: await numbers(out.path), progress, tasks: [...tasks.values()], rate: (await probe.probe(out.path)).fps };
  }

  for (const source of ['film.mkv', 'film.mpg', 'film.avi']) {
    it(`Classic: every picture once (${source})`, async () => {
      const r = await render(source, {});
      assert.ok(r.parts.length >= 5);
      samePictures(r.film, upTo(256));
      assert.ok(Math.abs(r.rate - FILM) < 0.01, `${r.rate} fps`);
      assert.ok(r.progress.every((p) => p > 0.9 && p < 1.1), `progress ${r.progress}`);
    });
  }

  it('Classic: every picture once when the picture starts after the sound', async () => {
    const r = await render('film-late.mkv', {});
    samePictures([...new Set(r.film)], upTo(256));
  });

  /** What every worker task must look like: neighbours in order, and as many as it was told to drop again. */
  const checkTasks = (r, context) => {
    for (const t of r.tasks) {
      const body = t.input.slice(t.p.keys || 0);
      samePictures(body, upTo(body.length, body[0]), 'worker task');
      const start = body[0] + t.p.skip_head;
      const end = body[body.length - 1] + 1 - t.p.skip_tail;
      assert.equal(t.p.skip_head, Math.min(context, start), `context before picture ${start}`);
      if (end < 256) assert.equal(t.p.skip_tail, Math.min(context, 256 - end), `context after picture ${end - 1}`);
    }
  };

  it('GPU worker with colour: 48 pictures of context, every picture once', async () => {
    const r = await render('film.mkv', { engine: 'remote', colorize: 'on' });
    samePictures(r.film, upTo(256));
    checkTasks(r, 48);
  });

  it('GPU worker with dust repair: 1 picture of context, every picture once', async () => {
    const r = await render('film.mpg', { engine: 'remote', dust: true });
    samePictures(r.film, upTo(256));
    checkTasks(r, 1);
  });

  it('colour pins sit on the pinned picture and cover its shot', async () => {
    // Pictures 72 to 143 are "the shot" (3.003 s to 6.006 s), pinned on picture 120 (5.005 s).
    const at = (n) => (n * 1001) / 24000;
    const pin = { t: at(120), from: at(72), to: at(144), x: 0.5, y: 0.5, color: '#aa3322' };
    const r = await render('film.mkv', { engine: 'remote', colorize: 'on', colorPins: [pin] });
    samePictures(r.film, upTo(256));
    let pinned = 0;
    for (const t of r.tasks) {
      const body = t.input.slice(t.p.keys || 0);
      samePictures(body, upTo(body.length, body[0]), 'worker task');
      if (body[0] >= 144 || body[body.length - 1] < 72) { assert.equal(t.p.pins, undefined); continue; }
      pinned++;
      assert.deepEqual(t.input.slice(0, t.p.keys), [120]);
      const [p] = t.p.pins;
      assert.equal(p.key_offset, body[0] - 120);
      assert.deepEqual([body[0] + p.from, body[0] + p.to], [Math.max(72, body[0]), Math.min(144, body[body.length - 1] + 1)]);
    }
    assert.ok(pinned >= 3);
  });

  const doubled = (n) => upTo(2 * n).map((i) => Math.min(n - 1, Math.ceil(i / 2)));
  for (const engineName of ['classic', 'remote']) {
    it(`RIFE smooth motion (${engineName}): every picture and one in between`, async () => {
      const r = await render('film.mkv', { engine: engineName, motion: 'smooth' });
      assert.equal(r.plan.interp, 'rife');
      samePictures(r.film, doubled(256));
      assert.ok(Math.abs(r.rate - 2 * FILM) < 0.02, `${r.rate} fps`);
    });
  }

  it('FFmpeg smooth motion: every second picture is a real one, in order', async () => {
    const r = await render('film.mkv', { motion: 'smooth' }, { rife: false });
    assert.equal(r.plan.interp, 'minterpolate');
    for (const part of r.parts.slice(0, -1)) assert.equal(part.length % 2, 0);
    const real = r.film.filter((_, i) => i % 2 === 0);
    samePictures(real.slice(0, 250), upTo(250));
  });

  it('a clip from the middle has the same pictures as the whole film', async () => {
    const r = await render('film.mkv', { engine: 'remote', colorize: 'on' }, { range: { start: 97 / (30000 / 1001), duration: 5 } });
    assert.equal(r.film.length, 120);
    samePictures(r.film, upTo(120, 78)); // video frame 97 = film picture 77.6
    checkTasks(r, 48);
  });

  it('a preview shows the picture the render makes there', async () => {
    const src = sources['film.mkv'];
    const at = (n) => (n * 1001) / 24000;
    const pin = { t: at(120), from: at(72), to: at(240), x: 0.5, y: 0.5, color: '#aa3322' };
    const base = { autoCrop: false, deblock: 0, denoise: 0, sharpen: 0, grain: 0, shimmer: 0, saturation: 1, colorize: 'off', remoteEngine: 'spandrel', remoteModel: 'RealESRGAN_x4plus' };
    for (const [n, extra] of [[0, { engine: 'classic' }], [100, { engine: 'classic' }], [203, { engine: 'classic' }],
      [100, { engine: 'remote', dust: true }], [203, { engine: 'remote', colorize: 'on', colorPins: [pin] }]]) {
      tasks.clear();
      const r = await engine.renderPreview({ file: src.file, info: src.info, analysis: src.analysis }, normalizeSettings({ ...base, ...extra }), at(n), 'abc');
      assert.deepEqual(await numbers(path.join(cfg.PREVIEWS, 'abc', r.id, 'after.jpg')), [n]);
      for (const t of tasks.values()) assert.deepEqual(t.input, t.p.keys ? [120, n] : [n - 1, n, n + 1]);
    }
  });

  it('film without pulldown stays as it was', async () => {
    const r = await render('plain.mkv', { engine: 'remote', colorize: 'on' });
    samePictures(r.film, upTo(256));
    checkTasks(r, 48);
    const smooth = await render('plain.mkv', { motion: 'smooth' });
    samePictures(smooth.film, doubled(256));
  });
});
