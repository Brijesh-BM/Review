'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');

const G = require('../public/geometry');
const P = require('../lib/presets');
const pl = require('../lib/pipeline');
const icc = require('../lib/icc');
const notify = require('../lib/notify');
const images = require('../lib/images');
const cfg = require('../lib/config');
const auth = require('../lib/auth');

describe('geometry', () => {
  it('handles anamorphic DVD SAR and produces square-pixel even output', () => {
    const info = { width: 720, height: 480, sar: 32 / 27 };
    const geo = G.geometry(info, null, { autoCrop: false, edgeTrim: false }, P.TARGETS[2160]);
    assert.equal(geo.W % 2, 0);
    assert.equal(geo.H % 2, 0);
    assert.ok(geo.W > geo.H);
    assert.ok(Math.abs(geo.dar - 16 / 9) < 0.05);
  });

  it('intersects autoCrop and VHS edgeTrim cleanly', () => {
    const info = { width: 720, height: 576, sar: 1 };
    const crop = G.cropFor(info, { crop: { x: 0, y: 72, w: 720, h: 432 } }, { autoCrop: true, edgeTrim: true });
    assert.ok(crop.x > 0 && crop.y >= 72);
    assert.equal(crop.w % 2, 0);
    assert.equal(crop.h % 2, 0);
  });
});

describe('presets', () => {
  it('switches ProRes container to mov and normalizes negative colour pin points', () => {
    const s = P.normalizeSettings({
      codec: 'prores', container: 'mp4', ivtc: 'on', humRemove: '50',
      colorPins: [{ t: 1, from: 0, to: 5, x: 0.5, y: 0.5, color: '#AABBCC', neg: [[0.1, 0.2], [2, -1]] }],
    });
    assert.equal(s.container, 'mov');
    assert.equal(s.ivtc, 'on');
    assert.equal(s.humRemove, '50');
    assert.equal(s.colorPins.length, 1);
    assert.equal(s.colorPins[0].color, '#aabbcc');
    assert.deepEqual(s.colorPins[0].neg, [[0.1, 0.2], [1, 0]]);
  });
});

describe('pipeline', () => {
  it('uses IVTC filter when telecine is detected and ivtc=auto', () => {
    const info = { width: 720, height: 480, fps: 29.97, fpsStr: '30000/1001', colorSpace: 'smpte170m' };
    const analysis = { telecine: true, interlaced: false };
    const s = P.normalizeSettings({ ivtc: 'auto', deinterlace: 'auto' });
    const f = pl.restoreFilters(info, analysis, s).join(',');
    assert.match(f, /fieldmatch/);
    assert.match(f, /decimate/);
    assert.doesNotMatch(f, /deint=all/);
    assert.equal(pl.outFps(info, s, analysis), '120000/5005');
  });

  it('tone-maps HDR10 BT.2020 sources to SDR BT.709 cleanly', () => {
    const info = { width: 3840, height: 2160, fps: 24, fpsStr: '24/1', colorSpace: 'bt2020nc', colorPrimaries: 'bt2020', colorTransfer: 'smpte2084', isHdr: true };
    const f = pl.restoreFilters(info, {}, P.normalizeSettings({})).join(',');
    assert.match(f, /tonemap=tonemap=hable/);
    assert.match(f, /zscale=t=bt709/);
  });

  it('applies 50 Hz mains hum notch with and without audioClean', () => {
    assert.match(pl.audioFilters({ audioClean: 'off', humRemove: '50' }), /equalizer=f=50:/);
    assert.doesNotMatch(pl.audioFilters({ audioClean: 'off', humRemove: '50' }), /atrim=/);
    assert.match(pl.audioFilters({ audioClean: 'light', humRemove: '60' }, 0.1), /afftdn.*equalizer=f=60:.*atrim=/);
    assert.equal(pl.audioFilters({ audioClean: 'off', humRemove: 'off' }), null);
  });

  it('builds valid wipeFilterGraph without dead pads', () => {
    const g = pl.wipeFilterGraph(640, 360, 4);
    assert.match(g, /blend=all_expr=/);
    assert.match(g, /\[out\]$/);
    assert.doesNotMatch(g, /\[tmp\]/);
  });
});

describe('icc colour math', () => {
  it('round-trips sRGB <-> linear accurately', () => {
    for (const v of [0, 0.01, 0.04045, 0.2, 0.5, 0.85, 1]) {
      assert.ok(Math.abs(icc.linearToSrgb(icc.srgbToLinear(v)) - v) < 1e-6);
    }
  });
});

describe('crc32 & image sizing', () => {
  it('computes canonical CRC32 matching zlib.crc32 (and fallback)', () => {
    const buf = Buffer.from('123456789');
    assert.equal(images._crc32(buf, 0) >>> 0, 0xcbf43926);
    if (typeof zlib.crc32 === 'function') {
      assert.equal(images._crc32(buf, 0) >>> 0, zlib.crc32(buf, 0) >>> 0);
    }
  });

  it('caps image output at 8192 px on the long side', () => {
    const o = images.outSize(4000, 2000, { size: 'x4' });
    assert.equal(o.W, 8192);
    assert.equal(o.capped, true);
  });
});

describe('site.js dialogs', () => {
  it('escapes the title, message and button text', () => {
    const made = [];
    const el = () => ({ dataset: {}, showModal() {}, remove() {}, setAttribute() {} });
    const document = {
      documentElement: el(), body: { appendChild: (d) => { if (d.className === 'card dlg') made.push(d); } },
      querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, createElement: el,
    };
    const window = {};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'site.js'), 'utf8'), {
      document, window, localStorage: { getItem: () => null }, fetch: () => Promise.reject(new Error('offline')),
      MutationObserver: class { observe() {} }, addEventListener() {},
    });
    const bad = '<img src=x onerror="alert(\'1\')">&';
    window.ReviveUI.confirm(bad, { title: bad, okText: bad });
    assert.doesNotMatch(made[0].innerHTML, /<img/);
    assert.equal(made[0].innerHTML.split('&lt;img src=x onerror=&quot;alert(&#39;1&#39;)&quot;&gt;&amp;').length - 1, 3);
  });
});

describe('security helpers', () => {
  it('blocks private, loopback, link-local, CGNAT, and IPv6-mapped private IPs', () => {
    for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.0.5', '192.168.1.10', '169.254.169.254', '100.64.0.1', '::1', '::ffff:127.0.0.1', 'fe80::1', 'fd00::1']) {
      assert.equal(notify.isPrivateIp(ip), true, `expected private: ${ip}`);
    }
    for (const ip of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']) {
      assert.equal(notify.isPrivateIp(ip), false, `expected public: ${ip}`);
    }
  });

  it('rejects non-HTTPS, credentialed, and private webhook URLs', async () => {
    await assert.rejects(() => notify.assertSafeUrl('http://example.com/hook'));
    await assert.rejects(() => notify.assertSafeUrl('https://user:pass@example.com/hook'));
    await assert.rejects(() => notify.assertSafeUrl('https://127.0.0.1/hook'));
    await assert.rejects(() => notify.assertSafeUrl('https://169.254.169.254/latest/meta-data/'));
  });

  // Wrong passwords from one address are refused with 429 after 5 tries. Returns the last status.
  const failLogins = async (user, n, headersFor, remoteAddress = '127.0.0.1') => {
    let status;
    for (let i = 0; i < n; i++) {
      await auth.login({ username: user, password: 'wrong' }, { headers: headersFor(i), socket: { remoteAddress } }).catch((e) => { status = e.status; });
    }
    return status;
  };
  const withProxy = async (on, fn) => {
    const prev = cfg.TRUST_PROXY;
    cfg.TRUST_PROXY = on;
    try { await fn(); } finally { cfg.TRUST_PROXY = prev; }
  };

  it('does not let a visitor escape the login limit with a made-up X-Forwarded-For', () => withProxy(true, async () => {
    // nginx and Cloudflare append the address they saw to whatever the visitor sent.
    assert.equal(await failLogins('spoof1', 7, (i) => ({ 'x-forwarded-for': `10.9.8.${i}, 203.0.113.9` })), 429);
    // CF-Connecting-IP and X-Real-IP are ordinary headers a visitor can send through Caddy or nginx.
    assert.equal(await failLogins('spoof2', 7, (i) => ({ 'x-forwarded-for': '203.0.113.10', 'cf-connecting-ip': `10.9.8.${i}`, 'x-real-ip': `10.9.8.${i}` })), 429);
    // Not an address at all: use the connection's own.
    assert.equal(await failLogins('spoof3', 7, (i) => ({ 'x-forwarded-for': `203.0.113.11, junk${i}` })), 429);
  }));

  it('keeps login limits per visitor behind a proxy, and ignores the header without TRUST_PROXY', async () => {
    await withProxy(true, async () => {
      assert.equal(await failLogins('shared', 7, () => ({ 'x-forwarded-for': '203.0.113.20' })), 429);
      assert.equal(await failLogins('shared', 1, () => ({ 'x-forwarded-for': '203.0.113.21' })), 401);
      assert.equal(await failLogins('shared', 1, () => ({ 'x-forwarded-for': '2001:db8::21' })), 401);
    });
    await withProxy(false, async () => {
      assert.equal(await failLogins('direct', 7, (i) => ({ 'x-forwarded-for': `203.0.113.${30 + i}` }), '192.0.2.1'), 429);
    });
  });

  it('exposes STRICT_PRIVACY enforcement helper', () => {
    const prev = cfg.STRICT_PRIVACY;
    try {
      cfg.STRICT_PRIVACY = true;
      assert.equal(auth.canAccessOwner({ id: 'a', role: 'admin' }, 'b'), false);
      assert.equal(auth.canAccessOwner({ id: 'a', role: 'admin' }, 'a'), true);
      cfg.STRICT_PRIVACY = false;
      assert.equal(auth.canAccessOwner({ id: 'a', role: 'admin' }, 'b'), true);
    } finally {
      cfg.STRICT_PRIVACY = prev;
    }
  });
});
