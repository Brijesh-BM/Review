// Motion for every page. One signature effect, the "film scene": a landscape drawn live on the GPU that is worn
// black-and-white film on one side and restored colour on the other. Everything else is small feedback.
// Nothing here is needed for the site to work: without WebGL, or with "reduce motion" on, pages are simply still.
(() => {
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const VERT = 'attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}';
  const FRAG = `
precision highp float;
uniform vec2 r; uniform float t, split, soft;
float h1(float n){ return fract(sin(n) * 43758.5453); }
float h(vec2 p){ vec3 q = fract(p.xyx * .1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
float n2(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
  return mix(mix(h(i), h(i + vec2(1, 0)), f.x), mix(h(i + vec2(0, 1)), h(i + vec2(1, 1)), f.x), f.y); }
float fbm(vec2 p){ float s = 0., a = .5; for (int i = 0; i < 4; i++) { s += a * n2(p); p = p * 2.03 + 17.; a *= .5; } return s; }
float ridge(float x, float s, float k){ return n2(vec2(x * k, s)) * .6 + n2(vec2(x * k * 2.7, s + 9.)) * .28 + n2(vec2(x * k * 7., s + 4.)) * .12; }

// sky, sun, cloud and three ranges of hills; q.x is in units of picture height, q.y is 0..1
vec3 land(vec2 q, float T){
  float y = (q.y - .36) / .64;
  vec2 sun = vec2(r.x / r.y * .64, .47);
  float d = length(q - sun);
  vec3 c = mix(vec3(.98, .60, .34), vec3(.80, .44, .46), smoothstep(0., .34, y));
  c = mix(c, vec3(.22, .33, .55), smoothstep(.22, 1., y));
  c += vec3(1., .62, .30) * exp(-d * 5.) * .55;
  float cl = fbm(vec2(q.x * 1.5 + T * .018, q.y * 5.2 - T * .004));
  float m = smoothstep(.47, .78, cl) * smoothstep(.02, .3, y);
  c = mix(c, mix(vec3(.99, .74, .56), vec3(.50, .42, .56), smoothstep(.1, .8, y)), m * .8);
  c = mix(c, vec3(1., .94, .80), smoothstep(.052, .047, d));
  float e = .004;
  float a1 = .36 + .20 * ridge(q.x + 3., 1., 1.5), a2 = .36 + .135 * ridge(q.x + 8., 5., 2.1), a3 = .355 + .065 * ridge(q.x, 11., 4.5);
  c = mix(c, vec3(.60, .40, .50), smoothstep(e, -e, q.y - a1));
  c = mix(c, vec3(.31, .29, .42), smoothstep(e, -e, q.y - a2));
  c = mix(c, vec3(.10, .17, .20), smoothstep(e, -e, q.y - a3));
  return c;
}
vec3 scene(vec2 q, float T){
  if (q.y > .36) return land(q, T);
  float dep = (.36 - q.y) / .36;                       // 0 at the horizon, 1 at your feet
  float w = n2(vec2(q.x * 5. , 60. * pow(dep, .55) - T * .9)) - .5;
  vec3 c = land(vec2(q.x + w * .05 * (dep + .12), .36 + (.36 - q.y) * 1.25 + abs(w) * .05 * dep + .001), T);
  c = c * mix(vec3(.90, .80, .78), vec3(.30, .34, .42), smoothstep(0., 1., dep));
  float gl = smoothstep(.17 + dep * .12, 0., abs(q.x - r.x / r.y * .64)) * smoothstep(.16, .42, w);
  c += vec3(1., .70, .40) * gl * .6;
  // a small boat, so there is something to look at
  vec2 b = q - vec2(r.x / r.y * .43 + sin(T * .05) * .05, .262 + sin(T * .8) * .0016);
  float hull = step(abs(b.y), .010) * step(abs(b.x), .050 + b.y * 1.3);
  float mast = step(abs(b.x - .002), .0014) * step(0., b.y) * step(b.y, .115);
  float sail = step(.018, b.y) * step(b.y, .108) * step(.006, b.x) * step(b.x, .006 + (.108 - b.y) * .52);
  c = mix(c, vec3(.07, .09, .12), max(hull, mast));
  c = mix(c, mix(vec3(.93, .86, .76), vec3(.72, .22, .18), step(b.y, .05)), sail);
  return c;
}
void main(){
  vec2 px = gl_FragCoord.xy, uv = px / r;
  float asp = r.x / r.y;
  float old = 1. - smoothstep(split - soft, split + soft + 1e-4, uv.x);
  float f = floor(t * 14.);                            // old film runs at its own, slower frame rate
  vec2 q = vec2(uv.x * asp, uv.y);
  if (old > .5) {
    q += vec2(h1(f) - .5, h1(f + 7.) - .5) * .0045;    // gate weave
    q = (floor(q * 150.) + .5) / 150. + (vec2(h(px + f), h(px.yx + f)) - .5) / 150.; // little resolution left
  }
  vec3 c = scene(q, mix(t, f / 14., step(.5, old)));
  c = c * c * (3. - 2. * c) * .35 + c * .68;
  if (old > .002) {
    float g = dot(c, vec3(.30, .59, .11)) * .72 + .15; // faded blacks, dull whites
    g *= 1. + (h1(f * 1.7) - .5) * .12;                // flicker
    g += (h(px + f * 13.) - .5) * .17;                 // grain
    for (int i = 0; i < 2; i++) {                      // scratches
      float s = float(i) * 31., k = floor(t * 2.3 + s), x = h1(k + s) * asp;
      g += step(abs(q.x - x - sin(uv.y * 5. + k) * .003), .0012) * step(.45, h1(k * 3. + s)) * .30;
    }
    vec2 cell = q * 7., id = floor(cell);              // dust, for single frames
    float on = step(.975, h(id + f * 3.1));
    vec2 o = vec2(h(id + f), h(id + f + 5.)) * .7 + .15;
    g += on * smoothstep(.09, .05, length((fract(cell) - o) * vec2(1., .6 + h(id) * 1.5))) * (h(id + 2.) > .5 ? .55 : -.45);
    c = mix(c, vec3(g) * vec3(1., .985, .95), old);
  }
  vec2 v = uv - .5;
  c *= 1. - dot(v, v) * .55;
  gl_FragColor = vec4(c, 1.);
}`;

  /**
   * Run the film scene on a canvas. Returns { split(x) } or null when WebGL is missing.
   * opts: split 0..1 (where worn film ends), soft (edge width), max (most pixels across), tick(seconds) each frame.
   * It draws at 30 fps, only while it can be seen, and settles on one still frame if the graphics chip cannot keep up.
   */
  function film(canvas, opts = {}) {
    let gl;
    try { gl = canvas.getContext('webgl', { alpha: false, antialias: false, powerPreference: 'low-power' }); } catch { /* no WebGL */ }
    if (!gl) return null;
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
    const pr = gl.createProgram();
    gl.attachShader(pr, sh(gl.VERTEX_SHADER, VERT));
    gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) {
      console.warn('film scene:', gl.getProgramInfoLog(pr));
      canvas.replaceWith(canvas.cloneNode()); // a canvas that had WebGL cannot switch to 2D
      return null;
    }
    gl.useProgram(pr);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.bindAttribLocation(pr, 0, 'a');
    gl.vertexAttribPointer(gl.getAttribLocation(pr, 'a'), 2, gl.FLOAT, false, 0, 0);
    const u = Object.fromEntries(['r', 't', 'split', 'soft'].map((k) => [k, gl.getUniformLocation(pr, k)]));

    let split = opts.split ?? 0.5;
    let time = 20; // start with the clouds already formed
    let last = 0;
    let raf = 0;
    let seen = false;
    let slow = 0;
    let frozen = false;
    const draw = () => {
      const box = canvas.getBoundingClientRect();
      if (!box.width || gl.isContextLost()) return;
      const w = Math.round(Math.min(opts.max || 900, box.width * Math.min(devicePixelRatio || 1, 1.5)));
      const hgt = Math.round((w * box.height) / box.width);
      if (canvas.width !== w || canvas.height !== hgt) { canvas.width = w; canvas.height = hgt; }
      gl.viewport(0, 0, w, hgt);
      gl.uniform2f(u.r, w, hgt);
      gl.uniform1f(u.t, time);
      gl.uniform1f(u.split, split);
      gl.uniform1f(u.soft, opts.soft || 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };
    const loop = (now) => {
      raf = requestAnimationFrame(loop);
      const dt = now - last;
      if (dt < 31) return;
      last = now;
      if (dt < 1000) { // longer gaps are a sleeping tab, not a slow chip
        slow = dt > 90 ? slow + 1 : Math.max(0, slow - 1);
        if (slow > 25) { frozen = true; stop(); return; }
      }
      time += Math.min(dt, 100) / 1000;
      if (opts.tick) opts.tick(time - 20);
      draw();
    };
    const stop = () => { cancelAnimationFrame(raf); raf = 0; };
    const update = () => {
      if (seen && !document.hidden && !still.matches && !frozen) { if (!raf) { last = performance.now(); raf = requestAnimationFrame(loop); } } else { stop(); if (seen) draw(); }
    };
    new IntersectionObserver((es) => { seen = es[es.length - 1].isIntersecting; update(); }).observe(canvas);
    new ResizeObserver(() => { if (!raf) draw(); }).observe(canvas);
    document.addEventListener('visibilitychange', update);
    still.addEventListener('change', update);
    return { split(x) { split = x; if (!raf) draw(); } };
  }

  /** The film scene behind the start screen. The line between worn and restored follows the pointer. */
  function backdrop() {
    const intro = document.querySelector('#intro');
    if (!intro) return;
    const box = document.createElement('div');
    box.className = 'filmback';
    box.setAttribute('aria-hidden', 'true');
    const cv = document.createElement('canvas');
    box.appendChild(cv);
    intro.appendChild(box);
    let want = 0.62;
    let at = 0.62;
    let moved = false;
    const f = film(cv, {
      split: at, soft: 0.07, max: 600,
      tick: (t) => { if (!moved) want = 0.62 + Math.sin(t * 0.25) * 0.14; at += (want - at) * 0.05; f.split(at); },
    });
    if (!f) { box.remove(); return; }
    intro.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') { moved = true; want = 0.15 + (e.clientX / innerWidth) * 0.7; } });
  }

  /** Headlines come into focus word by word, the way a scan does. The text stays whole for screen readers. */
  function focusHeadlines() {
    document.querySelectorAll('.intro h1, .landing-hero h1, .doc h1').forEach((h) => {
      const words = h.textContent.trim().split(/ +/);
      h.setAttribute('aria-label', h.textContent.trim());
      h.replaceChildren(...words.flatMap((w, i) => {
        const s = document.createElement('span');
        s.className = 'fw';
        s.style.setProperty('--i', i);
        s.setAttribute('aria-hidden', 'true');
        s.textContent = w;
        return i ? [' ', s] : [s];
      }));
    });
  }

  /** The highlight of a menu or a switch slides to the choice you make. */
  function slideHighlight(nav, item, cls) {
    const ink = document.createElement('i');
    ink.className = cls;
    ink.setAttribute('aria-hidden', 'true');
    nav.classList.add('has-ink');
    const place = () => {
      if (ink.parentNode !== nav) nav.prepend(ink);
      const a = nav.querySelector(item + '.active:not([hidden])');
      ink.style.opacity = a ? 1 : 0;
      if (!a || !a.offsetWidth) { ink.classList.remove('on'); return; }
      ink.style.width = a.offsetWidth + 'px';
      ink.style.height = a.offsetHeight + 'px';
      ink.style.transform = `translate(${a.offsetLeft}px, ${a.offsetTop}px)`;
      if (!ink.classList.contains('on')) requestAnimationFrame(() => ink.classList.add('on')); // no slide on first paint
    };
    const ro = new ResizeObserver(place);
    ro.observe(nav);
    nav.querySelectorAll(item).forEach((t) => ro.observe(t));
    new MutationObserver((ms) => { if (ms.some((x) => x.target !== ink)) place(); }).observe(nav, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'hidden'] });
    place();
  }

  /** A soft light follows the pointer across things you can choose. */
  function pointerLight() {
    const SEL = '.profile, .target, .engine, .vid, .imglink, .drop, .landing-grid .card';
    document.addEventListener('pointermove', (e) => {
      const el = e.target.closest?.(SEL);
      if (!el) return;
      const b = el.getBoundingClientRect();
      el.style.setProperty('--mx', e.clientX - b.left + 'px');
      el.style.setProperty('--my', e.clientY - b.top + 'px');
      if (el.matches('.landing-grid .card')) { // these lean a little towards the pointer
        el.style.setProperty('--ry', (((e.clientX - b.left) / b.width - 0.5) * 5).toFixed(2) + 'deg');
        el.style.setProperty('--rx', ((0.5 - (e.clientY - b.top) / b.height) * 5).toFixed(2) + 'deg');
      }
    }, { passive: true });
  }

  /** A finished picture is unveiled: the divider wipes from the original to the middle, once per result. */
  function unveilResults() {
    const img = document.querySelector('#imgAfter');
    const box = img && img.closest('.compare');
    if (!box) return;
    const shown = new Set();
    let raf = 0;
    box.addEventListener('pointerdown', () => cancelAnimationFrame(raf), true);
    document.addEventListener('keydown', () => cancelAnimationFrame(raf), true);
    img.addEventListener('load', () => {
      if (shown.has(img.src) || still.matches || img.hidden || !img.offsetWidth || /\b(sbs|flicker|single|pinning)\b/.test(box.className)) return;
      shown.add(img.src);
      cancelAnimationFrame(raf);
      const t0 = performance.now();
      const step = (now) => {
        const k = Math.min(1, Math.max(0, now - t0) / 1300);
        box.style.setProperty('--pos', 100 - 50 * (1 - Math.pow(1 - k, 4)) + '%');
        if (k < 1) raf = requestAnimationFrame(step);
      };
      raf = requestAnimationFrame(step);
    });
  }

  /** Things further down the page rise into place the first time they are reached. */
  function revealOnScroll() {
    const els = document.querySelectorAll('.landing-grid .card, .landing-auth .card, .faq details, .docnote');
    if (still.matches || !els.length) return;
    const io = new IntersectionObserver((es) => {
      es.filter((e) => e.isIntersecting).forEach((e, i) => {
        io.unobserve(e.target);
        e.target.style.setProperty('--d', i * 70 + 'ms');
        e.target.classList.add('in');
      });
    }, { rootMargin: '0px 0px -6% 0px' });
    els.forEach((el) => { el.classList.add('rv'); io.observe(el); });
  }

  /**
   * Lists of renders and pictures are redrawn every second or so, which would restart animations and make bars jump.
   * This carries each bar on from where it was, keeps loops in step, and marks what is new or has just finished.
   */
  function liveList(box, item) {
    if (!box) return;
    const seen = new Map(); // id -> { width, busy }
    let first = true;
    const read = () => {
      const now = performance.now();
      box.style.setProperty('--sync', -Math.round(now) + 'ms');
      const ids = new Set();
      box.querySelectorAll(item + '[data-id]').forEach((el) => {
        const id = el.dataset.id;
        ids.add(id);
        const bar = el.querySelector('.bar i');
        const was = seen.get(id);
        const width = bar ? bar.style.width : '';
        const busy = el.matches('.processing, .assembling') || !!el.querySelector('.bar.mini');
        if (!was) {
          if (!first && !still.matches) el.animate([{ opacity: 0, transform: 'translateY(14px) scale(.98)' }, { opacity: 1, transform: 'none' }], { duration: 420, easing: 'cubic-bezier(.2,.8,.2,1)' });
        } else {
          if (bar && was.width && was.width !== width && bar !== was.bar && !still.matches) {
            bar.style.transition = 'none';
            bar.style.width = was.width;
            void bar.offsetWidth;
            bar.style.transition = '';
            bar.style.width = width;
          }
          const ok = el.classList.contains('done') || (!busy && el.classList.contains('imgitem') && /\bDone\b/.test(el.textContent));
          if (was.busy && ok && !still.matches) {
            el.animate([{ boxShadow: '0 0 0 0 color-mix(in srgb, var(--good) 70%, transparent)' }, { boxShadow: '0 0 0 14px transparent' }], { duration: 1100, easing: 'ease-out' });
          }
        }
        seen.set(id, { width, busy, bar });
      });
      for (const id of seen.keys()) if (!ids.has(id)) seen.delete(id);
      if (ids.size || box.childElementCount) first = false;
    };
    read();
    new MutationObserver(read).observe(box, { childList: true, subtree: true });
  }

  /** While a picture or preview is being made, light passes over the viewer, like a print in the developer. */
  function developing() {
    const viewer = document.querySelector('#viewer');
    if (!viewer) return;
    const btn = document.querySelector('#previewBtn');
    const list = document.querySelector('#imgList');
    const check = () => viewer.classList.toggle('developing', btn ? btn.disabled && !!btn.querySelector('.spinner') : !!document.querySelector('.imgitem.active .bar.mini'));
    const target = btn || list;
    if (target) new MutationObserver(check).observe(target, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'class'] });
    check();
  }

  /** Estimates that change when you change a setting roll over, so you can see which ones moved. */
  function rollingNumbers() {
    const box = document.querySelector('#estimates');
    if (!box) return;
    let old = [];
    new MutationObserver(() => {
      const bs = [...box.querySelectorAll('b')];
      bs.forEach((b, i) => {
        if (old[i] !== undefined && old[i] !== b.textContent && !still.matches) b.animate([{ opacity: 0, transform: 'translateY(9px)' }, { opacity: 1, transform: 'none' }], { duration: 340, easing: 'cubic-bezier(.2,.8,.2,1)' });
      });
      old = bs.map((b) => b.textContent);
    }).observe(box, { childList: true });
  }

  window.ReviveMotion = { film, still };
  focusHeadlines();
  document.querySelectorAll('.tabs').forEach((n) => slideHighlight(n, '.tab', 'tab-ink'));
  document.querySelectorAll('.seg:not(.wrap):not(#aiModels)').forEach((n) => slideHighlight(n, 'button', 'seg-ink'));
  pointerLight();
  unveilResults();
  revealOnScroll();
  liveList(document.querySelector('#jobs'), '.job');
  liveList(document.querySelector('#imgList'), '.imgitem');
  developing();
  rollingNumbers();
  backdrop();
})();
