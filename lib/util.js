const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');

const newId = () => crypto.randomBytes(8).toString('hex');
const round2 = (x) => Math.max(2, Math.round(x / 2) * 2);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const pad = (n, w = 5) => String(n).padStart(w, '0');

function parseRate(s) {
  if (!s) return 0;
  const [a, b] = String(s).split('/').map(Number);
  if (!b) return a || 0;
  return a / b;
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// ---------- what users are told ----------
// Tools, the system and GPU workers name files and folders of the server in their errors. Those go to the server
// log. Users see only messages written for them: httpError, publicError, or the plain sentence given to userMessage.
const GENERIC = 'Something went wrong on the server. Please try again. If it keeps happening, tell the administrator: the details are in the server log.';

/** An error whose message is meant for users. `detail` is added for the log only. */
function publicError(message, detail) {
  return Object.assign(new Error(detail ? `${message} (${detail})` : message), { userMessage: message });
}

/** What to tell the user about `e`: its own message if it was written for users, otherwise `fallback`. */
function userMessage(e, fallback = GENERIC) {
  if (e.userMessage) return e.userMessage;
  if (e.status) return e.message;
  if (e.code === 'ENOSPC' || /No space left on device/i.test(e.stderr || '')) return 'The server has run out of disk space. Free some space, then try again.';
  return fallback;
}

/** The same error, telling users `fallback` unless it already has something to tell them. */
const withUserMessage = (e, fallback) => (e.status ? e : Object.assign(e, { userMessage: userMessage(e, fallback) }));

const INTERNAL = / failed \(\w+\)|[A-Za-z]:\\|[\\/][^\s\\/:"']+[\\/]|\bE(NOENT|PERM|ACCES|BUSY|INVAL|NOSPC|IO)\b/;
/** Text from elsewhere (a worker, a record of an earlier version): `fallback` when it holds tool output or a path. */
const cleanMessage = (text, fallback) => (text && INTERNAL.test(text) ? fallback : text);

/** Atomic JSON write: write to a temp file, then rename over the target. */
async function writeJson(file, data) {
  const tmp = file + '.' + process.pid + '.' + newId() + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(data, null, 1));
  // Windows: antivirus/indexer can briefly lock the target; retry instead of failing.
  for (let i = 0; ; i++) {
    try {
      return await fsp.rename(tmp, file);
    } catch (e) {
      if (i >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) {
        await fsp.rm(tmp, { force: true }).catch(() => {});
        throw e;
      }
      await new Promise((r) => setTimeout(r, 50 * (i + 1)));
    }
  }
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** Callers with the same key while a task is still running share that one run and its result. */
const inFlight = new Map();
function shared(key, task) {
  if (!inFlight.has(key)) inFlight.set(key, task().finally(() => inFlight.delete(key)));
  return inFlight.get(key);
}

const rmrf = (p) => fsp.rm(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});

/**
 * Spawn a process. Resolves with { out, err } on exit code 0, otherwise rejects with the stderr tail.
 * opts.onSpawn(child) lets callers keep a handle for cancellation; opts.onStdout / opts.onStderr receive text.
 */
function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args.map(String), { windowsHide: true, cwd: opts.cwd });
    } catch (e) {
      return reject(e);
    }
    if (opts.onSpawn) opts.onSpawn(child);
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => {
      const s = d.toString();
      if (opts.capture) out += s;
      if (opts.onStdout) opts.onStdout(s);
    });
    child.stderr.on('data', (d) => {
      const s = d.toString();
      err = (err + s).slice(-(opts.errLimit || 16000));
      if (opts.onStderr) opts.onStderr(s);
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) return resolve({ out, err });
      const tail = err.trim().split(/\r?\n/).filter((l) => !/^\s*[\d.]+%\s*$/.test(l)).slice(-6).join('\n');
      const e = new Error(`${path.basename(cmd)} failed (${code ?? signal})${tail ? ': ' + tail : ''}`);
      e.killed = !!child.killedByUs;
      e.stderr = err;
      reject(e);
    });
  });
}

/** Parse ffmpeg `-progress pipe:1` output and report the latest frame number. */
function progressParser(onFrame) {
  let buf = '';
  return (s) => {
    buf += s;
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const l of lines) {
      const m = /^frame=(\d+)/.exec(l.trim());
      if (m) onFrame(Number(m[1]));
    }
  };
}

function safeName(s) {
  return String(s).replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120) || 'video';
}

module.exports = { newId, round2, clamp, pad, parseRate, httpError, publicError, userMessage, withUserMessage, cleanMessage, writeJson, readJson, shared, rmrf, run, progressParser, safeName };
