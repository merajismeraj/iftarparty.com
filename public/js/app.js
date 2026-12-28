'use strict';
// Lets CSS start collapsible UI (nav drawer, planner steps) closed only when JS can reopen it.
document.documentElement.classList.add('js');
(function () {
  function money(minor, currency) {
    const major = minor / 100;
    return new Intl.NumberFormat('en-IN', { style: 'currency', currency, maximumFractionDigits: Number.isInteger(major) ? 0 : 2 }).format(major);
  }

  // Live price quote on the venue page (mirrors src/services/pricing.js; the server recomputes).
  function initQuote(form) {
    const venueFee = Number(form.dataset.hireFee);
    // Seating: halls take one unit if the party fits; tables combine (mirrors src/services/seating.js).
    const unitNeed = (input, guests) => {
      const seats = Number(input.dataset.seats);
      if (!guests) return 1;
      if (input.dataset.kind === 'hall') return guests <= seats ? 1 : null;
      const n = Math.ceil(guests / seats);
      return n <= Number(input.dataset.qty) ? n : null;
    };
    const seatingFee = () => {
      const u = form.querySelector('input[name="unit_id"]:checked');
      if (!u) return venueFee;
      return Number(u.dataset.fee) * (unitNeed(u, Number.parseInt(guestsInput.value, 10) || 0) || 1);
    };
    const feePct = Number(form.dataset.feePercent);
    const currency = form.dataset.currency;
    const minPax = Number(form.dataset.minPax);
    const maxPax = Number(form.dataset.maxPax);
    const box = form.querySelector('[data-quote-box]');
    const err = form.querySelector('[data-quote-error]');
    const guestsInput = form.elements.guests;
    const set = (sel, v) => { form.querySelector(sel).textContent = v; };

    function update() {
      const menu = form.querySelector('input[name="menu_id"]:checked');
      const guests = Number.parseInt(guestsInput.value, 10);
      let problem = '';
      if (guests && (guests < minPax || guests > maxPax)) problem = `This venue takes ${minPax}–${maxPax} guests.`;
      else if (menu && guests && guests < Number(menu.dataset.min)) problem = `This menu needs at least ${menu.dataset.min} guests.`;
      err.hidden = !problem;
      err.textContent = problem;
      if (!menu || !guests || problem) { box.hidden = true; syncBudget(0, menu ? Number(menu.dataset.price) : 0); return; }
      const price = Number(menu.dataset.price);
      const food = price * guests;
      let addons = 0;
      form.querySelectorAll('input[name="addon_ids"]:checked').forEach((a) => {
        addons += Number(a.dataset.addonPrice) * (a.dataset.addonPricing === 'per_guest' ? guests : 1);
      });
      const dur = form.querySelector('[data-duration]');
      const extra = dur ? Number(dur.selectedOptions[0].dataset.extra) || 0 : 0;
      const hireFee = seatingFee();
      const fee = Math.round(((food + hireFee + addons + extra) * feePct) / 100);
      set('[data-q-food-label]', `${guests} × ${money(price, currency)}`);
      set('[data-q-food]', money(food, currency));
      const addonsRow = form.querySelector('[data-q-addons-row]');
      if (addonsRow) { addonsRow.hidden = !addons; set('[data-q-addons]', money(addons, currency)); }
      set('[data-q-hire]', money(hireFee, currency));
      const unitPick = form.querySelector('input[name="unit_id"]:checked');
      const hireLabel = form.querySelector('[data-q-hire-label]');
      if (hireLabel) {
        const n = unitPick ? unitNeed(unitPick, guests) || 1 : 0;
        hireLabel.textContent = unitPick ? (unitPick.dataset.kind === 'hall' ? unitPick.dataset.label : `${n} × ${unitPick.dataset.label}`) : 'Venue fee';
      }
      const extraRow = form.querySelector('[data-q-extra-row]');
      if (extraRow) { extraRow.hidden = !extra; set('[data-q-extra]', money(extra, currency)); }
      set('[data-q-fee]', money(fee, currency));
      set('[data-q-total]', money(food + hireFee + addons + extra + fee, currency));
      const cta = document.querySelector('[data-mobile-cta]');
      if (cta) {
        cta.querySelector('[data-cta-label]').textContent = `${guests} guests · total`;
        cta.querySelector('[data-cta-amount]').textContent = money(food + hireFee + addons + extra + fee, currency);
      }
      syncBudget(food + hireFee + addons + extra + fee, price);
      box.hidden = false;
    }
    // Package dish pickers: only the selected package's picker is shown and submitted,
    // and each course stops accepting picks once its quota is reached.
    function syncPickers() {
      const menu = form.querySelector('input[name="menu_id"]:checked');
      form.querySelectorAll('[data-picker-for]').forEach((p) => {
        const active = menu && p.dataset.pickerFor === menu.value;
        p.hidden = !active;
        p.querySelectorAll('[data-course]').forEach((c) => {
          const boxes = [...c.querySelectorAll('input[type=checkbox]')];
          const n = boxes.filter((b) => b.checked).length;
          const max = Number(c.dataset.choose);
          boxes.forEach((b) => { b.disabled = !active || (!b.checked && n >= max); });
          const count = c.querySelector('[data-course-count]');
          count.textContent = n;
          count.classList.toggle('done', n > 0);
        });
        syncTotal(p);
      });
    }

    const budgetMsg = form.querySelector('[data-budget-msg]');
    function syncBudget(total, perGuest) {
      if (!budgetMsg || !form.dataset.budget) return;
      const budget = Number(form.dataset.budget);
      const spend = form.dataset.budgetType === 'total' ? total : perGuest;
      if (!spend) { budgetMsg.hidden = true; return; }
      const left = budget - spend;
      budgetMsg.hidden = false;
      budgetMsg.className = `small ${left >= 0 ? 'good' : 'bad'}`;
      budgetMsg.textContent = left >= 0
        ? `Within your budget ✓ (${money(left, currency)} to spare${form.dataset.budgetType === 'total' ? '' : ' per guest'})`
        : `Over your budget by ${money(-left, currency)}${form.dataset.budgetType === 'total' ? '' : ' per guest'}`;
    }

    form.addEventListener('input', () => { syncPickers(); update(); });
    form.addEventListener('change', () => { syncPickers(); update(); });

    // Sessions: each shows only its own menus (Iftar / Dinner / Iftar & Dinner combo).
    function syncSession() {
      const picked = form.querySelector('input[name="session"]:checked');
      const meal = picked ? picked.dataset.meal : null;
      let current = form.querySelector('input[name="menu_id"]:checked');
      form.querySelectorAll('[data-menu-meal]').forEach((card) => {
        const show = card.dataset.menuMeal === meal;
        card.hidden = !show;
        const input = card.querySelector('input[name="menu_id"]');
        input.disabled = !show;
        if (!show && input === current) { input.checked = false; current = null; }
      });
      if (!current) {
        const first = form.querySelector('[data-menu-meal]:not([hidden]) input[name="menu_id"]');
        if (first) first.checked = true;
      }
    }
    // Seating cards show what is left in the selected session and how many units this party needs.
    function syncUnits() {
      const inputs = [...form.querySelectorAll('input[name="unit_id"]')];
      if (!inputs.length) return;
      const session = (form.querySelector('input[name="session"]:checked') || {}).value;
      const guests = Number.parseInt(guestsInput.value, 10) || 0;
      inputs.forEach((input) => {
        const left = (JSON.parse(input.dataset.left || '{}'))[session] ?? 0;
        const need = unitNeed(input, guests);
        const qty = Number(input.dataset.qty);
        const card = input.closest('[data-unit-card]');
        const off = need == null || left < need;
        input.disabled = off;
        if (off) input.checked = false;
        card.classList.toggle('is-off', off);
        card.querySelector('[data-unit-left]').textContent = need == null
          ? (input.dataset.kind === 'hall' ? `Too small for ${guests}` : `Not enough tables for ${guests}`)
          : `${left} of ${qty}${input.dataset.kind === 'hall' ? '' : ' tables'} free`;
      });
      if (!form.querySelector('input[name="unit_id"]:checked')) {
        const first = inputs.find((i) => !i.disabled);
        if (first) first.checked = true;
      }
      const picked = form.querySelector('input[name="unit_id"]:checked');
      const note = form.querySelector('[data-unit-need]');
      if (note) {
        const need = picked && guests ? unitNeed(picked, guests) : null;
        note.hidden = !(picked && guests && need && picked.dataset.kind === 'table');
        if (!note.hidden) note.textContent = `${guests} guests → ${need} × ${picked.dataset.label}`;
        if (!picked) { note.hidden = false; note.textContent = 'No seating left for this session – try another session or date.'; }
      }
    }
    form.querySelectorAll('input[name="session"]').forEach((r) => r.addEventListener('change', () => { syncSession(); syncUnits(); syncPickers(); update(); }));
    guestsInput.addEventListener('input', () => { syncUnits(); update(); });
    syncSession();
    syncUnits();
    syncPickers();
    update();

    const date = form.querySelector('[data-availability]');
    const msg = form.querySelector('[data-availability-msg]');
    const btn = form.querySelector('[data-reserve-btn]');
    const maghrib = form.querySelector('[data-maghrib]');
    const time12 = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
    if (date && msg) {
      date.addEventListener('change', async () => {
        msg.className = 'availability';
        msg.textContent = date.value ? 'Checking…' : '';
        if (!date.value) return;
        try {
          const res = await fetch(`/api/venues/${form.dataset.venue}/availability?date=${encodeURIComponent(date.value)}&guests=${encodeURIComponent(guestsInput.value || '')}`);
          const data = await res.json();
          msg.textContent = data.available ? 'Available ✓' : data.label;
          msg.classList.add(data.available ? 'good' : 'bad');
          if (btn) btn.disabled = !data.available;
          if (maghrib && data.maghrib) maghrib.textContent = `Maghrib on this date: ${time12(data.maghrib)}. Iftar starts 20 minutes before.`;
          let keep = false;
          // Refresh seating counts per session for the new date.
          form.querySelectorAll('input[name="unit_id"]').forEach((input) => {
            const left = {};
            (data.sessions || []).forEach((s) => { left[s.key] = (s.units || {})[input.value] ?? 0; });
            input.dataset.left = JSON.stringify(left);
          });
          (data.sessions || []).forEach((s) => {
            const card = form.querySelector(`[data-session-card="${s.key}"]`);
            if (!card) return;
            const input = card.querySelector('input');
            input.disabled = !s.available;
            if (!s.available) input.checked = false;
            if (input.checked) keep = true;
            card.classList.toggle('is-off', !s.available);
            card.querySelector('[data-session-time]').textContent = s.offered ? s.range : '';
            card.querySelector('[data-session-why]').textContent = s.available ? '' : (s.reason || '');
          });
          if (!keep) { const first = form.querySelector('input[name="session"]:not(:disabled)'); if (first) first.checked = true; }
          syncSession(); syncUnits(); syncPickers(); update();
        } catch { msg.textContent = ''; }
      });
    }
  }

  /** Running "N of min" dish counter; the server enforces the same minimum. */
  function syncTotal(picker) {
    const out = picker.querySelector('[data-picker-total]');
    if (!out) return;
    const min = Number(picker.dataset.minTotal || 0);
    const n = picker.querySelectorAll('input[type=checkbox]:checked').length;
    out.textContent = n >= min ? `${n} dishes selected ✓` : `${n} of ${min} minimum dishes selected – pick ${min - n} more`;
    out.className = `small picker-total ${n >= min ? 'good' : 'bad'}`;
  }

  // Countdown for the payment hold.
  function initCountdown(el) {
    const end = Date.parse(el.dataset.countdown);
    const out = el.querySelector('[data-countdown-text]');
    const tick = () => {
      const left = Math.max(0, end - Date.now());
      const m = Math.floor(left / 60000);
      const s = Math.floor((left % 60000) / 1000);
      out.textContent = `${m}:${String(s).padStart(2, '0')}`;
      if (!left) { clearInterval(t); location.reload(); }
    };
    const t = setInterval(tick, 1000);
    tick();
  }

  // Hand off to Cashfree's hosted checkout (SDK loaded only on this page).
  function initCashfree(el) {
    const fail = () => { el.querySelector('[data-cashfree-error]').hidden = false; };
    if (typeof window.Cashfree !== 'function') return fail();
    try {
      const cashfree = window.Cashfree({ mode: el.dataset.cashfreeMode });
      Promise.resolve(cashfree.checkout({ paymentSessionId: el.dataset.cashfreeSession, redirectTarget: '_self' }))
        .then((r) => { if (r && r.error) fail(); }, fail);
    } catch { fail(); }
  }

  // Phones: hamburger drawer for the main nav.
  function initNav() {
    const header = document.querySelector('[data-site-header]');
    const toggle = document.querySelector('[data-nav-toggle]');
    if (!header || !toggle) return;
    toggle.hidden = false;
    toggle.addEventListener('click', () => {
      const open = header.classList.toggle('nav-open');
      toggle.setAttribute('aria-expanded', String(open));
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && header.classList.contains('nav-open')) { header.classList.remove('nav-open'); toggle.setAttribute('aria-expanded', 'false'); toggle.focus(); }
    });
  }

  // Phones: tables render as stacked cards; label each cell with its column header.
  function labelTables() {
    document.querySelectorAll('.table-wrap table').forEach((table) => {
      const heads = [...table.querySelectorAll('thead th')].map((th) => th.textContent.trim());
      if (!heads.length) return;
      table.querySelectorAll('tbody tr').forEach((tr) => {
        [...tr.children].forEach((td, i) => { if (!td.hasAttribute('data-label') && td.colSpan === 1) td.setAttribute('data-label', heads[i] || ''); });
      });
    });
  }

  // Home planner: guests + date first, then budget + location. Without JS both steps show as one form.
  function initPlanner(form) {
    const steps = [...form.querySelectorAll('[data-step]')];
    const dots = [...form.querySelectorAll('.plan-progress li')];
    const estimate = form.querySelector('[data-plan-estimate]');
    const show = (n) => {
      steps.forEach((s) => { s.hidden = Number(s.dataset.step) !== n; });
      dots.forEach((d, i) => d.classList.toggle('on', i < n));
      const first = steps[n - 1].querySelector('input:not([type=radio]), input:checked, input');
      if (first && n > 1) first.focus({ preventScroll: true });
    };
    form.classList.add('stepped');
    show(1);
    form.querySelector('[data-next]').addEventListener('click', () => {
      const missing = [...steps[0].querySelectorAll('input')].find((i) => !i.checkValidity());
      if (missing) { missing.reportValidity(); return; }
      show(2);
    });
    form.querySelector('[data-back]').addEventListener('click', () => show(1));
    // Enter on step 1 moves on instead of submitting half a search.
    steps[0].addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); form.querySelector('[data-next]').click(); }
    });
    form.querySelectorAll('[data-quick]').forEach((row) => {
      const input = form.elements[row.dataset.quick];
      const mark = () => row.querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', c.dataset.value === input.value));
      row.addEventListener('click', (e) => {
        const chip = e.target.closest('.chip');
        if (!chip) return;
        input.value = chip.dataset.value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      input.addEventListener('input', mark);
      mark();
    });
    const syncEstimate = () => {
      const guests = Number.parseInt(form.elements.guests.value, 10);
      const per = Number(form.querySelector('input[name=budget]:checked')?.value);
      estimate.textContent = guests > 0 && per > 0 ? `≈ ${money(guests * per * 100, form.dataset.currency)} food for ${guests} guests` : '';
    };
    form.addEventListener('input', syncEstimate);
    form.addEventListener('change', syncEstimate);
    syncEstimate();
    // Keep the results URL short: drop empty answers.
    form.addEventListener('submit', () => {
      form.querySelectorAll('input').forEach((i) => { if (!i.value) i.disabled = true; });
    });
    window.addEventListener('pageshow', () => form.querySelectorAll('input').forEach((i) => { i.disabled = false; }));
  }

  // Venue photos: shrink in the browser before upload (phone photos are 3–8 MB; requests are capped at ~4.5 MB).
  function initPhotoInput(input) {
    const MAX_EDGE = 1600;
    const BUDGET = 4 * 1024 * 1024;
    const note = input.closest('label')?.querySelector('[data-upload-note]');
    const original = note ? note.textContent : '';
    async function shrink(file) {
      if (file.size < 350 * 1024 && file.type === 'image/jpeg') return file;
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      const scale = Math.min(1, MAX_EDGE / Math.max(bmp.width, bmp.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(bmp.width * scale);
      canvas.height = Math.round(bmp.height * scale);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff'; // transparent PNGs become JPEGs on white
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise((done) => canvas.toBlob(done, 'image/jpeg', 0.82));
      return blob && blob.size < file.size ? new File([blob], `${file.name.replace(/\.\w+$/, '')}.jpg`, { type: 'image/jpeg' }) : file;
    }
    input.addEventListener('change', async () => {
      const files = [...input.files];
      if (!files.length || !window.DataTransfer || !window.createImageBitmap) return;
      input.setCustomValidity('Preparing photos…');
      if (note) note.textContent = 'Preparing photos…';
      const out = new DataTransfer();
      let total = 0;
      for (const f of files) {
        let file = f;
        try { file = await shrink(f); } catch { /* keep the original */ }
        total += file.size;
        out.items.add(file);
      }
      input.files = out.files;
      const mb = (total / 1048576).toFixed(1);
      const tooBig = total > BUDGET;
      input.setCustomValidity(tooBig ? `These photos add up to ${mb} MB. Add fewer at a time (max 4 MB per save).` : '');
      if (note) {
        note.textContent = tooBig ? `${mb} MB – too large together. Save a few now and add the rest after.`
          : `${files.length} photo${files.length === 1 ? '' : 's'} ready (${mb} MB). ${original}`;
        note.classList.toggle('bad', tooBig);
      }
    });
  }

  /* ---------- Guest list: pick from the phone's contacts ---------- */

  // Minimal vCard reader (iPhone/Android "Export" files): name, numbers (mobile first), email.
  function parseVCards(text) {
    const qp = (v) => { try { return decodeURIComponent(v.replace(/%/g, '%25').replace(/=([0-9A-F]{2})/gi, '%$1')); } catch { return v; } };
    const lines = text.replace(/=\r?\n/g, '').replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
    const out = [];
    let c = null;
    for (const line of lines) {
      if (/^BEGIN:VCARD/i.test(line)) { c = { tels: [], emails: [] }; continue; }
      if (/^END:VCARD/i.test(line)) {
        if (c) {
          const tels = [...c.tels].sort((a, b) => Number(/CELL|MOBILE|IPHONE/i.test(b.p)) - Number(/CELL|MOBILE|IPHONE/i.test(a.p))).map((t) => t.v);
          out.push({ name: c.fn || [c.n && c.n[1], c.n && c.n[0]].filter(Boolean).join(' ') || '', phones: [...new Set(tels)], email: c.emails[0] || '' });
        }
        c = null;
        continue;
      }
      const m = c && line.match(/^(?:[\w-]+\.)?([A-Za-z-]+)((?:;[^:]*)?):(.*)$/);
      if (!m) continue;
      const [, prop, params, raw] = m;
      const val = (r) => (/QUOTED-PRINTABLE/i.test(params) ? qp(r) : r).replace(/\\n/gi, ' ').replace(/\\([,;\\])/g, '$1').trim();
      const key = prop.toUpperCase();
      if (key === 'FN') c.fn = val(raw);
      else if (key === 'N') c.n = raw.split(';').map(val);
      else if (key === 'TEL' && raw.trim()) c.tels.push({ v: val(raw).replace(/^tel:/i, ''), p: params });
      else if (key === 'EMAIL' && raw.trim()) c.emails.push(val(raw));
    }
    return out;
  }

  function initGuestForm(form) {
    const pickBtn = form.querySelector('[data-pick-contacts]');
    const fileInput = form.querySelector('[data-contacts-file]');
    const fileBtn = form.querySelector('[data-file-btn]');
    const fileLabel = form.querySelector('[data-file-label]');
    const help = form.querySelector('[data-vcf-help]');
    const box = form.querySelector('[data-picked]');
    const list = form.querySelector('[data-picked-list]');
    const count = form.querySelector('[data-picked-count]');
    const skippedNote = form.querySelector('[data-picked-skipped]');
    const textarea = form.querySelector('textarea[name=list]');
    const sendNow = form.querySelector('[data-send-now]');
    const submit = form.querySelector('[data-guest-submit]');
    const defaultFileLabel = fileLabel.textContent;
    let picked = [];   // { name, phones[], phone, email }
    let skipped = [];

    // Contact Picker API: Android Chrome today. Elsewhere the contacts-file import leads instead.
    const canPick = 'contacts' in navigator && 'ContactsManager' in window;
    if (canPick) {
      pickBtn.hidden = false;
    } else {
      fileBtn.classList.replace('btn-ghost', 'btn-gold');
      if (help) help.open = /iPhone|iPad/.test(navigator.userAgent);
    }

    const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
    const csvCell = (s) => (/[",\n]/.test(s) ? `"${String(s).replace(/"/g, '""')}"` : String(s));

    function updateButton() {
      const typed = textarea.value.trim() ? textarea.value.trim().split(/\n+/).length : 0;
      const n = picked.length + typed;
      const what = n ? `Add ${n} guest${n === 1 ? '' : 's'}` : 'Add guests';
      submit.textContent = n && sendNow.checked ? `${what} & send invites` : what;
    }

    function render() {
      box.hidden = !picked.length && !skipped.length;
      count.textContent = `${picked.length} contact${picked.length === 1 ? '' : 's'} selected`;
      list.innerHTML = picked.map((p, i) => `
        <li>
          <div class="picked-main"><strong>${esc(p.name)}</strong>
            ${p.phones.length > 1
              ? `<select data-phone="${i}" aria-label="Number for ${esc(p.name)}">${p.phones.map((ph) => `<option${ph === p.phone ? ' selected' : ''}>${esc(ph)}</option>`).join('')}</select>`
              : `<span class="small muted">${esc(p.phone || '')}</span>`}
            ${p.email ? `<span class="small muted">${esc(p.email)}</span>` : ''}
          </div>
          <button type="button" class="picked-x" data-remove="${i}" aria-label="Remove ${esc(p.name)}">×</button>
        </li>`).join('');
      skippedNote.hidden = !skipped.length;
      skippedNote.textContent = skipped.length
        ? `Not added – no mobile number or email: ${skipped.slice(0, 5).join(', ')}${skipped.length > 5 ? ` and ${skipped.length - 5} more` : ''}.`
        : '';
      updateButton();
    }

    function add(contacts) {
      const seen = new Set(picked.map((p) => (p.phone || p.email).replace(/\s/g, '')));
      for (const ct of contacts) {
        const name = (ct.name || '').trim();
        const phones = (ct.phones || []).map((x) => x.trim()).filter(Boolean);
        const email = (ct.email || '').trim();
        if (!phones.length && !email) { if (name) skipped.push(name); continue; }
        const entry = { name: name || phones[0] || email, phones, phone: phones[0] || '', email };
        const key = (entry.phone || entry.email).replace(/\s/g, '');
        if (seen.has(key)) continue;
        seen.add(key);
        picked.push(entry);
      }
      render();
    }

    pickBtn.addEventListener('click', async () => {
      try {
        const props = await navigator.contacts.getProperties().catch(() => ['name', 'tel']);
        const wanted = ['name', 'tel', 'email'].filter((p) => props.includes(p));
        const chosen = await navigator.contacts.select(wanted, { multiple: true });
        add(chosen.map((c) => ({ name: (c.name || [])[0], phones: c.tel || [], email: (c.email || [])[0] })));
      } catch { /* picker closed */ }
    });

    fileInput.addEventListener('change', () => {
      const file = fileInput.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const text = String(reader.result || '');
        if (/BEGIN:VCARD/i.test(text)) {
          add(parseVCards(text));
          fileInput.value = ''; // the reviewed list is submitted instead of the raw file
          fileLabel.textContent = defaultFileLabel;
        } else {
          fileLabel.textContent = `${file.name} – ready to add`; // CSV: uploaded as is
        }
      };
      reader.readAsText(file);
    });

    list.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-remove]');
      if (!btn) return;
      picked.splice(Number(btn.dataset.remove), 1);
      render();
    });
    list.addEventListener('change', (e) => {
      const sel = e.target.closest('[data-phone]');
      if (sel) picked[Number(sel.dataset.phone)].phone = sel.value;
    });
    form.querySelector('[data-picked-clear]').addEventListener('click', () => { picked = []; skipped = []; render(); });
    textarea.addEventListener('input', updateButton);
    sendNow.addEventListener('change', updateButton);

    // Picked contacts travel in the same "name, email, mobile" lines as typed ones.
    form.addEventListener('submit', (e) => {
      if (!picked.length && !textarea.value.trim() && !fileInput.files.length) {
        e.preventDefault();
        (canPick ? pickBtn : fileBtn).focus();
        return;
      }
      if (picked.length) {
        const lines = picked.map((p) => [p.name, p.email, p.phone].map(csvCell).join(', '));
        textarea.value = [textarea.value.trim(), ...lines].filter(Boolean).join('\n');
      }
    });
  }

  // Phones: sticky "Reserve" bar, hidden while the booking form itself is on screen.
  function initMobileCta() {
    const cta = document.querySelector('[data-mobile-cta]');
    const target = document.getElementById('reserve');
    if (!cta || !target) return;
    document.body.classList.add('has-mobile-cta');
    if (!('IntersectionObserver' in window)) return;
    new IntersectionObserver(([entry]) => cta.classList.toggle('hide', entry.isIntersecting), { threshold: 0.15 }).observe(target);
  }

  /** Horizontal snap scroller: report which slide is showing (1-based). */
  function trackSlides(track, onChange) {
    let last = 0;
    track.addEventListener('scroll', () => {
      const slide = track.firstElementChild;
      if (!slide) return;
      const i = Math.round(track.scrollLeft / (slide.getBoundingClientRect().width + (parseFloat(getComputedStyle(track).columnGap) || 0)));
      if (i !== last) onChange((last = i) + 1);
    }, { passive: true });
  }

  // Venue hero: photo counter, desktop arrows, and "back" returns to the same spot in the results.
  function initHero(track) {
    const pos = document.querySelector('[data-hero-pos]');
    if (pos) trackSlides(track, (n) => { pos.textContent = String(n); });
    document.querySelectorAll('[data-hero-step]').forEach((btn) => btn.addEventListener('click', () => {
      track.scrollBy({ left: Number(btn.dataset.heroStep) * track.clientWidth, behavior: 'smooth' });
    }));
    const back = document.querySelector('[data-hero-back]');
    back?.addEventListener('click', (e) => {
      try {
        const ref = new URL(document.referrer);
        if (ref.origin === location.origin && ref.pathname === '/search' && history.length > 1) {
          e.preventDefault();
          history.back();
        }
      } catch { /* no referrer: follow the link */ }
    });
  }

  // Sign-up and onboarding: show password, live password checklist, 6-box code, resend timer, auto-continue.
  function initAuth() {
    document.querySelectorAll('[data-reveal]').forEach((btn) => btn.addEventListener('click', () => {
      const input = btn.parentElement.querySelector('input');
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.setAttribute('aria-pressed', String(show));
      btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    }));
    document.querySelectorAll('form[data-rules-form]').forEach((form) => {
      const input = form.querySelector('[data-rules-input]');
      const tests = { len: (p) => p.length >= 8, letter: (p) => /[A-Za-z]/.test(p), number: (p) => /\d/.test(p) };
      const sync = () => {
        let all = true;
        form.querySelectorAll('[data-rule]').forEach((li) => {
          const ok = tests[li.dataset.rule](input.value);
          li.classList.toggle('ok', ok);
          all = all && ok;
        });
        form.querySelector('[data-rules-submit]').disabled = !all;
      };
      input.addEventListener('input', sync);
      sync();
    });
    document.querySelectorAll('[data-otp]').forEach((box) => {
      const input = box.querySelector('input');
      const cells = [...box.querySelectorAll('.au-cells i')];
      box.classList.add('live');
      const sync = () => {
        const v = input.value.replace(/\D/g, '').slice(0, 6);
        if (v !== input.value) input.value = v;
        cells.forEach((c, i) => { c.textContent = v[i] || ''; c.classList.toggle('on', document.activeElement === input && i === Math.min(v.length, 5)); });
        if (v.length === 6 && input.dataset.sent !== v) { input.dataset.sent = v; box.closest('form').requestSubmit(); }
      };
      ['input', 'focus', 'blur', 'keyup', 'click'].forEach((ev) => input.addEventListener(ev, sync));
      sync();
    });
    document.querySelectorAll('[data-resend-in]').forEach((btn) => {
      let left = Number(btn.dataset.resendIn) || 0;
      const label = btn.textContent;
      const tick = () => {
        btn.disabled = left > 0;
        btn.textContent = left > 0 ? `${label} in 0:${String(left).padStart(2, '0')}` : label;
        if (left-- > 0) setTimeout(tick, 1000);
      };
      tick();
    });
    document.querySelectorAll('[data-copy]').forEach((btn) => btn.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(btn.dataset.copy); } catch { btn.previousElementSibling?.select?.(); document.execCommand?.('copy'); }
      const label = btn.textContent;
      btn.textContent = 'Copied';
      setTimeout(() => { btn.textContent = label; }, 1600);
    }));
    document.querySelectorAll('[data-auto-next]').forEach((el) => {
      setTimeout(() => { window.location.assign(el.dataset.autoNext); }, Number(el.dataset.delay) || 1500);
    });
  }


  /* ---------- Date picker ----------
     Replaces the browser's date box with a small calendar. The real <input type="date"> stays in the
     form (invisible, under the button) so values, `required` and change listeners keep working. */
  const DP_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const DP_DAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
  const dpParse = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || ''); return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null; };
  const dpIso = (d) => d.toISOString().slice(0, 10);
  const dpLabel = (iso) => {
    const d = dpParse(iso);
    if (!d) return '';
    const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getUTCDay()];
    return `${wd}, ${d.getUTCDate()} ${DP_MONTHS[d.getUTCMonth()].slice(0, 3)} ${d.getUTCFullYear()}`;
  };
  let dpOpen = null;
  function closeDatePicker(focusTrigger) {
    if (!dpOpen) return;
    const { pop, scrim, btn } = dpOpen;
    pop.hidden = true; scrim.hidden = true; btn.setAttribute('aria-expanded', 'false');
    dpOpen = null;
    if (focusTrigger) btn.focus();
  }
  document.addEventListener('mousedown', (e) => { if (dpOpen && !dpOpen.wrap.contains(e.target)) closeDatePicker(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && dpOpen) closeDatePicker(true); });

  function initDatePicker(input) {
    if (input.dataset.dpReady) return;
    input.dataset.dpReady = '1';
    const closed = new Set((input.dataset.closed || '').split(',').filter(Boolean));
    const wrap = document.createElement('span');
    wrap.className = 'dp-wrap';
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    input.classList.add('dp-native');
    input.tabIndex = -1;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dp-trigger';
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.setAttribute('aria-expanded', 'false');
    wrap.appendChild(btn);
    const scrim = document.createElement('span');
    scrim.className = 'dp-scrim';
    scrim.hidden = true;
    wrap.appendChild(scrim);
    const pop = document.createElement('div');
    pop.className = 'dp';
    pop.hidden = true;
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', 'Choose a date');
    wrap.appendChild(pop);
    scrim.addEventListener('click', () => closeDatePicker(true));

    const today = input.min && dpParse(input.min) ? input.min : dpIso(new Date(Date.UTC(new Date().getFullYear(), new Date().getMonth(), new Date().getDate())));
    let view;
    const sync = () => {
      btn.innerHTML = '';
      const t = document.createElement('span');
      t.textContent = input.value ? dpLabel(input.value) : (input.dataset.placeholder || 'Choose a date');
      if (!input.value) btn.classList.add('is-empty'); else btn.classList.remove('is-empty');
      btn.appendChild(t);
      btn.insertAdjacentHTML('beforeend', '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15.5" rx="3"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg>');
    };
    const off = (iso) => (input.min && iso < input.min) || (input.max && iso > input.max) || closed.has(iso);
    const render = () => {
      const y = view.getUTCFullYear();
      const m = view.getUTCMonth();
      const first = new Date(Date.UTC(y, m, 1));
      const lead = (first.getUTCDay() + 6) % 7;
      const days = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
      const minMonth = input.min ? input.min.slice(0, 7) : '';
      const thisMonth = dpIso(first).slice(0, 7);
      let html = `<div class="dp-head"><button type="button" class="dp-nav" data-dp-step="-1" aria-label="Previous month" ${minMonth && thisMonth <= minMonth ? 'disabled' : ''}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg></button>`
        + `<strong>${DP_MONTHS[m]} <span>${y}</span></strong>`
        + `<button type="button" class="dp-nav" data-dp-step="1" aria-label="Next month"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg></button></div>`
        + `<div class="dp-grid" role="grid">${DP_DAYS.map((d) => `<span class="dp-wd" aria-hidden="true">${d}</span>`).join('')}`;
      for (let i = 0; i < lead; i++) html += '<span></span>';
      for (let d = 1; d <= days; d++) {
        const iso = dpIso(new Date(Date.UTC(y, m, d)));
        const cls = ['dp-day', iso === today ? 'is-today' : '', iso === input.value ? 'is-on' : '', closed.has(iso) ? 'is-closed' : ''].filter(Boolean).join(' ');
        html += `<button type="button" class="${cls}" data-dp-date="${iso}" ${off(iso) ? 'disabled' : ''} aria-pressed="${iso === input.value}" aria-label="${dpLabel(iso)}${closed.has(iso) ? ', closed' : ''}">${d}</button>`;
      }
      html += '</div>';
      if (closed.size) html += '<p class="dp-foot"><i></i>Closed by the restaurant</p>';
      pop.innerHTML = html;
    };
    const focusDay = (iso) => {
      const el = pop.querySelector(`[data-dp-date="${iso}"]:not(:disabled)`) || pop.querySelector('.dp-day:not(:disabled)');
      if (el) el.focus();
    };
    const open = () => {
      if (dpOpen && dpOpen.pop !== pop) closeDatePicker(false);
      const start = dpParse(input.value) || dpParse(today);
      view = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
      render();
      pop.hidden = false;
      scrim.hidden = false;
      const r = wrap.getBoundingClientRect();
      pop.classList.toggle('dp-right', r.left + 312 > window.innerWidth - 8);
      pop.classList.toggle('dp-up', r.bottom + 360 > window.innerHeight && r.top > 380);
      btn.setAttribute('aria-expanded', 'true');
      dpOpen = { pop, scrim, btn, wrap };
      focusDay(input.value || today);
    };
    btn.addEventListener('click', () => (pop.hidden ? open() : closeDatePicker(true)));
    input.addEventListener('focus', () => { if (pop.hidden) open(); });
    input.addEventListener('invalid', () => btn.classList.add('is-invalid'));
    pop.addEventListener('click', (e) => {
      const step = e.target.closest('[data-dp-step]');
      if (step) { view = new Date(Date.UTC(view.getUTCFullYear(), view.getUTCMonth() + Number(step.dataset.dpStep), 1)); render(); return; }
      const day = e.target.closest('[data-dp-date]');
      if (!day || day.disabled) return;
      input.value = day.dataset.dpDate;
      btn.classList.remove('is-invalid');
      sync();
      closeDatePicker(true);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    pop.addEventListener('keydown', (e) => {
      const cur = e.target.closest('[data-dp-date]');
      const move = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
      if (!cur || !move) return;
      e.preventDefault();
      const next = dpParse(cur.dataset.dpDate);
      next.setUTCDate(next.getUTCDate() + move);
      const iso = dpIso(next);
      if (iso.slice(0, 7) !== dpIso(view).slice(0, 7)) { view = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth(), 1)); render(); }
      focusDay(iso);
    });
    sync();
  }

  document.addEventListener('DOMContentLoaded', () => {
    initNav();
    if (!document.body.classList.contains('admin-app')) document.querySelectorAll('input[type=date]:not([data-native])').forEach(initDatePicker);
    initAuth();
    // Long-running admin actions: show progress and prevent double submits.
    document.querySelectorAll('form[data-busy-form]').forEach((form) => form.addEventListener('submit', () => {
      const btn = form.querySelector('[data-busy-label]');
      if (btn) setTimeout(() => { btn.disabled = true; btn.textContent = btn.dataset.busyLabel; }, 0);
    }));
    document.querySelectorAll('[data-hero-track]').forEach(initHero);
    labelTables();
    document.querySelectorAll('form[data-planner]').forEach(initPlanner);
    document.querySelectorAll('input[data-photo-input]').forEach(initPhotoInput);
    document.querySelectorAll('form[data-guest-form]').forEach(initGuestForm);
    initMobileCta();
    document.querySelectorAll('[data-cashfree-session]').forEach(initCashfree);
    // Restaurant menu form: show the set-menu or package section for the chosen type.
    document.querySelectorAll('form[data-menu-form]').forEach((form) => {
      const sync = () => {
        const kind = form.querySelector('input[name="kind"]:checked')?.value || 'set';
        form.querySelectorAll('[data-kind-section]').forEach((sec) => { sec.hidden = sec.dataset.kindSection !== kind; });
      };
      form.addEventListener('change', (e) => { if (e.target.name === 'kind') sync(); });
      sync();
    });

    // Standalone dish picker (edit menu page): enforce per-course quotas.
    document.querySelectorAll('form[data-picker-form]').forEach((form) => {
      const sync = () => {
        form.querySelectorAll('[data-course]').forEach((c) => {
          const boxes = [...c.querySelectorAll('input[type=checkbox]')];
          const n = boxes.filter((b) => b.checked).length;
          boxes.forEach((b) => { b.disabled = !b.checked && n >= Number(c.dataset.choose); });
          const count = c.querySelector('[data-course-count]');
          count.textContent = n;
          count.classList.toggle('done', n > 0);
        });
        form.querySelectorAll('[data-picker-for]').forEach(syncTotal);
      };
      form.addEventListener('change', sync);
      sync();
    });
    document.querySelectorAll('form[data-quote]').forEach(initQuote);
    document.querySelectorAll('[data-countdown]').forEach(initCountdown);
    document.addEventListener('click', (e) => {
      const el = e.target.closest('[data-confirm]');
      if (el && el.dataset.confirm && !window.confirm(el.dataset.confirm)) e.preventDefault();
      if (e.target.closest('[data-print]')) window.print();
    });
  });
})();
