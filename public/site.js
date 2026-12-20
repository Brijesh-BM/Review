// Small helper shared by every page: the contact address (set with CONTACT_EMAIL on the server) and the year.
(() => {
  document.querySelectorAll('[data-year]').forEach((el) => (el.textContent = new Date().getFullYear()));
  fetch('/api/site').then((r) => (r.ok ? r.json() : {})).catch(() => ({})).then(({ contact }) => {
    document.querySelectorAll('[data-contact]').forEach((a) => {
      if (contact) { a.textContent = contact; a.href = 'mailto:' + contact; }
    });
    document.querySelectorAll('[data-contact-wrap]').forEach((el) => (el.hidden = !contact));
    document.querySelectorAll('[data-no-contact]').forEach((el) => (el.hidden = !!contact));
  });
})();
