'use strict';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const S = { sys: null, presets: null, upload: null, settings: null, jobs: [], preview: null, uploading: null, uiMode: localStorage.getItem('revive:uiMode') || 'simple', compareMode: 'wipe', shots: null, pinExclude: false, evtSrc: null };
const PROFILE_SVG = {
  film: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 10h4M17 10h4M3 14h4M17 14h4"/></svg>',
  bw: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor"/></svg>',
  reel: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="7" r="1.3"/><circle cx="12" cy="17" r="1.3"/><circle cx="7" cy="12" r="1.3"/><circle cx="17" cy="12" r="1.3"/></svg>',
  tape: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="8" cy="12" r="2"/><circle cx="16" cy="12" r="2"/><path d="M10 12h4"/></svg>',
  disc: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3"/></svg>',
  web: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="5" y="2" width="14" height="20" rx="2"/><path d="M12 18h.01"/></svg>',
  down: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3v12M7 10l5 5 5-5"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>',
  pen: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
};
const NUMERIC = ['deblock', 'denoise', 'colorFix', 'grain', 'saturation', 'contrast', 'brightness', 'gamma', 'sharpen', 'shimmer', 'aiStrength', 'faceRestore', 'stabilize', 'chromaShift', 'colorAmount', 'deband', 'audioOffset'];

// ---------- helpers ----------
async function api(path, opts = {}) {
  const init = { method: opts.method || 'GET', headers: {}, signal: opts.signal };
  if (opts.body !== undefined) {
    if (opts.raw) init.body = opts.body;
    else { init.body = JSON.stringify(opts.body); init.headers['Content-Type'] = 'application/json'; }
  }
  const r = await fetch(path, init);
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && !path.startsWith('/api/auth/') && S.user) { S.user = null; showAuth({ setup: false, expired: true }); }
  if (!r.ok) throw Object.assign(new Error(data.error || `Request failed (${r.status})`), { status: r.status });
  return data;
}
let toastTimer;
function toast(msg, bad = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (bad ? ' bad' : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), bad ? 7000 : 3500);
}
function fmtBytes(b) {
  if (b == null) return '–';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b.toFixed(b >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
}
function fmtClock(sec) {
  sec = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
function fmtDuration(sec) {
  if (sec == null || !isFinite(sec)) return '–';
  sec = Math.round(sec);
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m`;
  return `${sec}s`;
}
const round2 = (x) => Math.max(2, Math.round(x / 2) * 2);

// ---------- boot ----------
async function boot() {
  const st = await api('/api/auth/state');
  bindAuth();
  if (!st.user) return showAuth(st);
  return startApp(st.user);
}

let appStarted = false;
async function startApp(user) {
  S.user = user;
  S.prevStatus = null; // the job watcher starts fresh for whoever signs in
  $('#view-auth').hidden = true;
  $('#app').hidden = false;
  $('.tabs').hidden = false;
  $('#enginePill').hidden = false;
  $('#userMenu').hidden = false;
  $('#userName').textContent = user.username;
  $('#userAvatar').textContent = user.username[0];
  const admin = user.role === 'admin';
  $('#menuUsers').hidden = !admin;
  $('.tab[data-view="workers"]').hidden = !admin; // GPU workers are shared; admins manage them
  [S.presets, S.sys] = await Promise.all([api('/api/presets'), api('/api/system')]);
  updatePill();
  if (!appStarted) { bindStatic(); connectEvents(); pollJobs(); appStarted = true; }
  const startHash = location.hash; // read before showView tidies the address
  showView('studio');
  $('#workspace').hidden = true;
  $('#intro').hidden = false;
  await refreshRecent();
  if (admin) loadWorkers();
  const m = /^#v=([a-f0-9]{16})$/.exec(location.hash);
  if (m) api(`/api/uploads/${m[1]}`).then((u) => u.complete && openUpload(u)).catch(() => history.replaceState(null, '', '/'));
  else if (startHash === '#queue') showView('queue');
  else if (startHash === '#workers' && admin) showView('workers');
}

// ---------- accounts ----------
function connectEvents() {
  if (!('EventSource' in window) || S.evtSrc) return;
  try {
    const es = new EventSource('/api/events');
    es.addEventListener('job', () => loadJobs());
    es.onerror = () => { es.close(); S.evtSrc = null; setTimeout(() => { if (S.user) connectEvents(); }, 10_000); };
    S.evtSrc = es;
  } catch { /* fallback to polling */ }
}

/**
 * The home page comparison with a real clip (made by scripts/make-demo-clip.js): one small silent video holding the
 * original on top and the restored picture below, so both sides are always the same frame. It loads and plays only
 * while it can be seen, and waits for a click with "reduce motion" or a data saver on.
 */
function demoClip(stage, cv, base) {
  const ctx = cv.getContext('2d');
  const v = Object.assign(document.createElement('video'), { muted: true, loop: true, playsInline: true, preload: 'none', src: base + '.mp4', className: 'offscreen' });
  v.setAttribute('aria-hidden', 'true');
  stage.appendChild(v);
  const btn = $('#demoPlay');
  let src = new Image(); // the first frame, until the video plays
  let pos = 0.5;
  let raf = 0;
  const draw = () => {
    const w = src.videoWidth || src.naturalWidth;
    const h = (src.videoHeight || src.naturalHeight) / 2;
    if (!w) return;
    ctx.drawImage(src, 0, h, w, h, 0, 0, cv.width, cv.height);
    if (pos > 0) ctx.drawImage(src, 0, 0, w * pos, h, 0, 0, cv.width * pos, cv.height);
  };
  const loop = () => { draw(); raf = requestAnimationFrame(loop); };
  let wanted = !matchMedia('(prefers-reduced-motion: reduce)').matches && !navigator.connection?.saveData;
  let seen = false;
  const update = () => { if (wanted && seen) v.play().catch(() => {}); else v.pause(); btn.textContent = wanted ? 'Pause' : 'Play'; };
  v.onplaying = () => { src = v; cancelAnimationFrame(raf); loop(); };
  v.onpause = () => cancelAnimationFrame(raf);
  src.onload = draw;
  src.src = base + '.jpg';
  btn.hidden = false;
  btn.onclick = () => { wanted = !wanted; update(); };
  new IntersectionObserver((es) => { seen = es[es.length - 1].isIntersecting; update(); }).observe(stage);
  $('#demoNote').hidden = true;
  return { split(x) { pos = x; draw(); } };
}

/** Before/after picture on the public landing page: a real clip when there is one, otherwise a drawn scene. */
function initLandingDemo() {
  const stage = $('#demoStage');
  const cv = $('#demoCanvas');
  const div = $('#demoDivider');
  if (!stage || !cv || stage.dataset.ready) return;
  stage.dataset.ready = '1';
  let pos = 0.5;
  let touched = false; // until someone takes the slider, it sweeps slowly by itself
  const place = () => { div.style.left = (pos * 100) + '%'; };
  const film = stage.dataset.clip ? demoClip(stage, cv, stage.dataset.clip) : window.ReviveMotion && window.ReviveMotion.film(cv, {
    split: pos, max: 900,
    tick: (t) => { if (!touched) { pos = 0.5 + Math.sin(t * 0.55) * 0.3; film.split(pos); place(); } },
  });
  const ctx = film ? null : $('#demoCanvas').getContext('2d');
  function draw() {
    if (film) { film.split(pos); place(); stage.setAttribute('aria-valuenow', String(Math.round(pos * 100))); return; }
    const w = cv.width, h = cv.height;
    // Right ("after") — rich restored sunset street + crisp crimson saree + cobalt car
    const sky = ctx.createLinearGradient(0, 0, 0, h * 0.62);
    sky.addColorStop(0, '#1e3a5f'); sky.addColorStop(0.55, '#5b82a6'); sky.addColorStop(1, '#f4b183');
    ctx.fillStyle = sky; ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#334155'; ctx.fillRect(0, h * 0.62, w, h * 0.38);
    // Warm sunlit buildings
    ctx.fillStyle = '#d6b48a'; ctx.fillRect(40, h * 0.25, 160, h * 0.37);
    ctx.fillStyle = '#c49668'; ctx.fillRect(600, h * 0.22, 160, h * 0.40);
    // Car (pinned cobalt blue)
    ctx.fillStyle = '#1e4ea8'; ctx.beginPath(); ctx.roundRect(120, h * 0.56, 210, 72, 14); ctx.fill();
    ctx.fillStyle = '#93c5fd'; ctx.fillRect(150, h * 0.51, 130, 32);
    ctx.fillStyle = '#111827'; ctx.beginPath(); ctx.arc(170, h * 0.69, 22, 0, 7); ctx.arc(285, h * 0.69, 22, 0, 7); ctx.fill();
    // Person wearing pinned crimson saree/garment
    ctx.fillStyle = '#8b1e2d'; ctx.beginPath(); ctx.moveTo(490, h * 0.40); ctx.lineTo(548, h * 0.40); ctx.lineTo(570, h * 0.78); ctx.lineTo(468, h * 0.78); ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#d99b72'; ctx.beginPath(); ctx.arc(519, h * 0.34, 24, 0, 7); ctx.fill();
    ctx.fillStyle = '#1f2937'; ctx.beginPath(); ctx.arc(519, h * 0.32, 23, Math.PI, 0); ctx.fill();
    // Pin badges on restored side
    ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2;
    ctx.fillStyle = '#1e4ea8'; ctx.beginPath(); ctx.arc(225, h * 0.60, 8, 0, 7); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#8b1e2d'; ctx.beginPath(); ctx.arc(519, h * 0.55, 8, 0, 7); ctx.fill(); ctx.stroke();

    // Left ("before") — desaturated B&W + analog grain + soft scan dust
    ctx.save();
    ctx.beginPath(); ctx.rect(0, 0, w * pos, h); ctx.clip();
    const img = ctx.getImageData(0, 0, Math.max(1, Math.floor(w * pos)), h);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const y = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
      const n = (((i * 2654435761) >>> 24) - 128) * 0.14;
      const g = Math.max(0, Math.min(255, y * 0.88 + 18 + n));
      d[i] = g; d[i + 1] = g * 0.99; d[i + 2] = g * 0.94;
    }
    ctx.putImageData(img, 0, 0);
    ctx.fillStyle = 'rgba(255,255,255,0.65)';
    ctx.fillRect(190, 95, 3, 3); ctx.fillRect(88, 220, 4, 2); ctx.fillRect(260, 140, 2, 5);
    ctx.restore();
    div.style.left = (pos * 100) + '%';
    stage.setAttribute('aria-valuenow', String(Math.round(pos * 100)));
  }
  const setPos = (clientX) => {
    const r = stage.getBoundingClientRect();
    pos = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
    draw();
  };
  let drag = false;
  stage.addEventListener('pointerdown', (e) => { touched = drag = true; stage.setPointerCapture(e.pointerId); setPos(e.clientX); });
  stage.addEventListener('pointermove', (e) => { if (drag) setPos(e.clientX); });
  stage.addEventListener('focus', () => { touched = true; draw(); });
  stage.addEventListener('pointerup', () => (drag = false));
  stage.addEventListener('pointercancel', () => (drag = false));
  stage.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { touched = true; e.preventDefault(); }
    if (e.key === 'ArrowLeft') { pos = Math.max(0, pos - 0.05); draw(); }
    if (e.key === 'ArrowRight') { pos = Math.min(1, pos + 0.05); draw(); }
  });
  draw();
}

function showAuth(st) {
  S.user = null;
  if (S.evtSrc) { S.evtSrc.close(); S.evtSrc = null; }
  S.signupAllowed = st.signupAllowed ?? S.signupAllowed ?? false; // unchanged when only signing out
  $('#app').hidden = true;
  $('.tabs').hidden = true;
  $('#enginePill').hidden = true;
  $('#userMenu').hidden = true;
  $('#view-auth').hidden = false;
  const setup = !!st.setup;
  S.authMode = setup ? 'setup' : (S.authMode === 'register' && S.signupAllowed ? 'register' : 'login');
  updateAuthForm(st);
  initLandingDemo();
}

function updateAuthForm(st = {}) {
  const setup = S.authMode === 'setup';
  const reg = S.authMode === 'register';
  $('#authTitle').textContent = setup ? 'Create the admin account' : reg ? 'Create an account' : 'Sign in';
  $('#authHint').textContent = setup
    ? 'First start: this account manages Revive, its users and GPU workers. Existing videos and renders will belong to it.'
    : reg ? 'Pick a username and password to start restoring your videos and photos.'
      : st.expired ? 'Your session ended. Please sign in again.'
        : S.signupAllowed ? 'Sign in to restore your videos and photos.' : 'Accounts are by invitation. Sign in with the username and password you were given.';
  $('#ctaText').textContent = setup || S.signupAllowed ? 'Get started' : 'Sign in';
  $('#authConfirmWrap').hidden = !(setup || reg);
  $('#authCodeWrap').hidden = !(setup && st.codeRequired);
  $('#authForm').code.required = !!(setup && st.codeRequired);
  if (setup && st.codeRequired) $('#authHint').textContent += ' Enter the one-time setup code shown in the server window or log.';
  $('#authForm').password.autocomplete = (setup || reg) ? 'new-password' : 'current-password';
  $('#authSubmit').textContent = setup || reg ? 'Create account' : 'Sign in';
  $('#authErr').hidden = true;
  const sw = $('#authSwitch');
  if (!setup && S.signupAllowed) {
    sw.hidden = false;
    sw.innerHTML = reg
      ? 'Already have an account? <button type="button" class="link" id="swAuthBtn">Sign in</button>'
      : 'New here? <button type="button" class="link" id="swAuthBtn">Create an account</button>';
    $('#swAuthBtn').onclick = () => { S.authMode = reg ? 'login' : 'register'; updateAuthForm(st); };
  } else {
    sw.hidden = true;
  }
}

let authBound = false;
function bindAuth() {
  if (authBound) return;
  authBound = true;
  $('#authForm').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    const err = $('#authErr');
    err.hidden = true;
    if ((S.authMode === 'setup' || S.authMode === 'register') && f.password.value !== f.confirm.value) {
      err.textContent = 'The two passwords do not match.';
      err.hidden = false;
      return;
    }
    const btn = $('#authSubmit');
    btn.disabled = true;
    try {
      const endpoint = S.authMode === 'setup' ? '/api/auth/setup' : S.authMode === 'register' ? '/api/auth/register' : '/api/auth/login';
      const r = await api(endpoint, {
        method: 'POST', body: { username: f.username.value, password: f.password.value, code: f.code.value },
      });
      f.reset();
      await startApp(r.user);
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    } finally {
      btn.disabled = false;
    }
  };
  $('#userBtn').onclick = (e) => { e.stopPropagation(); $('#userDrop').hidden = !$('#userDrop').hidden; };
  document.addEventListener('click', () => ($('#userDrop').hidden = true));
  $$('#userDrop [data-menu]').forEach((b) => (b.onclick = async () => {
    $('#userDrop').hidden = true;
    if (b.dataset.menu === 'logout') {
      await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
      showAuth({ setup: false });
    } else if (b.dataset.menu === 'alerts') {
      alertsDialog();
    } else if (b.dataset.menu === 'users') {
      showView('users');
    } else if (b.dataset.menu === 'deleteAccount') {
      const pw = await deleteAccountDialog();
      if (!pw) return;
      try {
        await api('/api/me', { method: 'DELETE', body: { password: pw } });
        toast('Account and files deleted.');
        showAuth({ setup: false, signupAllowed: S.signupAllowed });
      } catch (ex) { toast(ex.message, true); }
    } else {
      const v = await passwordDialog('Change your password', true);
      if (!v) return;
      try {
        await api('/api/auth/password', { method: 'POST', body: { current: v.current, password: v.password } });
        toast('Password changed. Other devices have been signed out.');
      } catch (ex) { toast(ex.message, true); }
    }
  }));
  $('#addUser').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await api('/api/users', { method: 'POST', body: { username: f.username.value, password: f.password.value, role: f.admin.checked ? 'admin' : 'user' } });
      toast(`User ${f.username.value} added.`);
      f.reset();
      loadUsers();
    } catch (ex) { toast(ex.message, true); }
  };
}

function deleteAccountDialog() {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.className = 'card dlg';
    d.innerHTML = `<form method="dialog" class="authcard" style="padding:0;width:min(380px,82vw)">
      <h2 style="margin-top:0;color:var(--bad)">Delete your account</h2>
      <p class="muted small">This permanently deletes your account, uploaded videos, photos, and renders.</p>
      <label>Confirm password <input name="password" type="password" required minlength="8"></label>
      <div class="row gap" style="margin-top:16px"><button class="btn ghost" value="cancel" formnovalidate>Cancel</button><button class="btn danger" value="ok">Delete forever</button></div>
    </form>`;
    document.body.appendChild(d);
    const f = $('form', d);
    d.onclose = () => { resolve(d.returnValue === 'ok' ? f.password.value : null); d.remove(); };
    d.showModal();
  });
}

/** Small modal for a new password (optionally asking for the current one). Resolves null on cancel. */
function passwordDialog(title, askCurrent) {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.className = 'card dlg';
    d.innerHTML = `<form method="dialog" class="authcard" style="padding:0;width:min(360px,80vw)">
      <h2>${esc(title)}</h2>
      ${askCurrent ? '<label>Current password <input name="current" type="password" autocomplete="current-password" required></label>' : ''}
      <label>New password <input name="password" type="password" autocomplete="new-password" required minlength="8"></label>
      <label>Confirm new password <input name="confirm" type="password" autocomplete="new-password" required minlength="8"></label>
      <p class="autherr" hidden></p>
      <div class="row gap" style="margin-top:18px"><button class="btn ghost" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="ok">Save</button></div>
    </form>`;
    document.body.appendChild(d);
    const f = $('form', d);
    f.onsubmit = (e) => {
      if (e.submitter && e.submitter.value === 'cancel') return;
      if (f.password.value !== f.confirm.value) {
        e.preventDefault();
        const er = $('.autherr', d);
        er.textContent = 'The two passwords do not match.';
        er.hidden = false;
      }
    };
    d.onclose = () => {
      const okd = d.returnValue === 'ok';
      resolve(okd ? { current: askCurrent ? f.current.value : undefined, password: f.password.value } : null);
      d.remove();
    };
    d.showModal();
  });
}

async function loadUsers() {
  let list;
  try { list = await api('/api/users'); } catch (e) { return toast(e.message, true); }
  $('#users').innerHTML = list.map((u) => `
    <div class="card worker useritem" data-id="${u.id}">
      <div class="row gap"><span class="avatar">${esc(u.username[0])}</span><div><h3>${esc(u.username)}${u.id === S.user.id ? ' <span class="owner">you</span>' : ''}</h3>
        <span class="muted small">${u.role === 'admin' ? 'Admin' : 'User'} · since ${new Date(u.createdAt).toLocaleDateString()}</span></div></div>
      <div class="row gap"><button class="btn ghost" data-uact="reset">Reset password</button>
        ${u.id === S.user.id ? '' : '<button class="btn ghost danger" data-uact="delete">Remove</button>'}</div>
    </div>`).join('');
  $$('#users [data-uact]').forEach((b) => (b.onclick = async () => {
    const el = b.closest('[data-id]');
    const name = $('h3', el).firstChild.textContent;
    try {
      if (b.dataset.uact === 'delete') {
        if (!(await ReviveUI.confirm(`Remove ${name}? They are signed out at once. Their videos, photos and renders stay on the server${ReviveUI.site.strictPrivacy ? ', but nobody can open or delete them in Revive (strict privacy is on). To erase the files too, ask them to use Delete account instead' : ' and admins can still see them'}.`, { title: 'Remove user', okText: 'Remove', danger: true }))) return;
        await api(`/api/users/${el.dataset.id}`, { method: 'DELETE' });
        toast(`${name} removed.`);
      } else {
        const v = await passwordDialog(`New password for ${name}`, false);
        if (!v) return;
        await api(`/api/users/${el.dataset.id}/password`, { method: 'POST', body: { password: v.password } });
        toast(`Password reset. ${name} has been signed out everywhere.`);
      }
      loadUsers();
    } catch (e) { toast(e.message, true); }
  }));
}


function updatePill() {
  const pill = $('#enginePill');
  const r = S.sys.remote;
  if (r.workers) { pill.textContent = `● ${r.workers} GPU worker${r.workers > 1 ? 's' : ''} online`; pill.className = 'pill ok'; pill.title = r.gpus.join(', '); }
  else if (S.sys.ai.available) { pill.textContent = '● Local AI engine ready'; pill.className = 'pill ok'; pill.title = 'Real-ESRGAN models: ' + S.sys.ai.models.join(', '); }
  else { pill.textContent = '● Classic engine only'; pill.className = 'pill warn'; pill.title = 'Install the AI engine: run scripts\\install-ai-engine.ps1, then restart the server.'; }
}

function showView(v) {
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === v));
  $('#view-studio').hidden = v !== 'studio';
  $('#view-queue').hidden = v !== 'queue';
  $('#view-workers').hidden = v !== 'workers';
  $('#view-users').hidden = v !== 'users';
  if (v === 'users') loadUsers();
  if (v === 'queue') renderJobs(true);
  if (v === 'workers') loadWorkers();
  const h = v === 'queue' || v === 'workers' ? '#' + v : '';
  if ((h || /^#(queue|workers)$/.test(location.hash)) && location.hash !== h) history.replaceState(null, '', '/' + h);
}

// ---------- GPU workers ----------
async function loadWorkers(list) {
  try {
    list = list || (await api('/api/workers'));
    S.sys = await api('/api/system');
  } catch { return; }
  updatePill();
  $('#workerCount').textContent = S.sys.remote.workers || '';
  if (S.upload && !$('#workspace').hidden) { renderChoices(); syncControls(); }
  const box = $('#workers');
  if (!list.length) {
    box.innerHTML = '<div class="card empty">No GPU workers yet. Start the worker on an NVIDIA machine and connect it with the form.</div>';
    return;
  }
  box.innerHTML = list.map((w) => {
    const i = w.info;
    const gpus = i ? (i.gpus.length ? i.gpus.map((g) => `<span class="chip gpu">${esc(g.name)} · ${g.vram_gb} GB</span>`).join('') : `<span class="chip">No CUDA GPU: running on ${esc(i.device.toUpperCase())} (testing only)</span>`) : '';
    const models = i ? [
      ...i.engines.seedvr2.models.map((m) => `<span class="chip">${esc(m.label)}</span>`),
      ...i.engines.spandrel.models.map((m) => `<span class="chip ${m.installed ? '' : 'off'}" title="${m.installed ? 'Installed' : 'Downloads automatically on first use'}">${esc(m.label)}</span>`),
    ].join('') : '';
    // The optional stages this worker can run: a missing one means old worker files or a missing package there.
    const feat = (on, label, missing) => `<span class="chip ${on ? 'gpu' : 'off'}" title="${on ? 'Ready' : esc(missing)}">${on ? '' : '✕ '}${label}</span>`;
    const c = i && i.engines.colorize, d = i && i.engines.dust;
    const stages = i ? [
      feat(c && c.available, `Colourise${c && c.available && c.temporal === 'flow' ? ' · motion-tracked' : ''}`, 'Colourisation is not available on this worker: update its files and run pip install -r requirements.txt'),
      feat(c && c.pins, 'Colour pins', 'Colour pins need SAM 2: copy the new worker files and pip install "transformers==4.57.1"'),
      feat(d && d.available, 'Dust repair', 'Dust repair needs the new worker files (dust.py) and torchvision'),
    ].join('') : '';
    return `<div class="card worker" data-id="${w.id}">
      <div class="row between"><div class="row"><span class="dot ${w.online ? 'on' : ''}"></span><div><h3>${esc(w.name)}</h3><code>${esc(w.url)}</code></div></div>
      <div class="row"><span class="muted small">${w.online ? `${w.active} segment${w.active === 1 ? '' : 's'} in flight` : 'offline'}</span>
      <button class="btn ghost" data-wact="test">Test</button><button class="btn ghost danger" data-wact="remove">Remove</button></div></div>
      <div class="chips">${w.encryption === 'pinned' ? '<span class="chip gpu" title="Encrypted; only this exact certificate is trusted">🔒 Encrypted · certificate pinned</span>' : w.encryption === 'https' ? '<span class="chip gpu">🔒 Encrypted (HTTPS)</span>' : '<span class="chip warn" title="Video and token travel unencrypted. Use the https address and fingerprint the worker prints.">⚠ Not encrypted</span>'}</div>
      ${i ? `<div class="chips">${gpus}${i.engines.seedvr2.available ? '<span class="chip gpu">SeedVR2 ready</span>' : '<span class="chip off">SeedVR2 not installed</span>'}</div><div class="chips">${stages}</div><div class="chips">${models}</div>` : ''}
      ${w.error ? `<div class="err">${esc(w.error)}</div>` : ''}
    </div>`;
  }).join('');
  $$('#workers .worker').forEach((el) => $$('[data-wact]', el).forEach((b) => (b.onclick = async () => {
    try {
      if (b.dataset.wact === 'remove') {
        if (!(await ReviveUI.confirm('Remove this GPU worker from Revive? (The worker machine itself is not touched.)', { title: 'Remove worker', okText: 'Remove', danger: true }))) return;
        await api(`/api/workers/${el.dataset.id}`, { method: 'DELETE' });
      } else {
        b.disabled = true;
        b.innerHTML = '<span class="spinner"></span>Testing';
        const w = await api(`/api/workers/${el.dataset.id}/test`, { method: 'POST' });
        toast(w.online ? 'Worker is online.' : w.error, !w.online);
      }
      loadWorkers();
    } catch (e) { toast(e.message, true); }
  })));
}

async function addWorker(e) {
  e.preventDefault();
  const f = e.target;
  const btn = $('button[type=submit]', f);
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span>Connecting…';
  try {
    const w = await api('/api/workers', { method: 'POST', body: { name: f.name.value, url: f.url.value, token: f.token.value, fingerprint: f.fingerprint.value } });
    if (w.online) { toast('Worker connected.'); f.reset(); } else toast('Saved, but the worker did not answer: ' + w.error, true);
    loadWorkers();
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Connect';
  }
}

function bindStatic() {
  $$('.tab[data-view]').forEach((t) => (t.onclick = () => showView(t.dataset.view))); // the Images tab is a link
  const drop = $('#drop');
  const input = $('#fileInput');
  input.onchange = () => input.files[0] && startUpload(input.files[0]);
  drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f) startUpload(f); });
  $('#upCancel').onclick = () => S.uploading && S.uploading.abort();
  $('#backBtn').onclick = () => { $('#workspace').hidden = true; $('#intro').hidden = false; history.replaceState(null, '', '/'); refreshRecent(); };
  $('#previewBtn').onclick = renderPreview;
  $('#randomBtn').onclick = () => { $('#timeRange').value = (5 + Math.random() * 90).toFixed(1); updateTime(); renderPreview(); };
  $('#timeRange').oninput = () => { updateTime(); updateFilmstripPlayhead(); };
  $('#filmstripWrap').onclick = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const pct = Math.min(100, Math.max(0, ((e.clientX - r.left) / r.width) * 100));
    $('#timeRange').value = pct.toFixed(1);
    updateTime();
    updateFilmstripPlayhead();
  };
  $('#trimEnable').onchange = () => { updateTrimUI(); updateEstimates(); };
  $('#trimStart').oninput = () => { updateTrimUI(); updateEstimates(); };
  $('#trimDur').oninput = () => { updateTrimUI(); updateEstimates(); };
  $('#trimUsePlayhead').onclick = () => {
    if (!S.upload) return;
    $('#trimEnable').checked = true;
    $('#trimStart').value = Math.floor((Number($('#timeRange').value) / 100) * S.upload.info.duration);
    updateTrimUI();
    updateEstimates();
  };
  $$('#uiModeSeg button').forEach((b) => (b.onclick = () => {
    S.uiMode = b.dataset.mode;
    localStorage.setItem('revive:uiMode', S.uiMode);
    applyUiMode();
  }));
  $$('#compareModeSeg button').forEach((b) => (b.onclick = () => {
    S.compareMode = b.dataset.cm;
    $$('#compareModeSeg button').forEach((x) => x.classList.toggle('active', x === b));
    const c = $('#compare');
    c.classList.toggle('sbs', S.compareMode === 'sbs');
    c.classList.toggle('flicker', S.compareMode === 'flicker');
    c.classList.remove('show-before');
    $('#flickerToggleBtn').hidden = S.compareMode !== 'flicker';
  }));
  $('#flickerToggleBtn').onclick = () => $('#compare').classList.toggle('show-before');
  $('#sampleBtn').onclick = () => submitJob('sample');
  $('#renderBtn').onclick = () => submitJob($('#trimEnable').checked ? 'clip' : 'full');
  $('#zoomBtn').onclick = () => { const v = $('#viewer'); v.classList.toggle('zoom'); $('#zoomBtn').textContent = v.classList.contains('zoom') ? 'Fit to width' : 'Zoom 100%'; };
  bindCompare();
  bindControls();
  $('#addWorker').onsubmit = addWorker;
  $('#refreshWorkers').onclick = async () => { try { loadWorkers(await api('/api/workers/refresh', { method: 'POST' })); toast('Workers re-checked.'); } catch (e) { toast(e.message, true); } };
}

// ---------- upload (chunked + resumable) ----------
async function startUpload(file) {
  if (S.uploading) return toast('An upload is already running.');
  const ctrl = new AbortController();
  S.uploading = ctrl;
  const card = $('#uploadCard');
  card.hidden = false;
  $('#upName').textContent = file.name;
  $('#upDetail').textContent = 'Preparing…';
  const key = `revive:${file.name}:${file.size}:${file.lastModified}`;
  const legacyKey = `revive4k:${file.name}:${file.size}:${file.lastModified}`;
  try {
    let status = null;
    const known = localStorage.getItem(key) || localStorage.getItem(legacyKey);
    if (known) status = await api(`/api/uploads/${known}`).catch(() => null);
    if (!status) {
      status = await api('/api/uploads', { method: 'POST', body: { name: file.name, size: file.size } });
      localStorage.setItem(key, status.id);
    }
    if (!status.complete) {
      const cs = status.chunkSize;
      const received = status.received ? status.received.split('').map(Number) : new Array(status.chunks).fill(0);
      const todo = received.map((r, i) => (r ? -1 : i)).filter((i) => i >= 0);
      let doneBytes = received.reduce((a, r, i) => a + (r ? Math.min(cs, file.size - i * cs) : 0), 0);
      const t0 = Date.now();
      const startBytes = doneBytes;
      if (startBytes > 0) toast('Resuming previous upload…');
      const show = () => {
        const pct = (doneBytes / file.size) * 100;
        $('#upBar').style.width = pct.toFixed(1) + '%';
        $('#upPct').textContent = pct.toFixed(1) + '%';
        const rate = (doneBytes - startBytes) / Math.max(0.5, (Date.now() - t0) / 1000);
        const eta = rate > 0 ? (file.size - doneBytes) / rate : null;
        $('#upDetail').textContent = `${fmtBytes(doneBytes)} of ${fmtBytes(file.size)} · ${fmtBytes(rate)}/s · ${eta != null ? fmtDuration(eta) + ' left' : ''}`;
      };
      show();
      let next = 0;
      const worker = async () => {
        while (next < todo.length) {
          const idx = todo[next++];
          const blob = file.slice(idx * cs, Math.min(file.size, (idx + 1) * cs));
          for (let attempt = 1; ; attempt++) {
            try {
              await api(`/api/uploads/${status.id}/chunks/${idx}`, { method: 'PUT', body: blob, raw: true, signal: ctrl.signal });
              break;
            } catch (e) {
              if (ctrl.signal.aborted || attempt >= 5) throw e;
              await new Promise((r) => setTimeout(r, 1000 * attempt));
            }
          }
          doneBytes += blob.size;
          show();
        }
      };
      await Promise.all([worker(), worker(), worker()]);
    }
    $('#upDetail').innerHTML = '<span class="spinner"></span>Scanning the video: format, interlacing, borders…';
    $('#upPct').textContent = '100%';
    $('#upBar').style.width = '100%';
    let done = await api(`/api/uploads/${status.id}/complete`, { method: 'POST' });
    // Async analysis: poll cleanly so Cloudflare 100s timeouts never interrupt large movies.
    while (!done.complete && !done.error) {
      await new Promise((r) => setTimeout(r, 1200));
      done = await api(`/api/uploads/${status.id}`);
      // The server was restarted during the analysis: ask for it again.
      if (!done.complete && !done.error && !done.analyzing) done = await api(`/api/uploads/${status.id}/complete`, { method: 'POST' });
    }
    if (done.error) throw new Error(done.error);
    card.hidden = true;
    openUpload(done);
  } catch (e) {
    if (ctrl.signal.aborted) { toast('Upload paused. Choose the same file again to resume.'); card.hidden = true; }
    else { toast(e.message, true); $('#upDetail').textContent = 'Failed: ' + e.message; }
  } finally {
    S.uploading = null;
    $('#fileInput').value = '';
  }
}

async function refreshRecent() {
  const list = await api('/api/uploads').catch(() => []);
  const ready = list.filter((u) => u.complete);
  $('#recentWrap').hidden = !ready.length;
  $('#recent').innerHTML = ready.map((u) => `
    <div class="vid" data-id="${u.id}">
      <div class="ic">🎬</div>
      <button class="t" type="button"><b title="${esc(u.name)}">${esc(u.name)}</b>${u.ownerName && u.owner !== S.user.id ? `<span class="owner">${esc(u.ownerName)}</span>` : ""}
      <span>${u.info.width}×${u.info.height} · ${fmtClock(u.info.duration)} · ${fmtBytes(u.size)}</span></button>
      <button class="x" data-del="${u.id}" title="Delete this video from the server" aria-label="Delete ${esc(u.name)}">✕</button>
    </div>`).join('');
  $$('#recent .vid').forEach((el) => {
    const open = async () => openUpload(await api(`/api/uploads/${el.dataset.id}`));
    el.onclick = async (e) => {
      if (e.target.dataset.del) {
        e.stopPropagation();
        if (!(await ReviveUI.confirm('Delete this uploaded video from the server? Rendered outputs stay in the queue.', { title: 'Delete video', okText: 'Delete', danger: true }))) return;
        try { await api(`/api/uploads/${e.target.dataset.del}`, { method: 'DELETE' }); refreshRecent(); } catch (err) { toast(err.message, true); }
        return;
      }
      open();
    };
  });
}

// ---------- workspace ----------
function openUpload(u) {
  S.upload = u;
  S.preview = null;
  S.pinMode = false;
  S.pinDraft = null;
  history.replaceState(null, '', `#v=${u.id}`);
  const rec = u.analysis.recommended || 'dvd';
  S.settings = { ...S.presets.defaults, ...S.presets.profiles[rec].settings, profile: rec };
  if (S.sys.remote.workers) S.settings.engine = 'remote'; // best quality when an NVIDIA worker is online
  else if (!S.sys.ai.available) S.settings.engine = 'classic';
  S.engineFallback = !S.sys.remote.workers; // not the user's choice: switch to the workers once they come online
  if (!S.sys.encoders[S.settings.codec]) S.settings.codec = Object.keys(S.sys.encoders).find((k) => S.sys.encoders[k]) || 'h264';
  // Never "upscale" to a resolution at or below the source.
  if (u.info.height >= 1080 && S.settings.target === '1080') S.settings.target = '2160';
  $('#intro').hidden = true;
  $('#workspace').hidden = false;
  $('#compare').hidden = true;
  $('#placeholder').hidden = false;
  $('#previewMeta').hidden = true;
  $('#timeRange').value = 20;
  $('#trimEnable').checked = false;
  $('#trimStart').value = 0;
  $('#trimDur').value = Math.min(60, Math.max(10, Math.floor(u.info.duration)));
  $('#trimStart').max = Math.max(0, Math.floor(u.info.duration - 1));
  $('#trimDur').max = Math.max(1, Math.floor(u.info.duration));
  $('#trimRow').hidden = false;
  S.shots = null;
  $('#filmstripWrap').hidden = false;
  $('#filmstripImg').src = `/api/uploads/${u.id}/filmstrip`;
  api(`/api/uploads/${u.id}/shots`).then((sh) => { S.shots = sh; renderFilmstripMarkers(); }).catch(() => {});
  updateTime();
  updateTrimUI();
  applyUiMode();
  renderSource();
  renderChoices();
  syncControls();
  window.scrollTo({ top: 0 });
}

function applyUiMode() {
  const pro = S.uiMode === 'pro';
  $$('#uiModeSeg button').forEach((b) => b.classList.toggle('active', b.dataset.mode === S.uiMode));
  $$('.pro-only').forEach((el) => {
    el.hidden = !pro;
    if (pro && el.id === 'cleanupGroup') el.open = true;
  });
}

function updateFilmstripPlayhead() {
  const pct = Number($('#timeRange').value) || 0;
  $('#filmstripHead').style.left = pct + '%';
}

function renderFilmstripMarkers() {
  const box = $('#filmstripOverlay');
  if (!box || !S.upload) return;
  const dur = Math.max(1, S.upload.info.duration);
  let html = '';
  if ($('#trimEnable').checked) {
    const st = Math.max(0, Number($('#trimStart').value) || 0);
    const d = Math.max(1, Number($('#trimDur').value) || 1);
    html += `<div class="filmstrip-trim" style="left:${(st / dur) * 100}%;width:${Math.min(100, (d / dur) * 100)}%"></div>`;
  }
  for (const c of (S.shots?.cuts || [])) html += `<div class="filmstrip-cut" style="left:${(c / dur) * 100}%"></div>`;
  for (const p of (S.settings?.colorPins || [])) html += `<div class="filmstrip-pin" style="left:${(p.t / dur) * 100}%;background:${esc(p.color)}"></div>`;
  box.innerHTML = html;
}

function updateTrimUI() {
  const on = $('#trimEnable').checked;
  const st = Math.max(0, Number($('#trimStart').value) || 0);
  const d = Math.max(1, Number($('#trimDur').value) || 1);
  $('#trimSummary').textContent = on ? `Will render ${fmtClock(st)} – ${fmtClock(Math.min(S.upload.info.duration, st + d))}` : '';
  $('#renderBtn').textContent = on ? `Restore ${fmtDuration(d)} clip` : 'Restore full video';
  renderFilmstripMarkers();
}

function renderSource() {
  const { info, analysis, name, size } = S.upload;
  const dar = info.dar;
  const darName = Math.abs(dar - 4 / 3) < 0.04 ? '4:3' : Math.abs(dar - 16 / 9) < 0.05 ? '16:9' : Math.abs(dar - 2.35) < 0.08 ? '2.35:1' : dar.toFixed(2) + ':1';
  const findings = [];
  if (analysis.monochrome) {
    findings.push(['🎨', 'Black-and-white film', S.sys.remote.colorize
      ? 'Will be colourised automatically on the GPU worker, then upscaled.'
      : 'Can be colourised once a GPU worker with colourisation is online.']);
  }
  if (analysis.telecine) findings.push(['IVTC', '3:2 pulldown (telecine) suspected', 'Auto inverse telecine can restore true 23.976 fps film cadence.']);
  if (info.vfr) findings.push(['VFR', 'Variable frame rate detected', 'Converted to constant frame rate for frame-exact segments.']);
  if (info.isHdr) findings.push(['HDR', 'HDR / BT.2020 source detected', 'Tone-mapped cleanly to SDR BT.709 before AI restoration.']);
  if (info.rotation) findings.push(['ROT', `Rotation tag (${info.rotation}°)`, 'Display orientation applied automatically.']);
  findings.push(analysis.interlaced
    ? ['INT', 'Interlaced video detected', 'Comb lines will be removed (deinterlace).']
    : ['OK', 'Progressive video', 'No interlacing found.']);
  if (analysis.crop) findings.push(['▭', 'Black borders found', `Can crop to ${analysis.crop.w}×${analysis.crop.h}.`]);
  if (info.sar && Math.abs(info.sar - 1) > 0.01) findings.push(['⇔', 'Non-square pixels', `Will be corrected to a true ${darName} picture.`]);
  if (info.height <= 576) findings.push(['🎨', 'SD colour standard (BT.601)', 'Converted to BT.709 for 4K.']);
  const bpp = info.bitrate / (info.width * info.height * info.fps);
  if (bpp && bpp < 0.1) findings.push(['▦', 'Heavily compressed', `${(info.bitrate / 1e6).toFixed(1)} Mbps: expect blocking; artifact removal helps.`]);
  // A small, re-compressed copy (web download) limits every step: say so before the user spends GPU hours.
  if (Math.max(info.width, info.height) < 720) {
    findings.push(['⚠', 'Low-resolution copy', `${info.width}×${info.height}: faces in wide shots are only a few pixels, so they stay soft, and colours are the AI's best guess. The best result comes from the best copy you can get (DVD, broadcast master, film scan).`]);
  }
  $('#sourceCard').innerHTML = `
    <span class="badge">Source</span>
    <h3 style="margin-top:10px">${esc(name)}</h3>
    <div class="muted small">${fmtBytes(size)} · ${esc(info.container || '')}</div>
    <dl class="spec">
      <dt>Resolution</dt><dd>${info.width}×${info.height}</dd>
      <dt>Picture shape</dt><dd>${darName}</dd>
      <dt>Frame rate</dt><dd>${info.fps.toFixed(3).replace(/\.?0+$/, '')} fps</dd>
      <dt>Duration</dt><dd>${fmtClock(info.duration)}</dd>
      <dt>Frames</dt><dd>${info.totalFrames.toLocaleString()}</dd>
      <dt>Codec</dt><dd>${esc(info.codec)} ${esc(info.pixFmt || '')}</dd>
      <dt>Bitrate</dt><dd>${info.bitrate ? (info.bitrate / 1e6).toFixed(2) + ' Mbps' : '–'}</dd>
      <dt>Audio</dt><dd>${info.audio.length ? info.audio.map((a) => esc(`${a.codec} ${a.channels}ch${a.lang ? ' ' + a.lang : ''}`)).join('<br>') : 'none'}</dd>
      <dt>Subtitles</dt><dd>${info.subtitles.length || 'none'}</dd>
    </dl>
    <div class="small muted" style="margin-bottom:4px">Scan results</div>
    ${findings.map(([i, b, s]) => `<div class="finding"><div>${i}</div><div><b>${b}</b><span>${s}</span></div></div>`).join('')}
    <div class="finding"><div>★</div><div><b>Recommended: ${esc(S.presets.profiles[analysis.recommended].label)}</b><span>Based on format, interlacing and bitrate. Pick another profile if it fits better.</span></div></div>`;
}

function renderChoices() {
  const P = S.presets;
  const rec = S.upload.analysis.recommended;
  $('#profiles').innerHTML = Object.entries(P.profiles).map(([k, p]) => `
    <button class="profile" data-profile="${k}">
      ${k === rec ? '<span class="badge rec">Suggested</span>' : ''}
      <div class="ico">${PROFILE_SVG[p.icon] || ''}</div><b>${esc(p.label)}</b><span>${esc(p.desc)}</span>
    </button>`).join('') + `
    <button class="profile" data-profile="custom"><div class="ico">${PROFILE_SVG.film}</div><b>Custom</b><span>Your own mix of the settings below.</span></button>`;
  $$('#profiles .profile').forEach((b) => (b.onclick = () => applyProfile(b.dataset.profile)));

  $('#targets').innerHTML = Object.entries(P.targets).map(([k, t]) => `
    <button class="target" data-target="${k}"><b>${t.short}</b><span>${t.label}</span></button>`).join('');
  $$('#targets .target').forEach((b) => (b.onclick = () => { S.settings.target = b.dataset.target; syncControls(); }));

  $('#aiModels').innerHTML = Object.entries(P.aiModels).map(([k, m]) =>
    `<button data-v="${k}" ${S.sys.ai.models.includes(k) ? '' : 'disabled'}>${esc(m.label)}<small>${esc(m.desc)}</small></button>`).join('');
  $('#codecs').innerHTML = Object.entries(P.codecs).map(([k, c]) =>
    `<button data-v="${k}" ${S.sys.encoders[k] ? '' : 'disabled title="Not available in your FFmpeg build / hardware"'}>${esc(c.label)}<small>${esc(c.desc)}</small></button>`).join('');
  $('#smoothBtn').textContent = S.sys.rife && S.sys.rife.available ? '2× smooth (RIFE AI)' : '2× smooth (basic)';
  const rm = S.sys.remote;
  $('#remoteGpus').textContent = rm.gpus.length ? '· ' + rm.gpus.join(', ') : '';
  $('#remoteModels').innerHTML = rm.models.map((m) =>
    `<button data-rm="${esc(m.engine)}:${esc(m.id)}">${esc(m.label.split(':')[0])}<small>${esc(m.label.split(':').slice(1).join(':').trim() || m.id)}</small></button>`).join('');
  $$('#remoteModels button').forEach((b) => (b.onclick = () => {
    const [engine, ...id] = b.dataset.rm.split(':');
    Object.assign(S.settings, { remoteEngine: engine, remoteModel: id.join(':') });
    syncControls();
  }));
  $$('.engine').forEach((b) => {
    const e = b.dataset.engine;
    b.disabled = (e === 'ai' && !S.sys.ai.available) || (e === 'remote' && !rm.workers);
    b.title = e === 'remote' && !rm.workers ? 'No GPU worker online: add one on the GPU workers page'
      : e === 'ai' && b.disabled ? 'AI engine not installed: run scripts\\install-ai-engine.ps1 and restart the server' : '';
    b.onclick = () => { S.settings.engine = e; S.engineFallback = false; syncControls(); };
  });
  renderAudioTracks();
  if (S.settings.engine === 'remote' && !rm.workers) { S.settings.engine = S.sys.ai.available ? 'ai' : 'classic'; S.engineFallback = true; }
  else if (S.engineFallback && rm.workers && S.settings.engine !== 'remote') {
    S.settings.engine = 'remote';
    S.engineFallback = false;
    toast('GPU worker online: this video will now render on the NVIDIA GPU worker.');
  }
  bindSegs();
}

/** One button per soundtrack, shown only when the video has more than one. All lit = keep every track. */
function renderAudioTracks() {
  const tracks = (S.upload && S.upload.info.audio) || [];
  $('#audioTracksField').hidden = tracks.length < 2;
  let names = null;
  try { names = new Intl.DisplayNames(['en'], { type: 'language' }); } catch { /* older browser: codes */ }
  const lang = (c) => { if (!c || c === 'und') return ''; try { const n = names && names.of(c); return n && n !== c ? n : c.toUpperCase(); } catch { return c.toUpperCase(); } };
  const ch = (n) => ({ 1: 'mono', 2: 'stereo', 6: '5.1', 8: '7.1' }[n] || (n ? n + ' ch' : ''));
  $('#audioTracks').innerHTML = tracks.map((t, i) => `<button type="button" data-t="${i}">${esc(lang(t.lang) || 'Track ' + (i + 1))}<small>${esc(ch(t.channels))}</small></button>`).join('');
  $$('#audioTracks button').forEach((b) => (b.onclick = () => {
    const all = tracks.map((_, i) => i);
    const on = new Set((S.settings.audioTracks || []).length ? S.settings.audioTracks : all);
    const i = Number(b.dataset.t);
    if (on.has(i)) { if (on.size > 1) on.delete(i); } else on.add(i);
    S.settings.audioTracks = on.size === all.length ? [] : [...on].sort((a, c) => a - c);
    syncControls();
  }));
}

function applyProfile(name) {
  if (name !== 'custom') {
    const keep = ['target', 'engine', 'codec', 'quality', 'container', 'motion', 'remoteEngine', 'remoteModel', 'colorPins', 'audioClean', 'humRemove', 'audioOffset', 'audioDrift', 'audioLoud', 'audioDeclip', 'audioTracks'];
    const kept = Object.fromEntries(keep.map((k) => [k, S.settings[k]]));
    S.settings = { ...S.presets.defaults, ...S.presets.profiles[name].settings, ...kept };
    if (!S.sys.ai.models.includes(S.settings.aiModel)) S.settings.aiModel = S.sys.ai.models[0] || S.settings.aiModel;
  }
  S.settings.profile = name;
  syncControls();
}

function bindSegs() {
  $$('.seg[data-k]').forEach((seg) => {
    $$('button', seg).forEach((b) => {
      b.onclick = () => {
        const k = seg.dataset.k;
        S.settings[k] = NUMERIC.includes(k) ? Number(b.dataset.v) : b.dataset.v;
        markCustom(k);
        syncControls();
      };
    });
  });
}

function bindControls() {
  $$('input[type=range][data-k]').forEach((r) => (r.oninput = () => { S.settings[r.dataset.k] = Number(r.value); markCustom(r.dataset.k); syncControls(); }));
  $$('input[type=checkbox][data-k]').forEach((c) => (c.onchange = () => { S.settings[c.dataset.k] = c.checked; markCustom(c.dataset.k); syncControls(); }));
}

function markCustom(k) {
  const outputOnly = ['target', 'engine', 'codec', 'quality', 'container', 'motion', 'aiModel', 'remoteEngine', 'remoteModel'];
  if (!outputOnly.includes(k)) S.settings.profile = 'custom';
}

function syncControls() {
  const s = S.settings;
  $$('#profiles .profile').forEach((b) => b.classList.toggle('active', b.dataset.profile === s.profile));
  $$('#targets .target').forEach((b) => b.classList.toggle('active', b.dataset.target === s.target));
  $$('.engine').forEach((b) => b.classList.toggle('active', b.dataset.engine === s.engine));
  $('#aiModelField').hidden = s.engine !== 'ai';
  $('#remoteModelField').hidden = s.engine !== 'remote';
  $('#aiStrengthField').hidden = s.engine === 'classic';
  const hdrOk = S.presets.codecs[s.codec] && S.presets.codecs[s.codec].tenBit && s.engine !== 'remote';
  $('#hdrToggle').disabled = !hdrOk;
  if (!hdrOk && s.hdr) s.hdr = false;
  $('#hdrNote').textContent = hdrOk ? '' : s.engine === 'remote' ? '· not with the GPU worker yet' : '· needs a 10-bit codec';
  const faceOk = s.engine === 'remote' && s.remoteEngine === 'spandrel' && S.sys.remote.faces;
  $$('#faceField button').forEach((b) => { b.disabled = !faceOk && b.dataset.v !== '0'; });
  if (!faceOk && s.faceRestore) s.faceRestore = 0;
  // Face model: shown once face restoration is on; a model no online worker has cannot be picked.
  const faceModels = S.sys.remote.faceModels || [];
  $('#faceModelField').hidden = !(faceOk && s.faceRestore > 0);
  $$('#faceModelField button').forEach((b) => { b.disabled = !faceModels.includes(b.dataset.v); });
  if (s.faceModel && !faceModels.includes(s.faceModel)) s.faceModel = 'gfpgan';
  $('#faceModelNote').textContent = faceOk && !faceModels.includes('restoreformer') ? '· RestoreFormer needs the updated worker files' : '';
  $('#faceNote').textContent = faceOk ? '' : s.engine !== 'remote' ? '· needs the NVIDIA GPU worker' : s.remoteEngine === 'seedvr2' ? '· SeedVR2 restores faces itself' : '· worker has no face model (update it)';
  // Forcing deinterlace on a video the scan measured as progressive only throws away half the lines.
  const progressive = S.upload.analysis.interlaced === false;
  const dNote = $('#deintNote');
  dNote.textContent = s.deinterlace === 'on' && progressive ? '· this video is not interlaced: "On" only softens it. Use Auto.' : '';
  dNote.style.color = dNote.textContent ? 'var(--bad)' : '';
  // Colourisation: active when forced on, or on Auto for a video the scan found black and white.
  const mono = !!S.upload.analysis.monochrome;
  const colourOn = s.colorize === 'on' || (s.colorize === 'auto' && mono);
  $('#colorStyleField').hidden = !colourOn;
  $('#colorAmountField').hidden = !colourOn;
  $('#colorPinsField').hidden = !colourOn;
  if (!colourOn && S.pinMode) S.pinMode = false;
  renderPins();
  const cNote = $('#colorizeNote');
  const cProblem = colourOn && (s.engine !== 'remote' ? 'needs the NVIDIA GPU worker engine' : !S.sys.remote.colorize ? 'no online worker has colourisation (update it)' : '');
  cNote.textContent = cProblem ? `· ${cProblem}` : colourOn ? (mono ? '· black-and-white video: will be colourised' : '· will colourise') : s.colorize === 'auto' ? '· colour video: keeps its own colours' : '';
  cNote.style.color = cProblem ? 'var(--bad)' : '';
  const models = S.sys.remote.models;
  if (s.engine === 'remote' && models.length && !models.some((m) => m.engine === s.remoteEngine && m.id === s.remoteModel)) {
    const pick = models.find((m) => m.id === 'realesr-general-x4v3') || models[0];
    Object.assign(s, { remoteEngine: pick.engine, remoteModel: pick.id });
  }
  $$('#remoteModels button').forEach((b) => b.classList.toggle('active', b.dataset.rm === `${s.remoteEngine}:${s.remoteModel}`));
  $$('.seg[data-k]').forEach((seg) => $$('button', seg).forEach((b) => b.classList.toggle('active', String(s[seg.dataset.k]) === b.dataset.v)));
  $$('#audioTracks button').forEach((b) => b.classList.toggle('active', !(s.audioTracks || []).length || s.audioTracks.includes(Number(b.dataset.t))));
  $$('input[type=range][data-k]').forEach((r) => { r.value = s[r.dataset.k]; });
  $$('input[type=checkbox][data-k]').forEach((c) => { c.checked = !!s[c.dataset.k]; });
  const fmt = { saturation: (v) => Math.round(v * 100) + '%', contrast: (v) => Math.round(v * 100) + '%', gamma: (v) => v.toFixed(2), brightness: (v) => (v > 0 ? '+' : '') + Math.round(v * 100), sharpen: (v) => Math.round(v * 100) + '%', aiStrength: (v) => Math.round(v * 100) + '%', colorAmount: (v) => Math.round(v * 100) + '%', audioOffset: (v) => (v === 0 ? 'off' : (v > 0 ? '+' : '−') + Math.abs(v).toFixed(2) + ' s'), chromaShift: (v) => (v === 0 ? 'off' : (v > 0 ? '→ ' : '← ') + Math.abs(v) + ' px') };
  $$('output[data-o]').forEach((o) => (o.textContent = fmt[o.dataset.o](s[o.dataset.o])));
  applyLiveCssPreview();
  updateGeo();
  updateEstimates();
}

/** Instant zero-cost client-side preview for tone tweaks before re-rendering on GPU. */
function applyLiveCssPreview() {
  const img = $('#imgAfter');
  if (!img || !S.settings || !S.preview) return;
  const s = S.settings;
  const br = 1 + (s.brightness || 0) * 1.4;
  const ct = s.contrast || 1;
  const sat = s.saturation || 1;
  img.style.filter = (Math.abs(br - 1) > 0.001 || Math.abs(ct - 1) > 0.001 || Math.abs(sat - 1) > 0.001)
    ? `brightness(${br.toFixed(3)}) contrast(${ct.toFixed(3)}) saturate(${sat.toFixed(3)})`
    : '';
}

function geometry() {
  const { info, analysis } = S.upload;
  const g = RGeometry.geometry(info, analysis, S.settings, S.presets.targets[S.settings.target]);
  return { ...g, w: g.srcW, h: g.srcH };
}

function updateGeo() {
  const g = geometry();
  $('#geoLine').innerHTML = `${g.w}×${g.h}${g.cropped ? ' (cropped)' : ''} → <b>${g.W}×${g.H}</b> · ${g.factor.toFixed(1)}× larger · ${(g.W * g.H / 1e6).toFixed(1)} megapixels per frame` +
    (g.factor <= 1.01 ? ' · <span style="color:var(--bad)">target is not larger than the source</span>' : '');
}

// Estimates come from the server, which learns this machine's real speed and file sizes from past renders.
let estTimer = null;
let estSeq = 0;
function updateEstimates() {
  if (!S.upload) return;
  clearTimeout(estTimer);
  estTimer = setTimeout(async () => {
    const seq = ++estSeq;
    let e;
    try {
      e = await api('/api/estimate', { method: 'POST', body: { uploadId: S.upload.id, settings: S.settings } });
    } catch { return; }
    if (seq !== estSeq || !S.upload) return; // a newer change is already on its way
    const need = e.bytes * 2.2; // segments + final file exist side by side for a while
    const free = S.sys.freeBytes;
    const low = free != null && free < need;
    const rough = /rough/.test(e.timeBasis);
    $('#estimates').innerHTML = `
      <div>Output<b>${e.W}×${e.H}</b></div>
      <div title="${esc(e.sizeBasis)}">Estimated file size<b>≈ ${fmtBytes(e.bytes)}</b><span>${esc(shortBasis(e.sizeBasis))}</span></div>
      <div class="${low ? 'warn' : ''}">Free disk space<b>${free != null ? fmtBytes(free) : '–'}</b>${low ? `<span>needs ≈ ${fmtBytes(need)}</span>` : ''}</div>
      <div>Work units<b>${e.segments.toLocaleString()} segments</b></div>
      <div title="${esc(e.timeBasis)}">Render time<b>≈ ${fmtDuration(e.seconds)}</b><span class="${rough ? 'roughest' : ''}">${esc(shortBasis(e.timeBasis))}</span></div>`;
  }, 250);
}
const shortBasis = (b) => (/measured on this video/.test(b) ? 'measured on this video' : /similar render/.test(b) ? b.replace(/ on this setup$/, '') : /other videos/.test(b) ? 'ballpark: a test clip measures it' : 'rough guess: run a test clip');

// ---------- preview ----------
function updateTime() {
  const d = S.upload ? S.upload.info.duration : 0;
  $('#timeOut').textContent = fmtClock((Number($('#timeRange').value) / 100) * d);
}

async function renderPreview(exactTime) {
  const btn = $('#previewBtn');
  btn.disabled = true;
  const t0 = Date.now();
  btn.innerHTML = '<span class="spinner"></span>Rendering…';
  const tick = setInterval(() => (btn.innerHTML = `<span class="spinner"></span>Rendering… ${Math.round((Date.now() - t0) / 1000)}s`), 1000);
  try {
    const time = typeof exactTime === 'number' ? exactTime : (Number($('#timeRange').value) / 100) * S.upload.info.duration;
    const p = await api('/api/preview', { method: 'POST', body: { uploadId: S.upload.id, settings: S.settings, time } });
    S.preview = p;
    await Promise.all([loadImg($('#imgBefore'), p.before), loadImg($('#imgAfter'), p.after)]);
    $('#placeholder').hidden = true;
    $('#compare').hidden = false;
    $('#previewMeta').hidden = false;
    $('#tagAfter').textContent = { remote: 'Revive · GPU worker', ai: 'Revive · AI' }[p.engine] || 'Revive · Classic';
    $('#previewInfo').textContent = `${p.width}×${p.height} at ${fmtClock(p.time)} · rendered in ${(p.ms / 1000).toFixed(1)}s · left: plain resize, right: restored`;
    $('#openAfter').href = p.after;
    $('#pinMaskImg').hidden = true;
    applyLiveCssPreview();
    renderPins();
  } catch (e) {
    toast(e.message, true);
  } finally {
    clearInterval(tick);
    btn.disabled = false;
    btn.textContent = 'Render preview';
  }
}
function loadImg(img, src) {
  return new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('Image failed to load')); img.src = src; });
}
function bindCompare() {
  const c = $('#compare');
  let drag = false;
  let pinStart = null;
  const setPosPct = (pct) => {
    const clamped = Math.min(100, Math.max(0, pct));
    c.style.setProperty('--pos', clamped + '%');
    c.setAttribute('aria-valuenow', String(Math.round(clamped)));
  };
  const move = (e) => {
    const r = c.getBoundingClientRect();
    setPosPct(((e.clientX - r.left) / r.width) * 100);
  };
  const frac = (e) => {
    const r = c.getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) };
  };
  const finishPin = (a, b, x, y) => {
    if (S.pinExclude && S.pinDraft) {
      S.pinDraft.neg = [...(S.pinDraft.neg || []), [b.x, b.y]];
      requestMaskPreview(S.pinDraft);
      renderPins();
      return;
    }
    const box = Math.abs(b.x - a.x) > 0.01 && Math.abs(b.y - a.y) > 0.01;
    S.pinDraft = box ? { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), x2: Math.max(a.x, b.x), y2: Math.max(a.y, b.y) } : { x: b.x, y: b.y };
    requestMaskPreview(S.pinDraft);
    renderPins();
    showPinMenu(x, y);
  };
  const keys = ReviveUI.pinKeys(c, {
    active: () => S.pinMode,
    draw: drawPinDraft,
    done: (a, b) => finishPin(a, b, ...keys.screen(b)),
    cancel: () => { setPinMode(false); $('#pinBtn').focus(); },
  });
  c.addEventListener('keydown', (e) => {
    const cur = parseFloat(c.getAttribute('aria-valuenow') || '50');
    if (e.key === 'ArrowLeft') setPosPct(cur - 5);
    if (e.key === 'ArrowRight') setPosPct(cur + 5);
  });
  c.addEventListener('pointerdown', (e) => {
    c.setPointerCapture(e.pointerId);
    if (S.pinMode) { pinStart = frac(e); if (!S.pinExclude) drawPinDraft(pinStart, pinStart); return; }
    if (S.compareMode !== 'wipe') return;
    drag = true;
    move(e);
  });
  c.addEventListener('pointermove', (e) => {
    if (S.pinMode && !S.pinExclude && pinStart) return drawPinDraft(pinStart, frac(e));
    if (drag) move(e);
  });
  c.addEventListener('pointerup', (e) => {
    drag = false;
    if (!(S.pinMode && pinStart)) return;
    const a = pinStart;
    pinStart = null;
    finishPin(a, frac(e), e.clientX, e.clientY);
  });
  c.addEventListener('pointercancel', () => { drag = false; pinStart = null; }); // the browser took the touch to scroll
  document.addEventListener('pointerdown', (e) => { if (!e.target.closest('#pinMenu')) $('#pinMenu').hidden = true; });
  const setPinMode = (on) => {
    S.pinMode = on;
    S.pinExclude = false;
    S.pinDraft = null;
    $('#pinMaskImg').hidden = true;
    // Side by side shows the picture twice: pin on the single, full-width one.
    if (on && S.compareMode === 'sbs') $('#compareModeSeg [data-cm=wipe]').click();
    renderPins();
    if (on) keys.start(); else keys.stop(); // the picture can be far below the button: bring it into view
  };
  $('#pinBtn').onclick = () => setPinMode(!S.pinMode);
  $('#pinCancelBtn').onclick = () => { setPinMode(false); $('#pinBtn').focus({ preventScroll: true }); };
  $('#pinPickBtn').onclick = (e) => { const r = e.target.getBoundingClientRect(); showPinMenu(r.left, r.bottom); };
  $('#pinExcludeBtn').onclick = () => {
    S.pinExclude = !S.pinExclude;
    renderPins();
    c.focus({ preventScroll: true });
  };
  $('#pinPreviewBtn').onclick = () => S.preview && renderPreview(S.preview.time);
}

async function requestMaskPreview(draft) {
  if (!S.preview || !S.sys?.remote?.maskPreview) return;
  try {
    const r = await fetch('/api/pins/mask', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ previewUrl: S.preview.before, prompt: draft }),
    });
    if (!r.ok) return;
    const blob = await r.blob();
    if (S.pinDraft !== draft) return; // already pinned or cancelled
    const img = $('#pinMaskImg');
    if (img.dataset.url) URL.revokeObjectURL(img.dataset.url);
    img.dataset.url = URL.createObjectURL(blob);
    img.src = img.dataset.url;
    img.hidden = false;
  } catch { /* optional preview */ }
}

// ---------- colour pins ----------
function drawPinDraft(a, b) {
  const d = $('#pinLayer .draft') || $('#pinLayer').appendChild(Object.assign(document.createElement('div'), { className: 'pinbox draft' }));
  Object.assign(d.style, { left: Math.min(a.x, b.x) * 100 + '%', top: Math.min(a.y, b.y) * 100 + '%', width: Math.abs(b.x - a.x) * 100 + '%', height: Math.abs(b.y - a.y) * 100 + '%' });
}

/** Named colours used so far: name -> colour (one colour per name across the film). */
function pinNames() {
  const m = new Map();
  for (const p of (S.settings.colorPins || [])) if (p.name) m.set(p.name, p.color);
  return m;
}

async function promptNewPin() {
  const picked = await ReviveUI.promptColor('Pick true colour for this object', { initial: $('#pinColor').value || '#2a4d9b', allowName: true });
  if (!picked) return;
  $('#pinColor').value = picked.color;
  addPin(picked.color, picked.name);
}

function showPinMenu(x, y) {
  const names = pinNames();
  if (!names.size) return promptNewPin();
  const menu = $('#pinMenu');
  menu.innerHTML = [...names].map(([n, c]) => `<button data-name="${esc(n)}"><i style="background:${esc(c)}"></i>${esc(n)}</button>`).join('') +
    '<button data-new="1"><i class="new">+</i>New colour…</button>';
  Object.assign(menu.style, { left: Math.min(x, innerWidth - 240) + 'px', top: Math.max(8, Math.min(y, innerHeight - 40 * (names.size + 1))) + 'px' });
  menu.hidden = false;
  $('button', menu).focus({ preventScroll: true });
  menu.onkeydown = (e) => { if (e.key === 'Escape') { menu.hidden = true; $('#compare').focus({ preventScroll: true }); } };
  $$('button', menu).forEach((b) => (b.onclick = () => {
    menu.hidden = true;
    if (b.dataset.new) return promptNewPin();
    addPin(names.get(b.dataset.name), b.dataset.name);
  }));
}

async function addPin(color, name = '') {
  const draft = S.pinDraft;
  S.pinDraft = null;
  if (!draft || !S.preview) return;
  try {
    const shot = await api('/api/shot', { method: 'POST', body: { uploadId: S.upload.id, time: S.preview.time } });
    const named = name && pinNames().get(name);
    S.settings.colorPins = [...(S.settings.colorPins || []), { t: shot.t, ...draft, color: named || color, from: shot.from, to: shot.to, ...(name ? { name } : {}) }];
    S.pinMode = false;
    S.pinExclude = false;
    $('#pinMaskImg').hidden = true;
    renderPins();
    renderFilmstripMarkers();
    toast(`Pinned for shot ${fmtClock(shot.from)} – ${fmtClock(shot.to)}. Add more pins, or choose "Preview with pins".`);
    $('#pinPreviewBtn').focus();
  } catch (e) {
    toast(e.message, true);
  }
}

function renderPins() {
  const pins = (S.settings && S.settings.colorPins) || [];
  const t = S.preview ? S.preview.time : null;
  const btn = $('#pinBtn');
  btn.textContent = S.pinMode ? 'Cancel' : 'Pin a colour';
  btn.disabled = !S.preview;
  const canExclude = !!(S.pinMode && S.pinDraft && S.sys?.remote?.maskPreview);
  $('#pinBar').hidden = !S.preview || !(S.pinMode || pins.length);
  $('#pinPickBtn').hidden = !(S.pinMode && S.pinDraft);
  $('#pinCancelBtn').hidden = !S.pinMode;
  const touch = matchMedia('(hover: none)').matches;
  const hint = !S.pinMode ? `${pins.length} colour pin${pins.length > 1 ? 's' : ''} set.`
    : S.pinExclude ? `${touch ? 'Tap' : 'Click'} the parts that should not get this colour, then choose the colour.`
      : S.pinDraft ? `Not the right area? ${touch ? 'Tap' : 'Click'} again${canExclude ? ', or exclude parts of it' : ''}. Then choose the colour.`
        : touch ? 'Tap the object, or drag a box around it (best for clothes).'
          : 'Click the object, or drag a box around it (best for clothes). By keyboard: arrows move the cross, Enter pins, B starts a box.';
  if ($('#pinHint').textContent !== hint) $('#pinHint').textContent = hint;
  $('#pinExcludeBtn').hidden = !canExclude;
  $('#pinExcludeBtn').textContent = S.pinExclude ? 'Done excluding' : 'Exclude area';
  $('#pinPreviewBtn').hidden = S.pinMode || !(S.preview && pins.length);
  $('#compare').classList.toggle('pinning', !!S.pinMode);
  const noWorker = !S.sys.remote.colorPins;
  $('#pinNote').textContent = noWorker && pins.length ? '· no online worker supports pins (needs SAM 2: update it)' : !S.preview ? '· render a preview first' : '';
  $('#pinNote').style.color = noWorker && pins.length ? 'var(--bad)' : '';
  $('#pinList').innerHTML = pins.map((p, i) => `
    <div class="pinrow">
      <input type="color" value="${esc(p.color)}" data-pin="${i}" title="Change this colour" aria-label="Colour of pin ${i + 1}">
      <span>${p.name ? `<b>${esc(p.name)}</b> · ` : ''}${p.x2 != null ? 'box' : 'point'} at ${fmtClock(p.t)} <span class="muted">· shot ${fmtClock(p.from)} – ${fmtClock(p.to)}</span></span>
      <button class="link" data-show="${i}">Show</button><button class="link" data-del="${i}" title="Remove" aria-label="Remove pin ${i + 1}">✕</button>
    </div>`).join('');
  $$('#pinList input[data-pin]').forEach((el) => (el.onchange = () => {
    const p = pins[Number(el.dataset.pin)];
    for (const q of pins) if (q === p || (p.name && q.name === p.name)) q.color = el.value; // a named colour changes everywhere
    renderPins();
  }));
  $$('#pinList [data-del]').forEach((el) => (el.onclick = () => { S.settings.colorPins = pins.filter((_, k) => k !== Number(el.dataset.del)); renderPins(); }));
  $$('#pinList [data-show]').forEach((el) => (el.onclick = () => {
    const p = pins[Number(el.dataset.show)];
    $('#timeRange').value = ((p.t / S.upload.info.duration) * 100).toFixed(1);
    updateTime();
    renderPreview(p.t);
  }));
  // Markers for the pins of the shot on screen.
  $('#pinLayer').innerHTML = pins.filter((p) => t != null && t >= p.from - 1e-6 && t < p.to).map((p) => (p.x2 != null
    ? `<div class="pinbox" style="left:${p.x * 100}%;top:${p.y * 100}%;width:${(p.x2 - p.x) * 100}%;height:${(p.y2 - p.y) * 100}%;border-color:${esc(p.color)}"></div>`
    : `<div class="pindot" style="left:${p.x * 100}%;top:${p.y * 100}%;background:${esc(p.color)}"></div>`)).join('');
  const d = S.pinDraft;
  if (d) drawPinDraft(d, d.x2 != null ? { x: d.x2, y: d.y2 } : d);
}

// ---------- jobs ----------
async function submitJob(mode) {
  const sample = mode === 'sample' || mode === true;
  const clip = mode === 'clip';
  const btn = sample ? $('#sampleBtn') : $('#renderBtn');
  const info = S.upload.info;
  if (!sample && !clip) {
    const g = geometry();
    const msg = `Restore the full video (${fmtClock(info.duration)}) to ${g.W}×${g.H}?\n\nThe job runs in the background and can be paused and resumed. Long movies can take many hours on a single GPU.`;
    if (!(await ReviveUI.confirm(msg, { title: 'Start full restore', okText: 'Start restore' }))) return;
  }
  btn.disabled = true;
  try {
    const body = { uploadId: S.upload.id, settings: S.settings };
    if (sample) {
      const start = Math.min((Number($('#timeRange').value) / 100) * info.duration, Math.max(0, info.duration - 20));
      body.range = { start, duration: 20 };
    } else if (clip) {
      const start = Math.max(0, Number($('#trimStart').value) || 0);
      const duration = Math.max(1, Number($('#trimDur').value) || 60);
      body.range = { start, duration };
    }
    await api('/api/jobs', { method: 'POST', body });
    toast(sample ? 'Test clip queued. Watch it in the Render queue.' : clip ? 'Trimmed clip queued.' : 'Full restoration queued.');
    await loadJobs();
    showView('queue');
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
  }
}

// ---------- alerts ----------
const BASE_TITLE = document.title;

/** Watch my jobs: desktop notification + toast when one finishes or fails; progress in the tab title. */
function watchJobs(list) {
  const mine = list.filter((j) => j.owner === S.user.id);
  if (S.prevStatus) {
    for (const j of mine) {
      const before = S.prevStatus.get(j.id);
      if (!['done', 'error'].includes(j.status) || before === j.status) continue;
      // A job we never saw running (it finished between two checks) still alerts, unless it had already
      // ended when this page was opened - old jobs must not alert on every visit.
      if (!before && S.endedAtStart.has(j.id)) continue;
      const what = j.kind === 'sample' ? 'Test clip' : 'Restoration';
      const title = j.status === 'done' ? `${what} finished` : `${what} failed`;
      const body = j.status === 'done' ? `${j.name} is ready to download.` : `${j.name}: ${j.error || 'see the Render queue'}`;
      toast(`${title}: ${j.name}`, j.status !== 'done');
      if ('Notification' in window && Notification.permission === 'granted') {
        const n = new Notification(title, { body, tag: j.id, icon: document.querySelector('link[rel=icon]').href });
        n.onclick = () => { window.focus(); showView('queue'); n.close(); };
      }
    }
  }
  if (!S.prevStatus) S.endedAtStart = new Set(mine.filter((j) => ['done', 'error', 'cancelled'].includes(j.status)).map((j) => j.id));
  S.prevStatus = new Map(mine.map((j) => [j.id, j.status]));
  const running = mine.filter((j) => ['processing', 'assembling'].includes(j.status));
  document.title = running.length
    ? `(${Math.floor((running.reduce((a, j) => a + j.progress, 0) / running.length) * 100)}%) Revive`
    : BASE_TITLE;
}

function alertsDialog() {
  const d = document.createElement('dialog');
  d.className = 'card dlg';
  const canNotify = 'Notification' in window;
  const perm = canNotify ? Notification.permission : 'unsupported';
  d.innerHTML = `<form method="dialog" class="authcard" style="padding:0;width:min(460px,84vw)">
    <h2>Alerts</h2>
    <p class="muted small">Get told when a render finishes or fails, so you don't have to keep checking a long movie.</p>
    <h3 class="sub">On this computer</h3>
    <p class="small" id="permState">${perm === 'granted' ? '✓ Desktop notifications are on for this browser.'
      : perm === 'denied' ? 'Desktop notifications are blocked. Allow them in the browser’s site settings.'
        : perm === 'unsupported' ? 'This browser does not support desktop notifications.' : 'Desktop notifications are off.'}</p>
    ${perm === 'default' ? '<button type="button" class="btn" id="enableNotify">Turn on desktop notifications</button>' : ''}
    <h3 class="sub">On your phone or in chat</h3>
    <label>Webhook link <input name="webhook" type="url" placeholder="https://ntfy.sh/your-secret-topic" value="${esc(S.user.notify?.webhook || '')}"></label>
    <p class="muted small">Easiest: install the free <b>ntfy</b> app, subscribe to a hard-to-guess topic name, and paste <code>https://ntfy.sh/that-name</code> here. Discord and Slack webhook links work too.</p>
    <p class="autherr" hidden></p>
    <div class="row gap" style="margin-top:14px">
      <button type="button" class="btn ghost" id="testNotify">Send test</button>
      <button class="btn ghost" value="cancel" formnovalidate>Close</button>
      <button type="button" class="btn primary" id="saveNotify" value="ok">Save</button>
    </div>
  </form>`;
  document.body.appendChild(d);
  const f = $('form', d);
  const err = $('.autherr', d);
  const fail = (e) => { err.textContent = e.message; err.hidden = false; };
  const save = async () => {
    err.hidden = true;
    S.user = await api('/api/me/notify', { method: 'POST', body: { webhook: f.webhook.value.trim() } });
  };
  const en = $('#enableNotify', d);
  if (en) en.onclick = async () => {
    const p = await Notification.requestPermission();
    $('#permState', d).textContent = p === 'granted' ? '✓ Desktop notifications are on for this browser.' : 'Desktop notifications were not allowed.';
    en.remove();
  };
  $('#saveNotify', d).onclick = async () => {
    try { await save(); toast(f.webhook.value.trim() ? 'Alert link saved.' : 'Alert link removed.'); d.close(); } catch (e) { fail(e); }
  };
  $('#testNotify', d).onclick = async (e) => {
    const b = e.target;
    b.disabled = true;
    try { await save(); await api('/api/me/notify/test', { method: 'POST' }); toast('Test alert sent. Check your phone or chat.'); } catch (ex) { fail(ex); } finally { b.disabled = false; }
  };
  d.onclose = () => d.remove();
  d.showModal();
}

async function loadJobs() {
  try {
    S.jobs = await api('/api/jobs');
  } catch { return; }
  watchJobs(S.jobs);
  const active = S.jobs.filter((j) => ['queued', 'processing', 'assembling', 'paused'].includes(j.status)).length;
  $('#queueCount').textContent = active || '';
  if (!$('#view-queue').hidden) renderJobs();
  // estimates only change when a render finishes (the server learns from it)
  const doneCount = S.jobs.filter((j) => j.status === 'done').length;
  if (doneCount !== S.doneCount) { S.doneCount = doneCount; if (S.upload && !$('#workspace').hidden) updateEstimates(); }
}

function pollJobs() {
  (S.user ? loadJobs() : Promise.resolve()).finally(() => {
    const busy = S.jobs.some((j) => ['processing', 'assembling'].includes(j.status));
    setTimeout(pollJobs, busy ? 1500 : 4000);
  });
}

const STATUS_LABEL = { queued: 'Queued', processing: 'Restoring', assembling: 'Finalising', done: 'Done', error: 'Failed', paused: 'Paused', cancelled: 'Cancelled' };
const cardSig = new Map();

function renderJobs(force) {
  const box = $('#jobs');
  if (!S.jobs.length) {
    box.innerHTML = '<div class="empty card">No jobs yet. Upload a video in the Studio and render a test clip or the full video.</div>';
    cardSig.clear();
    return;
  }
  if (box.querySelector('.empty')) box.innerHTML = '';
  const order = [...S.jobs].reverse();
  const ids = new Set(order.map((j) => j.id));
  $$('.job', box).forEach((el) => { if (!ids.has(el.dataset.id)) { el.remove(); cardSig.delete(el.dataset.id); } });
  order.forEach((j, idx) => {
    let el = box.querySelector(`.job[data-id="${j.id}"]`);
    if (!el) {
      el = document.createElement('div');
      el.className = 'card job';
      el.dataset.id = j.id;
    }
    if (box.children[idx] !== el) box.insertBefore(el, box.children[idx] || null);
    const sig = [j.status, j.framesDone, j.segMap, Math.round(j.fps * 10), j.error, j.proxy && j.proxy.status].join('|');
    if (!force && cardSig.get(j.id) === sig) return;
    if (force && j.status === 'done' && cardSig.get(j.id) === sig) return; // keep video player state
    cardSig.set(j.id, sig);
    el.className = `card job ${j.status}`;
    el.innerHTML = jobHtml(j);
    bindJob(el, j);
  });
}

function jobHtml(j) {
  const P = S.presets;
  const s = j.settings;
  const pct = (j.progress * 100).toFixed(j.progress < 0.1 ? 2 : 1);
  const prof = s.profile === 'custom' ? 'Custom' : P.profiles[s.profile]?.label;
  const kind = j.kind === 'sample' ? `${Math.round(j.plan.range.duration)}-second test clip from ${fmtClock(j.plan.range.start)}` : `Full video · ${fmtClock(j.info.duration)}`;
  const elapsed = j.processingSeconds;
  let stats = '';
  if (['processing', 'assembling', 'paused', 'queued', 'error'].includes(j.status)) {
    stats = `<div class="stats">
      <span>Progress <b>${pct}%</b></span>
      <span>Frames <b>${j.framesDone.toLocaleString()} / ${j.plan.totalFrames.toLocaleString()}</b></span>
      <span>Speed <b>${j.fps ? j.fps.toFixed(2) + ' fps' : '–'}</b></span>
      <span title="${j.etaBasis === 'measured' ? 'From this job\'s own speed so far' : 'From past renders, until this job has measured its own speed'}">Time left <b>${['processing', 'queued'].includes(j.status) && j.eta != null ? (j.etaBasis === 'estimated' ? '≈ ' : '') + fmtDuration(j.eta) : '–'}</b></span>
      <span title="${j.expectedBasis === 'measured' ? 'From the real size of the finished segments' : 'Estimate from past renders'}">Expected size <b>${j.expectedBytes ? (j.expectedBasis === 'estimated' ? '≈ ' : '') + fmtBytes(j.expectedBytes) : '–'}</b></span>
      <span>Segments <b>${(j.segMap.match(/d/g) || []).length} / ${j.plan.segments}</b></span>
    </div>`;
  } else if (j.status === 'done') {
    stats = `<div class="stats"><span>File <b>${esc(j.output.name)}</b></span><span>Size <b>${fmtBytes(j.output.size)}</b></span>
      <span>Render time <b>${fmtDuration(elapsed)}</b></span><span>Avg speed <b>${elapsed ? (j.plan.totalFrames / elapsed).toFixed(2) + ' fps' : '–'}</b></span></div>`;
  }
  const map = j.plan.segments > 1 && j.status !== 'done'
    ? `<div class="segmap" title="Each square is a ${j.plan.segSeconds}s segment: green done, amber rendering">${j.segMap.split('').map((c) => `<i class="${c}"></i>`).join('')}</div>` : '';
  const a = [];
  if (['queued', 'processing'].includes(j.status)) a.push('<button class="btn" data-act="pause">Pause</button>');
  if (['paused', 'error'].includes(j.status)) a.push(`<button class="btn" data-act="resume">${j.status === 'error' ? 'Retry' : 'Resume'}</button>`);
  if (j.status === 'done') {
    a.push(`<a class="btn primary" href="/api/jobs/${j.id}/download">Download</a>`);
    a.push(`<a class="btn ghost" href="/api/jobs/${j.id}/wipe" title="Download an animated before/after wipe MP4 for social sharing">Export wipe reel</a>`);
    const px = j.proxy && j.proxy.status;
    if (px === 'ready') a.push(`${j.proxy.before ? '<button class="btn" data-act="compare">Compare before / after</button>' : ''}<button class="btn" data-act="play">Play</button>`);
    else if (px === 'making') a.push('<button class="btn" disabled><span class="spinner"></span>Preparing player…</button>');
    else a.push(`<button class="btn" data-act="proxy" title="Makes a light H.264 copy that plays in any browser">${px === 'failed' ? 'Retry browser player' : 'Prepare browser player'}</button>`);
  }
  if (!['done', 'cancelled'].includes(j.status)) a.push('<button class="btn ghost danger" data-act="cancel">Cancel</button>');
  if (['done', 'cancelled', 'error', 'paused'].includes(j.status)) a.push('<button class="btn ghost" data-act="delete">Delete</button>');
  return `
    <div class="job-top">
      <div>
        <h3>${esc(j.name)}${j.ownerName && j.owner !== S.user.id ? `<span class="owner">${esc(j.ownerName)}</span>` : ""}</h3>
        <div class="meta">${kind} · ${j.info.width}×${j.info.height} → <b>${j.plan.W}×${j.plan.H}</b> · ${esc(prof || '')} · ${s.engine === 'remote' ? 'GPU worker · ' + esc(s.remoteModel) : s.engine === 'ai' ? 'AI ' + esc(P.aiModels[s.aiModel].label) : 'Classic'} · ${esc(P.codecs[s.codec].label)} ${s.container.toUpperCase()}</div>
      </div>
      <span class="status ${j.status}">${j.status === 'processing' ? '<span class="spinner"></span>' : ''}${STATUS_LABEL[j.status]}</span>
    </div>
    <div class="bar"><i style="width:${j.status === 'done' ? 100 : pct}%"></i></div>
    ${stats}${map}
    ${j.error ? `<div class="err">${esc(j.error)}</div>` : ''}
    <div class="actions">${a.join('')}</div>`;
}

// ---------- in-browser player + before/after video compare ----------
function closePlayer(el) {
  const old = el.querySelector('.player');
  if (old) cancelAnimationFrame(old._raf);
  if (old) { $$('video', old).forEach((v) => { v.pause(); v.removeAttribute('src'); v.load(); }); old.remove(); }
}

/**
 * Start a video. Browsers may refuse playback with sound unless it follows a real click (autoplay rules,
 * strict on Safari): then play muted and offer an unmute button. Resolves true when it is playing.
 */
async function playSafely(v) {
  try {
    await v.play();
    return true;
  } catch {
    v.muted = true;
    try { await v.play(); } catch { return false; }
    if (!v.parentNode.querySelector('.unmute')) {
      const b = document.createElement('button');
      b.className = 'btn unmute';
      b.textContent = '🔇 Tap to unmute';
      b.onpointerdown = (e) => e.stopPropagation(); // not a divider drag
      b.onclick = () => { v.muted = false; b.remove(); };
      v.parentNode.appendChild(b);
    }
    return true;
  }
}

function openPlayer(el, j, compare) {
  closePlayer(el);
  const box = document.createElement('div');
  box.className = 'player';
  const after = `/api/jobs/${j.id}/media/after.mp4`;
  const ratio = `${j.proxy.W} / ${j.proxy.H}`;
  box.innerHTML = compare ? `
    <div class="vcompare" role="slider" tabindex="0" aria-label="Before and after comparison divider" aria-valuemin="0" aria-valuemax="100" aria-valuenow="50" style="--pos:50%; --ar:${j.proxy.W / j.proxy.H}; aspect-ratio:${ratio}">
      <video class="vb" src="/api/jobs/${j.id}/media/before.mp4" muted playsinline preload="auto"></video>
      <video class="va" src="${after}" playsinline preload="auto"></video>
      <div class="divider"><span>⟷</span></div>
      <div class="tag l">Original</div><div class="tag r">Revive</div>
    </div>
    <div class="vcontrols">
      <button class="btn" data-p="play">▶ Play</button>
      <input type="range" data-p="seek" aria-label="Position in the video" min="0" max="1000" value="0">
      <span class="muted small" data-p="time">0:00</span>
      <button class="btn ghost" data-p="close">Close</button>
    </div>
    <p class="muted small">Drag the divider to compare. Both sides play in sync; sound comes from the restored side.</p>`
    : `<video class="solo" src="${after}" controls playsinline preload="auto" style="aspect-ratio:${ratio}"></video>
    <div class="row between small muted"><span>Browser copy (H.264, ${j.proxy.W}×${j.proxy.H}). Download for the full-quality master.</span><button class="link" data-p="close">Close player</button></div>`;
  el.appendChild(box);
  $$('[data-p=close]', box).forEach((b) => (b.onclick = () => closePlayer(el)));
  if (!compare) {
    const v = $('video', box);
    v.onerror = () => toast('This browser could not play the copy. Download the file instead.', true);
    playSafely(v);
    return;
  }
  const a = $('.va', box), b = $('.vb', box), stage = $('.vcompare', box);
  const play = $('[data-p=play]', box), seek = $('[data-p=seek]', box), time = $('[data-p=time]', box);
  const sync = () => { if (Math.abs(b.currentTime - a.currentTime) > 0.06) b.currentTime = a.currentTime; };
  play.onclick = async () => {
    if (!a.paused) { a.pause(); b.pause(); sync(); return; }
    sync();
    // The restored side (with sound) leads. The muted original follows its real state (below), so the
    // two never drift apart, even if playback is blocked or the restored side stops to buffer.
    await playSafely(a);
  };
  a.onplaying = () => { sync(); if (b.paused) b.play().catch(() => {}); };
  a.onwaiting = () => b.pause();
  a.onpause = () => { b.pause(); play.textContent = '▶ Play'; };
  a.onseeked = () => sync();
  a.onplay = () => (play.textContent = '❚❚ Pause');
  a.onended = () => { b.pause(); play.textContent = '↺ Replay'; };
  // Smooth sync every frame: small drift is corrected by nudging the original's speed (invisible),
  // only a big jump (seek, stall) re-seeks it.
  const follow = () => {
    if (!a.paused && !b.paused) {
      const d = a.currentTime - b.currentTime;
      if (Math.abs(d) > 0.25) { b.currentTime = a.currentTime; b.playbackRate = 1; } else b.playbackRate = 1 + Math.max(-0.1, Math.min(0.1, d * 3));
    }
    box._raf = requestAnimationFrame(follow);
  };
  box._raf = requestAnimationFrame(follow);
  a.ontimeupdate = () => {
    if (a.duration) seek.value = Math.round((a.currentTime / a.duration) * 1000);
    time.textContent = `${fmtClock(a.currentTime)} / ${fmtClock(a.duration || 0)}`;
  };
  seek.oninput = () => { if (a.duration) { a.currentTime = (seek.value / 1000) * a.duration; b.currentTime = a.currentTime; } };
  let drag = false;
  const setPos = (pct) => {
    const k = Math.min(100, Math.max(0, pct));
    stage.style.setProperty('--pos', k + '%');
    stage.setAttribute('aria-valuenow', String(Math.round(k)));
  };
  const move = (e) => {
    const r = stage.getBoundingClientRect();
    setPos(((e.clientX - r.left) / r.width) * 100);
  };
  stage.addEventListener('keydown', (e) => {
    const d = { ArrowLeft: -5, ArrowRight: 5 }[e.key];
    if (d) { e.preventDefault(); setPos(Number(stage.getAttribute('aria-valuenow')) + d); }
  });
  stage.addEventListener('pointerdown', (e) => { drag = true; stage.setPointerCapture(e.pointerId); move(e); });
  stage.addEventListener('pointermove', (e) => drag && move(e));
  stage.addEventListener('pointerup', () => (drag = false));
  stage.addEventListener('pointercancel', () => (drag = false));
}

function bindJob(el, j) {
  $$('[data-act]', el).forEach((b) => (b.onclick = async () => {
    const act = b.dataset.act;
    try {
      if (act === 'play' || act === 'compare') return openPlayer(el, j, act === 'compare');
      if (act === 'cancel' && !(await ReviveUI.confirm('Cancel this job? Rendered segments will be discarded.', { title: 'Cancel job', okText: 'Cancel job', danger: true }))) return;
      if (act === 'delete' && !(await ReviveUI.confirm('Delete this job and its output file?', { title: 'Delete job', okText: 'Delete', danger: true }))) return;
      if (act === 'delete') await api(`/api/jobs/${j.id}`, { method: 'DELETE' });
      else await api(`/api/jobs/${j.id}/${act}`, { method: 'POST' });
      await loadJobs();
      renderJobs(true);
    } catch (e) {
      toast(e.message, true);
    }
  }));
}

boot().catch((e) => toast('Could not reach the Revive server: ' + e.message, true));
