'use strict';
const express = require('express');
const config = require('../config');
const { transaction } = require('../db');
const { requireAuth, requireFinance, canFinance, isSuperAdmin } = require('../middleware/auth');
const svc = require('../services/bookings');
const checkout = require('../services/checkout');
const payments = require('../services/payments');
const invites = require('../services/invites');
const settings = require('../services/settings');
const audit = require('../services/audit');
const fees = require('../services/fees');
const money = require('../services/money');
const reviews = require('../services/reviews');
const unclaimed = require('../services/unclaimed');
const waitlist = require('../services/waitlist');
const sunset = require('../services/sunset');
const notifications = require('../services/notifications');
const accounts = require('../services/accounts');
const coupons = require('../services/coupons');
const { normalizeEmail, normalizePhone } = require('../services/guestlist');

const PAGE_SIZE = 25;
/** Admin roles. The super admin (SUPER_ADMIN_EMAIL) always has full access and sets the others. */
const ADMIN_ROLES = {
  ops: { label: 'Operations', blurb: 'Runs bookings, restaurants, reviews and people. No money pages.' },
  support: { label: 'Support', blurb: 'Sees everything except money. Can reply to host requests, resend invites and write notes – nothing else.' },
  finance: { label: 'Finance', blurb: 'Operations plus payouts, statements, refunds, coupons and revenue.' },
};
// What a Support admin may still do.
const SUPPORT_POSTS = [/^\/notes$/, /^\/notes\/\d+\/delete$/, /^\/requests\/\d+\/resolve$/, /^\/guests\/\d+\/resend$/];
const RESTAURANT_STATUSES = ['unclaimed', 'pending', 'approved', 'rejected', 'suspended'];
const BOOKING_STATUSES = ['confirmed', 'pending_payment', 'cancelled', 'expired'];
const MESSAGE_KINDS = ['invite', 'cancellation', 'reminder', 'confirmation', 'new_booking', 'restaurant_status', 'request', 'payout', 'account', 'review', 'waitlist', 'alert', 'broadcast'];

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
    res.locals.adminSection = /^\/messages\/(setup|preview)/.test(req.path) ? 'msgsetup' : req.path.split('/')[1] || 'overview';
    res.locals.pendingCount = (await db.prepare(`SELECT COUNT(*) n FROM restaurants WHERE status = 'pending'`).get()).n;
    res.locals.reviewQueue = (await db.prepare(`SELECT COUNT(*) n FROM reviews WHERE status = 'pending' OR reply_status = 'pending'`).get()).n;
    res.locals.requestQueue = (await db.prepare(`SELECT COUNT(*) n FROM booking_requests WHERE status = 'open'`).get()).n;
    // Everything waiting on an admin, shown as one badge on Inbox.
    res.locals.inboxCount = Number(res.locals.pendingCount) + Number(res.locals.reviewQueue) + Number(res.locals.requestQueue);
    // The admin is its own app: no public header or footer, its own stylesheet and script.
    res.locals.bare = true;
    res.locals.adminApp = true;
    res.locals.ADMIN_ROLES = ADMIN_ROLES;
    res.locals.isSuperAdmin = isSuperAdmin(req.user);
    const theSuper = Boolean(config.superAdminEmail) && String(req.user.email).toLowerCase() === config.superAdminEmail;
    res.locals.adminRoleLabel = theSuper || !config.superAdminEmail ? 'Super admin' : (ADMIN_ROLES[req.user.admin_role] || ADMIN_ROLES.ops).label;
    // Support admins look but don't touch (beyond replies, invites and notes).
    if (req.method === 'POST' && req.user.admin_role === 'support' && !theSuper && !SUPPORT_POSTS.some((r) => r.test(req.path))) {
      req.flash('error', 'Your admin role (Support) can see this but not change it. Ask the super admin.');
      let to = '/admin';
      try { const ref = new URL(req.get('referer') || ''); if (ref.pathname.startsWith('/admin')) to = `${ref.pathname}${ref.search}`; } catch { /* keep /admin */ }
      return res.redirect(303, to);
    }
    next();
  });

  const back = (req, fallback) => {
    const to = req.body?.back;
    return typeof to === 'string' && to.startsWith('/admin') ? to : fallback;
  };
  const NOTE_TYPES = ['booking', 'user', 'restaurant'];
  const notesFor = (type, id) => db.prepare(
    `SELECT n.*, u.name AS admin_name FROM admin_notes n LEFT JOIN users u ON u.id = n.admin_id
     WHERE n.entity_type = ? AND n.entity_id = ? ORDER BY n.id DESC`
  ).all(type, id);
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
        href: `/admin/users/${u.id}` })) },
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
      needsLocation: !sunset.placeCoords(r) && !sunset.isKnownCity(r.city), notes: await notesFor('restaurant', r.id), fee: await fees.latest(db, r.id) });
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

  // Send the current listing-status email and WhatsApp again (e.g. after a WhatsApp outage).
  router.post('/restaurants/:id/fee-waive', async (req, res) => {
    const r = await db.prepare('SELECT * FROM restaurants WHERE id = ?').get(req.params.id);
    if (!r) return notFound(res, 'Restaurant');
    await db.prepare('UPDATE restaurants SET fee_waived = 1 WHERE id = ? AND fee_paid_at IS NULL').run(r.id);
    await audit.log(db, req.user.id, 'restaurant.fee_waive', 'restaurant', r.id, money.format(r.fee_due));
    req.flash('success', `Onboarding fee waived for ${r.name}.`);
    res.redirect(`/admin/restaurants/${r.id}`);
  });

  router.post('/restaurants/:id/status-resend', async (req, res) => {
    const r = await db.prepare('SELECT * FROM restaurants WHERE id = ?').get(req.params.id);
    if (!r) return notFound(res, 'Restaurant');
    const out = await notifications.restaurantStatus(db, r.id, r.status, r.status_note || '');
    await audit.log(db, req.user.id, 'restaurant.status_resend', 'restaurant', r.id, r.status);
    req.flash(out ? 'success' : 'error', out ? `The “${r.status}” notice was sent again to ${r.name} by email and WhatsApp. Check WhatsApp health for the result.` : 'There’s no notice for this status.');
    res.redirect(`/admin/restaurants/${r.id}`);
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
      guests: await db.prepare(
        `SELECT * FROM guests WHERE booking_id = ?
         ORDER BY CASE rsvp_status WHEN 'yes' THEN 0 WHEN 'maybe' THEN 1 WHEN 'pending' THEN 2 ELSE 3 END, name`
      ).all(b.id),
      notes: await notesFor('booking', b.id),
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
      `SELECT u.id, u.name, u.email, u.phone, u.role, u.admin_role, u.status, u.created_at,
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
    const q = req.query;
    const page = pageOf(q);
    const where = ['1 = 1'];
    const params = [];
    // Money actions (payouts, refunds, exports, backups) are listed for the super admin only.
    if (!canFinance(req.user)) where.push(`a.action NOT LIKE 'payout.%' AND a.action NOT IN ('payment.refund', 'database.backup', 'booking.cancel', 'booking.cancel_failed')`);
    if (/^\d+$/.test(q.admin || '')) { where.push('a.admin_id = ?'); params.push(Number(q.admin)); }
    if (/^[a-z_]+$/.test(q.area || '')) { where.push(`a.action LIKE ? ESCAPE '\\'`); params.push(`${q.area.replace(/_/g, '\\_')}.%`); }
    if (/^[a-z_]+$/.test(q.type || '')) { where.push('a.entity_type = ?'); params.push(q.type); }
    if (/^\d+$/.test(q.id || '')) { where.push('a.entity_id = ?'); params.push(Number(q.id)); }
    if (svc.isValidDate(q.from)) { where.push('a.created_at >= ?'); params.push(q.from); }
    if (svc.isValidDate(q.to)) { where.push('a.created_at < ?'); params.push(svc.addDays(q.to, 1)); }
    if (q.q?.trim()) { where.push(`(a.detail ILIKE ? ESCAPE '\\' OR a.action ILIKE ? ESCAPE '\\')`); params.push(like(q.q), like(q.q)); }
    const base = `FROM admin_actions a LEFT JOIN users u ON u.id = a.admin_id WHERE ${where.join(' AND ')}`;
    const total = (await db.prepare(`SELECT COUNT(*) n ${base}`).get(...params)).n;
    const rows = await db.prepare(`SELECT a.*, u.name AS admin_name ${base} ORDER BY a.id DESC LIMIT ? OFFSET ?`).all(...params, PAGE_SIZE, (page - 1) * PAGE_SIZE);
    const admins = await db.prepare(`SELECT DISTINCT u.id, u.name FROM admin_actions a JOIN users u ON u.id = a.admin_id ORDER BY u.name`).all();
    const areas = (await db.prepare(`SELECT DISTINCT split_part(action, '.', 1) AS area FROM admin_actions ORDER BY 1`).all()).map((r) => r.area);
    const types = (await db.prepare(`SELECT DISTINCT entity_type FROM admin_actions ORDER BY 1`).all()).map((r) => r.entity_type);
    res.render('admin/audit', { title: 'Audit log', rows, q, page, pages: pages(total), total, admins, areas, types });
  });

  // ---------- Notes (private to admins) ----------
  router.post('/notes', async (req, res) => {
    const type = req.body.entity_type;
    const id = Number.parseInt(req.body.entity_id, 10);
    const body = String(req.body.body || '').trim().slice(0, 2000);
    const fallback = type === 'user' ? `/admin/users/${id}` : type === 'restaurant' ? `/admin/restaurants/${id}` : `/admin/bookings/${id}`;
    if (!NOTE_TYPES.includes(type) || !Number.isInteger(id)) return res.redirect('/admin');
    const table = { booking: 'bookings', user: 'users', restaurant: 'restaurants' }[type];
    if (!await db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id)) return notFound(res, type[0].toUpperCase() + type.slice(1));
    if (!body) req.flash('error', 'Write something first.');
    else {
      await db.prepare('INSERT INTO admin_notes (entity_type, entity_id, admin_id, body) VALUES (?, ?, ?, ?)').run(type, id, req.user.id, body);
      req.flash('success', 'Note added.');
    }
    res.redirect(back(req, `${fallback}#notes`));
  });

  router.post('/notes/:id/delete', async (req, res) => {
    const n = await db.prepare('SELECT * FROM admin_notes WHERE id = ?').get(req.params.id);
    if (!n) return notFound(res, 'Note');
    if (n.admin_id !== req.user.id && !canFinance(req.user)) req.flash('error', 'Only the person who wrote a note can delete it.');
    else {
      await db.prepare('DELETE FROM admin_notes WHERE id = ?').run(n.id);
      req.flash('success', 'Note deleted.');
    }
    res.redirect(back(req, '/admin'));
  });

  // ---------- Calendar ----------
  router.get('/calendar', async (req, res) => {
    const today = svc.todayISO();
    const day = svc.isValidDate(req.query.day) ? req.query.day : null;
    const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(req.query.month || '') ? req.query.month : (day || today).slice(0, 7);
    const first = `${month}-01`;
    // Weeks start on Monday; the grid shows whole weeks around the month.
    const lead = (new Date(`${first}T00:00:00Z`).getUTCDay() + 6) % 7;
    const gridStart = svc.addDays(first, -lead);
    const nextMonth = svc.addDays(first, 32).slice(0, 7);
    const monthEnd = svc.addDays(`${nextMonth}-01`, -1);
    const tail = 6 - ((new Date(`${monthEnd}T00:00:00Z`).getUTCDay() + 6) % 7);
    const gridEnd = svc.addDays(monthEnd, tail);
    const restaurantId = /^\d+$/.test(req.query.restaurant || '') ? Number(req.query.restaurant) : null;
    const rf = restaurantId ? 'AND v.restaurant_id = ?' : '';
    const rp = restaurantId ? [restaurantId] : [];
    await svc.expireStaleHolds(db);
    const rows = await db.prepare(
      `SELECT b.id, b.title, b.event_date, b.arrival_time, b.session, b.status, b.guest_count, v.name AS venue_name, r.name AS restaurant_name, r.id AS restaurant_id,
              u.name AS host_name, u.phone AS host_phone,
              (SELECT COUNT(*) FROM guests g WHERE g.booking_id = b.id AND g.rsvp_status = 'yes') AS yes,
              (SELECT COUNT(*) FROM guests g WHERE g.booking_id = b.id) AS invited
       FROM bookings b JOIN venues v ON v.id = b.venue_id JOIN restaurants r ON r.id = v.restaurant_id JOIN users u ON u.id = b.host_id
       WHERE b.event_date BETWEEN ? AND ? AND b.status IN ('confirmed', 'pending_payment') ${rf}
       ORDER BY b.event_date, b.arrival_time, b.id`
    ).all(gridStart, gridEnd, ...rp);
    const closed = await db.prepare(
      `SELECT c.date, r.name AS restaurant_name, v.name AS venue_name FROM closed_dates c JOIN restaurants r ON r.id = c.restaurant_id
       LEFT JOIN venues v ON v.id = c.venue_id WHERE c.date BETWEEN ? AND ? ${restaurantId ? 'AND c.restaurant_id = ?' : ''}`
    ).all(gridStart, gridEnd, ...rp);
    const days = [];
    for (let d = gridStart; d <= gridEnd; d = svc.addDays(d, 1)) {
      days.push({ date: d, inMonth: d.slice(0, 7) === month, bookings: rows.filter((b) => b.event_date === d), closed: closed.filter((c) => c.date === d), maghrib: sunset.maghrib(d, 'Hyderabad') });
    }
    const confirmed = rows.filter((b) => b.status === 'confirmed' && b.event_date.slice(0, 7) === month);
    const restaurants = await db.prepare(`SELECT id, name FROM restaurants WHERE status = 'approved' ORDER BY name`).all();
    res.render('admin/calendar', {
      title: 'Calendar', days, month, today, day, restaurantId, restaurants,
      prev: svc.addDays(first, -1).slice(0, 7), next: nextMonth,
      selected: day ? days.find((x) => x.date === day) || { date: day, bookings: [], closed: [], maghrib: sunset.maghrib(day, 'Hyderabad') } : null,
      stats: { bookings: confirmed.length, guests: confirmed.reduce((n, b) => n + Number(b.guest_count), 0), busiest: Math.max(0, ...days.filter((x) => x.inMonth).map((x) => x.bookings.length)) },
    });
  });

  // ---------- Booking changes ----------
  router.post('/bookings/:id/move', async (req, res) => {
    const before = await svc.getDetailed(db, req.params.id);
    if (!before) return notFound(res, 'Booking');
    try {
      const moved = await svc.moveBooking(db, before.id, String(req.body.date || ''));
      const b = await svc.getDetailed(db, before.id);
      const note = String(req.body.note || '').trim().slice(0, 500);
      let told = '';
      if (req.body.notify === 'on') {
        const when = `${require('../services/format').longDate(b.event_date)}, ${require('../services/format').timeRange(b.arrival_time, b.duration_minutes)}`;
        const rest = await db.prepare(
          `SELECT u.email, u.name FROM restaurants r JOIN users u ON u.id = r.owner_id WHERE r.id = ?`
        ).get(b.restaurant_id);
        const common = { kind: 'request', bookingId: b.id, eyebrow: 'Date changed', heading: b.title, rows: [['Venue', `${b.venue_name}, ${b.restaurant_name}`], ['New date', when], ['Was', require('../services/format').longDate(moved.from)]] };
        await notifications.email(db, { ...common, to: b.host_email, subject: `New date for ${b.title}`,
          paragraphs: [`Assalamu Alaikum ${b.host_name.split(/\s+/)[0]},`, `Your Iftar has moved to ${when}. Your guests’ invitation links now show the new date.`, ...(note ? [note] : [])],
          button: { label: 'View your booking', url: `${config.baseUrl}/bookings/${b.id}` } });
        if (rest) await notifications.email(db, { ...common, to: rest.email, subject: `Booking #${b.id} moved to ${b.event_date}`,
          paragraphs: [`${b.title} (${b.guest_count} guests) has moved to ${when}.`, ...(note ? [note] : [])],
          button: { label: 'Open your dashboard', url: `${config.baseUrl}/restaurant` } });
        told = ' The host and restaurant have been emailed.';
      }
      await audit.log(db, req.user.id, 'booking.move', 'booking', b.id, `${moved.from} → ${moved.to} (${moved.arrival})${note ? ` · ${note}` : ''}`);
      req.flash('success', `Moved to ${b.event_date}, starting ${moved.arrival}.${told}`);
    } catch (err) {
      if (!(err instanceof svc.BookingError)) throw err;
      req.flash('error', `Not moved: ${err.message}`);
    }
    res.redirect(`/admin/bookings/${before.id}`);
  });

  router.post('/bookings/:id/edit', async (req, res) => {
    const b = await db.prepare('SELECT * FROM bookings WHERE id = ?').get(req.params.id);
    if (!b) return notFound(res, 'Booking');
    const title = String(req.body.title || '').trim().slice(0, 120);
    if (!title) {
      req.flash('error', 'The party needs a name.');
      return res.redirect(`/admin/bookings/${b.id}#edit`);
    }
    const show = req.body.show_guest_list === 'on' ? 1 : 0;
    await db.prepare('UPDATE bookings SET title = ?, show_guest_list = ? WHERE id = ?').run(title, show, b.id);
    const changes = [title !== b.title && `title “${b.title}” → “${title}”`, show !== Number(b.show_guest_list) && `guest list ${show ? 'shown' : 'hidden'}`].filter(Boolean);
    if (changes.length) await audit.log(db, req.user.id, 'booking.edit', 'booking', b.id, changes.join('; '));
    req.flash('success', changes.length ? 'Booking updated.' : 'Nothing changed.');
    res.redirect(`/admin/bookings/${b.id}`);
  });

  // ---------- People ----------
  router.get('/users/:id', async (req, res) => {
    const u = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
    if (!u) return notFound(res, 'User');
    const bookings = await db.prepare(
      `SELECT b.*, v.name AS venue_name, r.name AS restaurant_name,
              (SELECT COUNT(*) FROM guests g WHERE g.booking_id = b.id) AS invited,
              (SELECT COUNT(*) FROM guests g WHERE g.booking_id = b.id AND g.rsvp_status = 'yes') AS yes
       FROM bookings b JOIN venues v ON v.id = b.venue_id JOIN restaurants r ON r.id = v.restaurant_id
       WHERE b.host_id = ? ORDER BY b.event_date DESC, b.id DESC LIMIT 50`
    ).all(u.id);
    const restaurant = await db.prepare('SELECT id, name, status, city FROM restaurants WHERE owner_id = ?').get(u.id);
    const reviewsBy = await db.prepare(
      `SELECT rv.id, rv.rating, rv.title, rv.status, r.name AS restaurant_name FROM reviews rv JOIN restaurants r ON r.id = rv.restaurant_id
       WHERE rv.host_id = ? ORDER BY rv.id DESC LIMIT 20`
    ).all(u.id);
    const waits = await db.prepare(
      `SELECT w.*, r.name AS restaurant_name FROM waitlist w JOIN restaurants r ON r.id = w.restaurant_id
       WHERE w.user_id = ? OR (w.email IS NOT NULL AND lower(w.email) = lower(?)) ORDER BY w.id DESC`
    ).all(u.id, u.email);
    const messages = await db.prepare(
      `SELECT * FROM message_log WHERE recipient = ? OR (? <> '' AND recipient = ?) ORDER BY id DESC LIMIT 15`
    ).all(u.email, u.phone || '', normalizePhone(u.phone || '') || u.phone || '');
    const log = await db.prepare(
      `SELECT a.*, x.name AS admin_name FROM admin_actions a LEFT JOIN users x ON x.id = a.admin_id
       WHERE (a.entity_type = 'user' AND a.entity_id = ?) OR a.admin_id = ? ORDER BY a.id DESC LIMIT 20`
    ).all(u.id, u.id);
    const confirmed = bookings.filter((b) => b.status === 'confirmed');
    res.render('admin/user', {
      title: u.name, u, bookings, restaurant, reviewsBy, waits, messages, log, notes: await notesFor('user', u.id), today: svc.todayISO(),
      stats: { confirmed: confirmed.length, upcoming: confirmed.filter((b) => b.event_date >= svc.todayISO()).length, spent: confirmed.reduce((n, b) => n + Number(b.total_amount), 0), guests: confirmed.reduce((n, b) => n + Number(b.invited), 0) },
      isSuper: Boolean(config.superAdminEmail) && String(u.email).toLowerCase() === config.superAdminEmail,
    });
  });

  router.post('/users/:id/reset-link', async (req, res) => {
    const u = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
    if (!u) return notFound(res, 'User');
    if (u.status !== 'active') req.flash('error', 'Reactivate the account first.');
    else {
      const sent = await accounts.sendReset(db, u);
      await audit.log(db, req.user.id, 'user.reset_link', 'user', u.id, `${u.email} (${sent?.status || 'no email'})`);
      req.flash(sent && sent.status !== 'failed' ? 'success' : 'error', sent
        ? (sent.status === 'failed' ? `The email failed: ${sent.detail}` : `Password reset link sent to ${u.email}. It expires in 1 hour.`)
        : 'This account has no email address we can send to.');
    }
    res.redirect(`/admin/users/${u.id}`);
  });

  router.get('/waitlist', async (req, res) => {
    const rows = await db.prepare(
      `SELECT w.*, r.name AS restaurant_name, r.status AS restaurant_status, r.city FROM waitlist w JOIN restaurants r ON r.id = w.restaurant_id
       ORDER BY r.name, w.id DESC`
    ).all();
    const groups = [];
    for (const w of rows) {
      let g = groups.find((x) => x.id === w.restaurant_id);
      if (!g) groups.push(g = { id: w.restaurant_id, name: w.restaurant_name, status: w.restaurant_status, city: w.city, rows: [] });
      g.rows.push(w);
    }
    for (const g of groups) g.bookable = await waitlist.isBookable(db, g.id);
    res.render('admin/waitlist', { title: 'Waitlists', groups, total: rows.length, waiting: rows.filter((w) => !w.notified_at).length });
  });

  // ---------- Bulk actions ----------
  const idsOf = (v) => [...new Set([].concat(v || []).map((x) => Number.parseInt(x, 10)).filter(Number.isInteger))].slice(0, 100);

  router.post('/reviews/bulk', async (req, res) => {
    const ids = idsOf(req.body.ids);
    const decision = req.body.decision === 'reject' ? 'reject' : 'approve';
    let done = 0;
    const failed = [];
    for (const id of ids) {
      try {
        const status = await reviews.moderate(db, id, { decision, note: req.body.note });
        await audit.log(db, req.user.id, `review.${status}`, 'review', id, `${req.body.note || ''} (bulk)`.trim());
        done += 1;
      } catch (err) {
        if (!(err instanceof reviews.ReviewError)) throw err;
        failed.push(err.message);
      }
    }
    if (!ids.length) req.flash('error', 'Tick at least one review.');
    else req.flash(failed.length ? 'error' : 'success', `${done} review${done === 1 ? '' : 's'} ${decision === 'approve' ? 'approved' : 'rejected'}.${failed.length ? ` ${failed.length} not changed: ${[...new Set(failed)].join(' ')}` : ''}`);
    res.redirect(back(req, '/admin/reviews'));
  });

  router.post('/restaurants/bulk', async (req, res) => {
    const ids = idsOf(req.body.ids);
    const status = ['approved', 'rejected', 'suspended'].includes(req.body.status) ? req.body.status : null;
    const note = String(req.body.note || '').trim().slice(0, 300);
    if (!ids.length || !status) req.flash('error', 'Tick at least one restaurant and pick an action.');
    else if (status !== 'approved' && !note) req.flash('error', 'Give a reason – each restaurant sees it on their dashboard.');
    else {
      let done = 0;
      for (const id of ids) {
        const r = await db.prepare('SELECT * FROM restaurants WHERE id = ?').get(id);
        if (!r || r.status === status) continue;
        await db.prepare('UPDATE restaurants SET status = ?, status_note = ? WHERE id = ?').run(status, status === 'approved' ? '' : note, r.id);
        await audit.log(db, req.user.id, `restaurant.${status}`, 'restaurant', r.id, `${note} (bulk)`.trim());
        await notifications.restaurantStatus(db, r.id, status, note);
        done += 1;
      }
      req.flash('success', `${done} restaurant${done === 1 ? '' : 's'} now ${status}; owners have been emailed.`);
    }
    res.redirect(back(req, '/admin/restaurants'));
  });


  // ---------- Analytics ----------
  const RANGES = { '30d': { days: 30, unit: 'day', label: 'Last 30 days' }, '90d': { days: 91, unit: 'week', label: 'Last 13 weeks' }, '12m': { days: 365, unit: 'month', label: 'Last 12 months' } };
  const istDay = (iso) => new Date(Date.parse(iso) + 330 * 60_000).toISOString().slice(0, 10);
  /** The bucket a YYYY-MM-DD day falls in: itself, the Monday of its week, or its month. */
  function bucketOf(day, unit) {
    if (unit === 'month') return day.slice(0, 7);
    if (unit === 'week') return svc.addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));
    return day;
  }

  router.get('/analytics', async (req, res) => {
    const key = RANGES[req.query.range] ? req.query.range : '30d';
    const range = RANGES[key];
    const today = svc.todayISO();
    const since = svc.addDays(today, -(range.days - 1));
    const sinceTs = new Date(Date.parse(`${since}T00:00:00Z`) - 330 * 60_000).toISOString();
    const finance = canFinance(req.user);

    // Buckets, oldest first, so empty periods still show as zero.
    const buckets = [];
    for (let d = since; d <= today; d = svc.addDays(d, 1)) {
      const k = bucketOf(d, range.unit);
      if (!buckets.length || buckets[buckets.length - 1].key !== k) buckets.push({ key: k, bookings: 0, gmv: 0, fees: 0, discounts: 0 });
    }
    const at = new Map(buckets.map((b) => [b.key, b]));
    const paid = await db.prepare(
      `SELECT b.paid_at, b.total_amount, b.platform_fee, b.discount_amount FROM bookings b
       WHERE b.paid_at IS NOT NULL AND b.paid_at >= ? AND b.status = 'confirmed'`
    ).all(sinceTs);
    for (const p of paid) {
      const bk = at.get(bucketOf(istDay(p.paid_at), range.unit));
      if (!bk) continue;
      bk.bookings += 1;
      bk.gmv += Number(p.total_amount);
      bk.fees += Number(p.platform_fee);
      bk.discounts += Number(p.discount_amount);
    }
    const label = (k) => (range.unit === 'month'
      ? new Date(`${k}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' })
      : new Date(`${k}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }));
    for (const b of buckets) b.label = label(b.key);

    const totals = buckets.reduce((t, b) => ({ bookings: t.bookings + b.bookings, gmv: t.gmv + b.gmv, fees: t.fees + b.fees, discounts: t.discounts + b.discounts }), { bookings: 0, gmv: 0, fees: 0, discounts: 0 });

    // Funnel over holds placed in the range.
    const f = num(await db.prepare(
      `SELECT COUNT(*) AS held,
              COUNT(*) FILTER (WHERE b.paid_at IS NOT NULL) AS paid,
              COUNT(*) FILTER (WHERE b.status = 'confirmed' AND (SELECT COUNT(*) FROM guests g WHERE g.booking_id = b.id) > 0) AS invited,
              COUNT(*) FILTER (WHERE b.status = 'confirmed' AND b.event_date < ?) AS hosted,
              COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM reviews rv WHERE rv.booking_id = b.id)) AS reviewed,
              COUNT(*) FILTER (WHERE b.status = 'cancelled' AND b.paid_at IS NOT NULL) AS cancelled_paid,
              COUNT(*) FILTER (WHERE b.status = 'expired') AS expired
       FROM bookings b WHERE b.created_at >= ?`
    ).get(today, sinceTs));
    const funnel = [
      ['Held a venue', f.held, 'Started a booking'],
      ['Paid', f.paid, 'Completed payment'],
      ['Hosted', f.hosted, 'The Iftar has taken place'],
      ['Reviewed', f.reviewed, 'Left a review'],
    ];

    const confirmedIn = `b.status = 'confirmed' AND b.paid_at >= ?`;
    const topRestaurants = await db.prepare(
      `SELECT r.id, r.name, r.city, COUNT(*) AS bookings, SUM(b.total_amount) AS gmv, SUM(b.guest_count) AS guests
       FROM bookings b JOIN venues v ON v.id = b.venue_id JOIN restaurants r ON r.id = v.restaurant_id
       WHERE ${confirmedIn} GROUP BY r.id ORDER BY ${finance ? 'gmv' : 'bookings'} DESC, bookings DESC LIMIT 8`
    ).all(sinceTs);
    const byCity = await db.prepare(
      `SELECT r.city, COUNT(*) AS bookings, SUM(b.total_amount) AS gmv FROM bookings b JOIN venues v ON v.id = b.venue_id JOIN restaurants r ON r.id = v.restaurant_id
       WHERE ${confirmedIn} GROUP BY r.city ORDER BY bookings DESC LIMIT 8`
    ).all(sinceTs);
    const bySession = await db.prepare(
      `SELECT b.session, COUNT(*) AS bookings FROM bookings b WHERE ${confirmedIn} GROUP BY b.session ORDER BY bookings DESC`
    ).all(sinceTs);
    const facts = num(await db.prepare(
      `SELECT COALESCE(AVG(b.guest_count), 0) AS avg_guests, COALESCE(AVG(b.total_amount), 0) AS avg_value,
              COALESCE(AVG(to_date(b.event_date, 'YYYY-MM-DD') - to_date(substr(b.paid_at, 1, 10), 'YYYY-MM-DD')), 0) AS lead_days,
              COUNT(DISTINCT b.host_id) AS hosts
       FROM bookings b WHERE ${confirmedIn}`
    ).get(sinceTs));
    facts.repeat = Number((await db.prepare(
      `SELECT COUNT(*) n FROM (SELECT host_id FROM bookings WHERE status = 'confirmed' GROUP BY host_id HAVING COUNT(*) > 1) x`
    ).get()).n);
    facts.cancelRate = f.paid ? Math.round((100 * f.cancelled_paid) / f.paid) : 0;
    facts.expired = f.expired;
    facts.invited = f.invited;
    facts.confirmedHeld = Number((await db.prepare(`SELECT COUNT(*) n FROM bookings WHERE status = 'confirmed' AND created_at >= ?`).get(sinceTs)).n);

    res.render('admin/analytics', {
      title: 'Analytics', key, range, ranges: RANGES, buckets, totals, funnel, topRestaurants, byCity, bySession, facts, finance,
    });
  });

  // ---------- Statements ----------
  async function statementData(restaurantId, month) {
    const r = await db.prepare(
      `SELECT r.*, u.name AS owner_name, u.email AS owner_email FROM restaurants r JOIN users u ON u.id = r.owner_id WHERE r.id = ?`
    ).get(restaurantId);
    if (!r) return null;
    const rows = await db.prepare(
      `SELECT b.id, b.title, b.event_date, b.session, b.guest_count, b.total_amount, b.platform_fee, b.discount_amount, b.currency,
              b.payout_status, b.payout_ref, b.payout_at, v.name AS venue_name, u.name AS host_name
       FROM bookings b JOIN venues v ON v.id = b.venue_id JOIN users u ON u.id = b.host_id
       WHERE v.restaurant_id = ? AND b.status = 'confirmed' AND substr(b.event_date, 1, 7) = ?
       ORDER BY b.event_date, b.id`
    ).all(r.id, month);
    const t = rows.reduce((a, b) => ({
      bookings: a.bookings + 1, guests: a.guests + Number(b.guest_count), gross: a.gross + Number(b.total_amount),
      fees: a.fees + Number(b.platform_fee), share: a.share + Number(b.total_amount) - Number(b.platform_fee),
      paid: a.paid + (b.payout_status === 'paid' ? Number(b.total_amount) - Number(b.platform_fee) : 0),
    }), { bookings: 0, guests: 0, gross: 0, fees: 0, share: 0, paid: 0 });
    t.due = t.share - t.paid;
    return { r, rows, t };
  }
  const monthOf = (q) => (/^\d{4}-(0[1-9]|1[0-2])$/.test(q || '') ? q : svc.todayISO().slice(0, 7));
  const monthLabel = (m) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });

  router.get('/statements', requireFinance, async (req, res) => {
    const month = monthOf(req.query.month);
    const restaurants = await db.prepare(
      `SELECT r.id, r.name, r.city, COUNT(b.id) AS bookings, COALESCE(SUM(b.total_amount - b.platform_fee), 0) AS share,
              COALESCE(SUM(CASE WHEN b.payout_status = 'unpaid' THEN b.total_amount - b.platform_fee ELSE 0 END), 0) AS due
       FROM restaurants r JOIN venues v ON v.restaurant_id = r.id
       JOIN bookings b ON b.venue_id = v.id AND b.status = 'confirmed' AND substr(b.event_date, 1, 7) = ?
       GROUP BY r.id ORDER BY share DESC`
    ).all(month);
    const id = /^\d+$/.test(req.query.restaurant || '') ? Number(req.query.restaurant) : null;
    const data = id ? await statementData(id, month) : null;
    if (id && !data) return notFound(res, 'Restaurant');
    res.render('admin/statements', {
      title: 'Statements', month, monthName: monthLabel(month), restaurants, data,
      prev: svc.addDays(`${month}-01`, -1).slice(0, 7), next: svc.addDays(`${month}-01`, 32).slice(0, 7),
    });
  });

  router.get('/statements.csv', requireFinance, async (req, res) => {
    const month = monthOf(req.query.month);
    const data = await statementData(Number(req.query.restaurant), month);
    if (!data) return notFound(res, 'Restaurant');
    const cols = ['booking', 'event_date', 'venue', 'host', 'guests', 'total_paid', 'service_fee', 'restaurant_share', 'payout_status', 'payout_ref'];
    const lines = [cols.join(',')].concat(data.rows.map((b) => [
      b.id, b.event_date, b.venue_name, b.host_name, b.guest_count, money.toMajor(b.total_amount).toFixed(2), money.toMajor(b.platform_fee).toFixed(2),
      money.toMajor(b.total_amount - b.platform_fee).toFixed(2), b.payout_status, b.payout_ref || '',
    ].map(csvCell).join(',')));
    const slug = data.r.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    res.type('text/csv').attachment(`statement-${slug}-${month}.csv`).send(`${lines.join('\n')}\n`);
  });

  router.post('/statements/send', requireFinance, async (req, res) => {
    const month = monthOf(req.body.month);
    const data = await statementData(Number(req.body.restaurant), month);
    if (!data) return notFound(res, 'Restaurant');
    const fmtM = (v) => money.format(v);
    const sent = await notifications.email(db, {
      to: data.r.owner_email, kind: 'payout', subject: `Your IftarParty statement – ${monthLabel(month)}`,
      eyebrow: 'Monthly statement', heading: `${data.r.name} · ${monthLabel(month)}`,
      paragraphs: [`Assalamu Alaikum ${String(data.r.owner_name).split(/\s+/)[0]}, here is your summary of Iftars hosted through IftarParty in ${monthLabel(month)}.`],
      rows: [
        ['Iftars', String(data.t.bookings)], ['Guests', String(data.t.guests)],
        ['Total paid by hosts', fmtM(data.t.gross)], ['IftarParty service fee', fmtM(data.t.fees)],
        ['Your share', fmtM(data.t.share), true], ['Paid out', fmtM(data.t.paid)], ['Still due', fmtM(data.t.due)],
      ],
      button: { label: 'See payouts', url: `${config.baseUrl}/restaurant/payouts` },
    });
    await audit.log(db, req.user.id, 'payout.statement_sent', 'restaurant', data.r.id, `${month} to ${data.r.owner_email} (${sent.status})`);
    req.flash(sent.status === 'failed' ? 'error' : 'success', sent.status === 'failed' ? `The email failed: ${sent.detail}` : `Statement for ${monthLabel(month)} emailed to ${data.r.owner_email}.`);
    res.redirect(`/admin/statements?restaurant=${data.r.id}&month=${month}`);
  });

  // ---------- Coupons ----------
  router.get('/coupons', requireFinance, async (req, res) => {
    const rows = await db.prepare(
      `SELECT c.*, u.name AS created_by_name,
              (SELECT COUNT(*) FROM bookings b WHERE b.coupon_id = c.id AND b.status = 'confirmed') AS uses,
              (SELECT COALESCE(SUM(b.discount_amount), 0) FROM bookings b WHERE b.coupon_id = c.id AND b.status = 'confirmed') AS given,
              (SELECT COALESCE(SUM(b.total_amount), 0) FROM bookings b WHERE b.coupon_id = c.id AND b.status = 'confirmed') AS gmv
       FROM coupons c LEFT JOIN users u ON u.id = c.created_by ORDER BY c.active DESC, c.id DESC`
    ).all();
    res.render('admin/coupons', { title: 'Coupons', rows, today: svc.todayISO(), form: req.session.couponForm || {} });
    req.session.couponForm = null;
  });

  router.post('/coupons', requireFinance, async (req, res) => {
    try {
      const c = coupons.parseForm(req.body, money.toMinor);
      if (await db.prepare('SELECT 1 FROM coupons WHERE code = ?').get(c.code)) throw new coupons.CouponError(`${c.code} already exists.`);
      const id = Number((await db.prepare(
        `INSERT INTO coupons (code, kind, value, starts_on, ends_on, max_uses, min_total, once_per_host, note, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(c.code, c.kind, c.value, c.starts_on, c.ends_on, c.max_uses, c.min_total, c.once_per_host, c.note, req.user.id)).lastInsertRowid);
      await audit.log(db, req.user.id, 'coupon.create', 'coupon', id, `${c.code}: ${c.kind === 'percent' ? `${c.value}%` : money.format(c.value)} off the service fee`);
      req.flash('success', `${c.code} is live. Hosts enter it at checkout.`);
    } catch (err) {
      if (!(err instanceof coupons.CouponError)) throw err;
      req.session.couponForm = { ...req.body, _csrf: undefined };
      req.flash('error', err.message);
    }
    res.redirect('/admin/coupons');
  });

  router.post('/coupons/:id/toggle', requireFinance, async (req, res) => {
    const c = await db.prepare('SELECT * FROM coupons WHERE id = ?').get(req.params.id);
    if (!c) return notFound(res, 'Coupon');
    await db.prepare('UPDATE coupons SET active = ? WHERE id = ?').run(c.active ? 0 : 1, c.id);
    await audit.log(db, req.user.id, c.active ? 'coupon.pause' : 'coupon.resume', 'coupon', c.id, c.code);
    req.flash('success', `${c.code} ${c.active ? 'paused – it no longer works at checkout' : 'is live again'}.`);
    res.redirect('/admin/coupons');
  });

  // ---------- Roles ----------
  router.post('/users/:id/role', async (req, res) => {
    const u = await db.prepare(`SELECT * FROM users WHERE id = ? AND role = 'admin'`).get(req.params.id);
    if (!u) return notFound(res, 'Admin');
    const role = ADMIN_ROLES[req.body.admin_role] ? req.body.admin_role : null;
    if (!isSuperAdmin(req.user)) req.flash('error', 'Only the super admin can change admin roles.');
    else if (!role) req.flash('error', 'Pick a role.');
    else if (u.id === req.user.id) req.flash('error', 'You can’t change your own role.');
    else {
      await db.prepare('UPDATE users SET admin_role = ? WHERE id = ?').run(role, u.id);
      await audit.log(db, req.user.id, 'admin.role', 'user', u.id, `${u.email}: ${u.admin_role} → ${role}`);
      req.flash('success', `${u.name} is now ${ADMIN_ROLES[role].label}.`);
    }
    res.redirect(back(req, `/admin/users/${u.id}`));
  });

  // ---------- Phase 4: message switches & previews, WhatsApp health, announcements, homepage ----------
  const switches = require('../services/switches');
  const previews = require('../services/previews');
  const broadcasts = require('../services/broadcasts');
  const content = require('../services/content');
  const waMessages = require('../services/whatsapp-messages');
  const notifyMod = require('../services/notify');
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  router.get('/messages/setup', async (req, res) => {
    const off = await switches.offList(db);
    const last = await db.prepare(
      `SELECT kind, channel, MAX(created_at) AS at, COUNT(*) AS n FROM message_log WHERE created_at >= ts_now('-30 days') GROUP BY kind, channel`
    ).all();
    const lastBy = Object.fromEntries(last.map((r) => [`${r.channel}:${r.kind}`, r]));
    const wa = waMessages.MESSAGES.map((m) => ({
      ...m, configured: waMessages.configured(m.key), on: !off.has(`whatsapp:${m.key}`), sample: waMessages.sampleMessage(m.key),
    }));
    const emails = switches.EMAILS.map((e) => ({ ...e, on: !off.has(`email:${e.kind}`), recent: lastBy[`email:${e.kind}`] }));
    res.render('admin/message-setup', { title: 'Messages', wa, emails, provider: notifyMod.whatsappProvider() });
  });

  router.post('/messages/switch', async (req, res) => {
    const channel = req.body.channel === 'email' ? 'email' : 'whatsapp';
    const key = String(req.body.key || '');
    const valid = channel === 'email' ? switches.SWITCHABLE_EMAIL.has(key) : Boolean(waMessages.byKey[key]);
    const on = req.body.on === '1';
    if (!valid || !(await switches.set(db, channel, key, on))) {
      req.flash('error', 'That message can’t be switched off.');
    } else {
      const label = channel === 'email' ? switches.EMAILS.find((e) => e.kind === key).label : waMessages.byKey[key].label;
      await audit.log(db, req.user.id, on ? 'messages.on' : 'messages.off', 'settings', null, `${channel}: ${key}`);
      req.flash('success', `${channel === 'email' ? 'Email' : 'WhatsApp'} “${label}” is ${on ? 'on' : 'paused'}.`);
    }
    res.redirect(`/admin/messages/setup#${channel}-${key}`);
  });

  const previewBookings = () => db.prepare(
    `SELECT b.id, b.title, b.event_date, r.name AS restaurant_name FROM bookings b JOIN venues v ON v.id = b.venue_id JOIN restaurants r ON r.id = v.restaurant_id
     WHERE b.status = 'confirmed' ORDER BY b.id DESC LIMIT 25`
  ).all();

  router.get('/messages/preview', async (req, res) => {
    const list = await previewBookings();
    const scenario = previews.byKey[req.query.s] ? req.query.s : 'confirmed';
    const bookingId = Number(req.query.b) || list[0]?.id || null;
    const items = bookingId ? await previews.capture(db, scenario, bookingId, req.user) : [];
    res.render('admin/message-preview', { title: 'Message previews', scenarios: previews.SCENARIOS, scenario, list, bookingId, items });
  });

  // The email itself, framed by the preview page. Emails use inline styles, so this one response gets
  // its own locked-down policy: styles and images only, no scripts, framable by this site alone.
  router.get('/messages/preview/frame', async (req, res) => {
    const items = req.query.b ? await previews.capture(db, String(req.query.s), Number(req.query.b), req.user) : [];
    const m = items.filter((x) => x.channel === 'email')[Number(req.query.i) || 0];
    if (!m) return res.status(404).send('Nothing to preview');
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'");
    res.type('html').send(await notifications.renderNotice(m.notice));
  });

  router.get('/whatsapp', async (req, res) => {
    const provider = notifyMod.whatsappProvider();
    const off = await switches.offList(db);
    const days = await db.prepare(
      `SELECT substr(created_at, 1, 10) AS day, SUM(CASE WHEN status = 'failed' THEN 0 ELSE 1 END) AS ok, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
       FROM message_log WHERE channel = 'whatsapp' AND created_at >= ts_now('-30 days') GROUP BY 1 ORDER BY 1`
    ).all();
    const byDay = Object.fromEntries(days.map((d) => [d.day, d]));
    const buckets = [];
    for (let i = 29; i >= 0; i--) {
      const day = svc.addDays(svc.todayISO(), -i);
      const d = byDay[day] || { ok: 0, failed: 0 };
      buckets.push({ day, label: `${Number(day.slice(8))} ${MONTHS[Number(day.slice(5, 7)) - 1]}`, ok: Number(d.ok), failed: Number(d.failed) });
    }
    const sum = (arr, k) => arr.reduce((a, x) => a + x[k], 0);
    const week = buckets.slice(-7);
    const t7 = { ok: sum(week, 'ok'), failed: sum(week, 'failed') };
    const t30 = { ok: sum(buckets, 'ok'), failed: sum(buckets, 'failed') };
    const byKind = await db.prepare(
      `SELECT kind, SUM(CASE WHEN status = 'failed' THEN 0 ELSE 1 END) AS ok, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed, MAX(created_at) AS last_at
       FROM message_log WHERE channel = 'whatsapp' AND created_at >= ts_now('-30 days') GROUP BY kind ORDER BY 2 DESC`
    ).all();
    const errors = await db.prepare(
      `SELECT substr(detail, 1, 160) AS detail, COUNT(*) AS n, MAX(created_at) AS last_at FROM message_log
       WHERE channel = 'whatsapp' AND status = 'failed' AND created_at >= ts_now('-30 days') GROUP BY 1 ORDER BY 2 DESC, 3 DESC LIMIT 6`
    ).all();
    const lastOk = (await db.prepare(`SELECT MAX(created_at) AS at FROM message_log WHERE channel = 'whatsapp' AND status <> 'failed'`).get()).at;
    const lastFail = (await db.prepare(`SELECT MAX(created_at) AS at FROM message_log WHERE channel = 'whatsapp' AND status = 'failed'`).get()).at;
    const msgs = waMessages.MESSAGES.map((m) => ({ key: m.key, label: m.label, to: m.to, configured: waMessages.configured(m.key), on: !off.has(`whatsapp:${m.key}`) }));
    const rate7 = t7.ok + t7.failed ? Math.round((100 * t7.ok) / (t7.ok + t7.failed)) : null;
    let state = 'ok';
    let headline = 'WhatsApp is healthy';
    if (!provider) { state = 'off'; headline = 'WhatsApp isn’t connected'; }
    else if ((rate7 !== null && rate7 < 90) || (lastFail && (!lastOk || lastFail > lastOk))) { state = 'warn'; headline = 'WhatsApp needs attention'; }
    const key = provider === 'aisensy' ? await notifyMod.checkAiSensyKey() : null;
    if (key?.state === 'rejected') { state = 'warn'; headline = 'AiSensy is rejecting the API key'; }
    else if (key?.state === 'accepted' && state === 'warn' && rate7 !== null && rate7 >= 90) { state = 'ok'; headline = 'WhatsApp is healthy'; }
    const retryable = await require('../services/wa-retry').pending(db);
    res.render('admin/whatsapp', {
      title: 'WhatsApp health', provider, buckets, t7, t30, rate7, byKind, errors, lastOk, lastFail, msgs, state, headline, key, retryable,
      teamNumbers: config.alertWhatsApp.length,
    });
  });

  router.post('/whatsapp/retry', async (req, res) => {
    const key = notifyMod.whatsappProvider() === 'aisensy' ? await notifyMod.checkAiSensyKey({ fresh: true }) : null;
    if (key?.state === 'rejected') {
      req.flash('error', 'AiSensy still rejects the API key, so nothing was retried. Update AISENSY_API_KEY in Vercel and redeploy first.');
      return res.redirect('/admin/whatsapp');
    }
    const r = await require('../services/wa-retry').retryFailed(db);
    await audit.log(db, req.user.id, 'whatsapp.retry', 'settings', null, `${r.tried} retried: ${r.sent} sent, ${r.failed} failed`);
    req.flash(r.failed ? 'error' : 'success', r.tried ? `Retried ${r.tried} message${r.tried === 1 ? '' : 's'}: ${r.sent} sent, ${r.failed} failed.` : 'Nothing to retry.');
    res.redirect('/admin/whatsapp');
  });

  // Announcements (email broadcasts)
  router.get('/broadcasts', async (req, res) => {
    const rows = await db.prepare(
      `SELECT bc.*, u.name AS author,
              (SELECT COUNT(*) FROM broadcast_recipients br WHERE br.broadcast_id = bc.id AND br.status = 'sent') AS sent_n
       FROM broadcasts bc LEFT JOIN users u ON u.id = bc.created_by ORDER BY bc.id DESC LIMIT 50`
    ).all();
    const form = req.session.broadcastForm || {};
    delete req.session.broadcastForm;
    res.render('admin/broadcasts', { title: 'Announcements', rows, counts: await broadcasts.counts(db), audiences: broadcasts.AUDIENCES, form });
  });

  router.post('/broadcasts', async (req, res) => {
    const { d, errors } = broadcasts.parse(req.body);
    if (errors.length) {
      req.session.broadcastForm = req.body;
      req.flash('error', errors.join(' '));
      return res.redirect('/admin/broadcasts#new');
    }
    const id = (await db.prepare(
      `INSERT INTO broadcasts (audience, subject, heading, body, button_label, button_url, created_by) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`
    ).get(d.audience, d.subject, d.heading, d.body, d.button_label, d.button_url, req.user.id)).id;
    await audit.log(db, req.user.id, 'broadcast.draft', 'broadcast', id, d.subject);
    req.flash('success', 'Draft saved. Check the preview, send yourself a test, then send it.');
    res.redirect(`/admin/broadcasts/${id}`);
  });

  const loadBroadcast = (id) => db.prepare('SELECT bc.*, u.name AS author FROM broadcasts bc LEFT JOIN users u ON u.id = bc.created_by WHERE bc.id = ?').get(Number(id) || 0);

  router.get('/broadcasts/:id', async (req, res) => {
    const b = await loadBroadcast(req.params.id);
    if (!b) return notFound(res, 'Announcement');
    const audienceCount = b.status === 'draft' ? (await broadcasts.recipients(db, b.audience)).length : b.total;
    const stats = await broadcasts.stats(db, b.id);
    const failures = b.status === 'draft' ? [] : await db.prepare(
      `SELECT email, name, detail FROM broadcast_recipients WHERE broadcast_id = ? AND status = 'failed' ORDER BY user_id LIMIT 20`
    ).all(b.id);
    res.render('admin/broadcast', { title: b.subject, b, audiences: broadcasts.AUDIENCES, audienceCount, stats, failures, sample: broadcasts.message(b, req.user) });
  });

  router.get('/broadcasts/:id/frame', async (req, res) => {
    const b = await loadBroadcast(req.params.id);
    if (!b) return res.status(404).send('Not found');
    const m = broadcasts.message(b, req.user);
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'");
    res.type('html').send(await notifications.renderNotice(m));
  });

  router.post('/broadcasts/:id/edit', async (req, res) => {
    const b = await loadBroadcast(req.params.id);
    if (!b) return notFound(res, 'Announcement');
    if (b.status !== 'draft') {
      req.flash('error', 'This announcement has already been sent.');
      return res.redirect(`/admin/broadcasts/${b.id}`);
    }
    const { d, errors } = broadcasts.parse(req.body);
    if (errors.length) {
      req.flash('error', errors.join(' '));
      return res.redirect(`/admin/broadcasts/${b.id}#edit`);
    }
    await db.prepare(`UPDATE broadcasts SET audience = ?, subject = ?, heading = ?, body = ?, button_label = ?, button_url = ? WHERE id = ? AND status = 'draft'`)
      .run(d.audience, d.subject, d.heading, d.body, d.button_label, d.button_url, b.id);
    req.flash('success', 'Draft updated.');
    res.redirect(`/admin/broadcasts/${b.id}`);
  });

  router.post('/broadcasts/:id/test', async (req, res) => {
    const b = await loadBroadcast(req.params.id);
    if (!b) return notFound(res, 'Announcement');
    const m = broadcasts.message(b, req.user);
    const r = await notifications.email(db, { to: req.user.email, kind: 'broadcast', ...m, subject: `[Test] ${m.subject}` });
    await audit.log(db, req.user.id, 'broadcast.test', 'broadcast', b.id, `${req.user.email}: ${r.status}`);
    if (r.status === 'sent') req.flash('success', `Test sent to ${req.user.email}.`);
    else if (r.status === 'logged') req.flash('info', 'Email isn’t configured here, so the test was only written to the log.');
    else req.flash('error', `Test not sent: ${r.detail || r.status}`);
    res.redirect(`/admin/broadcasts/${b.id}`);
  });

  router.post('/broadcasts/:id/send', async (req, res) => {
    const b = await loadBroadcast(req.params.id);
    if (!b) return notFound(res, 'Announcement');
    if (b.status === 'draft') {
      const n = await broadcasts.start(db, b);
      await audit.log(db, req.user.id, 'broadcast.send', 'broadcast', b.id, `${broadcasts.AUDIENCES[b.audience].label}: ${n} people – ${b.subject}`);
    }
    if (b.status !== 'sent') {
      const left = await broadcasts.sendBatch(db, b.id);
      if (!left) req.flash('success', 'Announcement sent.');
    }
    res.redirect(`/admin/broadcasts/${b.id}`);
  });

  router.post('/broadcasts/:id/delete', async (req, res) => {
    const b = await loadBroadcast(req.params.id);
    if (!b) return notFound(res, 'Announcement');
    if (b.status !== 'draft') {
      req.flash('error', 'Sent announcements are kept as a record.');
      return res.redirect(`/admin/broadcasts/${b.id}`);
    }
    await db.prepare(`DELETE FROM broadcasts WHERE id = ? AND status = 'draft'`).run(b.id);
    await audit.log(db, req.user.id, 'broadcast.delete', 'broadcast', b.id, b.subject);
    req.flash('success', 'Draft deleted.');
    res.redirect('/admin/broadcasts');
  });

  // Homepage words and the announcement bar
  router.get('/homepage', async (req, res) => {
    content.clearCache();
    const c = { ...(await content.get(db)), ...(req.session.homeForm || {}) };
    delete req.session.homeForm;
    res.render('admin/homepage', { title: 'Homepage', c, defaults: content.DEFAULTS, tones: content.TONES });
  });

  router.post('/homepage', async (req, res) => {
    if (req.body.reset) {
      await content.set(db, {});
      await audit.log(db, req.user.id, 'homepage.reset', 'settings', null, 'Back to the original words');
      req.flash('success', 'Homepage reset to the original words.');
      return res.redirect('/admin/homepage');
    }
    const { c, errors } = content.parse(req.body);
    if (errors.length) {
      req.session.homeForm = c;
      req.flash('error', errors.join(' '));
      return res.redirect('/admin/homepage');
    }
    const before = await content.get(db);
    await content.set(db, c);
    const changed = Object.keys(c).filter((k) => String(c[k]) !== String(before[k]));
    await audit.log(db, req.user.id, 'homepage.update', 'settings', null, changed.length ? `Changed: ${changed.join(', ')}` : 'No changes');
    req.flash('success', c.banner_on ? 'Saved. The announcement bar is live on every public page.' : 'Saved. The homepage is updated.');
    res.redirect('/admin/homepage');
  });

  return router;
};
