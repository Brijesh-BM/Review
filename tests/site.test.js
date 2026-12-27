'use strict';
// robots.txt, sitemap, sharing tags, and page wording that depends on the server's settings.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const site = require('../lib/site');

const ROOT = path.resolve(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const read = (f) => fs.readFileSync(path.join(PUBLIC, f), 'utf8');

async function withServer(env, fn) {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'revive-site-'));
  const port = await new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
  const clean = { ...process.env };
  for (const k of ['SITE_URL', 'STRICT_PRIVACY', 'RETENTION_DAYS', 'ALLOW_SIGNUP', 'IMAGE_MAX_MB']) delete clean[k];
  const proc = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env: { ...clean, PORT: String(port), HOST: '127.0.0.1', REVIVE_DATA: tmp, ...env }, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; ; i++) {
      if (await fetch(`${base}/healthz`).then((r) => r.ok, () => false)) break;
      if (i > 150) throw new Error('server did not start');
      await new Promise((r) => setTimeout(r, 200));
    }
    await fn(base);
  } finally {
    proc.kill();
    await new Promise((r) => (proc.exitCode != null || proc.signalCode ? r() : proc.once('exit', r)));
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

describe('public address', () => {
  it('accepts a web address or a bare domain, nothing else', () => {
    assert.equal(site.siteOrigin('https://a.example.com/x?y'), 'https://a.example.com');
    assert.equal(site.siteOrigin(' a.example.com '), 'https://a.example.com');
    for (const bad of ['', undefined, 'javascript:alert(1)', 'ftp://a.example.com', 'https://', 'https://u:p@a.example.com', 'a b"><script>']) assert.equal(site.siteOrigin(bad), '', String(bad));
  });
});

describe('page heads', () => {
  for (const f of fs.readdirSync(PUBLIC).filter((x) => x.endsWith('.html') && x !== '404.html')) {
    it(`${f} has a title, one description and sharing tags`, () => {
      const html = read(f);
      for (const re of [/<title>[^<]{5,70}<\/title>/g, /<meta name="description" content="[^"]{50,170}">/g, /<meta property="og:title" content="[^"]+">/g,
        /<meta property="og:description" content="[^"]+">/g, /<!-- site-url -->/g]) assert.equal((html.match(re) || []).length, 1, String(re));
    });
  }

  it('settings-dependent sentences come in pairs, so a page never contradicts itself', () => {
    for (const f of ['faq.html', 'privacy.html', 'terms.html', 'index.html']) {
      const html = read(f);
      const tags = [...html.matchAll(/<\w+[^>]*data-when="(\w+)"[^>]*>/g)];
      for (const [tag, when] of tags) {
        assert.ok(['strict', 'shared', 'expires', 'keeps'].includes(when), when);
        assert.equal(/ hidden>/.test(tag), when === 'strict' || when === 'expires', `${f}: ${tag}`); // the default is the server's default
      }
      const has = (w) => tags.some((t) => t[1] === w);
      assert.equal(has('strict'), has('shared'), f);
      if (has('keeps')) assert.ok(has('expires'), f);
    }
  });
});

describe('served pages', { timeout: 90_000 }, () => {
  it('with a public address: full links, sitemap and robots.txt', () => withServer({ SITE_URL: 'https://revive.example.com/', STRICT_PRIVACY: '1', RETENTION_DAYS: '30', IMAGE_MAX_MB: '95' }, async (base) => {
    const get = async (p, o) => { const r = await fetch(base + p, o); return { status: r.status, type: r.headers.get('content-type'), length: r.headers.get('content-length'), text: await r.text() }; };
    const home = await get('/');
    assert.match(home.text, /<link rel="canonical" href="https:\/\/revive\.example\.com\/">/);
    assert.match(home.text, /og:image" content="https:\/\/revive\.example\.com\/share\.png"/);
    assert.match((await get('/faq')).text, /canonical" href="https:\/\/revive\.example\.com\/faq\.html"/);
    assert.equal((await get('/', { method: 'HEAD' })).length, home.length);
    assert.equal((await get('/share.png')).type, 'image/png');
    const robots = await get('/robots.txt');
    assert.match(robots.type, /^text\/plain/);
    assert.match(robots.text, /Sitemap: https:\/\/revive\.example\.com\/sitemap\.xml/);
    assert.doesNotMatch(robots.text, /^Disallow: \/$/m);
    const locs = [...(await get('/sitemap.xml')).text.matchAll(/<loc>https:\/\/revive\.example\.com([^<]*)<\/loc>/g)].map((m) => m[1]);
    assert.deepEqual(locs, site.PAGES);
    for (const p of locs) assert.equal((await get(p)).status, 200, p);
    assert.equal((await get('/nope', { headers: { Accept: 'text/html' } })).status, 404);
    const facts = JSON.parse((await get('/api/site')).text);
    assert.deepEqual([facts.strictPrivacy, facts.retentionDays, facts.signupAllowed, facts.imageMaxMB], [true, 30, false, 95]);
    // Signup off is enforced, not only hidden.
    const post = (p, username) => get(p, { method: 'POST', body: JSON.stringify({ username, password: 'password123' }) });
    assert.equal((await post('/api/auth/setup', 'admin1')).status, 200);
    assert.equal((await post('/api/auth/register', 'eve')).status, 403);
  }));

  it('without one: no made-up links, and search engines are asked to stay away', () => withServer({}, async (base) => {
    const html = await (await fetch(base + '/')).text();
    assert.doesNotMatch(html, /canonical|og:url|og:image|site-url/);
    assert.equal(await (await fetch(base + '/robots.txt')).text(), 'User-agent: *\nDisallow: /\n');
    assert.equal((await fetch(base + '/sitemap.xml')).status, 404);
  }));
});
