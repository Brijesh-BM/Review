// Shared helper for every page: theme toggle (dark default for accurate colour grading), contact address, year.
(() => {
  const THEME_KEY = 'revive:theme';
  function applyTheme(t) {
    document.documentElement.dataset.theme = t;
    document.querySelectorAll('[data-theme-toggle]').forEach((b) => {
      b.setAttribute('aria-label', t === 'light' ? 'Switch to dark theme' : 'Switch to light theme');
      b.title = b.getAttribute('aria-label');
      b.textContent = t === 'light' ? '☾' : '☀';
    });
  }
  const saved = localStorage.getItem(THEME_KEY) || 'dark';
  applyTheme(saved);
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-theme-toggle]');
    if (!btn) return;
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    localStorage.setItem(THEME_KEY, next);
    if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) return applyTheme(next);
    // the new theme opens out from the button
    const b = btn.getBoundingClientRect();
    const x = b.left + b.width / 2;
    const y = b.top + b.height / 2;
    const root = document.documentElement;
    root.classList.add('theming');
    const vt = document.startViewTransition(() => applyTheme(next));
    vt.ready.then(() => root.animate(
      { clipPath: [`circle(0 at ${x}px ${y}px)`, `circle(${Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y))}px at ${x}px ${y}px)`] },
      { duration: 520, easing: 'cubic-bezier(.4,0,.2,1)', pseudoElement: '::view-transition-new(root)' },
    )).catch(() => {});
    vt.finished.finally(() => root.classList.remove('theming'));
  });

  // The highlighted choice of a switch or card is also announced to screen readers.
  const CHOICES = '.seg button, .profile, .target, .engine';
  const press = () => document.querySelectorAll(CHOICES).forEach((b) => {
    const on = String(b.classList.contains('active'));
    if (b.getAttribute('aria-pressed') !== on) b.setAttribute('aria-pressed', on);
  });
  let pressing = 0;
  new MutationObserver(() => { cancelAnimationFrame(pressing); pressing = requestAnimationFrame(press); })
    .observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
  press();
  // Sliders and switches take the name written next to them.
  document.querySelectorAll('.field').forEach((f) => {
    const input = f.querySelector('input[type=range], .switch input');
    if (input) input.setAttribute('aria-label', f.querySelector('label').firstChild.textContent.trim());
  });

  // Help icons: the browser shows their text on hover only, so open it on tap and keyboard focus too.
  const tipBox = Object.assign(document.createElement('div'), { className: 'tipbox', id: 'tipBox', hidden: true });
  tipBox.setAttribute('role', 'tooltip');
  let tipFor = null;
  const hideTip = () => { tipBox.hidden = true; tipFor = null; };
  const showTip = (t) => {
    tipFor = t;
    tipBox.textContent = t.title;
    tipBox.hidden = false;
    const r = t.getBoundingClientRect();
    const b = tipBox.getBoundingClientRect();
    tipBox.style.left = Math.max(8, Math.min(r.left - 20, innerWidth - b.width - 8)) + 'px';
    tipBox.style.top = (r.bottom + b.height + 16 < innerHeight ? r.bottom + 8 : Math.max(8, r.top - b.height - 8)) + 'px';
  };
  document.body.appendChild(tipBox);
  document.querySelectorAll('.tip').forEach((t) => {
    t.tabIndex = 0;
    t.setAttribute('role', 'button');
    t.setAttribute('aria-label', 'Help');
    t.setAttribute('aria-describedby', 'tipBox');
    t.addEventListener('focus', () => { if (t.matches(':focus-visible')) showTip(t); });
    t.addEventListener('blur', hideTip);
    t.addEventListener('click', (e) => { e.preventDefault(); if (tipFor === t) hideTip(); else showTip(t); });
    t.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); t.click(); } });
  });
  document.addEventListener('pointerdown', (e) => { if (tipFor && !e.target.closest('.tip, .tipbox')) hideTip(); });
  addEventListener('scroll', () => { if (tipFor) hideTip(); }, { passive: true });

  // The account menu: Escape closes it, and its button says whether it is open.
  const menuBtn = document.querySelector('#userBtn');
  const menu = document.querySelector('#userDrop');
  if (menuBtn && menu) {
    const told = () => menuBtn.setAttribute('aria-expanded', String(!menu.hidden));
    new MutationObserver(told).observe(menu, { attributes: true, attributeFilter: ['hidden'] });
    told();
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (tipFor) hideTip();
      if (menu && !menu.hidden) { menu.hidden = true; menuBtn.focus(); }
    }
    // In a dialog, Enter in a text box would press the first button, which is Cancel. Press the main one instead
    // (except for permanent deletion, which needs a real click).
    if (e.key === 'Enter' && !e.isComposing && e.target.matches?.('dialog form[method=dialog] input')) {
      const ok = e.target.form.querySelector('button[value=ok]');
      if (!ok) return;
      e.preventDefault();
      if (!ok.classList.contains('danger')) ok.click();
    }
  });

  // Shared dialog helper (replaces native browser prompt/confirm with accessible modals).
  window.ReviveUI = {
    confirm(message, { title = 'Confirm', okText = 'Confirm', danger = false } = {}) {
      return new Promise((resolve) => {
        const d = document.createElement('dialog');
        d.className = 'card dlg';
        d.innerHTML = `<form method="dialog" style="width:min(400px,84vw)">
          <h2 style="margin-top:0">${String(title).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))}</h2>
          <p class="muted small" style="white-space:pre-line;margin:10px 0 18px">${String(message).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))}</p>
          <div class="row gap"><button class="btn ghost" value="cancel">Cancel</button><button class="btn ${danger ? 'danger' : 'primary'}" value="ok">${String(okText).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))}</button></div>
        </form>`;
        document.body.appendChild(d);
        d.onclose = () => { resolve(d.returnValue === 'ok'); d.remove(); };
        d.showModal();
      });
    },
    promptColor(title = 'Pick a colour', { initial = '#2a4d9b', allowName = true, defaultName = '' } = {}) {
      return new Promise((resolve) => {
        const d = document.createElement('dialog');
        d.className = 'card dlg';
        const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
        d.innerHTML = `<form method="dialog" style="width:min(380px,84vw)">
          <h2 style="margin-top:0">${escHtml(title)}</h2>
          <div class="row gap" style="margin:14px 0">
            <input name="color" type="color" value="${escHtml(initial)}" style="width:56px;height:40px;padding:2px;border-radius:8px;border:1px solid var(--line);background:var(--bg2)">
            <input name="hex" type="text" value="${escHtml(initial)}" pattern="^#[0-9a-fA-F]{6}$" style="flex:1;padding:9px 12px;border-radius:8px;border:1px solid var(--line);background:var(--bg2);color:var(--text)">
          </div>
          ${allowName ? `<label class="small muted" style="display:block;margin-bottom:14px">Name (reuse across shots/photos)
            <input name="name" maxlength="40" placeholder="e.g. Hero's shirt or Grandma's saree" value="${escHtml(defaultName)}" style="display:block;width:100%;margin-top:5px;padding:9px 12px;border-radius:8px;border:1px solid var(--line);background:var(--bg2);color:var(--text)"></label>` : ''}
          <div class="row gap"><button class="btn ghost" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="ok">Apply</button></div>
        </form>`;
        document.body.appendChild(d);
        const f = d.querySelector('form');
        f.color.oninput = () => (f.hex.value = f.color.value);
        f.hex.oninput = () => { if (/^#[0-9a-fA-F]{6}$/.test(f.hex.value)) f.color.value = f.hex.value; };
        d.onclose = () => {
          resolve(d.returnValue === 'ok' ? { color: f.color.value.toLowerCase(), name: allowName ? f.name.value.trim() : '' } : null);
          d.remove();
        };
        d.showModal();
      });
    },
    /**
     * Placing colour pins from the keyboard: arrows move a cross over the picture (Shift = small steps), Enter pins
     * there, B starts a box that Enter closes, Escape leaves. on: { active(), draw(a, b), done(a, b), cancel() }.
     */
    pinKeys(c, on) {
      const cross = Object.assign(document.createElement('div'), { className: 'pincross', hidden: true });
      c.appendChild(cross);
      let at = { x: 0.5, y: 0.5 };
      let from = null;
      const show = () => {
        cross.hidden = !(on.active() && c.matches(':focus-visible'));
        cross.style.left = at.x * 100 + '%';
        cross.style.top = at.y * 100 + '%';
      };
      const DIR = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
      c.addEventListener('keydown', (e) => {
        if (!on.active() || e.ctrlKey || e.metaKey || e.altKey) return;
        const dir = DIR[e.key];
        if (dir) {
          const step = e.shiftKey ? 0.005 : 0.025;
          at = { x: Math.min(1, Math.max(0, at.x + dir[0] * step)), y: Math.min(1, Math.max(0, at.y + dir[1] * step)) };
          if (from) on.draw(from, at);
        } else if (e.key === 'Enter' || e.key === ' ') {
          const a = from || at;
          from = null;
          on.done(a, at);
        } else if (e.key.toLowerCase() === 'b') {
          from = at;
        } else if (e.key === 'Escape') {
          from = null;
          on.cancel();
        } else return;
        e.preventDefault();
        e.stopImmediatePropagation(); // the arrows do not also move the divider
        show();
      });
      c.addEventListener('focus', show);
      c.addEventListener('blur', show);
      return {
        start() { at = { x: 0.5, y: 0.5 }; from = null; c.scrollIntoView({ block: 'center' }); c.focus({ preventScroll: true }); show(); },
        stop() { from = null; show(); },
        /** Where the cross is on screen, to open a menu there. */
        screen(p) { const r = c.getBoundingClientRect(); return [r.left + p.x * r.width, r.top + p.y * r.height]; },
      };
    },
    site: {}, // what /api/site says about this server
  };

  document.querySelectorAll('[data-year]').forEach((el) => (el.textContent = new Date().getFullYear()));
  fetch('/api/site').then((r) => (r.ok ? r.json() : {})).catch(() => ({})).then((site) => {
    const { contact, retentionDays } = site;
    window.ReviveUI.site = site;
    // Sentences that are only true with some settings: <… data-when="strict">. Without an answer the page's default stays.
    if ('strictPrivacy' in site) {
      const now = { strict: site.strictPrivacy, shared: !site.strictPrivacy, expires: !!retentionDays, keeps: !retentionDays };
      document.querySelectorAll('[data-when]').forEach((el) => (el.hidden = !now[el.dataset.when]));
      document.querySelectorAll('[data-days]').forEach((el) => (el.textContent = retentionDays === 1 ? '1 day' : `${retentionDays} days`));
      document.querySelectorAll('[data-photo-mb]').forEach((el) => (el.textContent = site.imageMaxMB));
    }
    document.querySelectorAll('[data-contact]').forEach((a) => {
      if (contact) { a.textContent = contact; a.href = 'mailto:' + contact; }
    });
    document.querySelectorAll('[data-contact-wrap]').forEach((el) => (el.hidden = !contact));
    document.querySelectorAll('[data-no-contact]').forEach((el) => (el.hidden = !!contact));
  });
})();
