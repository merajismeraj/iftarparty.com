'use strict';
const express = require('express');
const config = require('../config');
const { transaction } = require('../db');
const { requireAuth, requireFinance, canFinance } = require('../middleware/auth');
const svc = require('../services/bookings');
const checkout = require('../services/checkout');
const payments = require('../services/payments');
const invites = require('../services/invites');
const settings = require('../services/settings');
const audit = require('../services/audit');
const money = require('../services/money');
const reviews = require('../services/reviews');
const unclaimed = require('../services/unclaimed');
const waitlist = require('../services/waitlist');
const sunset = require('../services/sunset');
const notifications = require('../services/notifications');
const accounts = require('../services/accounts');
const { normalizeEmail, normalizePhone } = require('../services/guestlist');

const PAGE_SIZE = 25;
const RESTAURANT_STATUSES = ['unclaimed', 'pending', 'approved', 'rejected', 'suspended'];
const BOOKING_STATUSES = ['confirmed', 'pending_payment', 'cancelled', 'expired'];
const MESSAGE_KINDS = ['invite', 'cancellation', 'reminder', 'confirmation', 'new_booking', 'restaurant_status', 'request', 'payout', 'account', 'review', 'waitlist', 'alert'];

const like = (s) => `%${String(s).trim().replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
const pageOf = (q) => Math.max(1, Number.parseInt(q.page, 10) || 1);
const pages = (total) => Math.max(1, Math.ceil(total / PAGE_SIZE));
const num = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v]));

function csvCell(v) {
  const s = String(v ?? '');
  return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
}

/** Confirmed bookings (and money, for finance) per IST day over the last `days` days, oldest first. */
async function dailyTrend(db, days, { money: withMoney = true } = {}) {
  const since = new Date(Date.now() - (days + 1) * 86_400_000).toISOString();
  const rows = await db.prepare(
    `SELECT paid_at, total_amount, platform_fee FROM bookings WHERE status = 'confirmed' AND paid_at IS NOT NULL AND paid_at >= ?`
  ).all(since);
  const dayOf = (iso) => new Date(Date.parse(iso) + 330 * 60_000).toISOString().slice(0, 10);
  const out = [];
  for (let i = days - 1; i >= 0; i -= 1) out.push({ date: dayOf(new Date(Date.now() - i * 86_400_000).toISOString()), bookings: 0, gmv: 0, fees: 0 });
  const at = new Map(out.map((d) => [d.date, d]));
  for (const r of rows) {
    const d = at.get(dayOf(r.paid_at));
    if (!d) continue;
    d.bookings += 1;
    if (withMoney) { d.gmv += Number(r.total_amount); d.fees += Number(r.platform_fee); }
  }
  return out;
}

module.exports = (db) => {
  const router = express.Router();
  router.use(requireAuth('admin'));
  // Ids are numeric; anything else (e.g. an old /restaurants/import link) is a 404, not a database error.
  router.param('id', (req, res, next, id) => (/^\d+$/.test(id) ? next() : next('router')));
  router.use(async (req, res, next) => {
    res.locals.adminSection = req.path.split('/')[1] || 'overview';
    res.locals.pendingCount = (await db.prepare(`SELECT COUNT(*) n FROM restaurants WHERE status = 'pending'`).get()).n;
    res.locals.reviewQueue = (await db.prepare(`SELECT COUNT(*) n FROM reviews WHERE status = 'pending' OR reply_status = 'pending'`).get()).n;
    res.locals.requestQueue = (await db.prepare(`SELECT COUNT(*) n FROM booking_requests WHERE status = 'open'`).get()).n;
    // Everything waiting on an admin, shown as one badge on Inbox.
    res.locals.inboxCount = Number(res.locals.pendingCount) + Number(res.locals.reviewQueue) + Number(res.locals.requestQueue);
    // The admin is its own app: no public header or footer, its own stylesheet and script.
    res.locals.bare = true;
    res.locals.adminApp = true;
    next();
  });

  const back = (req, fallback) => {
    const to = req.body?.back;
    return typeof to === 'string' && to.startsWith('/admin') ? to : fallback;
  };
  const notFound = (res, what) => res.status(404).render('error', { title: `${what} not found`, message: `That ${what.toLowerCase()} doesn’t exist.` });

  // ---------- Overview ----------
  router.get('/', async (req, res) => {
    const today = svc.todayISO();
    const m = num(await db.prepare(
      `SELECT
         (SELECT COALESCE(SUM(total_amount), 0) FROM bookings WHERE status = 'confirmed') AS gmv,
         (SELECT COALESCE(SUM(platform_fee), 0) FROM bookings WHERE status = 'confirmed') AS fees,
         (SELECT COUNT(*) FROM bookings WHERE status = 'confirmed') AS confirmed,
         (SELECT COUNT(*) FROM bookings WHERE status = 'confirmed' AND event_date >= ?) AS upcoming,
         (SELECT COALESCE(SUM(refund_amount), 0) FROM payments WHERE refund_status = 'success') AS refunded,
         (SELECT COUNT(*) FROM payments WHERE refund_status = 'pending') AS refunds_pending,
         (SELECT COUNT(*) FROM payments WHERE refund_status = 'failed') AS refunds_failed,
         (SELECT COUNT(*) FROM restaurants WHERE status = 'pending') AS restaurants_pending,
         (SELECT COUNT(*) FROM booking_requests WHERE status = 'open') AS requests_open,
         (SELECT COUNT(*) FROM restaurants WHERE status = 'approved') AS restaurants_live,
         (SELECT COUNT(*) FROM reviews WHERE status = 'pending' OR reply_status = 'pending') AS reviews_pending,
         (SELECT COUNT(*) FROM users WHERE role = 'host') AS hosts,
         (SELECT COALESCE(SUM(total_amount - platform_fee), 0) FROM bookings
            WHERE status = 'confirmed' AND event_date < ? AND payout_status = 'unpaid') AS payouts_owed,
         (SELECT COUNT(*) FROM message_log WHERE status = 'failed' AND created_at >= ts_now('-7 days')) AS messages_failed,
         (SELECT COUNT(*) FROM guests g JOIN bookings b ON b.id = g.booking_id WHERE b.status = 'confirmed' AND b.event_date >= ?) AS guests_invited,
         (SELECT COUNT(*) FROM guests g JOIN bookings b ON b.id = g.booking_id WHERE b.status = 'confirmed' AND b.event_date >= ? AND g.rsvp_status = 'yes') AS guests_yes,
         (SELECT COUNT(*) FROM payments p JOIN bookings b ON b.id = p.booking_id
            WHERE p.status = 'paid' AND b.payment_ref IS DISTINCT FROM p.order_id AND p.refund_status = 'none') AS orphan_payments`
    ).get(today, today, today, today));
    const recent = await db.prepare(
      `SELECT b.id, b.title, b.event_date, b.status, b.total_amount, b.currency, b.created_at, v.name AS venue_name, r.name AS restaurant_name
       FROM bookings b JOIN venues v ON v.id = b.venue_id JOIN restaurants r ON r.id = v.restaurant_id
       ORDER BY b.id DESC LIMIT 8`
    ).all();
    const pending = await db.prepare(
      `SELECT r.*, u.name AS owner_name, (SELECT COUNT(*) FROM venues WHERE restaurant_id = r.id) AS venues
       FROM restaurants r JOIN users u ON u.id = r.owner_id WHERE r.status = 'pending' ORDER BY r.id LIMIT 5`
    ).all();
    const actions = await db.prepare(
      `SELECT a.*, u.name AS admin_name FROM admin_actions a LEFT JOIN users u ON u.id = a.admin_id ORDER BY a.id DESC LIMIT 8`
    ).all();
    const now = require('../services/sessions').nowIST();
    const tonight = await db.prepare(
      `SELECT b.id, b.title, b.arrival_time, b.session, b.guest_count, b.duration_minutes, b.total_amount, b.currency,
              v.name AS venue_name, r.id AS restaurant_id, r.name AS restaurant_name, u.name AS host_name, u.phone AS host_phone,
              (SELECT COUNT(*) FROM guests g WHERE g.booking_id = b.id) AS invited,
              (SELECT COUNT(*) FROM guests g WHERE g.booking_id = b.id AND g.rsvp_status = 'yes') AS yes
       FROM bookings b JOIN venues v ON v.id = b.venue_id JOIN restaurants r ON r.id = v.restaurant_id JOIN users u ON u.id = b.host_id
       WHERE b.status = 'confirmed' AND b.event_date = ? ORDER BY b.arrival_time, b.id`
    ).all(today);
    const city = 'Hyderabad';
    const maghribMin = sunset.maghrib(today, city);
    res.render('admin/overview', {
      title: 'Today', m, recent, pending, actions, live: payments.isLive(), tonight, today, city, maghribMin, nowMin: now.min,
      trend: canFinance(req.user) ? await dailyTrend(db, 14) : await dailyTrend(db, 14, { money: false }),
    });
  });

  // ---------- Inbox: everything waiting on an admin ----------
  router.get('/inbox', async (req, res) => {
    const finance = canFinance(req.user);
    const requests = await db.prepare(
      `SELECT rq.*, b.title, b.event_date, b.guest_count, u.name AS host_name, u.email AS host_email, u.phone AS host_phone,
              v.name AS venue_name, r.name AS restaurant_name
       FROM booking_requests rq JOIN bookings b ON b.id = rq.booking_id JOIN users u ON u.id = rq.host_id
       JOIN venues v ON v.id = b.venue_id JOIN restaurants r ON r.id = v.restaurant_id
       WHERE rq.status = 'open' ORDER BY b.event_date, rq.id`
    ).all();
    const restaurants = await db.prepare(
      `SELECT r.*, u.name AS owner_name, u.email AS owner_email,
              (SELECT COUNT(*) FROM venues WHERE restaurant_id = r.id) AS venues,
              (SELECT COUNT(*) FROM menus WHERE restaurant_id = r.id) AS menus
       FROM restaurants r JOIN users u ON u.id = r.owner_id WHERE r.status = 'pending' ORDER BY r.id`
    ).all();
    const c = num(await db.prepare(
      `SELECT
         (SELECT COUNT(*) FROM reviews WHERE status = 'pending' OR reply_status = 'pending') AS reviews,
         (SELECT COUNT(*) FROM payments WHERE refund_status = 'failed') AS refunds_failed,
         (SELECT COUNT(*) FROM payments WHERE refund_status = 'pending') AS refunds_pending,
         (SELECT COUNT(*) FROM payments p JOIN bookings b ON b.id = p.booking_id
            WHERE p.status = 'paid' AND b.payment_ref IS DISTINCT FROM p.order_id AND p.refund_status = 'none') AS orphans,
         (SELECT COUNT(*) FROM message_log WHERE status = 'failed' AND created_at >= ts_now('-7 days')) AS messages_failed`
    ).get());
    res.render('admin/inbox', { title: 'Inbox', requests, restaurants, c, finance });
  });

  // ---------- Search (the ⌘K bar and its no-script page) ----------
  async function search(term) {
    const t = String(term || '').trim().slice(0, 100);
    if (!t) return [];
    const p = like(t);
    const id = /^#?\d+$/.test(t) ? Number(t.replace('#', '')) : -1;
    const bookings = await db.prepare(
      `SELECT b.id, b.title, b.event_date, b.status, u.name AS host_name, r.name AS restaurant_name
       FROM bookings b JOIN users u ON u.id = b.host_id JOIN venues v ON v.id = b.venue_id JOIN restaurants r ON r.id = v.restaurant_id
       WHERE b.id = ? OR b.title ILIKE ? ESCAPE '\\' OR u.email ILIKE ? ESCAPE '\\' OR u.name ILIKE ? ESCAPE '\\' OR u.phone ILIKE ? ESCAPE '\\'
       ORDER BY (b.id = ?) DESC, b.id DESC LIMIT 6`
    ).all(id, p, p, p, p, id);
    const restaurants = await db.prepare(
      `SELECT id, name, area, city, status FROM restaurants
       WHERE id = ? OR name ILIKE ? ESCAPE '\\' OR area ILIKE ? ESCAPE '\\' ORDER BY (id = ?) DESC, name LIMIT 6`
    ).all(id, p, p, id);
    const users = await db.prepare(
      `SELECT u.id, u.name, u.email, u.phone, u.role, r.id AS restaurant_id FROM users u LEFT JOIN restaurants r ON r.owner_id = u.id
       WHERE u.name ILIKE ? ESCAPE '\\' OR u.email ILIKE ? ESCAPE '\\' OR u.phone ILIKE ? ESCAPE '\\' ORDER BY u.id DESC LIMIT 6`
    ).all(p, p, p);
    return [
      { label: 'Bookings', items: bookings.map((b) => ({ title: `#${b.id} ${b.title}`, sub: `${b.host_name} · ${b.restaurant_name} · ${b.event_date} · ${b.status.replace('_', ' ')}`, href: `/admin/bookings/${b.id}` })) },
      { label: 'Restaurants', items: restaurants.map((r) => ({ title: r.name, sub: [r.area, r.city, r.status].filter(Boolean).join(' · '), href: `/admin/restaurants/${r.id}` })) },
      { label: 'People', items: users.map((u) => ({ title: u.name, sub: [u.role, u.email, u.phone].filter(Boolean).join(' · '),
        href: u.restaurant_id ? `/admin/restaurants/${u.restaurant_id}` : u.role === 'host' ? `/admin/bookings?q=${encodeURIComponent(u.email)}` : `/admin/users?q=${encodeURIComponent(u.email)}` })) },
    ].filter((g) => g.items.length);
  }
  router.get('/search.json', async (req, res) => res.json({ groups: await search(req.query.q) }));
  router.get('/search', async (req, res) => res.render('admin/search', { title: 'Search', q: req.query.q || '', groups: await search(req.query.q) }));

  // ---------- Restaurants ----------
  router.get('/restaurants', async (req, res) => {
    const q = req.query;
    const where = ['1 = 1'];
    const params = [];
    if (RESTAURANT_STATUSES.includes(q.status)) { where.push('r.status = ?'); params.push(q.status); }
    if (q.q?.trim()) {
      where.push(`(r.name ILIKE ? ESCAPE '\\' OR r.city ILIKE ? ESCAPE '\\' OR r.area ILIKE ? ESCAPE '\\' OR u.email ILIKE ? ESCAPE '\\')`);
      params.push(...Array(4).fill(like(q.q)));
    }
    const page = pageOf(q);
    const base = `FROM restaurants r JOIN users u ON u.id = r.owner_id WHERE ${where.join(' AND ')}`;
    const total = (await db.prepare(`SELECT COUNT(*) n ${base}`).get(...params)).n;
    const rows = await db.prepare(
      `SELECT r.*, u.name AS owner_name, u.email AS owner_email,
              (SELECT COUNT(*) FROM venues v WHERE v.restaurant_id = r.id AND v.active = 1) AS venues,
              (SELECT COUNT(*) FROM menus m WHERE m.restaurant_id = r.id AND m.active = 1) AS menus,
              (SELECT COUNT(*) FROM bookings b JOIN venues v ON v.id = b.venue_id WHERE v.restaurant_id = r.id AND b.status = 'confirmed') AS bookings,
              (SELECT COALESCE(SUM(b.total_amount), 0) FROM bookings b JOIN venues v ON v.id = b.venue_id WHERE v.restaurant_id = r.id AND b.status = 'confirmed') AS gmv
       ${base} ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.id DESC LIMIT ? OFFSET ?`
    ).all(...params, PAGE_SIZE, (page - 1) * PAGE_SIZE);
    res.render('admin/restaurants', { title: 'Restaurants', rows, q, page, pages: pages(total), total, statuses: RESTAURANT_STATUSES });
  });

  /** Onboarding: point a restaurant at its real owner (they then sign in with Google using this email). */
  router.post('/restaurants/:id/owner', async (req, res) => {
    const r = await db.prepare('SELECT r.*, u.email AS owner_email FROM restaurants r JOIN users u ON u.id = r.owner_id WHERE r.id = ?').get(req.params.id);
    if (!r) return notFound(res, 'Restaurant');
    const name = String(req.body.owner_name || '').trim().slice(0, 120);
    const email = normalizeEmail(req.body.owner_email);
    const phone = normalizePhone(req.body.owner_phone);
    const errors = [];
    if (name.length < 2) errors.push('Enter the owner’s name.');
    if (!email || unclaimed.isPlaceholderEmail(email)) errors.push('Enter the owner’s real email – they sign in with Google using it.');
    if (!phone) errors.push('Enter a valid mobile number.');
    if (email && await db.prepare('SELECT 1 FROM users WHERE lower(email) = ? AND id <> ?').get(email, r.owner_id)) errors.push(`${email} already belongs to another account.`);
    if (errors.length) {
      req.flash('error', errors.join(' '));
      return res.redirect(`/admin/restaurants/${r.id}`);
    }
    await db.prepare('UPDATE users SET name = ?, email = ?, phone = ? WHERE id = ?').run(name, email, phone, r.owner_id);
    await audit.log(db, req.user.id, 'restaurant.owner', 'restaurant', r.id, `${r.owner_email} → ${email}`);
    req.flash('success', `Owner set. ${name} can sign in with Google as ${email}, or use “Email login link” to let them set a password.${r.status === 'unclaimed' ? ' Add venues, menus and photos, then set the status to approved.' : ''}`);
    res.redirect(`/admin/restaurants/${r.id}`);
  });

  const RESTAURANT_FIELDS = ['name', 'cuisine', 'address', 'area', 'city', 'phone', 'website', 'description', 'owner_name', 'owner_email', 'owner_phone', 'status'];
  const newRestaurantView = (res, form = { status: 'pending' }, errors = [], code = 200) =>
    res.status(code).render('admin/restaurant-new', { title: 'Add a restaurant', form, errors });

  router.get('/restaurants/new', (req, res) => newRestaurantView(res));

  /** Add one restaurant and its owner (who signs in with Google using the email given). */
  router.post('/restaurants', async (req, res) => {
    const b = Object.fromEntries(RESTAURANT_FIELDS.map((k) => [k, String(req.body[k] ?? '').trim()]));
    const email = normalizeEmail(b.owner_email);
    const ownerPhone = normalizePhone(b.owner_phone);
    const status = b.status === 'approved' ? 'approved' : 'pending';
    const errors = [];
    if (!b.name) errors.push('Enter the restaurant name.');
    if (!b.city) errors.push('Enter the city.');
    if (b.owner_name.length < 2) errors.push('Enter the owner’s name.');
    if (!email || unclaimed.isPlaceholderEmail(email)) errors.push('Enter the owner’s email – they sign in with Google using it.');
    if (!ownerPhone) errors.push('Enter a valid owner mobile number.');
    if (email && await db.prepare('SELECT 1 FROM users WHERE lower(email) = ?').get(email)) errors.push(`${email} already has an account. Open that restaurant instead, or use another email.`);
    if (errors.length) return newRestaurantView(res, b, errors, 422);
    const id = await transaction(db, async () => {
      const ownerId = Number((await db.prepare("INSERT INTO users (name, email, phone, password_hash, role) VALUES (?, ?, ?, '', 'restaurant')")
        .run(b.owner_name.slice(0, 120), email, ownerPhone)).lastInsertRowid);
      return Number((await db.prepare(
        'INSERT INTO restaurants (owner_id, name, cuisine, address, area, city, phone, website, description, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(ownerId, b.name.slice(0, 120), b.cuisine.slice(0, 200), b.address.slice(0, 300), b.area.slice(0, 120), b.city.slice(0, 120),
        (normalizePhone(b.phone) || b.phone).slice(0, 30), b.website.slice(0, 300), b.description.slice(0, 2000), status)).lastInsertRowid);
    });
    await audit.log(db, req.user.id, 'restaurant.create', 'restaurant', id, `${b.name} · owner ${email} · ${status}`);
    let invited = false;
    if (req.body.send_invite === 'on') {
      const owner = await db.prepare('SELECT u.* FROM users u JOIN restaurants r ON r.owner_id = u.id WHERE r.id = ?').get(id);
      invited = Boolean(await accounts.sendInvite(db, owner, b.name));
      if (invited) await audit.log(db, req.user.id, 'restaurant.login_link', 'restaurant', id, `Set-password link sent to ${email}`);
    }
    req.flash('success', `${b.name} added.${invited ? ` A set-password link was emailed to ${email}.` : ''} Next: Manage listing to add venues, menus and photos.`);
    res.redirect(`/admin/restaurants/${id}`);
  });

  /** Work on a restaurant's listing through its own dashboard (venues, menus, photos, profile). */
  router.post('/restaurants/:id/manage', async (req, res) => {
    const r = await db.prepare('SELECT id, name FROM restaurants WHERE id = ?').get(req.params.id);
    if (!r) return notFound(res, 'Restaurant');
    req.session.manageRestaurantId = r.id;
    // Optional deep link to a specific dashboard screen (e.g. a venue's or menu's edit form).
    const to = /^\/restaurant(\/(venues|menus|addons|dishes)(\/new|\/\d+\/edit)?|\/profile)?(\?kind=package)?$/.test(String(req.body.to || '')) ? req.body.to : '/restaurant';
    await audit.log(db, req.user.id, 'restaurant.manage', 'restaurant', r.id, `Opened ${r.name}'s dashboard${to === '/restaurant' ? '' : ` at ${to}`}`);
    res.redirect(to);
  });

  router.post('/manage/exit', (req, res) => {
    const id = req.session.manageRestaurantId;
    req.session.manageRestaurantId = null;
    res.redirect(id ? `/admin/restaurants/${id}` : '/admin/restaurants');
  });

  router.get('/restaurants/:id', async (req, res) => {
    const r = await db.prepare(
      `SELECT r.*, u.name AS owner_name, u.email AS owner_email, u.phone AS owner_phone, u.status AS owner_status, u.id AS owner_id
       FROM restaurants r JOIN users u ON u.id = r.owner_id WHERE r.id = ?`
    ).get(req.params.id);
    if (!r) return notFound(res, 'Restaurant');
    const venues = await db.prepare(
      `SELECT v.*, (SELECT filename FROM venue_images WHERE venue_id = v.id ORDER BY sort_order, id LIMIT 1) AS image,
              (SELECT COUNT(*) FROM venue_images WHERE venue_id = v.id) AS photos
       FROM venues v WHERE v.restaurant_id = ? ORDER BY v.id`
    ).all(r.id);
    const menus = await db.prepare('SELECT * FROM menus WHERE restaurant_id = ? ORDER BY price_per_person').all(r.id);
    const bookings = await db.prepare(
      `SELECT b.*, v.name AS venue_name FROM bookings b JOIN venues v ON v.id = b.venue_id
       WHERE v.restaurant_id = ? ORDER BY b.event_date DESC LIMIT 20`
    ).all(r.id);
    const upcoming = bookings.filter((b) => b.status === 'confirmed' && b.event_date >= svc.todayISO()).length;
    const log = await db.prepare(
      `SELECT a.*, u.name AS admin_name FROM admin_actions a LEFT JOIN users u ON u.id = a.admin_id
       WHERE a.entity_type = 'restaurant' AND a.entity_id = ? ORDER BY a.id DESC LIMIT 20`
    ).all(r.id);
    res.render('admin/restaurant', { title: r.name, r, venues, menus, bookings, upcoming, log, statuses: RESTAURANT_STATUSES, waitlist: await waitlist.list(db, r.id), bookable: await waitlist.isBookable(db, r.id),
      needsLocation: !sunset.placeCoords(r) && !sunset.isKnownCity(r.city) });
  });

  /** Email the owner a link to set a password (for owners added by an admin, or who lost access). */
  router.post('/restaurants/:id/login-link', async (req, res) => {
    const r = await db.prepare('SELECT r.id, r.name, r.owner_id FROM restaurants r WHERE r.id = ?').get(req.params.id);
    if (!r) return notFound(res, 'Restaurant');
    const owner = await db.prepare('SELECT * FROM users WHERE id = ?').get(r.owner_id);
    if (unclaimed.isPlaceholderEmail(owner.email)) {
      req.flash('error', 'Set the owner’s real email first.');
    } else if (owner.status !== 'active') {
      req.flash('error', 'The owner’s account is suspended – reactivate it first.');
    } else {
      const sent = await accounts.sendInvite(db, owner, r.name);
      await audit.log(db, req.user.id, 'restaurant.login_link', 'restaurant', r.id, `Set-password link sent to ${owner.email} (${sent?.status})`);
      req.flash(sent?.status === 'failed' ? 'error' : 'success', sent?.status === 'failed'
        ? `The email to ${owner.email} failed: ${sent.detail}`
        : `Login link sent to ${owner.email}. It works once and expires in 7 days.`);
    }
    res.redirect(`/admin/restaurants/${r.id}`);
  });

  router.post('/restaurants/:id/waitlist/notify', async (req, res) => {
    const r = await db.prepare('SELECT id, name FROM restaurants WHERE id = ?').get(req.params.id);
    if (!r) return notFound(res, 'Restaurant');
    if (!await waitlist.isBookable(db, r.id)) {
      req.flash('error', `${r.name} isn’t bookable yet – approve it and add a venue and a menu first.`);
      return res.redirect(`/admin/restaurants/${r.id}#waitlist`);
    }
    const out = await waitlist.notifyOpen(db, r.id);
    await audit.log(db, req.user.id, 'restaurant.waitlist_notify', 'restaurant', r.id, `${out.sent} emailed, ${out.failed} failed`);
    req.flash(out.failed ? 'error' : 'success', `Notified ${out.sent} on the waitlist${out.failed ? `; ${out.failed} failed – try again` : ''}.${out.phoneOnly ? ` ${out.phoneOnly} left a mobile only – message them from the list.` : ''}`);
    res.redirect(`/admin/restaurants/${r.id}#waitlist`);
  });

  router.post('/restaurants/:id/status', async (req, res) => {
    const r = await db.prepare('SELECT * FROM restaurants WHERE id = ?').get(req.params.id);
    if (!r) return notFound(res, 'Restaurant');
    const status = req.body.status;
    if (!RESTAURANT_STATUSES.includes(status)) return res.redirect(`/admin/restaurants/${r.id}`);
    const note = String(req.body.note || '').trim().slice(0, 300);
    if (['rejected', 'suspended'].includes(status) && !note) {
      req.flash('error', 'Please give a reason – the restaurant sees it on their dashboard.');
      return res.redirect(back(req, `/admin/restaurants/${r.id}`));
    }
    await db.prepare('UPDATE restaurants SET status = ?, status_note = ? WHERE id = ?').run(status, status === 'approved' ? '' : note, r.id);
    await audit.log(db, req.user.id, `restaurant.${status}`, 'restaurant', r.id, note);
    // Tell the owner when their listing goes live, is turned down or is paused (not for no-op re-saves).
    const told = status !== r.status && await notifications.restaurantStatus(db, r.id, status, note);
    req.flash('success', `${r.name} is now ${status}.${status === 'approved' ? ' Its venues appear in search.' : ''}${told && told.status !== 'skipped' ? ' The owner has been emailed.' : ''}`);
    res.redirect(back(req, `/admin/restaurants/${r.id}`));
  });

  router.post('/venues/:id/toggle', async (req, res) => {
    const v = await db.prepare('SELECT * FROM venues WHERE id = ?').get(req.params.id);
    if (!v) return notFound(res, 'Venue');
    await db.prepare('UPDATE venues SET active = 1 - active WHERE id = ?').run(v.id);
    await audit.log(db, req.user.id, v.active ? 'venue.hide' : 'venue.show', 'restaurant', v.restaurant_id, `${v.name} (#${v.id})`);
    req.flash('success', `${v.name} is now ${v.active ? 'hidden from' : 'visible in'} search.`);
    res.redirect(`/admin/restaurants/${v.restaurant_id}`);
  });

  // ---------- Bookings ----------
  function bookingFilters(q) {
    const where = ['1 = 1'];
    const params = [];
    if (BOOKING_STATUSES.includes(q.status)) { where.push('b.status = ?'); params.push(q.status); }
    if (q.refund === 'pending' || q.refund === 'failed') {
      where.push('EXISTS (SELECT 1 FROM payments p WHERE p.booking_id = b.id AND p.refund_status = ?)');
      params.push(q.refund);
    } else if (q.refund === 'orphan') {
      where.push(`EXISTS (SELECT 1 FROM payments p WHERE p.booking_id = b.id AND p.status = 'paid'
                  AND b.payment_ref IS DISTINCT FROM p.order_id AND p.refund_status = 'none')`);
    }
    if (q.request === 'open') where.push(`EXISTS (SELECT 1 FROM booking_requests rq WHERE rq.booking_id = b.id AND rq.status = 'open')`);
    if (svc.isValidDate(q.from)) { where.push('b.event_date >= ?'); params.push(q.from); }
    if (svc.isValidDate(q.to)) { where.push('b.event_date <= ?'); params.push(q.to); }
    if (q.q?.trim()) {
      const id = Number.parseInt(String(q.q).replace(/^#/, ''), 10);
      where.push(`(b.id = ? OR b.title ILIKE ? ESCAPE '\\' OR u.email ILIKE ? ESCAPE '\\' OR u.phone ILIKE ? ESCAPE '\\'
                   OR r.name ILIKE ? ESCAPE '\\' OR b.payment_ref ILIKE ? ESCAPE '\\')`);
      params.push(Number.isFinite(id) ? id : -1, ...Array(5).fill(like(q.q)));
    }
    return {
      sql: `FROM bookings b JOIN venues v ON v.id = b.venue_id JOIN restaurants r ON r.id = v.restaurant_id
            JOIN users u ON u.id = b.host_id JOIN menus m ON m.id = b.menu_id WHERE ${where.join(' AND ')}`,
      params,
    };
  }

  router.get('/bookings', async (req, res) => {
    await svc.expireStaleHolds(db);
    const q = req.query;
    const f = bookingFilters(q);
    const page = pageOf(q);
    const total = (await db.prepare(`SELECT COUNT(*) n ${f.sql}`).get(...f.params)).n;
    const sums = num(await db.prepare(`SELECT COALESCE(SUM(b.total_amount), 0) AS gmv, COALESCE(SUM(b.platform_fee), 0) AS fees ${f.sql} AND b.status = 'confirmed'`).get(...f.params));
    const rows = await db.prepare(
      `SELECT b.*, v.name AS venue_name, r.name AS restaurant_name, u.name AS host_name, u.email AS host_email,
              (SELECT COUNT(*) FROM guests g WHERE g.booking_id = b.id) AS invited,
              (SELECT COUNT(*) FROM guests g WHERE g.booking_id = b.id AND g.rsvp_status = 'yes') AS yes
       ${f.sql} ORDER BY b.id DESC LIMIT ? OFFSET ?`
    ).all(...f.params, PAGE_SIZE, (page - 1) * PAGE_SIZE);
    res.render('admin/bookings', { title: 'Bookings', rows, q, page, pages: pages(total), total, sums, statuses: BOOKING_STATUSES });
  });

  router.get('/bookings.csv', requireFinance, async (req, res) => {
    const f = bookingFilters(req.query);
    const rows = await db.prepare(
      `SELECT b.id, b.title, b.event_date, b.status, u.name AS host, u.email AS host_email, r.name AS restaurant, v.name AS venue,
              m.name AS menu, b.guest_count, b.food_total, b.hire_fee, b.addons_total, b.platform_fee, b.total_amount, b.currency,
              b.payment_ref, b.paid_at, b.payout_status, b.payout_ref, b.cancel_reason
       ${f.sql} ORDER BY b.id`
    ).all(...f.params);
    const cols = ['id', 'title', 'event_date', 'status', 'host', 'host_email', 'restaurant', 'venue', 'menu', 'guest_count',
      'food_total', 'hire_fee', 'addons_total', 'platform_fee', 'total_amount', 'currency', 'payment_ref', 'paid_at', 'payout_status', 'payout_ref', 'cancel_reason'];
    const amount = new Set(['food_total', 'hire_fee', 'addons_total', 'platform_fee', 'total_amount']);
    const lines = [cols.join(',')].concat(rows.map((r) => cols.map((c) => csvCell(amount.has(c) ? money.toMajor(r[c]).toFixed(2) : r[c])).join(',')));
    res.type('text/csv').attachment(`iftarparty-bookings-${svc.todayISO()}.csv`).send(`${lines.join('\n')}\n`);
  });

  router.get('/bookings/:id', async (req, res) => {
    const b = await svc.getDetailed(db, req.params.id);
    if (!b) return notFound(res, 'Booking');
    const ledger = await db.prepare('SELECT * FROM payments WHERE booking_id = ? ORDER BY id').all(b.id);
    const messages = await db.prepare(
      `SELECT ml.channel, ml.status, COUNT(*) AS n FROM message_log ml LEFT JOIN guests g ON g.id = ml.guest_id
       WHERE COALESCE(ml.booking_id, g.booking_id) = ? GROUP BY ml.channel, ml.status`
    ).all(b.id);
    const log = await db.prepare(
      `SELECT a.*, u.name AS admin_name FROM admin_actions a LEFT JOIN users u ON u.id = a.admin_id
       WHERE a.entity_type = 'booking' AND a.entity_id = ? ORDER BY a.id DESC`
    ).all(b.id);
    res.render('admin/booking', {
      title: `Booking #${b.id}`, b, ledger, addons: await svc.bookingAddons(db, b.id), dishes: await require('../services/packages').bookingSelection(db, b.id), rsvp: await svc.rsvpSummary(db, b.id), messages, log,
      paid: await checkout.bookingPayment(db, b), today: svc.todayISO(),
      requests: await db.prepare('SELECT * FROM booking_requests WHERE booking_id = ? ORDER BY id DESC').all(b.id),
    });
  });

  router.post('/requests/:id/resolve', async (req, res) => {
    const rq = await db.prepare('SELECT * FROM booking_requests WHERE id = ?').get(req.params.id);
    if (!rq) return notFound(res, 'Request');
    const status = req.body.status === 'declined' ? 'declined' : 'resolved';
    const resolution = String(req.body.resolution || '').trim().slice(0, 1000);
    if (!resolution) {
      req.flash('error', 'Write a short reply – it is emailed to the host.');
      return res.redirect(back(req, `/admin/bookings/${rq.booking_id}#requests`));
    }
    const done = await db.prepare(
      `UPDATE booking_requests SET status = ?, resolution = ?, resolved_by = ?, resolved_at = ts_now() WHERE id = ? AND status = 'open' RETURNING *`
    ).get(status, resolution, req.user.id, rq.id);
    if (done) {
      await notifications.requestResolved(db, done, await svc.getDetailed(db, rq.booking_id));
      await audit.log(db, req.user.id, `request.${status}`, 'booking', rq.booking_id, `${rq.kind}: ${resolution}`);
      req.flash('success', `Request ${status === 'declined' ? 'declined' : 'marked done'}; the host has been emailed.`);
    }
    res.redirect(back(req, `/admin/bookings/${rq.booking_id}#requests`));
  });

  router.post('/bookings/:id/cancel', async (req, res) => {
    const b = await svc.getDetailed(db, req.params.id);
    if (!b) return notFound(res, 'Booking');
    if (b.status === 'confirmed' && !canFinance(req.user)) {
      req.flash('error', 'Cancelling a paid booking means deciding its refund – ask the super admin.');
      return res.redirect(`/admin/bookings/${b.id}`);
    }
    const reason = String(req.body.reason || '').trim();
    if (!reason) {
      req.flash('error', 'A cancellation reason is required – it is emailed to the host.');
      return res.redirect(`/admin/bookings/${b.id}#cancel`);
    }
    let refund = 0;
    if (req.body.refund === 'full') refund = b.total_amount;
    else if (req.body.refund === 'partial') refund = money.toMinor(req.body.amount);
    if (!Number.isFinite(refund) || refund < 0) {
      req.flash('error', 'Enter a valid refund amount.');
      return res.redirect(`/admin/bookings/${b.id}#cancel`);
    }
    try {
      const notifyGuests = req.body.notify_guests === 'on';
      const { refundStatus, guestsNotified } = await checkout.cancelBooking(db, b.id, { reason, refundAmount: refund, notifyGuests });
      await audit.log(db, req.user.id, 'booking.cancel', 'booking', b.id,
        `${reason}${refund ? ` · refund ${money.format(refund, b.currency)} (${refundStatus})` : ' · no refund'} · ${notifyGuests ? `${guestsNotified} guest(s) notified` : 'guests not notified'}`);
      req.flash('success', `Booking cancelled${refund ? ` and ${money.format(refund, b.currency)} refund ${refundStatus === 'success' ? 'completed' : 'initiated'}` : ''}. The host has been emailed${guestsNotified ? ` and ${guestsNotified} guest${guestsNotified === 1 ? '' : 's'} notified` : ''}; the night is free again.`);
    } catch (err) {
      if (!(err instanceof svc.BookingError || err instanceof payments.PaymentError)) throw err;
      await audit.log(db, req.user.id, 'booking.cancel_failed', 'booking', b.id, err.message);
      req.flash('error', `Not cancelled: ${err.message}`);
    }
    res.redirect(`/admin/bookings/${b.id}`);
  });

  // Re-check the latest gateway order for a booking stuck in "pending payment".
  router.post('/bookings/:id/verify', async (req, res) => {
    const b = await db.prepare('SELECT * FROM bookings WHERE id = ?').get(req.params.id);
    if (!b) return notFound(res, 'Booking');
    const orders = await db.prepare(`SELECT order_id FROM payments WHERE booking_id = ? AND status = 'created' ORDER BY id DESC`).all(b.id);
    const results = [];
    try {
      for (const o of orders) results.push(`${o.order_id}: ${(await checkout.settleOrder(db, o.order_id)).state}`);
    } catch (err) {
      if (!(err instanceof payments.PaymentError)) throw err;
      results.push(`gateway error – ${err.message}`);
    }
    await audit.log(db, req.user.id, 'booking.verify_payment', 'booking', b.id, results.join('; ') || 'no open orders');
    req.flash('info', results.length ? `Payment check: ${results.join('; ')}` : 'No open payment orders for this booking.');
    res.redirect(`/admin/bookings/${b.id}`);
  });

  router.post('/payments/:id/refund-refresh', requireFinance, async (req, res) => {
    const p = await db.prepare('SELECT * FROM payments WHERE id = ?').get(req.params.id);
    if (!p) return notFound(res, 'Payment');
    try {
      const status = await checkout.refreshRefund(db, p.id);
      req.flash('info', `Refund status: ${status}.`);
    } catch (err) {
      if (!(err instanceof payments.PaymentError)) throw err;
      req.flash('error', `Couldn’t reach Cashfree: ${err.message}`);
    }
    res.redirect(`/admin/bookings/${p.booking_id}`);
  });

  router.post('/payments/:id/refund-retry', requireFinance, async (req, res) => {
    const p = await db.prepare('SELECT * FROM payments WHERE id = ?').get(req.params.id);
    if (!p) return notFound(res, 'Payment');
    // Orphan payments (duplicate/late) that never got refunded have refund_amount 0 – refund in full.
    const amount = p.refund_amount || p.amount;
    try {
      const status = await checkout.refundPayment(db, p.id, amount, p.refund_reason || 'Refund retried by admin');
      await audit.log(db, req.user.id, 'payment.refund', 'booking', p.booking_id, `${p.order_id} · ${money.format(amount, p.currency)} (${status})`);
      req.flash('success', `Refund of ${money.format(amount, p.currency)} ${status === 'success' ? 'completed' : 'initiated'}.`);
    } catch (err) {
      if (!(err instanceof svc.BookingError || err instanceof payments.PaymentError)) throw err;
      req.flash('error', `Refund failed: ${err.message}`);
    }
    res.redirect(`/admin/bookings/${p.booking_id}`);
  });

  // ---------- Payouts ----------
  router.get('/payouts', requireFinance, async (req, res) => {
    const today = svc.todayISO();
    const owed = await db.prepare(
      `SELECT r.id, r.name, r.city, r.payout_name, r.payout_upi, r.payout_account, r.payout_ifsc,
              COUNT(b.id) AS bookings, SUM(b.total_amount - b.platform_fee) AS amount,
              string_agg(b.id::text, ',' ORDER BY b.id) AS booking_ids, MIN(b.event_date) AS oldest
       FROM bookings b JOIN venues v ON v.id = b.venue_id JOIN restaurants r ON r.id = v.restaurant_id
       WHERE b.status = 'confirmed' AND b.event_date < ? AND b.payout_status = 'unpaid'
       GROUP BY r.id ORDER BY oldest`
    ).all(today);
    const upcoming = num(await db.prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(total_amount - platform_fee), 0) AS amount FROM bookings
       WHERE status = 'confirmed' AND event_date >= ? AND payout_status = 'unpaid'`
    ).get(today));
    const history = await db.prepare(
      `SELECT b.payout_ref, MAX(b.payout_at) AS paid_at, r.name, COUNT(*) AS bookings, SUM(b.total_amount - b.platform_fee) AS amount
       FROM bookings b JOIN venues v ON v.id = b.venue_id JOIN restaurants r ON r.id = v.restaurant_id
       WHERE b.payout_status = 'paid' GROUP BY b.payout_ref, r.id ORDER BY paid_at DESC LIMIT 30`
    ).all();
    res.render('admin/payouts', { title: 'Payouts', owed, upcoming, history });
  });

  /**
   * What's owed, as a bank bulk-transfer sheet: one row per restaurant with its payee details. Upload it to the
   * bank (most Indian banks accept these columns, or map them), make the transfers, then "Mark paid" with the UTR.
   */
  router.get('/payouts.csv', requireFinance, async (req, res) => {
    const rows = await db.prepare(
      `SELECT r.id, r.name, r.payout_name, r.payout_account, r.payout_ifsc, r.payout_upi, u.email,
              COUNT(b.id) AS bookings, SUM(b.total_amount - b.platform_fee) AS amount, string_agg(b.id::text, ' ' ORDER BY b.id) AS booking_ids
       FROM bookings b JOIN venues v ON v.id = b.venue_id JOIN restaurants r ON r.id = v.restaurant_id JOIN users u ON u.id = r.owner_id
       WHERE b.status = 'confirmed' AND b.event_date < ? AND b.payout_status = 'unpaid'
       GROUP BY r.id, u.email ORDER BY r.name`
    ).all(svc.todayISO());
    const cols = ['beneficiary_name', 'account_number', 'ifsc', 'upi_id', 'amount_inr', 'narration', 'beneficiary_email', 'restaurant', 'restaurant_id', 'booking_ids', 'check'];
    const lines = [cols.join(',')].concat(rows.map((r) => [
      r.payout_name || r.name, r.payout_account, r.payout_ifsc, r.payout_upi, money.toMajor(r.amount).toFixed(2),
      `IftarParty payout ${r.bookings} booking${r.bookings === 1 ? '' : 's'}`.slice(0, 30), r.email, r.name, r.id, r.booking_ids,
      r.payout_account && r.payout_ifsc ? '' : r.payout_upi ? 'UPI only' : 'MISSING BANK DETAILS',
    ].map(csvCell).join(',')));
    await audit.log(db, req.user.id, 'payout.export', 'restaurant', null, `${rows.length} restaurant(s)`);
    res.type('text/csv').attachment(`iftarparty-payouts-${svc.todayISO()}.csv`).send(`${lines.join('\n')}\n`);
  });

  router.post('/payouts', requireFinance, async (req, res) => {
    const restaurantId = Number(req.body.restaurant_id);
    const reference = String(req.body.reference || '').trim().slice(0, 100);
    const ids = String(req.body.booking_ids || '').split(',').map(Number).filter(Number.isInteger);
    if (!reference) {
      req.flash('error', 'Enter the UTR / transfer reference so the payout can be reconciled.');
      return res.redirect('/admin/payouts');
    }
    // Only mark the exact bookings shown on screen, and only if still eligible.
    const placeholders = ids.map(() => '?').join(',') || 'NULL';
    const info = await db.prepare(
      `UPDATE bookings SET payout_status = 'paid', payout_ref = ?, payout_at = ts_now()
       WHERE id IN (${placeholders}) AND status = 'confirmed' AND payout_status = 'unpaid' AND event_date < ?
         AND venue_id IN (SELECT id FROM venues WHERE restaurant_id = ?)`
    ).run(reference, ...ids, svc.todayISO(), restaurantId);
    await audit.log(db, req.user.id, 'payout.mark_paid', 'restaurant', restaurantId, `${info.changes} booking(s) · ref ${reference}`);
    if (info.changes) {
      const paidIds = (await db.prepare(
        `SELECT id FROM bookings WHERE payout_ref = ? AND payout_status = 'paid' AND venue_id IN (SELECT id FROM venues WHERE restaurant_id = ?)
           AND id IN (${placeholders})`
      ).all(reference, restaurantId, ...ids)).map((x) => x.id);
      await notifications.payoutSent(db, restaurantId, reference, paidIds);
    }
    req.flash('success', `Marked ${info.changes} booking${info.changes === 1 ? '' : 's'} as paid out (ref ${reference})${info.changes ? '; the restaurant has been emailed' : ''}.`);
    res.redirect('/admin/payouts');
  });

  // ---------- Users ----------
  router.get('/users', async (req, res) => {
    const q = req.query;
    const where = ['1 = 1'];
    const params = [];
    if (['host', 'restaurant', 'admin'].includes(q.role)) { where.push('u.role = ?'); params.push(q.role); }
    if (['active', 'suspended'].includes(q.status)) { where.push('u.status = ?'); params.push(q.status); }
    if (q.q?.trim()) {
      where.push(`(u.name ILIKE ? ESCAPE '\\' OR u.email ILIKE ? ESCAPE '\\' OR u.phone ILIKE ? ESCAPE '\\')`);
      params.push(...Array(3).fill(like(q.q)));
    }
    const page = pageOf(q);
    const base = `FROM users u WHERE ${where.join(' AND ')}`;
    const total = (await db.prepare(`SELECT COUNT(*) n ${base}`).get(...params)).n;
    const rows = await db.prepare(
      `SELECT u.id, u.name, u.email, u.phone, u.role, u.status, u.created_at,
              (SELECT COUNT(*) FROM bookings b WHERE b.host_id = u.id AND b.status = 'confirmed') AS bookings,
              (SELECT id FROM restaurants r WHERE r.owner_id = u.id) AS restaurant_id
       ${base} ORDER BY u.id DESC LIMIT ? OFFSET ?`
    ).all(...params, PAGE_SIZE, (page - 1) * PAGE_SIZE);
    res.render('admin/users', { title: 'Users', rows, q, page, pages: pages(total), total });
  });

  // Admin access: grant by email (an existing host is promoted; otherwise a Google sign-in-only admin
  // account is created for that address), and revoke (never yourself, never the last admin).
  router.post('/admins', async (req, res) => {
    const email = normalizeEmail(req.body.email);
    const name = String(req.body.name || '').trim().slice(0, 120);
    if (!email) {
      req.flash('error', 'Enter a valid email address for the new admin.');
      return res.redirect('/admin/users?role=admin');
    }
    const existing = await db.prepare('SELECT * FROM users WHERE lower(email) = ?').get(email);
    if (existing?.role === 'admin') {
      req.flash('info', `${email} is already an admin.`);
    } else if (existing?.role === 'restaurant') {
      req.flash('error', `${email} is a restaurant owner's account. Use a different email for admin access.`);
    } else if (existing) {
      await db.prepare(`UPDATE users SET role = 'admin', status = 'active' WHERE id = ?`).run(existing.id);
      await audit.log(db, req.user.id, 'admin.grant', 'user', existing.id, `${email} (was host)`);
      req.flash('success', `${existing.name} (${email}) is now an admin. They sign in as usual.`);
    } else {
      const id = Number((await db.prepare(`INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, '', 'admin')`)
        .run(name || email.split('@')[0], email)).lastInsertRowid);
      await audit.log(db, req.user.id, 'admin.grant', 'user', id, `${email} (new account)`);
      req.flash('success', `${email} is now an admin. They sign in with “Continue with Google” using that address.`);
    }
    res.redirect('/admin/users?role=admin');
  });

  router.post('/users/:id/revoke-admin', async (req, res) => {
    const u = await db.prepare(`SELECT * FROM users WHERE id = ? AND role = 'admin'`).get(req.params.id);
    if (!u) return notFound(res, 'Admin');
    const admins = (await db.prepare(`SELECT COUNT(*) n FROM users WHERE role = 'admin' AND status = 'active'`).get()).n;
    if (u.id === req.user.id) req.flash('error', 'You can’t remove your own admin access.');
    else if (config.superAdminEmail && String(u.email).toLowerCase() === config.superAdminEmail) req.flash('error', 'The super admin can’t be removed here.');
    else if (admins <= 1) req.flash('error', 'Keep at least one admin.');
    else {
      await db.prepare(`UPDATE users SET role = 'host' WHERE id = ?`).run(u.id);
      await audit.log(db, req.user.id, 'admin.revoke', 'user', u.id, u.email);
      req.flash('success', `${u.email} is no longer an admin.`);
    }
    res.redirect('/admin/users?role=admin');
  });

  router.post('/users/:id/status', async (req, res) => {
    const u = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
    if (!u) return notFound(res, 'User');
    const status = req.body.status === 'suspended' ? 'suspended' : 'active';
    if (u.role === 'admin') {
      req.flash('error', 'Admin accounts can’t be suspended from the portal. Use the command line.');
    } else {
      await db.prepare('UPDATE users SET status = ? WHERE id = ?').run(status, u.id);
      await audit.log(db, req.user.id, `user.${status === 'suspended' ? 'suspend' : 'reactivate'}`, 'user', u.id, `${u.email}${req.body.note ? ` · ${req.body.note}` : ''}`);
      req.flash('success', `${u.name} is ${status === 'suspended' ? 'suspended and signed out' : 'active again'}.`);
    }
    res.redirect(back(req, '/admin/users'));
  });

  // ---------- Messages ----------
  router.get('/messages', async (req, res) => {
    const q = req.query;
    const where = ['1 = 1'];
    const params = [];
    if (['failed', 'sent', 'delivered', 'read', 'logged'].includes(q.status)) { where.push('ml.status = ?'); params.push(q.status); }
    if (['email', 'whatsapp'].includes(q.channel)) { where.push('ml.channel = ?'); params.push(q.channel); }
    if (MESSAGE_KINDS.includes(q.kind)) { where.push('ml.kind = ?'); params.push(q.kind); }
    const page = pageOf(q);
    const base = `FROM message_log ml LEFT JOIN guests g ON g.id = ml.guest_id LEFT JOIN bookings b ON b.id = COALESCE(ml.booking_id, g.booking_id) WHERE ${where.join(' AND ')}`;
    const total = (await db.prepare(`SELECT COUNT(*) n ${base}`).get(...params)).n;
    const rows = await db.prepare(
      `SELECT ml.*, g.name AS guest_name, b.id AS booking_id, b.title, b.event_date, b.status AS booking_status ${base} ORDER BY ml.id DESC LIMIT ? OFFSET ?`
    ).all(...params, PAGE_SIZE, (page - 1) * PAGE_SIZE);
    const health = await db.prepare(
      `SELECT channel, status, COUNT(*) AS n FROM message_log WHERE created_at >= ts_now('-7 days') GROUP BY channel, status`
    ).all();
    res.render('admin/messages', { title: 'Messages', kinds: MESSAGE_KINDS, rows, q, page, pages: pages(total), total, health });
  });

  router.post('/guests/:id/resend', async (req, res) => {
    const g = await db.prepare('SELECT * FROM guests WHERE id = ?').get(req.params.id);
    if (!g) return notFound(res, 'Guest');
    const b = await svc.getDetailed(db, g.booking_id);
    if (b.status !== 'confirmed' || b.event_date < svc.todayISO()) {
      req.flash('error', 'That party is no longer active.');
    } else {
      await invites.sendInvites(db, b, g.id);
      await audit.log(db, req.user.id, 'guest.resend', 'booking', b.id, g.name);
      req.flash('success', `Invite re-sent to ${g.name}.`);
    }
    res.redirect(back(req, '/admin/messages?status=failed'));
  });

  // ---------- Reviews moderation ----------
  router.get('/reviews', async (req, res) => {
    const q = req.query;
    const status = ['pending', 'approved', 'rejected', 'all'].includes(q.status) ? q.status : 'pending';
    const where = [];
    const params = [];
    if (status === 'pending') where.push(`(rv.status = 'pending' OR rv.reply_status = 'pending')`);
    else if (status !== 'all') { where.push('rv.status = ?'); params.push(status); }
    if (q.q?.trim()) {
      where.push(`(r.name ILIKE ? ESCAPE '\\' OR u.email ILIKE ? ESCAPE '\\' OR rv.body ILIKE ? ESCAPE '\\')`);
      params.push(...Array(3).fill(like(q.q)));
    }
    const page = pageOf(q);
    const base = `FROM reviews rv JOIN users u ON u.id = rv.host_id JOIN restaurants r ON r.id = rv.restaurant_id
                  JOIN venues v ON v.id = rv.venue_id JOIN bookings b ON b.id = rv.booking_id
                  ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;
    const total = (await db.prepare(`SELECT COUNT(*) n ${base}`).get(...params)).n;
    const rows = await db.prepare(
      `SELECT rv.*, u.name AS host_name, u.email AS host_email, r.name AS restaurant_name, v.name AS venue_name, b.event_date,
              (SELECT COUNT(*) FROM reviews x WHERE x.host_id = rv.host_id) AS host_reviews
       ${base} ORDER BY rv.updated_at ASC, rv.id ASC LIMIT ? OFFSET ?`
    ).all(...params, PAGE_SIZE, (page - 1) * PAGE_SIZE);
    res.render('admin/reviews', { title: 'Reviews', rows, q: { ...q, status }, page, pages: pages(total), total });
  });

  router.post('/reviews/:id/moderate', async (req, res) => {
    try {
      const status = await reviews.moderate(db, Number(req.params.id), { decision: req.body.decision, note: req.body.note });
      await audit.log(db, req.user.id, `review.${status}`, 'review', Number(req.params.id), req.body.note || '');
      req.flash('success', `Review ${status}.`);
    } catch (err) {
      if (!(err instanceof reviews.ReviewError)) throw err;
      req.flash('error', err.message);
    }
    res.redirect(back(req, '/admin/reviews'));
  });

  router.post('/reviews/:id/reply-moderate', async (req, res) => {
    try {
      const status = await reviews.moderateReply(db, Number(req.params.id), { decision: req.body.decision, note: req.body.note });
      await audit.log(db, req.user.id, `review_reply.${status}`, 'review', Number(req.params.id), req.body.note || '');
      req.flash('success', `Reply ${status}.`);
    } catch (err) {
      if (!(err instanceof reviews.ReviewError)) throw err;
      req.flash('error', err.message);
    }
    res.redirect(back(req, '/admin/reviews'));
  });

  // ---------- Settings & audit ----------
  /** Every table as JSON, read inside one transaction so the snapshot is consistent. */
  router.get('/backup', requireFinance, async (req, res) => {
    const { transaction } = require('../db');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const dump = await transaction(db, async () => {
      const tables = await db.prepare(
        `SELECT tablename FROM pg_tables WHERE schemaname = current_schema() ORDER BY tablename`
      ).all();
      const out = { exported_at: new Date().toISOString(), tables: {} };
      for (const { tablename } of tables) {
        out.tables[tablename] = await db.prepare(`SELECT * FROM "${tablename.replace(/"/g, '""')}"`).all();
      }
      return out;
    });
    await audit.log(db, req.user.id, 'database.backup', 'system', 0, `${Object.keys(dump.tables).length} tables`);
    res.attachment(`iftarparty-${stamp}.json`).type('application/json').send(JSON.stringify(dump));
  });

  const settingsView = async (extra) => ({
    title: 'Settings', live: payments.isLive(), wa: require('../services/notify').whatsappProvider(),
    waTemplates: require('../services/notify').whatsappProvider() === 'aisensy'
      ? [config.whatsapp.aisensy.inviteCampaign, config.whatsapp.aisensy.cancelCampaign]
      : [config.whatsapp.templateName, config.whatsapp.cancelTemplateName],
    waWebhook: Boolean(config.whatsapp.appSecret && config.whatsapp.verifyToken),
    fee: await settings.feePercent(db), minDishes: await settings.minPackageDishes(db), includedMinutes: await settings.includedMinutes(db),
    errors: [], ...extra,
  });

  router.get('/settings', async (req, res) => {
    res.render('admin/settings', await settingsView());
  });

  // One-off delivery check for the WhatsApp integration: the invitation template with sample values.
  // ---------- System check ----------
  const systemcheck = require('../services/systemcheck');
  router.get('/system', async (req, res) => {
    const result = await systemcheck.runAll(db);
    res.render('admin/system', { title: 'System check', ...result, waTests: systemcheck.whatsappTests(), waTable: systemcheck.whatsappTable(), notify: require('../services/notify') });
  });

  router.post('/system/email-test', async (req, res) => {
    const to = normalizeEmail(req.body.email) || req.user.email;
    const r = await notifications.email(db, {
      to, kind: 'account', subject: 'IftarParty test email',
      eyebrow: 'System check', heading: 'Email is working',
      paragraphs: [`This test was sent from ${config.baseUrl} by ${req.user.name} at ${new Date().toISOString()}.`, 'If it landed in spam, mark it “Not spam” and check your domain’s SPF and DKIM records for the sending server.'],
    });
    await audit.log(db, req.user.id, 'system.email_test', 'settings', null, `${to}: ${r.status}${r.detail ? ` – ${String(r.detail).slice(0, 200)}` : ''}`);
    if (r.status === 'sent') req.flash('success', `Test email sent to ${to}. Check the inbox (and spam).`);
    else if (r.status === 'logged') req.flash('info', 'SMTP isn’t configured, so the test was only written to the log.');
    else req.flash('error', `Test email failed: ${r.detail || r.status}`);
    res.redirect('/admin/system#email');
  });

  router.post('/system/whatsapp-test', async (req, res) => {
    const notify = require('../services/notify');
    const phone = normalizePhone(req.body.phone);
    const t = systemcheck.whatsappTests().find((x) => x.key === req.body.kind);
    if (!phone || !t) {
      req.flash('error', 'Enter a valid mobile number and choose a message.');
      return res.redirect('/admin/system#whatsapp');
    }
    if (!notify.whatsappEnabled()) {
      req.flash('error', 'WhatsApp is not configured, so nothing was sent.');
      return res.redirect('/admin/system#whatsapp');
    }
    const r = await notify.sendWhatsApp({
      to: phone, name: req.user.name, params: t.params(String(req.user.name || 'Admin').split(' ')[0]),
      previewText: `IftarParty test: ${t.label}`, template: t.template, campaign: t.campaign,
    });
    await audit.log(db, req.user.id, 'whatsapp.test', 'settings', null, `${t.key} → ${phone.slice(0, -4)}XXXX: ${r.status}${r.detail ? ` – ${String(r.detail).slice(0, 200)}` : ''}`);
    if (r.status === 'sent') req.flash('success', `${t.label} test sent to ${phone}. Check WhatsApp on that phone – if nothing arrives, the ${notify.whatsappProvider() === 'aisensy' ? `AiSensy campaign “${t.campaign}” isn’t Live or its template differs` : `template “${t.template}” isn’t approved`}.`);
    else req.flash('error', `${t.label} test not sent: ${r.detail || r.status}`);
    res.redirect('/admin/system#whatsapp');
  });

  router.post('/settings/whatsapp-test', async (req, res) => {
    const notify = require('../services/notify');
    const phone = normalizePhone(req.body.phone);
    if (!phone) {
      req.flash('error', 'Enter a valid mobile number for the test.');
      return res.redirect('/admin/settings');
    }
    if (!notify.whatsappEnabled()) {
      req.flash('error', 'WhatsApp is not configured, so nothing was sent.');
      return res.redirect('/admin/settings');
    }
    const name = String(req.user.name || 'Admin').split(' ')[0];
    const r = await notify.sendWhatsApp({
      to: phone, name: req.user.name,
      params: [name, 'IftarParty test invitation', 'Friday, 20 February 2026, 6:00 PM – 7:30 PM', 'Test venue, IftarParty', `${config.baseUrl}/`],
      previewText: 'IftarParty WhatsApp test',
    });
    await audit.log(db, req.user.id, 'whatsapp.test', 'settings', null, `${phone.slice(0, -4)}XXXX: ${r.status}${r.detail ? ` – ${String(r.detail).slice(0, 200)}` : ''}`);
    if (r.status === 'sent') req.flash('success', `Test sent to ${phone} (${r.detail || 'accepted'}). Check WhatsApp on that phone.`);
    else req.flash('error', `Test not sent: ${r.detail || r.status}`);
    res.redirect('/admin/settings');
  });

  router.post('/settings', async (req, res) => {
    const fee = canFinance(req.user) && req.body.platform_fee_percent !== undefined ? Number(req.body.platform_fee_percent) : await settings.feePercent(db);
    // Each field is optional so older forms/scripts can update one setting at a time.
    const minDishes = req.body.min_package_dishes === undefined ? await settings.minPackageDishes(db) : Number(req.body.min_package_dishes);
    const minutes = req.body.included_minutes === undefined ? await settings.includedMinutes(db) : Number(req.body.included_minutes);
    const errors = [];
    if (!Number.isFinite(fee) || fee < 0 || fee > 30) errors.push('Platform fee must be between 0 and 30%.');
    if (!Number.isInteger(minDishes) || minDishes < 1 || minDishes > 30) errors.push('Minimum dishes per package must be a whole number from 1 to 30.');
    if (!Number.isInteger(minutes) || minutes < 30 || minutes > 360 || minutes % 30) errors.push('Included time must be 30 to 360 minutes, in steps of 30.');
    if (errors.length) {
      return res.status(422).render('admin/settings', await settingsView({
        fee: req.body.platform_fee_percent, minDishes: req.body.min_package_dishes, includedMinutes: req.body.included_minutes, errors,
      }));
    }
    const before = { fee: await settings.feePercent(db), min: await settings.minPackageDishes(db), minutes: await settings.includedMinutes(db) };
    await settings.set(db, 'platform_fee_percent', Math.round(fee * 100) / 100);
    await settings.set(db, 'min_package_dishes', minDishes);
    await settings.set(db, 'included_minutes', minutes);
    await audit.log(db, req.user.id, 'settings.update', 'settings', null,
      `platform_fee_percent ${before.fee} → ${fee}; min_package_dishes ${before.min} → ${minDishes}; included_minutes ${before.minutes} → ${minutes}`);
    req.flash('success', 'Settings saved. New bookings use the updated values; existing bookings keep theirs.');
    res.redirect('/admin/settings');
  });

  router.get('/audit', async (req, res) => {
    const page = pageOf(req.query);
    // Money actions (payouts, refunds, exports, backups) are listed for the super admin only.
    const hide = canFinance(req.user) ? '' : `WHERE a.action NOT LIKE 'payout.%' AND a.action NOT IN ('payment.refund', 'database.backup', 'booking.cancel', 'booking.cancel_failed')`;
    const total = (await db.prepare(`SELECT COUNT(*) n FROM admin_actions a ${hide}`).get()).n;
    const rows = await db.prepare(
      `SELECT a.*, u.name AS admin_name FROM admin_actions a LEFT JOIN users u ON u.id = a.admin_id ${hide} ORDER BY a.id DESC LIMIT ? OFFSET ?`
    ).all(PAGE_SIZE, (page - 1) * PAGE_SIZE);
    res.render('admin/audit', { title: 'Audit log', rows, q: req.query, page, pages: pages(total), total });
  });

  return router;
};
