// Accounts and sessions. Passwords: scrypt with a per-user salt. Sessions: a stateless signed cookie
// (HMAC-SHA256) carrying user id, expiry and the user's session version, so changing a password or
// deleting a user signs that user out everywhere.
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const cfg = require('./config');
const { newId, httpError, writeJson, readJson } = require('./util');

const USERS_FILE = path.join(cfg.DATA, 'users.json');
const SECRET_FILE = path.join(cfg.DATA, 'session.key');
const COOKIE = 'r4k_session';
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
const clearCookie = (req) => `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isHttps(req) ? '; Secure' : ''}`;

function isHttps(req) {
  return !!(req.socket && req.socket.encrypted) || (cfg.TRUST_PROXY && String(req.headers['x-forwarded-proto'] || '').startsWith('https'));
}

/** The signed-in user for this request, or null. */
function userFrom(req) {
  const raw = String(req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(COOKIE + '='));
  if (!raw) return null;
  const [payload, sig] = raw.slice(COOKIE.length + 1).split('.');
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

// ---------- brute-force protection: per IP+username, doubling lockouts after 5 failures ----------
const failures = new Map();
/** The visitor's address. Behind a trusted proxy every request comes from the proxy, so use the
 *  address it forwards (the left-most X-Forwarded-For entry) to keep lockouts per visitor. */
function clientIp(req) {
  if (cfg.TRUST_PROXY && req.headers['x-forwarded-for']) return String(req.headers['x-forwarded-for']).split(',')[0].trim();
  return req.socket.remoteAddress;
}
function throttleKey(req, username) {
  return `${clientIp(req)}|${String(username).toLowerCase()}`;
}
function checkThrottle(key) {
  const f = failures.get(key);
  if (f && f.until > Date.now()) throw httpError(429, `Too many attempts. Try again in ${Math.ceil((f.until - Date.now()) / 1000)} s.`);
}
function noteFailure(key) {
  const f = failures.get(key) || { count: 0, until: 0 };
  f.count++;
  if (f.count >= 5) f.until = Date.now() + Math.min(15 * 60e3, 30e3 * 2 ** (f.count - 5));
  failures.set(key, f);
}

// ---------- API ----------
const needsSetup = () => users.length === 0;

async function setup(body, req) {
  if (!needsSetup()) throw httpError(409, 'Setup is already done.');
  if (!isLocalDirect(req)) {
    const key = throttleKey(req, '#setup');
    checkThrottle(key);
    const given = String(body.code || '').trim().toUpperCase();
    const ok = given.length === setupCode.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(setupCode));
    if (!ok) {
      noteFailure(key);
      throw httpError(403, 'Wrong setup code. It is printed in the server window/log when Revive starts.');
    }
  }
  const u = await createUser({ ...body, role: 'admin' });
  setupCode = null;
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
  checkThrottle(key);
  const u = users.find((x) => x.username.toLowerCase() === String(username || '').trim().toLowerCase());
  // Hash even for unknown users so response time does not reveal which usernames exist.
  const ok = u ? await checkPassword(u, password || '') : (await hashPassword(String(password || 'x')), false);
  if (!ok) {
    noteFailure(key);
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

async function setNotify(u, notify) {
  u.notify = notify;
  await save();
  return publicUser(u);
}

const getUser = (id) => users.find((u) => u.id === id) || null;
const userName = (id) => users.find((u) => u.id === id)?.username || 'unknown';
const firstAdminId = () => users.find((u) => u.role === 'admin')?.id || null;

module.exports = {
  init, needsSetup, setup, login, userFrom, publicUser, createUser, changePassword, resetPassword, removeUser,
  isLocalDirect, setupCode: () => setupCode,
  listUsers: () => users.map(publicUser), clearCookie, checkOrigin, userName, firstAdminId, COOKIE, sessionCookie: makeCookie, setNotify, getUser,
};
