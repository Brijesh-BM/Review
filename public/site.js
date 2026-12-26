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
  };

  document.querySelectorAll('[data-year]').forEach((el) => (el.textContent = new Date().getFullYear()));
  fetch('/api/site').then((r) => (r.ok ? r.json() : {})).catch(() => ({})).then(({ contact }) => {
    document.querySelectorAll('[data-contact]').forEach((a) => {
      if (contact) { a.textContent = contact; a.href = 'mailto:' + contact; }
    });
    document.querySelectorAll('[data-contact-wrap]').forEach((el) => (el.hidden = !contact));
    document.querySelectorAll('[data-no-contact]').forEach((el) => (el.hidden = !!contact));
  });
})();
