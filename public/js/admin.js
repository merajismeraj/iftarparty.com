/* IftarParty admin: menu drawer, Maghrib countdown, ⌘K command bar and g-shortcuts. No dependencies. */
(function () {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

  /* ---------- Menu drawer (phones) ---------- */
  const side = $('[data-adm-side]');
  const scrim = $('[data-adm-close]');
  function menu(open) {
    if (!side) return;
    side.classList.toggle('open', open);
    if (scrim) scrim.hidden = !open;
    $$('[data-adm-open]').forEach((b) => b.setAttribute('aria-expanded', String(open)));
  }
  $$('[data-adm-open]').forEach((b) => b.addEventListener('click', () => menu(true)));
  if (scrim) scrim.addEventListener('click', () => menu(false));

  /* ---------- Countdown to Maghrib ---------- */
  const hero = $('[data-maghrib]');
  if (hero) {
    const maghrib = Number(hero.dataset.maghrib);
    const start = Number(hero.dataset.now);
    const loaded = Date.now();
    const out = $('[data-iftar-countdown]', hero);
    const tick = () => {
      const now = start + (Date.now() - loaded) / 60000;
      const left = Math.ceil(maghrib - now);
      if (left > 0) {
        const h = Math.floor(left / 60);
        out.textContent = h ? `Iftar in ${h}h ${left % 60}m` : `Iftar in ${left} min`;
        hero.dataset.phase = left <= 30 ? 'soon' : 'before';
      } else {
        out.textContent = left > -45 ? 'It’s Iftar time 🌙' : 'Iftar time has passed';
        hero.dataset.phase = 'after';
      }
    };
    tick();
    setInterval(tick, 20000);
  }

  /* ---------- Command bar ---------- */
  const box = $('[data-cmdk]');
  if (!box) return;
  const input = $('[data-cmdk-input]', box);
  const list = $('[data-cmdk-list]', box);
  const pages = $$('.adm-nav a').map((a) => ({ title: a.querySelector('span').textContent, sub: 'Go to page', href: a.getAttribute('href') }));
  const actions = [
    { title: 'Open host requests', sub: 'Inbox', href: '/admin/inbox#requests' },
    { title: 'Restaurants awaiting approval', sub: 'Inbox', href: '/admin/inbox#restaurants' },
    { title: 'Upcoming confirmed bookings', sub: 'Bookings', href: '/admin/bookings?status=confirmed' },
    { title: 'Failed messages', sub: 'Message log', href: '/admin/messages?status=failed' },
    { title: 'Add an admin', sub: 'Users & admins', href: '/admin/users' },
  ];
  let items = [];
  let sel = 0;
  let timer = null;
  let seq = 0;

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function render(groups) {
    items = [];
    let html = '';
    groups.forEach((g) => {
      if (!g.items.length) return;
      html += `<p class="cmdk-group">${esc(g.label)}</p>`;
      g.items.forEach((it) => {
        const i = items.push(it) - 1;
        html += `<a class="cmdk-item" role="option" id="cmdk-${i}" href="${esc(it.href)}" aria-selected="${i === sel}"><strong>${esc(it.title)}</strong><span>${esc(it.sub || '')}</span></a>`;
      });
    });
    list.innerHTML = html || '<p class="cmdk-none">No matches. Try a booking number, phone or email.</p>';
  }
  function highlight() {
    $$('.cmdk-item', list).forEach((el, i) => el.setAttribute('aria-selected', String(i === sel)));
    const cur = $(`#cmdk-${sel}`, list);
    if (cur) { cur.scrollIntoView({ block: 'nearest' }); input.setAttribute('aria-activedescendant', cur.id); }
  }
  function local(q) {
    const t = q.toLowerCase();
    const match = (it) => !t || it.title.toLowerCase().includes(t);
    return [{ label: 'Pages', items: pages.filter(match) }, { label: 'Quick actions', items: actions.filter(match) }];
  }
  function update() {
    const q = input.value.trim();
    sel = 0;
    render(local(q));
    clearTimeout(timer);
    if (q.length < 2) return;
    const mine = ++seq;
    timer = setTimeout(async () => {
      try {
        const r = await fetch(`/admin/search.json?q=${encodeURIComponent(q)}`, { headers: { Accept: 'application/json' } });
        if (!r.ok || mine !== seq) return;
        const { groups } = await r.json();
        render([...groups, ...local(q)]);
      } catch { /* offline: keep the local results */ }
    }, 160);
  }
  function open(text = '') {
    box.hidden = false;
    input.value = text;
    update();
    input.focus();
    menu(false);
  }
  function close() { box.hidden = true; }

  input.addEventListener('input', update);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(items.length - 1, sel + 1); highlight(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(0, sel - 1); highlight(); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      if (items[sel]) window.location.href = items[sel].href;
      else if (input.value.trim()) window.location.href = `/admin/search?q=${encodeURIComponent(input.value.trim())}`;
    } else if (e.key === 'Escape') close();
  });
  box.addEventListener('click', (e) => { if (e.target === box) close(); });

  // The top search box and the Search tab open the bar instead of a page load.
  const topForm = $('[data-cmdk-open]');
  if (topForm) {
    const field = $('input', topForm);
    field.addEventListener('focus', () => { field.blur(); open(field.value); });
    topForm.addEventListener('submit', (e) => { e.preventDefault(); open(field.value); });
  }
  $$('[data-cmdk-trigger]').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); open(); }));

  // ⌘K / Ctrl+K anywhere, "/" when not typing; "g" then a letter jumps to a page.
  const jumps = { t: '/admin', i: '/admin/inbox', b: '/admin/bookings', c: '/admin/calendar', w: '/admin/waitlist', a: '/admin/audit', r: '/admin/restaurants', u: '/admin/users', m: '/admin/messages', s: '/admin/settings' };
  let g = 0;
  document.addEventListener('keydown', (e) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); box.hidden ? open() : close(); return; }
    if (e.key === 'Escape') { close(); menu(false); return; }
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === '/') { e.preventDefault(); open(); return; }
    if (e.key === 'g') { g = Date.now(); return; }
    if (g && Date.now() - g < 1200 && jumps[e.key]) { window.location.href = jumps[e.key]; }
    g = 0;
  });

  // Bar widths and flex shares come from data attributes (the CSP blocks inline style attributes).
  $$('[data-w]').forEach((el) => { el.style.width = `${Math.max(0, Math.min(100, Number(el.dataset.w) || 0))}%`; });
  $$('[data-flex]').forEach((el) => { el.style.flex = String(Number(el.dataset.flex) || 0); });
  // Filters that apply as soon as they change.
  $$('[data-autosubmit]').forEach((el) => el.addEventListener('change', () => el.form && el.form.submit()));

  // Bulk selection: tick rows, then act on them from the sticky bar.
  $$('[data-bulk]').forEach((form) => {
    const boxes = () => $$(`input[form="${form.id}"][name="ids"]`);
    const count = form.querySelector('[data-bulk-count]');
    const all = $(`[data-bulk-all="${form.id}"]`);
    const sync = () => {
      const n = boxes().filter((b) => b.checked).length;
      if (count) count.textContent = String(n);
      form.classList.toggle('on', n > 0);
      if (all) all.checked = n > 0 && n === boxes().length;
    };
    document.addEventListener('change', (e) => { if (e.target.matches && e.target.matches(`input[form="${form.id}"][name="ids"]`)) sync(); });
    if (all) all.addEventListener('change', () => { boxes().forEach((b) => { b.checked = all.checked; }); sync(); });
    sync();
  });

  // Print a statement (inline onclick handlers are blocked by the CSP).
  $$('[data-print]').forEach((b) => b.addEventListener('click', () => window.print()));

  // Announcements: keep sending batches until done (the form re-posts itself).
  $$('form[data-continue]').forEach((f) => setTimeout(() => f.submit(), 1200));

  // Homepage editor: live preview as you type.
  $$('form[data-homepage]').forEach((form) => {
    const pv = (k) => document.querySelector(`[data-pv="${k}"]`);
    const val = (n) => (form.elements[n] ? form.elements[n].value.trim() : '');
    const update = () => {
      const h = val('headline');
      const w = val('highlight');
      const head = pv('headline');
      head.textContent = '';
      const i = w ? h.indexOf(w) : -1;
      if (i < 0) head.textContent = h;
      else {
        head.append(h.slice(0, i));
        const em = document.createElement('em');
        em.textContent = w;
        head.append(em, h.slice(i + w.length));
      }
      ['lead', 'trust', 'rail_title', 'banner_text'].forEach((k) => { pv(k).textContent = val(k); });
      const on = form.elements.banner_on.checked && val('banner_text');
      pv('banner').hidden = !on;
      const tone = (form.querySelector('input[name="banner_tone"]:checked') || {}).value || 'lemon';
      pv('banner').className = `hp-banner tone-${tone}`;
      const link = pv('banner_link_label');
      link.hidden = !val('banner_link');
      link.textContent = `${val('banner_link_label') || 'Learn more'} →`;
    };
    form.addEventListener('input', update);
    form.addEventListener('change', update);
  });
})();
