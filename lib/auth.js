// Accounts and sessions. Passwords: scrypt with a per-user salt. Sessions: a stateless signed cookie
// (HMAC-SHA256) carrying user id, expiry and the user's session version, so changing a password or
// deleting a user signs that user out everywhere.
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const fsp = fs.promises;
const path = require('path');
const cfg = require('./config');
const { newId, httpError, writeJson, readJson } = require('./util');

const USERS_FILE = path.join(cfg.DATA, 'users.json');
const SECRET_FILE = path.join(cfg.DATA, 'session.key');
const COOKIE = 'revive_session';
const LEGACY_COOKIE = 'r4k_session';
const SESSION_DAYS = 30;
const USERNAME = /^[A-Za-z0-9._-]{3,32}$/;

let users = [];
// One-time code for creating the first admin from another computer. Without it, on a server reachable from
// the internet, whoever opened the site first could make themselves admin.
let setupCode = null;
let secret = null;
let saveChain = Promise.resolve();
const save = () => (saveChain = saveChain.then(() => writeJson(USERS_FILE, users)));

async function init() {
  await fsp.mkdir(cfg.DATA, { recursive: true });
  users = await readJson(USERS_FILE, []);
  try {
    secret = await fsp.readFile(SECRET_FILE);
  } catch {
    secret = crypto.randomBytes(32);
    await fsp.writeFile(SECRET_FILE, secret, { mode: 0o600 });
  }
  if (users.length === 0) {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no look-alikes (0/O, 1/I)
    const pick = () => Array.from(crypto.randomBytes(4), (b) => alphabet[b % alphabet.length]).join('');
    setupCode = `${pick()}-${pick()}`;
  }
}

/** Directly on this machine (not through a proxy): first setup needs no code. */
function isLocalDirect(req) {
  const a = req.socket.remoteAddress || '';
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(a) && !req.headers['x-forwarded-for'];
}

// ---------- passwords ----------
const scrypt = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1 }, (e, k) => (e ? rej(e) : res(k))));

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return { salt: salt.toString('hex'), hash: (await scrypt(pw, salt)).toString('hex') };
}
async function checkPassword(u, pw) {
  const k = await scrypt(String(pw), Buffer.from(u.salt, 'hex'));
  return crypto.timingSafeEqual(k, Buffer.from(u.hash, 'hex'));
}
function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.length < 8) throw httpError(400, 'Password must be at least 8 characters.');
  if (pw.length > 200) throw httpError(400, 'Password is too long.');
}

// ---------- sessions ----------
const b64 = (b) => Buffer.from(b).toString('base64url');
const sign = (data) => crypto.createHmac('sha256', secret).update(data).digest('base64url');

function makeCookie(u, req) {
  const exp = Date.now() + SESSION_DAYS * 86400e3;
  const payload = b64(JSON.stringify({ u: u.id, v: u.sessionVersion, exp }));
  const secure = isHttps(req) ? '; Secure' : '';
  return `${COOKIE}=${payload}.${sign(payload)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`;
}
function clearCookie(req) {
  const secure = isHttps(req) ? '; Secure' : '';
  return [
    `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`,
    `${LEGACY_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`,
  ];
}

function isHttps(req) {
  return !!(req.socket && req.socket.encrypted) || (cfg.TRUST_PROXY && String(req.headers['x-forwarded-proto'] || '').startsWith('https'));
}

/** The signed-in user for this request, or null. Accepts both current and legacy cookie names. */
function userFrom(req) {
  const cookies = String(req.headers.cookie || '').split(/;\s*/);
  const raw = cookies.find((c) => c.startsWith(COOKIE + '=')) || cookies.find((c) => c.startsWith(LEGACY_COOKIE + '='));
  if (!raw) return null;
  const val = raw.slice(raw.indexOf('=') + 1);
  const [payload, sig] = val.split('.');
  if (!payload || !sig) return null;
  const good = sign(payload);
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  let p;
  try { p = JSON.parse(Buffer.from(payload, 'base64url').toString()); } catch { return null; }
  if (!p || p.exp < Date.now()) return null;
  const u = users.find((x) => x.id === p.u);
  return u && u.sessionVersion === p.v ? u : null;
}

const publicUser = (u) => u && { id: u.id, username: u.username, role: u.role, createdAt: u.createdAt, notify: u.notify || null };

// ---------- brute-force protection: bounded Map with TTL pruning + per-IP global throttle ----------
const failures = new Map();
const MAX_FAILURE_ENTRIES = 10_000;
const FAILURE_TTL_MS = 60 * 60e3;

function pruneFailures(now = Date.now()) {
  for (const [k, f] of failures) {
    if (f.until < now && now - (f.last || 0) > FAILURE_TTL_MS) failures.delete(k);
  }
  while (failures.size > MAX_FAILURE_ENTRIES) {
    const oldest = failures.keys().next().value;
    failures.delete(oldest);
  }
}
setInterval(() => pruneFailures(), 10 * 60e3).unref();

/**
 * The visitor's address. Behind a trusted proxy: the LAST X-Forwarded-For entry, the one our own proxy wrote.
 * nginx and Cloudflare append to whatever the visitor sent, so anything before it can be made up.
 */
function clientIp(req) {
  if (cfg.TRUST_PROXY) {
    const ip = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
    if (net.isIP(ip)) return ip;
  }
  return req.socket.remoteAddress || 'local';
}
function throttleKey(req, username) {
  return `${clientIp(req)}|${String(username).toLowerCase()}`;
}
function ipKey(req) {
  return `ip|${clientIp(req)}`;
}
function checkThrottle(key) {
  const now = Date.now();
  const f = failures.get(key);
  if (f && f.until > now) throw httpError(429, `Too many attempts. Try again in ${Math.ceil((f.until - now) / 1000)} s.`);
}
function noteFailure(key, threshold = 5) {
  const now = Date.now();
  const f = failures.get(key) || { count: 0, until: 0, last: now };
  f.count++;
  f.last = now;
  if (f.count >= threshold) f.until = now + Math.min(15 * 60e3, 30e3 * 2 ** Math.min(6, f.count - threshold));
  failures.delete(key); // refresh insertion order (LRU)
  failures.set(key, f);
  if (failures.size > MAX_FAILURE_ENTRIES) pruneFailures(now);
}

// ---------- API ----------
const needsSetup = () => users.length === 0;

async function setup(body, req) {
  if (!needsSetup()) throw httpError(409, 'Setup is already done.');
  if (!isLocalDirect(req)) {
    const key = throttleKey(req, '#setup');
    const ik = ipKey(req);
    checkThrottle(key);
    checkThrottle(ik);
    const given = String(body.code || '').trim().toUpperCase();
    const ok = given.length === setupCode.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(setupCode));
    if (!ok) {
      noteFailure(key);
      noteFailure(ik, 20);
      throw httpError(403, 'Wrong setup code. It is printed in the server window/log when Revive starts.');
    }
  }
  const u = await createUser({ ...body, role: 'admin' });
  setupCode = null;
  return { user: publicUser(u), cookie: makeCookie(u, req) };
}

async function register(body, req) {
  if (needsSetup()) throw httpError(409, 'Create the admin account first.');
  if (!cfg.ALLOW_SIGNUP) throw httpError(403, 'Public registration is disabled on this server.');
  const ik = throttleKey(req, '#signup');
  checkThrottle(ik);
  const u = await createUser({ username: body.username, password: body.password, role: 'user' });
  noteFailure(ik, 10); // gentle throttle against mass account creation
  return { user: publicUser(u), cookie: makeCookie(u, req) };
}

async function createUser({ username, password, role }) {
  username = String(username || '').trim();
  if (!USERNAME.test(username)) throw httpError(400, 'Username: 3-32 letters, digits, dot, dash or underscore.');
  if (users.some((u) => u.username.toLowerCase() === username.toLowerCase())) throw httpError(409, 'That username is taken.');
  validatePassword(password);
  const u = { id: newId(), username, role: role === 'admin' ? 'admin' : 'user', sessionVersion: 1, createdAt: Date.now(), ...(await hashPassword(password)) };
  users.push(u);
  await save();
  return u;
}

async function login({ username, password }, req) {
  const key = throttleKey(req, username);
  const ik = ipKey(req);
  checkThrottle(key);
  checkThrottle(ik);
  const u = users.find((x) => x.username.toLowerCase() === String(username || '').trim().toLowerCase());
  // Hash even for unknown users so response time does not reveal which usernames exist.
  const ok = u ? await checkPassword(u, password || '') : (await hashPassword(String(password || 'x')), false);
  if (!ok) {
    noteFailure(key, 5);
    noteFailure(ik, 25); // stops username-spraying across accounts from one IP
    throw httpError(401, 'Wrong username or password.');
  }
  failures.delete(key);
  return { user: publicUser(u), cookie: makeCookie(u, req) };
}

async function changePassword(u, { current, password }) {
  if (!(await checkPassword(u, current || ''))) throw httpError(403, 'Current password is wrong.');
  validatePassword(password);
  Object.assign(u, await hashPassword(password), { sessionVersion: u.sessionVersion + 1 });
  await save();
  return u;
}

async function resetPassword(id, { password }) {
  const u = users.find((x) => x.id === id);
  if (!u) throw httpError(404, 'User not found');
  validatePassword(password);
  Object.assign(u, await hashPassword(password), { sessionVersion: u.sessionVersion + 1 });
  await save();
  return publicUser(u);
}

async function removeUser(id, me) {
  if (id === me.id) throw httpError(400, 'You cannot delete your own account.');
  const u = users.find((x) => x.id === id);
  if (!u) throw httpError(404, 'User not found');
  if (u.role === 'admin' && users.filter((x) => x.role === 'admin').length === 1) throw httpError(400, 'Keep at least one admin.');
  users = users.filter((x) => x.id !== id);
  await save();
}

async function deleteSelf(me, password) {
  if (!(await checkPassword(me, password || ''))) throw httpError(403, 'Password is wrong.');
  if (me.role === 'admin' && users.filter((x) => x.role === 'admin').length === 1) {
    throw httpError(400, 'Cannot delete the last admin account.');
  }
  users = users.filter((x) => x.id !== me.id);
  await save();
}

/** Requests that change things must come from this site (defence in depth on top of SameSite cookies). */
function checkOrigin(req) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
  const origin = req.headers.origin;
  if (!origin) return; // non-browser clients (curl, scripts) send no Origin; they still need the cookie
  let host;
  try { host = new URL(origin).host; } catch { throw httpError(403, 'Bad origin'); }
  const expected = (cfg.TRUST_PROXY && req.headers['x-forwarded-host']) || req.headers.host;
  if (host !== expected) throw httpError(403, 'Cross-site request blocked');
}

/** Helper used across uploads, jobs, images, previews to enforce STRICT_PRIVACY. */
function canAccessOwner(user, ownerId) {
  if (!user) return false;
  if (user.id === ownerId) return true;
  if (user.role === 'admin' && !cfg.STRICT_PRIVACY) return true;
  return false;
}

async function setNotify(u, notify) {
  u.notify = notify;
  await save();
  return publicUser(u);
}

const getUser = (id) => users.find((u) => u.id === id) || null;
const userName = (id) => users.find((u) => u.id === id)?.username || 'unknown';
const firstAdminId = () => users.find((u) => u.role === 'admin')?.id || null;

module.exports = {
  init, needsSetup, setup, register, login, userFrom, publicUser, createUser, changePassword, resetPassword, removeUser, deleteSelf,
  isLocalDirect, setupCode: () => setupCode, canAccessOwner,
  listUsers: () => users.map(publicUser), clearCookie, checkOrigin, userName, firstAdminId,
  COOKIE, LEGACY_COOKIE, sessionCookie: makeCookie, setNotify, getUser,
  _stats: () => ({ failureEntries: failures.size }), _pruneFailures: pruneFailures,
};
