// "Your render is done" alerts to a per-user webhook: ntfy (phone push), Discord, Slack, or any JSON endpoint.
// Webhook URLs are user input, so only https to public addresses is allowed. Resolved IPs are PINNED directly
// into the HTTPS request (prevents DNS-rebinding TOCTOU between validation and connection).
const dns = require('dns').promises;
const https = require('https');
const net = require('net');
const auth = require('./auth');
const { httpError } = require('./util');

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
}

/** Throws unless the URL is https and every address it resolves to is public. Returns { url, pinnedIp, family }. */
async function assertSafeUrl(raw) {
  let u;
  try { u = new URL(String(raw).trim()); } catch { throw httpError(400, 'That is not a valid link.'); }
  if (u.protocol !== 'https:') throw httpError(400, 'Use an https:// link.');
  if (u.username || u.password) throw httpError(400, 'Links with a username or password are not allowed.');
  if (net.isIP(u.hostname)) {
    if (isPrivateIp(u.hostname)) throw httpError(400, 'Links to private or local network addresses are not allowed.');
    return { url: u, pinnedIp: u.hostname, family: net.isIP(u.hostname) };
  }
  let addrs;
  try { addrs = await dns.lookup(u.hostname, { all: true }); } catch { throw httpError(400, `Cannot find ${u.hostname}.`); }
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) {
    throw httpError(400, 'Links to private or local network addresses are not allowed.');
  }
  const chosen = addrs.find((a) => a.family === 4) || addrs[0];
  return { url: u, pinnedIp: chosen.address, family: chosen.family };
}

function format(u, title, text, job) {
  const h = u.hostname;
  if (h === 'discord.com' || h === 'discordapp.com') return { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: `**${title}**\n${text}` }) };
  if (h === 'hooks.slack.com') return { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: `*${title}*\n${text}` }) };
  if (h === 'ntfy.sh' || h.startsWith('ntfy.')) return { headers: { Title: title.replace(/[^\x20-\x7e]/g, ''), Tags: job.status === 'done' ? 'white_check_mark' : 'warning' }, body: text };
  return {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event: job.status === 'done' ? 'job.done' : 'job.failed', title, text, job: { id: job.id, name: job.name, status: job.status, error: job.error || null } }),
  };
}

/** Sends HTTPS POST pinned to the validated IP (never re-resolves DNS, never follows redirects). */
async function post(url, title, text, job) {
  const { url: u, pinnedIp, family } = await assertSafeUrl(url);
  const { headers, body } = format(u, title, text, job);
  const payload = Buffer.from(body, 'utf8');
  await new Promise((resolve, reject) => {
    const req = https.request({
      hostname: u.hostname,
      port: Number(u.port) || 443,
      path: u.pathname + u.search,
      method: 'POST',
      servername: net.isIP(u.hostname) ? undefined : u.hostname,
      lookup: (_host, opts, cb) => {
        if (opts && opts.all) cb(null, [{ address: pinnedIp, family }]);
        else cb(null, pinnedIp, family);
      },
      headers: { ...headers, 'Content-Length': payload.length },
      timeout: 10_000,
    }, (res) => {
      res.resume();
      if (res.statusCode >= 300 && res.statusCode < 400) return reject(new Error('redirects are not allowed'));
      if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`webhook answered ${res.statusCode}`));
      resolve();
    });
    req.on('timeout', () => req.destroy(new Error('webhook timed out')));
    req.on('error', reject);
    req.end(payload);
  });
}

function describe(job) {
  const secs = job.processingSeconds || 0;
  const took = secs < 60 ? 'under a minute' : secs < 5400 ? `${Math.round(secs / 60)} min` : `${(secs / 3600).toFixed(1)} h`;
  const size = (b) => (b >= 2 ** 30 ? `${(b / 2 ** 30).toFixed(2)} GB` : `${Math.max(1, Math.round(b / 2 ** 20))} MB`);
  const what = job.kind === 'sample' ? 'Test clip' : job.kind === 'clip' ? 'Trimmed clip' : 'Restoration';
  if (job.status === 'done') {
    return [`${what} finished: ${job.name}`, `${job.plan.W}x${job.plan.H} ready to download (${size(job.output.size)}, rendered in ${took}).`];
  }
  return [`${what} failed: ${job.name}`, String(job.error || 'Unknown error').slice(0, 400)];
}

/** Called by the queue when a job finishes or fails. Never throws. */
async function jobEnded(job) {
  const user = auth.getUser(job.owner);
  const url = user && user.notify && user.notify.webhook;
  if (!url) return;
  const [title, text] = describe(job);
  try {
    await post(url, title, text, job);
  } catch (e) {
    console.error(`[notify] ${user.username}: ${e.message}`);
  }
}

async function setWebhook(user, webhook) {
  if (!webhook) return auth.setNotify(user, null);
  await assertSafeUrl(webhook);
  return auth.setNotify(user, { webhook: String(webhook).trim() });
}

async function test(user) {
  const url = user.notify && user.notify.webhook;
  if (!url) throw httpError(400, 'Save a link first.');
  try {
    await post(url, 'Revive test alert', 'Alerts are working. You will get a message like this when a render finishes.', { id: 'test', name: 'test', status: 'done' });
  } catch (e) {
    throw httpError(502, `Could not deliver the test alert: ${e.message}`);
  }
}

module.exports = { jobEnded, setWebhook, test, isPrivateIp, assertSafeUrl, format };
