'use strict';
// Revive Images: upload pictures, choose what kind they are and the size, render on the GPU worker / this
// computer / Classic, compare before and after, download (one by one or as a ZIP).
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const round2 = (x) => Math.max(2, Math.round(x / 2) * 2);

const S = { user: null, sys: null, pre: null, vp: null, list: [], cur: null, s: null, sel: new Set(), view: 'compare', pinMode: false, pinDraft: null, uploads: [] };
const NUM_SEGS = ['faceRestore', 'deblock', 'denoise', 'colorFix', 'grain'];

// ---------- helpers ----------
async function api(path, opts = {}) {
  const init = { method: opts.method || 'GET', headers: {} };
  if (opts.body !== undefined) { init.body = JSON.stringify(opts.body); init.headers['Content-Type'] = 'application/json'; }
  const r = await fetch(path, init);
  const data = await r.json().catch(() => ({}));
  if (r.status === 401) { location.href = '/'; throw new Error('Please sign in.'); }
  if (!r.ok) throw new Error(data.error || `Request failed (${r.status})`);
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
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b.toFixed(b >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
}
const fmtSecs = (ms) => (ms < 60000 ? `${Math.round(ms / 1000)} s` : `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`);
const cur = () => S.list.find((x) => x.id === S.cur) || null;
const busy = (r) => r && (r.status === 'queued' || r.status === 'running');
const file = (r, kind, v) => `/api/images/${r.id}/${kind}?v=${v}`;

/** Same size rule as the server (lib/images.js outSize). */
function outSize(w, h, s) {
  const long = Math.max(w, h);
  const sz = S.pre.sizes[s.size] || S.pre.sizes['4k'];
  let f = sz.factor || (sz.long || s.customLong || 3840) / long;
  let capped = false;
  const max = S.pre.limits.outMax;
  if (long * f > max) { f = max / long; capped = true; }
  return { W: Math.min(max, Math.max(16, round2(w * f))), H: Math.min(max, Math.max(16, round2(h * f))), factor: f, capped };
}

// ---------- boot ----------
async function boot() {
  const st = await api('/api/auth/state');
  if (!st.user) { location.href = '/'; return; }
  S.user = st.user;
  $('#userName').textContent = st.user.username;
  $('#userAvatar').textContent = st.user.username[0];
  $('#workersTab').hidden = st.user.role !== 'admin'; // same menu as the video studio
  [S.pre, S.vp] = await Promise.all([api('/api/images/presets'), api('/api/presets')]);
  await refreshSys();
  $('#maxMB').textContent = S.pre.limits.maxMB;
  $('#app').hidden = false;
  S.s = { ...S.pre.defaults, engine: defaultEngine() };
  applyGenre(S.s.genre, true);
  buildStatic();
  bindAll();
  await refreshList();
  const m = /^#i=([a-f0-9]{16})$/.exec(location.hash);
  if (m && S.list.some((x) => x.id === m[1])) openImage(m[1]);
  else if (S.list.length) openImage(S.list[0].id);
  showWorkspace();
  poll();
  setInterval(() => refreshSys().then(syncControls).catch(() => {}), 30000);
}

async function refreshSys() {
  S.sys = await api('/api/system');
  const r = S.sys.remote;
  const pill = $('#enginePill');
  if (r.workers) { pill.textContent = `GPU workers: ${r.workers} online`; pill.className = 'pill ok'; }
  else if (S.sys.ai.available) { pill.textContent = 'AI on this computer (no GPU worker online)'; pill.className = 'pill warn'; }
  else { pill.textContent = 'Classic only (no AI engine)'; pill.className = 'pill warn'; }
}

const engineOk = (e) => (e === 'remote' ? S.sys.remote.workers > 0 : e === 'ai' ? S.sys.ai.available : true);
const defaultEngine = () => (engineOk('remote') ? 'remote' : engineOk('ai') ? 'ai' : 'classic');

function modelOptions(engine) {
  if (engine === 'remote') return S.sys.remote.models.filter((m) => m.engine === 'spandrel').map((m) => ({ id: m.id, label: m.label }));
  if (engine === 'ai') return S.sys.ai.models.map((id) => ({ id, label: `${S.vp.aiModels[id].label}: ${S.vp.aiModels[id].desc}` }));
  return [];
}

function applyGenre(name, quiet) {
  const g = S.pre.genres[name];
  if (!g) return;
  const prev = S.pre.genres[S.s.genre];
  Object.assign(S.s, g.settings, { genre: name });
  const fam = S.pre.modelsFor[g.kind];
  S.s.remoteModel = fam.remote;
  S.s.aiModel = S.sys.ai.models.includes(fam.ai) ? fam.ai : S.sys.ai.models[0] || fam.ai;
  // Documents use Classic (AI can change letters); leaving that genre goes back to the best engine available.
  if (g.engine) S.s.engine = g.engine;
  else if (prev && prev.engine && S.s.engine === prev.engine) S.s.engine = defaultEngine();
  if (!quiet) syncControls();
}

// ---------- static UI ----------
function buildStatic() {
  const rec = cur()?.recommended;
  $('#genres').innerHTML = Object.entries(S.pre.genres).map(([k, g]) => `
    <button class="profile" data-genre="${k}"><span class="ico">${g.icon}</span><b>${esc(g.label)}</b><span>${esc(g.desc)}</span>${k === rec ? '<em class="badge rec">Suggested</em>' : ''}</button>`).join('');
  $('#sizes').innerHTML = Object.entries(S.pre.sizes).map(([k, z]) => `<button class="target" data-size="${k}" title="${esc(z.desc)}"><b>${esc(z.label)}</b><span></span></button>`).join('');
  $('#formats').innerHTML = Object.entries(S.pre.formats).map(([k, f]) => `<button data-v="${k}">${esc(f.label)}</button>`).join('');
  $$('#genres [data-genre]').forEach((b) => (b.onclick = () => applyGenre(b.dataset.genre)));
  $$('#sizes [data-size]').forEach((b) => (b.onclick = () => { S.s.size = b.dataset.size; syncControls(); }));
}

function syncControls() {
  const s = S.s;
  const r = cur();
  const caps = S.sys.remote;
  if (!engineOk(s.engine)) s.engine = defaultEngine();
  const remoteOn = s.engine === 'remote';
  const rec = r?.recommended;
  $$('#genres [data-genre]').forEach((b) => {
    b.classList.toggle('active', b.dataset.genre === s.genre);
    const badge = $('.rec', b);
    if (b.dataset.genre === rec && !badge) b.insertAdjacentHTML('beforeend', '<em class="badge rec">Suggested</em>');
    if (b.dataset.genre !== rec && badge) badge.remove();
  });
  // sizes, with the pixel size each gives for this picture
  $$('#sizes [data-size]').forEach((b) => {
    b.classList.toggle('active', b.dataset.size === s.size);
    if (r && b.dataset.size !== 'custom') { const o = outSize(r.info.width, r.info.height, { ...s, size: b.dataset.size }); $('span', b).textContent = `${o.W} × ${o.H}`; }
    else $('span', b).textContent = b.dataset.size === 'custom' ? 'your size' : '';
  });
  $('#customRow').hidden = s.size !== 'custom';
  $('#customLong').value = s.customLong;
  if (r) {
    const o = outSize(r.info.width, r.info.height, s);
    const model = remoteOn ? 4 : s.engine === 'ai' ? Math.max(...(S.vp.aiModels[s.aiModel]?.scales || [4])) : 0;
    const beyond = model && o.factor > model + 0.05 ? ` The AI rebuilds detail up to ${model}×; the rest is a smooth enlargement.` : '';
    $('#geoLine').innerHTML = `<b>${r.info.width} × ${r.info.height}</b> → <b>${o.W} × ${o.H}</b> (×${o.factor.toFixed(o.factor < 10 ? 2 : 1)})${o.capped ? ` · limited to ${S.pre.limits.outMax} px.` : '.'}${beyond}${o.factor < 1 ? ' Smaller than the original: the picture is cleaned and then reduced.' : ''}`;
  }
  // engines
  $$('.engine').forEach((b) => {
    const e = b.dataset.engine;
    b.disabled = !engineOk(e);
    b.classList.toggle('active', e === s.engine);
    b.title = b.disabled ? (e === 'remote' ? 'No GPU worker is online' : 'The AI engine is not installed on this computer') : '';
  });
  const models = modelOptions(s.engine);
  $('#modelField').hidden = s.engine === 'classic' || !models.length;
  const key = remoteOn ? 'remoteModel' : 'aiModel';
  if (models.length && !models.some((m) => m.id === s[key])) s[key] = models[0].id;
  $('#modelSel').innerHTML = models.map((m) => `<option value="${esc(m.id)}"${m.id === s[key] ? ' selected' : ''}>${esc(m.label)}</option>`).join('');
  $('#strengthField').hidden = s.engine === 'classic';
  $('#faceField').hidden = !remoteOn || !caps.faces;
  // colour
  const colourOk = remoteOn && caps.colorize;
  $('#colourGroup').hidden = !colourOk;
  if (colourOk && r?.info.monochrome && s.colorize !== 'off') $('#colourGroup').open = true;
  $('#styleField').hidden = $('#amountField').hidden = s.colorize === 'off';
  $('#pinsField').hidden = s.colorize === 'off' || !caps.colorPins;
  // sliders, segments, outputs
  $$('input[type=range][data-k]').forEach((el) => { el.value = s[el.dataset.k]; });
  $('#strengthOut').textContent = Math.round(s.aiStrength * 100) + '%';
  $('#amountOut').textContent = Math.round(s.colorAmount * 100) + '%';
  $$('output[data-o]').forEach((o) => { const v = s[o.dataset.o]; o.textContent = o.dataset.o === 'sharpen' ? Math.round(v * 100) + '%' : Number(v).toFixed(2); });
  $$('.seg[data-k]').forEach((seg) => $$('button', seg).forEach((b) => b.classList.toggle('active', String(s[seg.dataset.k]) === b.dataset.v)));
  const f = S.pre.formats[s.format];
  $('#formatLine').textContent = f.desc + (r?.info.hasAlpha && s.format === 'jpg' ? ' This picture is transparent: JPEG puts it on white.' : '')
    + ' Saved in standard sRGB colour' + (s.format === 'webp' ? '' : ', 300 dpi') + '; location and camera details are left out for privacy.';
  renderPins();
  updateAction();
}

function updateAction() {
  const r = cur();
  const s = S.s;
  const btn = $('#renderBtn');
  if (!r) { btn.disabled = true; return; }
  const o = outSize(r.info.width, r.info.height, s);
  const engine = { remote: 'GPU worker', ai: 'this computer', classic: 'Classic' }[s.engine];
  $('#actionInfo').innerHTML = `<b>${o.W} × ${o.H}</b> · ${S.pre.formats[s.format].label} · ${engine}${s.engine !== 'classic' ? ` · ${esc(s.engine === 'remote' ? s.remoteModel : s.aiModel)}` : ''}`;
  btn.disabled = busy(r);
  btn.textContent = busy(r) ? (r.status === 'queued' ? 'Waiting…' : `Rendering… ${Math.round(r.progress * 100)}%`) : r.result ? 'Render again' : 'Render this picture';
  const n = S.sel.size;
  $('#renderSelBtn').disabled = !n;
  $('#renderSelBtn').textContent = n ? `Render ${n} selected` : 'Render selected';
  $('#batchAutoWrap').hidden = n <= 1;
}

// ---------- gallery ----------
async function refreshList() {
  const before = cur();
  S.list = await api('/api/images');
  for (const id of [...S.sel]) if (!S.list.some((x) => x.id === id)) S.sel.delete(id);
  renderGallery();
  const now = cur();
  if (S.cur && !now) { S.cur = null; if (S.list.length) openImage(S.list[0].id); else showWorkspace(); return; }
  if (now && before && (now.result?.v !== before.result?.v || now.v !== before.v)) {
    if (now.result && now.result.v !== before.result?.v) S.view = 'compare';
    renderViewer();
  }
  if (now) { renderMeta(); updateAction(); }
}

function statusText(r) {
  if (r.status === 'queued') return 'Waiting…';
  if (r.status === 'running') return `${esc(r.stage || 'Rendering')} · ${Math.round(r.progress * 100)}%`;
  if (r.status === 'error') return '<span class="bad">Failed</span>';
  if (r.status === 'cancelled') return r.result ? 'Stopped · earlier result kept' : 'Stopped';
  if (r.result) return `<span class="good">Done</span> · ${r.result.W} × ${r.result.H} · ${fmtBytes(r.result.bytes)}`;
  return 'Not rendered yet';
}

function renderGallery() {
  const f = document.activeElement?.closest?.('#imgList .imgitem'); // the list is redrawn while rendering: keep the focus
  const focused = f && [f.dataset.id, document.activeElement.className];
  $('#imgList').innerHTML = S.list.map((r) => `
    <div class="imgitem${r.id === S.cur ? ' active' : ''}" data-id="${r.id}">
      <input type="checkbox" class="sel" ${S.sel.has(r.id) ? 'checked' : ''} title="Select for batch render / ZIP" aria-label="Select ${esc(r.name)}">
      <img class="th${r.info.hasAlpha ? ' checker' : ''}" src="${file(r, 'thumb', r.v)}" alt="" loading="lazy">
      <button class="t" type="button"><b title="${esc(r.name)}">${esc(r.name)}</b><span>${r.info.width} × ${r.info.height} · ${statusText(r)}</span>
        ${busy(r) ? `<span class="bar mini"><i style="width:${Math.round(r.progress * 100)}%"></i></span>` : ''}</button>
      ${busy(r) ? `<button class="x" data-stop title="Stop" aria-label="Stop ${esc(r.name)}">■</button>` : `<button class="x" data-del title="Delete" aria-label="Delete ${esc(r.name)}">✕</button>`}
    </div>`).join('');
  $$('#imgList .imgitem').forEach((el) => {
    const id = el.dataset.id;
    el.onclick = (e) => { if (!e.target.closest('input,.x')) openImage(id); };
    $('.sel', el).onchange = (e) => { if (e.target.checked) S.sel.add(id); else S.sel.delete(id); updateSel(); };
    const del = $('[data-del]', el);
    if (del) del.onclick = () => removeImages([id]);
    const stop = $('[data-stop]', el);
    if (stop) stop.onclick = () => api(`/api/images/${id}/cancel`, { method: 'POST' }).then(refreshList).catch((x) => toast(x.message, true));
  });
  if (focused) $$('#imgList .imgitem').find((el) => el.dataset.id === focused[0])?.querySelector('.' + focused[1])?.focus({ preventScroll: true });
  updateSel();
}

function updateSel() {
  const n = S.sel.size;
  $('#selCount').textContent = n ? `${n} selected` : '';
  $('#selAll').checked = n > 0 && n === S.list.length;
  $('#zipBtn').disabled = !S.list.some((r) => S.sel.has(r.id) && r.result);
  $('#delSel').disabled = !n;
  updateAction();
}

async function removeImages(ids) {
  if (!(await ReviveUI.confirm(ids.length === 1 ? 'Delete this picture and its result?' : `Delete ${ids.length} pictures and their results?`, { title: 'Delete picture', okText: 'Delete', danger: true }))) return;
  for (const id of ids) await api(`/api/images/${id}`, { method: 'DELETE' }).catch((e) => toast(e.message, true));
  ids.forEach((id) => S.sel.delete(id));
  await refreshList();
}

function showWorkspace() {
  const has = S.list.length > 0 || S.uploads.length > 0;
  $('#intro').hidden = has;
  $('#workspace').hidden = !has;
}

// ---------- current picture ----------
function openImage(id) {
  const r = S.list.find((x) => x.id === id);
  if (!r) return;
  S.cur = id;
  S.pinMode = false;
  history.replaceState(null, '', `#i=${id}`);
  if (r.settings) {
    S.s = { ...S.pre.defaults, ...r.settings, colorPins: (r.settings.colorPins || []).map((p) => ({ ...p })) };
  } else {
    // A new picture: keep size, format and engine from the panel, take the suggested kind of picture.
    const keep = { size: S.s.size, customLong: S.s.customLong, format: S.s.format, engine: S.s.engine };
    S.s = { ...S.pre.defaults, ...keep, colorPins: [] };
    applyGenre(r.recommended, true);
  }
  S.view = r.result ? 'compare' : 'source';
  renderGallery();
  renderMeta();
  renderViewer();
  syncControls();
}

function renderMeta() {
  const r = cur();
  if (!r) return;
  $('#curName').textContent = r.name;
  const facts = [`${r.info.width} × ${r.info.height}`, fmtBytes(r.bytes), String(r.info.codec || '').toUpperCase()];
  if (r.info.monochrome) facts.push('black and white');
  if (r.info.hasAlpha) facts.push('transparent');
  if (r.info.animated) facts.push('animated: first frame used');
  if (r.info.profile) facts.push(r.info.profile.converted ? `${r.info.profile.name} colours → sRGB` : `colour profile "${r.info.profile.name}" not applied`);
  if (r.info.damaged) facts.push('⚠ file looks damaged or cut off');
  $('#curMeta').textContent = facts.filter(Boolean).join(' · ');
  const res = r.result;
  const engine = res ? { remote: 'GPU worker', ai: 'this computer', classic: 'Classic' }[res.engine] : '';
  // Print size at photo quality (300 dpi): what people actually want to know about a "4K" or "8K" file.
  const print = res ? ` · prints ${Math.round(res.W / 300 * 2.54)} × ${Math.round(res.H / 300 * 2.54)} cm at 300 dpi` : '';
  $('#resultInfo').textContent = r.status === 'error' ? '' : res ? `Result: ${res.W} × ${res.H} ${res.format.toUpperCase()} · ${fmtBytes(res.bytes)} · ${engine}${res.model && res.engine !== 'classic' ? ` · ${res.model}` : ''} · ${fmtSecs(res.ms)}${print}` : '';
  const notes = [...(r.status === 'error' ? [`Failed: ${r.error}`] : []), ...(res?.notes || [])];
  $('#notes').innerHTML = notes.map((n) => `<p class="${n.startsWith('Failed') ? 'bad' : ''}">${esc(n)}</p>`).join('');
  $('#dlBtn').hidden = $('#openFull').hidden = $('#wipeBtn').hidden = !res;
  if (res) {
    $('#dlBtn').href = `/api/images/${r.id}/download`;
    $('#openFull').href = file(r, 'result', res.v);
    $('#wipeBtn').href = `/api/images/${r.id}/wipe`;
  }
  $$('#viewMode button').forEach((b) => { b.disabled = b.dataset.v === 'compare' && !res; b.classList.toggle('active', b.dataset.v === S.view); });
}

function renderViewer() {
  const r = cur();
  if (!r) return;
  const compare = S.view === 'compare' && r.result;
  const c = $('#compare');
  c.classList.toggle('single', !compare);
  c.classList.toggle('checker', !!r.info.hasAlpha);
  $('#imgAfter').hidden = $('#divider').hidden = $('#tagAfter').hidden = !compare;
  $('#tagBefore').textContent = compare ? 'Original (plain enlargement)' : 'Original';
  $('#imgBefore').src = compare ? file(r, 'before', r.result.v) : file(r, 'src', r.v);
  if (compare) $('#imgAfter').src = file(r, 'view', r.result.v);
  $$('#viewMode button').forEach((b) => b.classList.toggle('active', b.dataset.v === (compare ? 'compare' : 'source')));
  renderPins();
}

// ---------- colour pins ----------
function pinNames() {
  const m = new Map();
  for (const r of S.list) for (const p of r.settings?.colorPins || []) if (p.name) m.set(p.name, p.color);
  for (const p of S.s.colorPins || []) if (p.name) m.set(p.name, p.color);
  return m;
}

function renderPins() {
  const pins = S.s.colorPins || [];
  const btn = $('#pinBtn');
  btn.textContent = S.pinMode ? 'Cancel' : '📍 Pin a colour';
  $('#compare').classList.toggle('pinning', S.pinMode);
  $('#pinBar').hidden = !S.pinMode;
  $('#pinPickBtn').hidden = !S.pinDraft;
  const touch = matchMedia('(hover: none)').matches;
  const hint = S.pinDraft ? `Not the right place? ${touch ? 'Tap' : 'Click'} again. Then choose the colour.`
    : touch ? 'Tap the object, or drag a box around it (best for clothes).'
      : 'Click the object, or drag a box around it (best for clothes). By keyboard: arrows move the cross, Enter pins, B starts a box.';
  if ($('#pinHint').textContent !== hint) $('#pinHint').textContent = hint;
  $('#pinNote').textContent = pins.length ? `· ${pins.length} pinned` : '';
  $('#pinList').innerHTML = pins.map((p, i) => `
    <div class="pinrow">
      <input type="color" value="${esc(p.color)}" data-pin="${i}" title="Change this colour">
      <span>${p.name ? `<b>${esc(p.name)}</b> · ` : ''}${p.x2 != null ? 'box' : 'point'}</span>
      <button class="link" data-del="${i}" title="Remove">✕</button>
    </div>`).join('');
  $$('#pinList input[data-pin]').forEach((el) => (el.onchange = () => {
    const p = pins[Number(el.dataset.pin)];
    // Sync named colour across the current picture AND all other loaded pictures in the gallery.
    for (const q of pins) if (q === p || (p.name && q.name === p.name)) q.color = el.value;
    if (p.name) {
      for (const rec of S.list) {
        for (const q of (rec.settings?.colorPins || [])) if (q.name === p.name) q.color = el.value;
      }
    }
    renderPins();
  }));
  $$('#pinList [data-del]').forEach((el) => (el.onclick = () => { S.s.colorPins = pins.filter((_, k) => k !== Number(el.dataset.del)); renderPins(); }));
  $('#pinLayer').innerHTML = pins.map((p) => (p.x2 != null
    ? `<div class="pinbox" style="left:${p.x * 100}%;top:${p.y * 100}%;width:${(p.x2 - p.x) * 100}%;height:${(p.y2 - p.y) * 100}%;border-color:${esc(p.color)}"></div>`
    : `<div class="pindot" style="left:${p.x * 100}%;top:${p.y * 100}%;background:${esc(p.color)}"></div>`)).join('');
  const d = S.pinDraft;
  if (d) drawPinDraft(d, d.x2 != null ? { x: d.x2, y: d.y2 } : d);
}

function drawPinDraft(a, b) {
  const d = $('#pinLayer .draft') || $('#pinLayer').appendChild(Object.assign(document.createElement('div'), { className: 'pinbox draft' }));
  Object.assign(d.style, { left: Math.min(a.x, b.x) * 100 + '%', top: Math.min(a.y, b.y) * 100 + '%', width: Math.abs(b.x - a.x) * 100 + '%', height: Math.abs(b.y - a.y) * 100 + '%' });
}

async function promptNewPin() {
  const picked = await ReviveUI.promptColor('Pick true colour', { initial: $('#pinColor').value || '#b02a37', allowName: true });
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

function addPin(color, name = '') {
  const draft = S.pinDraft;
  S.pinDraft = null;
  if (!draft) return;
  const named = name && pinNames().get(name);
  S.s.colorPins = [...(S.s.colorPins || []), { ...draft, color: named || color, ...(name ? { name } : {}) }];
  S.pinMode = false;
  renderPins();
  toast('Pinned. Click Render to see it in colour.');
}

// ---------- uploads ----------
function uploadFiles(files) {
  const list = [...files].filter((f) => f.size > 0);
  if (!list.length) return;
  for (const f of list) S.uploads.push({ f, pct: 0, error: null });
  showWorkspace();
  renderUploads();
  if (!S.uploading) runUploads();
}

async function runUploads() {
  S.uploading = true;
  let first = null;
  while (S.uploads.some((u) => !u.done && !u.error)) {
    const u = S.uploads.find((x) => !x.done && !x.error);
    try {
      const rec = await new Promise((resolve, reject) => {
        const x = new XMLHttpRequest();
        x.open('POST', `/api/images?name=${encodeURIComponent(u.f.name)}`);
        x.setRequestHeader('Content-Type', 'application/octet-stream');
        x.upload.onprogress = (e) => { if (e.lengthComputable) { u.pct = e.loaded / e.total; renderUploads(); } };
        x.onload = () => {
          let d = {};
          try { d = JSON.parse(x.responseText); } catch { /* not json */ }
          if (x.status === 401) { location.href = '/'; return; }
          x.status >= 200 && x.status < 300 ? resolve(d) : reject(new Error(d.error || `Upload failed (${x.status})`));
        };
        x.onerror = () => reject(new Error('Network error'));
        x.send(u.f);
      });
      u.done = true;
      if (!first) first = rec.id;
    } catch (e) {
      u.error = e.message;
      toast(`${u.f.name}: ${e.message}`, true);
    }
    renderUploads();
  }
  S.uploading = false;
  S.uploads = S.uploads.filter((u) => u.error); // finished ones are in the gallery now
  renderUploads();
  await refreshList();
  if (first) openImage(first);
  showWorkspace();
}

function renderUploads() {
  $('#uploads').innerHTML = S.uploads.map((u, i) => `
    <div class="upitem${u.error ? ' bad' : ''}"><span>${esc(u.f.name)}</span>
      ${u.error ? `<span>${esc(u.error)}</span><button class="link" data-dismiss="${i}">✕</button>` : u.done ? '<span>✓</span>' : `<span>${u.pct >= 1 ? 'Checking…' : Math.round(u.pct * 100) + '%'}</span>`}</div>`).join('');
  $$('#uploads [data-dismiss]').forEach((b) => (b.onclick = () => { S.uploads.splice(Number(b.dataset.dismiss), 1); renderUploads(); showWorkspace(); }));
}

// ---------- render ----------
async function render(ids, { useRecommended = false } = {}) {
  try {
    const r = await api('/api/images/render', { method: 'POST', body: { ids, settings: S.s, useRecommended } });
    toast(r.queued ? `${r.queued} picture${r.queued > 1 ? 's' : ''} on the way.` : 'Already rendering.');
    await refreshList();
    poll(true);
  } catch (e) {
    toast(e.message, true);
  }
}

let pollTimer;
function poll(now) {
  clearTimeout(pollTimer);
  const go = async () => {
    try { await refreshList(); } catch { /* next round */ }
    pollTimer = setTimeout(go, S.list.some(busy) ? 1500 : 10000);
  };
  if (now) go();
  else pollTimer = setTimeout(go, S.list.some(busy) ? 1500 : 10000);
}

// ---------- events ----------
function bindAll() {
  const drop = $('#drop');
  ['dragenter', 'dragover'].forEach((ev) => document.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => document.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  document.addEventListener('drop', (e) => uploadFiles(e.dataTransfer.files));
  $('#fileInput').onchange = (e) => { uploadFiles(e.target.files); e.target.value = ''; };
  $('#fileInput2').onchange = (e) => { uploadFiles(e.target.files); e.target.value = ''; };
  $('#userBtn').onclick = (e) => { e.stopPropagation(); $('#userDrop').hidden = !$('#userDrop').hidden; };
  document.addEventListener('click', () => ($('#userDrop').hidden = true));
  $$('#userDrop [data-menu]').forEach((b) => (b.onclick = async () => {
    $('#userDrop').hidden = true;
    if (b.dataset.menu === 'logout') { await api('/api/auth/logout', { method: 'POST' }).catch(() => {}); location.href = '/'; }
    if (b.dataset.menu === 'password') {
      const d = document.createElement('dialog');
      d.className = 'card dlg';
      d.innerHTML = `<form method="dialog" style="width:min(360px,80vw)"><h2 style="margin-top:0">Change password</h2>
        <label style="display:block;margin:10px 0"><span class="small muted">Current password</span><input name="current" type="password" required style="display:block;width:100%;margin-top:4px;padding:9px;border-radius:8px;border:1px solid var(--line);background:var(--bg2);color:var(--text)"></label>
        <label style="display:block;margin:10px 0"><span class="small muted">New password</span><input name="password" type="password" minlength="8" required style="display:block;width:100%;margin-top:4px;padding:9px;border-radius:8px;border:1px solid var(--line);background:var(--bg2);color:var(--text)"></label>
        <div class="row gap" style="margin-top:16px"><button class="btn ghost" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="ok">Save</button></div></form>`;
      document.body.appendChild(d);
      d.onclose = async () => {
        if (d.returnValue === 'ok') {
          const f = d.querySelector('form');
          try { await api('/api/auth/password', { method: 'POST', body: { current: f.current.value, password: f.password.value } }); toast('Password changed.'); } catch (ex) { toast(ex.message, true); }
        }
        d.remove();
      };
      d.showModal();
    }
  }));

  $('#selAll').onchange = (e) => { S.sel = new Set(e.target.checked ? S.list.map((r) => r.id) : []); renderGallery(); };
  $('#delSel').onclick = () => removeImages([...S.sel]);
  $('#zipBtn').onclick = () => {
    const ids = S.list.filter((r) => S.sel.has(r.id) && r.result).map((r) => r.id);
    if (ids.length) location.href = `/api/images/zip?ids=${ids.join(',')}`;
  };

  $$('.engine').forEach((b) => (b.onclick = () => { S.s.engine = b.dataset.engine; syncControls(); }));
  $('#modelSel').onchange = (e) => { S.s[S.s.engine === 'remote' ? 'remoteModel' : 'aiModel'] = e.target.value; updateAction(); };
  $('#customLong').onchange = (e) => { S.s.customLong = Math.min(S.pre.limits.outMax, Math.max(64, round2(Number(e.target.value) || 3840))); syncControls(); };
  $$('input[type=range][data-k]').forEach((el) => (el.oninput = () => { S.s[el.dataset.k] = Number(el.value); syncControls(); }));
  $$('.seg[data-k]').forEach((seg) => seg.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const k = seg.dataset.k;
    S.s[k] = NUM_SEGS.includes(k) ? Number(b.dataset.v) : b.dataset.v;
    syncControls();
  }));

  $('#renderBtn').onclick = () => cur() && render([S.cur]);
  $('#renderSelBtn').onclick = async () => {
    const ids = [...S.sel];
    const auto = $('#batchAuto').checked;
    const msg = auto
      ? `Render ${ids.length} pictures using each photo's recommended type (keeping the current size, engine & format)?`
      : `Render ${ids.length} pictures with the current settings? (Colour pins stay with the picture they were placed on.)`;
    if (ids.length > 1 && !(await ReviveUI.confirm(msg, { title: 'Batch render', okText: `Render ${ids.length}` }))) return;
    render(ids, { useRecommended: auto });
  };

  $('#rotL').onclick = () => rotate('ccw');
  $('#rotR').onclick = () => rotate('cw');
  $$('#viewMode button').forEach((b) => (b.onclick = () => { if (!b.disabled) { S.view = b.dataset.v; renderViewer(); } }));
  $('#zoomBtn').onclick = () => {
    const z = $('#viewer').classList.toggle('zoom');
    $('#zoomBtn').textContent = z ? 'Fit to window' : 'Zoom 100%';
  };
  bindCompare();
}

async function rotate(dir) {
  const r = cur();
  if (!r) return;
  try {
    await api(`/api/images/${r.id}/rotate`, { method: 'POST', body: { dir } });
    S.s.colorPins = [];
    S.view = 'source';
    await refreshList();
    renderViewer();
    syncControls();
  } catch (e) {
    toast(e.message, true);
  }
}

function bindCompare() {
  const c = $('#compare');
  let drag = false;
  let pinStart = null;
  const setPos = (pct) => {
    const k = Math.min(100, Math.max(0, pct));
    c.style.setProperty('--pos', k + '%');
    c.setAttribute('aria-valuenow', String(Math.round(k)));
  };
  const move = (e) => {
    const r = c.getBoundingClientRect();
    setPos(((e.clientX - r.left) / r.width) * 100);
  };
  const finishPin = (a, b, x, y) => {
    const box = Math.abs(b.x - a.x) > 0.01 && Math.abs(b.y - a.y) > 0.01;
    S.pinDraft = box ? { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), x2: Math.max(a.x, b.x), y2: Math.max(a.y, b.y) } : { x: b.x, y: b.y };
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
    const d = { ArrowLeft: -5, ArrowRight: 5 }[e.key];
    if (d && !c.classList.contains('single')) { e.preventDefault(); setPos(Number(c.getAttribute('aria-valuenow')) + d); }
  });
  const frac = (e) => {
    const r = c.getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) };
  };
  c.addEventListener('pointerdown', (e) => {
    c.setPointerCapture(e.pointerId);
    if (S.pinMode) { pinStart = frac(e); drawPinDraft(pinStart, pinStart); return; }
    if (c.classList.contains('single')) return;
    drag = true;
    move(e);
  });
  c.addEventListener('pointermove', (e) => {
    if (S.pinMode && pinStart) return drawPinDraft(pinStart, frac(e));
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
    S.pinDraft = null;
    if (on) { S.view = 'source'; renderViewer(); } else renderPins();
    if (on) keys.start(); else keys.stop(); // the picture is far above the button: bring it into view
  };
  $('#pinBtn').onclick = () => setPinMode(!S.pinMode);
  $('#pinCancelBtn').onclick = () => setPinMode(false);
  $('#pinPickBtn').onclick = (e) => { const r = e.target.getBoundingClientRect(); showPinMenu(r.left, r.bottom); };
}

boot().catch((e) => { document.body.insertAdjacentHTML('beforeend', `<p class="card" style="margin:40px">Could not start: ${esc(e.message)}</p>`); });
