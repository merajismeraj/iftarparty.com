'use strict';
const express = require('express');
const config = require('../config');
const money = require('../services/money');
const { requireAuth, canFinance } = require('../middleware/auth');
const { images: imageUpload } = require('../middleware/uploads');
const storage = require('../services/storage');
const { todayISO, rsvpSummary, bookingAddons, isValidDate, addDays } = require('../services/bookings');
const fmt = require('../services/format');
const reviews = require('../services/reviews');
const packages = require('../services/packages');
const { transaction } = require('../db');
const audit = require('../services/audit');
const ambience = require('../services/ambience');
const sessions = require('../services/sessions');
const seating = require('../services/seating');
const sunset = require('../services/sunset');
const payments = require('../services/payments');
const fees = require('../services/fees');
const { normalizePhone } = require('../services/guestlist');

const DIETS = ['veg', 'non-veg', 'mixed'];
const MIN_PHOTOS = 3;
const str = (v, max = 2000) => String(v ?? '').trim().slice(0, max);
const int = (v) => Number.parseInt(v, 10);

function venueFromBody(b) {
  const v = {
    name: str(b.name, 120), description: str(b.description), amenities: str(b.amenities, 500),
    ambience: ambience.parse(b.ambience).join(','),
    min_pax: int(b.min_pax), max_pax: int(b.max_pax), hire_fee: b.hire_fee === '' || b.hire_fee == null ? 0 : money.toMinor(b.hire_fee),
    extra_time_fee: b.extra_time_fee === '' || b.extra_time_fee == null ? 0 : money.toMinor(b.extra_time_fee),
    dinner_start: b.dinner_start == null || b.dinner_start === '' ? '21:30' : str(b.dinner_start, 5),
    dinner_minutes: b.dinner_minutes == null || b.dinner_minutes === '' ? 120 : int(b.dinner_minutes),
    mosque_name: str(b.mosque_name, 120),
    mosque_walk_minutes: b.mosque_walk_minutes == null || b.mosque_walk_minutes === '' ? null : int(b.mosque_walk_minutes),
  };
  const errors = [];
  if (!v.name) errors.push('Give the venue a name, e.g. “Noor Rooftop Lounge”.');
  if (!v.ambience) errors.push('Tick at least one option under “The space” so hosts can find this venue by its ambience.');
  if (!(v.min_pax >= 1)) errors.push('Minimum guests must be at least 1.');
  if (!(v.max_pax >= v.min_pax)) errors.push('Maximum guests must be at least the minimum.');
  if (!Number.isFinite(v.hire_fee)) errors.push('Venue hire fee must be a number (use 0 if included in the menu price).');
  if (!Number.isFinite(v.extra_time_fee) || v.extra_time_fee < 0) errors.push('Extra time price must be a number (use 0 if you don’t offer extra time).');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(v.dinner_start)) errors.push('Dinner start must be a time, e.g. 21:30.');
  if (!(v.dinner_minutes >= 60 && v.dinner_minutes <= 360 && v.dinner_minutes % 30 === 0)) errors.push('Dinner length must be between 1 and 6 hours, in 30-minute steps.');
  if (v.mosque_walk_minutes !== null && !(v.mosque_walk_minutes >= 1 && v.mosque_walk_minutes <= 60)) errors.push('Walk to the mosque must be between 1 and 60 minutes (leave blank if unknown).');
  const seats = seating.parseRows(b.units, money.toMinor);
  v.units = seats.rows;
  errors.push(...seats.errors);
  return { v, errors };
}

/**
 * "17.4126, 78.4071" (as copied from Google Maps) -> { latitude, longitude }; empty clears it.
 * Returns { error } for anything else.
 */
function parseLocation(raw) {
  const s = str(raw, 60);
  if (!s) return { latitude: null, longitude: null };
  const m = s.match(/^(-?\d{1,3}(?:\.\d+)?)\s*[,\s]\s*(-?\d{1,3}(?:\.\d+)?)$/);
  const latitude = m ? Number(m[1]) : NaN;
  const longitude = m ? Number(m[2]) : NaN;
  if (!(Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180)) {
    return { error: 'Map location should be latitude, longitude – e.g. 17.4126, 78.4071. In Google Maps, press and hold on your restaurant and copy the numbers shown.' };
  }
  return { latitude, longitude };
}

/** Shown when Iftar times would fall back to the default city. */
const needsLocation = (r) => !sunset.placeCoords(r) && !sunset.isKnownCity(r.city);

const ADDON_CATEGORIES = ['food', 'decor', 'service', 'other'];

function addonFromBody(b) {
  const a = {
    name: str(b.name, 120), description: str(b.description, 500),
    category: ADDON_CATEGORIES.includes(b.category) ? b.category : 'other',
    pricing: b.pricing === 'flat' ? 'flat' : 'per_guest', price: money.toMinor(b.price),
  };
  const errors = [];
  if (!a.name) errors.push('Give the extra a name, e.g. “Live Shawarma Counter”.');
  if (!(a.price > 0)) errors.push('Enter a price.');
  return { a, errors };
}

function menuFromBody(b) {
  const m = {
    kind: b.kind === 'package' ? 'package' : 'set',
    name: str(b.name, 120), description: str(b.description, 1000), items: str(b.items, 4000),
    diet: DIETS.includes(b.diet) ? b.diet : 'non-veg', price_per_person: money.toMinor(b.price_per_person),
    min_pax: int(b.min_pax) || 1, meal: sessions.normalizeMeal(b.meal),
  };
  const errors = [];
  if (!m.name) errors.push(m.kind === 'package' ? 'Give the package a name, e.g. “Gold Iftar Package”.' : 'Give the menu a name, e.g. “Royal Iftar Platter”.');
  if (!(m.price_per_person > 0)) errors.push('Enter the price per person.');
  if (m.kind === 'set' && !m.items) errors.push('List the dishes included in this menu.');
  if (m.kind === 'package') m.items = '';
  return { m, errors };
}

const DISH_DIETS = ['veg', 'non-veg'];
function dishFromBody(b) {
  const d = {
    name: str(b.name, 120), description: str(b.description, 300),
    course: packages.COURSE_KEYS.includes(b.course) ? b.course : null, diet: DISH_DIETS.includes(b.diet) ? b.diet : 'non-veg',
  };
  const errors = [];
  if (!d.name) errors.push('Enter the dish name.');
  if (!d.course) errors.push('Choose a course.');
  return { d, errors };
}

module.exports = (db) => {
  const router = express.Router();
  router.use(requireAuth('restaurant'));
  router.use((req, res, next) => {
    if (!req.restaurant) return res.status(500).render('error', { title: 'Profile missing', message: 'Your restaurant profile is missing. Please contact support.' });
    next();
  });
  // Every change an admin saves while managing a listing goes in the audit log.
  router.use((req, res, next) => {
    if (req.managing && req.method === 'POST') {
      res.on('finish', () => {
        if (res.statusCode < 400) {
          audit.log(db, req.user.id, 'restaurant.edit', 'restaurant', req.restaurant.id, `${req.method} ${req.path}`)
            .catch((err) => console.error('[audit] restaurant.edit', err.message));
        }
      });
    }
    next();
  });

  /* ---------- One-time onboarding fee ---------- */
  const feeView = (req, res, extra = {}) => res.render('restaurant/fee', {
    title: 'Onboarding fee', bare: true, amount: req.restaurant.fee_due, needsPhone: !req.user.phone && !req.restaurant.phone, ...extra,
  });
  const afterFee = (req, res, result) => {
    if (result.state === 'paid') return res.redirect(303, '/welcome/ready?paid=1');
    if (result.state === 'unpaid') req.flash('error', 'The payment wasn’t completed. Nothing was charged; you can try again.');
    else req.flash('error', 'We couldn’t confirm that payment yet. If money left your account, it will show here shortly – please don’t pay twice.');
    return res.redirect(303, '/restaurant/fee');
  };

  router.get('/fee', (req, res) => {
    if (!fees.owes(req.restaurant)) return res.redirect('/restaurant');
    feeView(req, res);
  });

  router.post('/fee', async (req, res) => {
    if (req.managing) { req.flash('error', 'Only the restaurant can pay its onboarding fee.'); return res.redirect('/restaurant'); }
    if (!fees.owes(req.restaurant)) return res.redirect('/restaurant');
    // The gateway needs a mobile number.
    if (!req.user.phone && !req.restaurant.phone) {
      const phone = normalizePhone(req.body.phone);
      if (!phone) { req.flash('error', 'Please enter a valid mobile number to continue to payment.'); return res.redirect(303, '/restaurant/fee'); }
      await db.prepare('UPDATE users SET phone = ? WHERE id = ?').run(phone, req.user.id);
      req.user.phone = phone;
    }
    if (!payments.isLive() && !config.demoPayments) {
      console.error(`[fee] restaurant ${req.restaurant.id}: Cashfree keys are not configured; payment refused`);
      req.flash('error', 'Online payment isn’t available right now. Please try again shortly or write to us.');
      return res.redirect(303, '/restaurant/fee');
    }
    let start;
    try {
      start = await fees.start(db, req.restaurant, req.user);
    } catch (err) {
      if (!(err instanceof payments.PaymentError)) throw err;
      console.error(`[fee] create order for restaurant ${req.restaurant.id} failed:`, err.message);
      req.flash('error', 'We couldn’t reach the payment gateway. Please try again in a moment.');
      return res.redirect(303, '/restaurant/fee');
    }
    if (start.demo) return res.redirect(303, `/restaurant/fee/demo?order=${encodeURIComponent(start.orderId)}`);
    res.render('restaurant/fee-redirect', { title: 'Redirecting to payment', bare: true, sessionId: start.sessionId, mode: payments.sdkMode(), amount: req.restaurant.fee_due });
  });

  // Cashfree sends the owner back here; the order is re-fetched server-side, never trusted from the URL.
  router.get('/fee/return', async (req, res) => {
    const orderId = String(req.query.order_id || '');
    if (fees.restaurantIdFromOrder(orderId) !== req.restaurant.id) return res.redirect('/restaurant/fee');
    let result;
    try {
      result = await fees.settle(db, orderId);
    } catch (err) {
      if (!(err instanceof payments.PaymentError)) throw err;
      result = { state: 'pending' };
    }
    return afterFee(req, res, result);
  });

  // Built-in payment simulator, only when Cashfree is not configured (local, tests, previews).
  router.get('/fee/demo', (req, res) => {
    if (payments.isLive() || !config.demoPayments) return res.redirect('/restaurant/fee');
    if (!fees.owes(req.restaurant)) return res.redirect('/restaurant');
    feeView(req, res, { demoOrder: String(req.query.order || '') });
  });

  router.post('/fee/demo', async (req, res) => {
    if (payments.isLive() || !config.demoPayments) return res.status(404).end();
    const f = await db.prepare(`SELECT order_id FROM restaurant_fees WHERE order_id = ? AND restaurant_id = ? AND provider = 'demo'`)
      .get(String(req.body.order_id || ''), req.restaurant.id);
    if (!f) { req.flash('error', 'Payment session not found. Please start again.'); return res.redirect(303, '/restaurant/fee'); }
    return afterFee(req, res, await fees.settle(db, f.order_id));
  });

  const ownVenue = async (req) => await db.prepare('SELECT * FROM venues WHERE id = ? AND restaurant_id = ?').get(req.params.id, req.restaurant.id);
  const ownMenu = async (req) => await db.prepare('SELECT * FROM menus WHERE id = ? AND restaurant_id = ?').get(req.params.id, req.restaurant.id);
  const notFound = (res) => res.status(404).render('error', { title: 'Not found', message: 'That item doesn’t belong to your restaurant.' });

  const loadVenues = (rid) => db.prepare(
    `SELECT v.*, (SELECT filename FROM venue_images WHERE venue_id = v.id ORDER BY sort_order, id LIMIT 1) AS image,
            (SELECT COUNT(*) FROM venue_images WHERE venue_id = v.id) AS photos,
            (SELECT COUNT(*) FROM bookings b WHERE b.venue_id = v.id AND b.status = 'confirmed' AND b.event_date >= ?) AS upcoming
     FROM venues v WHERE v.restaurant_id = ? ORDER BY v.active DESC, v.name`
  ).all(todayISO(), rid);
  const loadMenus = async (rid) => Promise.all((await db.prepare('SELECT * FROM menus WHERE restaurant_id = ? ORDER BY active DESC, price_per_person').all(rid))
    .map(async (m) => (m.kind === 'package' ? { ...m, rules: await packages.summary(await packages.load(db, m.id)) } : m)));
  const loadAddons = (rid) => db.prepare('SELECT * FROM addons WHERE restaurant_id = ? ORDER BY active DESC, category, price').all(rid);

  /** What's still missing before hosts can find and book this restaurant (and a few things that help). */
  function setupSteps(r, user, venues, menus) {
    const liveVenue = venues.some((v) => v.active && Number(v.photos) >= MIN_PHOTOS);
    return [
      { key: 'venue', done: liveVenue, label: 'Add a party venue with 3+ photos', hint: 'A room, rooftop or hall hosts can reserve.', href: venues.length ? `/restaurant/venues/${venues[0].id}/edit` : '/restaurant/venues/new' },
      { key: 'menu', done: menus.some((m) => m.active), label: 'Add an Iftar menu', hint: 'A set menu or package with a per-guest price.', href: '/restaurant/menus/new' },
      { key: 'payout', done: Boolean(r.payout_upi || r.payout_account), label: 'Add payout details', hint: 'UPI or bank account for your earnings.', href: '/restaurant/profile#payout' },
      { key: 'about', done: String(r.description || '').length >= 40, label: 'Describe your restaurant', hint: 'Two or three lines on the food and the setting.', href: '/restaurant/profile' },
      { key: 'map', done: !needsLocation(r) && Boolean(sunset.placeCoords(r) || r.address), label: 'Add your address or map pin', hint: 'Iftar times and directions depend on it.', href: '/restaurant/profile#location' },
      { key: 'email', done: Boolean(user.email_verified_at) || user.role === 'admin', label: 'Confirm your email', hint: 'Booking alerts and payout statements go there.', href: null },
    ];
  }

  router.get('/', async (req, res) => {
    const r = req.restaurant;
    const rid = r.id;
    const today = todayISO();
    const [venues, menus, addons] = await Promise.all([loadVenues(rid), loadMenus(rid), loadAddons(rid)]);
    const rows = await db.prepare(
      `SELECT b.*, v.name AS venue_name, m.name AS menu_name, u.name AS host_name, u.phone AS host_phone, u.email AS host_email,
              vu.label AS unit_label, vu.kind AS unit_kind, vu.seats AS unit_seats
       FROM bookings b JOIN venues v ON v.id = b.venue_id JOIN menus m ON m.id = b.menu_id JOIN users u ON u.id = b.host_id
       LEFT JOIN venue_units vu ON vu.id = b.unit_id
       WHERE v.restaurant_id = ? AND b.status = 'confirmed' AND b.event_date >= ?
       ORDER BY b.event_date, b.arrival_time LIMIT 50`
    ).all(rid, today);
    const bookings = await Promise.all(rows.map(async (b, i) => ({
      ...b, rsvp: await rsvpSummary(db, b.id),
      ...(i === 0 ? { addons: await bookingAddons(db, b.id), dishes: await packages.bookingSelection(db, b.id) } : {}),
    })));
    // The next 14 nights: parties, guests and closed nights, for the week-ahead strip.
    const horizon = addDays(today, 13);
    const closed = await db.prepare(`SELECT date, venue_id FROM closed_dates WHERE restaurant_id = ? AND date BETWEEN ? AND ?`).all(rid, today, horizon);
    const days = [];
    for (let d = today; d <= horizon; d = addDays(d, 1)) {
      const on = bookings.filter((b) => b.event_date === d);
      days.push({ date: d, parties: on.length, guests: on.reduce((n, b) => n + b.guest_count, 0), closed: closed.some((c) => c.date === d && !c.venue_id), partly: closed.some((c) => c.date === d && c.venue_id) });
    }
    const month = today.slice(0, 7);
    const stats = await db.prepare(
      `SELECT COUNT(*) FILTER (WHERE b.event_date >= ?) AS upcoming,
              COALESCE(SUM(b.guest_count) FILTER (WHERE b.event_date BETWEEN ? AND ?), 0) AS guests30,
              COALESCE(SUM(b.total_amount - b.platform_fee) FILTER (WHERE substr(b.event_date, 1, 7) = ?), 0) AS month_revenue,
              COUNT(*) FILTER (WHERE substr(b.event_date, 1, 7) = ?) AS month_bookings,
              COALESCE(SUM(b.total_amount - b.platform_fee) FILTER (WHERE b.event_date < ? AND b.payout_status = 'unpaid'), 0) AS owed,
              COALESCE(SUM(b.total_amount - b.platform_fee) FILTER (WHERE b.payout_status = 'paid'), 0) AS paid_out,
              COALESCE(SUM(b.total_amount - b.platform_fee), 0) AS revenue,
              COUNT(*) AS bookings
       FROM bookings b JOIN venues v ON v.id = b.venue_id WHERE v.restaurant_id = ? AND b.status = 'confirmed'`
    ).get(today, today, addDays(today, 29), month, month, today, rid);
    const recentReviews = await reviews.published(db, rid, 3);
    const steps = setupSteps(r, req.user, venues, menus);
    const firstLive = venues.find((v) => v.active);
    res.render('restaurant/dashboard', {
      title: 'Overview', venues, menus, addons, bookings, stats, days, steps, recentReviews,
      rating: await reviews.summary(db, rid), needsLocation: needsLocation(r),
      shareUrl: firstLive ? `${config.baseUrl}/venues/${firstLive.id}` : null, today,
    });
  });

  router.get('/venues', async (req, res) => res.render('restaurant/venues', { title: 'Venues', venues: await loadVenues(req.restaurant.id), minPhotos: MIN_PHOTOS }));
  router.get('/menus', async (req, res) => res.render('restaurant/menus', { title: 'Menus & packages', menus: await loadMenus(req.restaurant.id) }));
  router.get('/addons', async (req, res) => res.render('restaurant/addons', { title: 'Extras', addons: await loadAddons(req.restaurant.id) }));

  /* ---------- Bookings history, payouts and closed dates ---------- */

  /** The same list as a spreadsheet (for the kitchen and the accounts team). */
  router.get('/bookings.csv', async (req, res) => {
    const show = ['past', 'cancelled'].includes(req.query.show) ? req.query.show : 'upcoming';
    const where = { upcoming: `b.status = 'confirmed' AND b.event_date >= ?`, past: `b.status = 'confirmed' AND b.event_date < ?`, cancelled: `b.status = 'cancelled' AND b.paid_at IS NOT NULL AND ? IS NOT NULL` }[show];
    const rows = await db.prepare(
      `SELECT b.*, v.name AS venue_name, m.name AS menu_name, u.name AS host_name, u.phone AS host_phone
       FROM bookings b JOIN venues v ON v.id = b.venue_id JOIN menus m ON m.id = b.menu_id JOIN users u ON u.id = b.host_id
       WHERE v.restaurant_id = ? AND ${where} ORDER BY b.event_date, b.arrival_time LIMIT 2000`
    ).all(req.restaurant.id, todayISO());
    const cell = (v) => { const t = String(v ?? ''); return /^[=+\-@\t\r]/.test(t) ? `"'${t.replace(/"/g, '""')}"` : /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
    const lines = [['Booking', 'Date', 'Arrival', 'Party', 'Host', 'Host phone', 'Venue', 'Menu', 'Guests', ...(res.locals.canFinance ? ['Your payout', 'Payout status'] : [])]];
    for (const b of rows) {
      lines.push([b.id, b.event_date, b.arrival_time, b.title, b.host_name, b.host_phone, b.venue_name, b.menu_name, b.guest_count,
        ...(res.locals.canFinance ? [money.toMajor(b.total_amount - b.platform_fee), b.payout_status] : [])]);
    }
    res.type('text/csv').attachment(`iftarparty-bookings-${show}.csv`).send(`${lines.map((l) => l.map(cell).join(',')).join('\n')}\n`);
  });

  router.get('/bookings', async (req, res) => {
    const show = ['past', 'cancelled'].includes(req.query.show) ? req.query.show : 'upcoming';
    const where = {
      upcoming: `b.status = 'confirmed' AND b.event_date >= ?`,
      past: `b.status = 'confirmed' AND b.event_date < ?`,
      cancelled: `b.status = 'cancelled' AND b.paid_at IS NOT NULL AND ? IS NOT NULL`,
    }[show];
    const rows = await db.prepare(
      `SELECT b.*, v.name AS venue_name, m.name AS menu_name, u.name AS host_name, u.phone AS host_phone, u.email AS host_email
       FROM bookings b JOIN venues v ON v.id = b.venue_id JOIN menus m ON m.id = b.menu_id JOIN users u ON u.id = b.host_id
       WHERE v.restaurant_id = ? AND ${where}
       ORDER BY b.event_date ${show === 'upcoming' ? 'ASC' : 'DESC'}, b.arrival_time LIMIT 200`
    ).all(req.restaurant.id, todayISO());
    const bookings = await Promise.all(rows.map(async (b) => ({ ...b, rsvp: await rsvpSummary(db, b.id), addons: await bookingAddons(db, b.id), dishes: await packages.bookingSelection(db, b.id) })));
    res.render('restaurant/bookings', { title: 'Bookings', bookings, show });
  });

  router.get('/payouts', async (req, res) => {
    // An admin managing the listing sees the restaurant's money only if they are the super admin.
    if (req.managing && !canFinance(req.user)) return res.status(403).render('error', { title: 'Not allowed', message: 'Payouts and financial data are limited to the super admin.' });
    const rid = req.restaurant.id;
    const today = todayISO();
    const totals = await db.prepare(
      `SELECT COALESCE(SUM(CASE WHEN b.event_date < ? AND b.payout_status = 'unpaid' THEN b.total_amount - b.platform_fee END), 0) AS owed,
              COUNT(*) FILTER (WHERE b.event_date < ? AND b.payout_status = 'unpaid') AS owed_bookings,
              COALESCE(SUM(CASE WHEN b.event_date >= ? AND b.payout_status = 'unpaid' THEN b.total_amount - b.platform_fee END), 0) AS upcoming,
              COALESCE(SUM(CASE WHEN b.payout_status = 'paid' THEN b.total_amount - b.platform_fee END), 0) AS paid
       FROM bookings b JOIN venues v ON v.id = b.venue_id WHERE v.restaurant_id = ? AND b.status = 'confirmed'`
    ).get(today, today, today, rid);
    const owed = await db.prepare(
      `SELECT b.id, b.event_date, b.guest_count, b.title, b.total_amount - b.platform_fee AS amount, v.name AS venue_name
       FROM bookings b JOIN venues v ON v.id = b.venue_id
       WHERE v.restaurant_id = ? AND b.status = 'confirmed' AND b.event_date < ? AND b.payout_status = 'unpaid' ORDER BY b.event_date`
    ).all(rid, today);
    const history = await db.prepare(
      `SELECT b.payout_ref, MAX(b.payout_at) AS paid_at, COUNT(*) AS bookings, SUM(b.total_amount - b.platform_fee) AS amount,
              string_agg('#' || b.id::text || ' ' || b.event_date, ', ' ORDER BY b.event_date) AS detail
       FROM bookings b JOIN venues v ON v.id = b.venue_id
       WHERE v.restaurant_id = ? AND b.payout_status = 'paid' GROUP BY b.payout_ref ORDER BY paid_at DESC LIMIT 100`
    ).all(rid);
    res.render('restaurant/payouts', { title: 'Payouts', totals, owed, history });
  });

  router.get(['/calendar', '/closed-dates'], async (req, res) => {
    const rid = req.restaurant.id;
    const today = todayISO();
    const closed = await db.prepare(
      `SELECT c.*, v.name AS venue_name FROM closed_dates c LEFT JOIN venues v ON v.id = c.venue_id
       WHERE c.restaurant_id = ? AND c.date >= ? ORDER BY c.date, v.name NULLS FIRST`
    ).all(rid, today);
    const venues = await db.prepare('SELECT id, name FROM venues WHERE restaurant_id = ? ORDER BY active DESC, name').all(rid);
    // Month grid: ?m=YYYY-MM (this month by default), bookings and closed nights per day.
    const m = /^\d{4}-\d{2}$/.test(req.query.m || '') && `${req.query.m}-01` >= `${today.slice(0, 7)}-01` ? req.query.m : today.slice(0, 7);
    const first = `${m}-01`;
    const last = addDays(addDays(first, 32).slice(0, 7) + '-01', -1);
    const booked = await db.prepare(
      `SELECT b.id, b.event_date, b.title, b.guest_count, b.arrival_time, v.name AS venue_name FROM bookings b JOIN venues v ON v.id = b.venue_id
       WHERE v.restaurant_id = ? AND b.status = 'confirmed' AND b.event_date BETWEEN ? AND ? ORDER BY b.event_date, b.arrival_time`
    ).all(rid, first, last);
    const offDays = await db.prepare(`SELECT date, venue_id FROM closed_dates WHERE restaurant_id = ? AND date BETWEEN ? AND ?`).all(rid, first, last);
    const cells = [];
    const lead = (new Date(`${first}T00:00:00Z`).getUTCDay() + 6) % 7; // weeks start on Monday
    for (let i = 0; i < lead; i++) cells.push(null);
    for (let d = first; d <= last; d = addDays(d, 1)) {
      cells.push({ date: d, past: d < today, today: d === today, parties: booked.filter((b) => b.event_date === d),
        closed: offDays.some((c) => c.date === d && !c.venue_id), partly: offDays.some((c) => c.date === d && c.venue_id) });
    }
    const shift = (k) => addDays(`${m}-15`, 30 * k).slice(0, 7);
    res.render('restaurant/closed-dates', {
      title: 'Calendar', closed, venues, today, cells, month: m, prevMonth: m > today.slice(0, 7) ? shift(-1) : null, nextMonth: shift(1),
      monthLabel: new Date(`${first}T00:00:00Z`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' }),
    });
  });

  router.post('/closed-dates', async (req, res) => {
    const rid = req.restaurant.id;
    const from = String(req.body.date || '');
    const to = String(req.body.to || '') || from;
    const note = String(req.body.note || '').trim().slice(0, 200);
    const venueId = req.body.venue_id && req.body.venue_id !== 'all' ? Number(req.body.venue_id) : null;
    const fail = (msg) => { req.flash('error', msg); res.redirect('/restaurant/calendar'); };
    if (!isValidDate(from) || !isValidDate(to) || to < from) return fail('Choose a valid date (and an end date on or after it).');
    if (from < todayISO()) return fail('Choose today or a future date.');
    if (venueId && !await db.prepare('SELECT 1 FROM venues WHERE id = ? AND restaurant_id = ?').get(venueId, rid)) return fail('Choose one of your venues.');
    const dates = [];
    for (let d = from; d <= to && dates.length <= 62; d = addDays(d, 1)) dates.push(d);
    if (dates.length > 62) return fail('Close at most 62 days at a time.');
    // Never close a night someone has already paid for: those bookings must be moved or cancelled by our team.
    const taken = await db.prepare(
      `SELECT b.event_date, v.name FROM bookings b JOIN venues v ON v.id = b.venue_id
       WHERE v.restaurant_id = ? AND b.status IN ('confirmed', 'pending_payment') AND b.event_date BETWEEN ? AND ? ${venueId ? 'AND v.id = ?' : ''}
       ORDER BY b.event_date`
    ).all(rid, from, to, ...(venueId ? [venueId] : []));
    if (taken.length) {
      return fail(`You have bookings on ${[...new Set(taken.map((t) => `${fmt.shortDate(t.event_date)} (${t.name})`))].slice(0, 5).join(', ')}. Those nights can’t be closed – contact ${config.legal.email} if you can’t host them.`);
    }
    let added = 0;
    for (const d of dates) {
      added += (await db.prepare(
        `INSERT INTO closed_dates (restaurant_id, venue_id, date, note) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`
      ).run(rid, venueId, d, note)).changes;
    }
    req.flash('success', added ? `Closed ${added} date${added === 1 ? '' : 's'}. Hosts can’t book ${venueId ? 'that venue' : 'any of your venues'} then.` : 'Those dates were already closed.');
    res.redirect('/restaurant/calendar');
  });

  router.post('/closed-dates/:id/delete', async (req, res) => {
    await db.prepare('DELETE FROM closed_dates WHERE id = ? AND restaurant_id = ?').run(req.params.id, req.restaurant.id);
    req.flash('success', 'Date reopened for bookings.');
    res.redirect('/restaurant/calendar');
  });

  const locationText = (r) => (sunset.placeCoords(r) ? `${r.latitude}, ${r.longitude}` : '');
  router.get('/profile', (req, res) => res.render('restaurant/profile', {
    title: 'Restaurant profile', form: { ...req.restaurant, location: locationText(req.restaurant) }, errors: [], needsLocation: needsLocation(req.restaurant),
  }));
  router.post('/profile', async (req, res) => {
    const b = req.body;
    const form = {
      name: str(b.name, 120), description: str(b.description), cuisine: str(b.cuisine, 200),
      address: str(b.address, 300), area: str(b.area, 120), city: str(b.city, 120), phone: (require('../services/guestlist').normalizePhone(b.phone) || str(b.phone, 30)),
      payout_name: str(b.payout_name, 120), payout_upi: str(b.payout_upi, 120),
      payout_account: str(b.payout_account, 34).replace(/\s/g, ''), payout_ifsc: str(b.payout_ifsc, 11).toUpperCase(),
      location: str(b.location, 60),
    };
    if (req.managing && !canFinance(req.user)) {
      // Bank details are hidden from other admins, so keep what is on file.
      for (const k of ['payout_name', 'payout_upi', 'payout_account', 'payout_ifsc']) form[k] = req.restaurant[k] || '';
    }
    const errors = [];
    const loc = parseLocation(form.location);
    if (loc.error) errors.push(loc.error);
    if (!form.name) errors.push('Restaurant name is required.');
    if (!form.city) errors.push('City is required so hosts can find you.');
    if (form.payout_upi && !/^[\w.-]{2,}@[a-zA-Z]{2,}$/.test(form.payout_upi)) errors.push('UPI ID looks invalid (e.g. noormahal@okhdfc).');
    if (form.payout_ifsc && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(form.payout_ifsc)) errors.push('IFSC code looks invalid (e.g. HDFC0001234).');
    if (form.payout_account && !/^\d{9,18}$/.test(form.payout_account)) errors.push('Bank account number should be 9–18 digits.');
    if (errors.length) return res.status(422).render('restaurant/profile', { title: 'Restaurant profile', form, errors, needsLocation: needsLocation({ ...form, ...loc }) });
    await db.prepare(`UPDATE restaurants SET name=?, description=?, cuisine=?, address=?, area=?, city=?, phone=?,
                payout_name=?, payout_upi=?, payout_account=?, payout_ifsc=?, latitude=?, longitude=? WHERE id=?`)
      .run(form.name, form.description, form.cuisine, form.address, form.area, form.city, form.phone,
        form.payout_name, form.payout_upi, form.payout_account, form.payout_ifsc, loc.latitude, loc.longitude, req.restaurant.id);
    req.flash(needsLocation({ city: form.city, ...loc }) ? 'info' : 'success', needsLocation({ city: form.city, ...loc })
      ? `Profile updated. We don’t recognise “${form.city}”, so add your map location to get exact Iftar times.`
      : 'Profile updated.');
    res.redirect('/restaurant/profile');
  });

  // ---- Venues ----
  /** Seating rows for the venue form: saved (or re-posted) rows plus two blank ones, fees in major units. */
  const seatRows = (rows, { raw = false } = {}) => {
    const list = (rows || []).map((u) => ({ ...u, fee: raw ? u.fee : money.toMajor(u.fee || 0) }));
    return [...list, {}, {}].slice(0, seating.MAX_ROWS);
  };
  const postedRows = (body) => (Array.isArray(body.units) ? body.units : Object.values(body.units || {}))
    .filter((r) => r && (String(r.label || '').trim() || r.seats || r.quantity));
  router.get('/venues/new', (req, res) => res.render('restaurant/venue-form', { title: 'Add a party venue', venue: { min_pax: 20, max_pax: 100 }, images: [], errors: [], seatRows: seatRows([]) }));

  router.post('/venues', imageUpload.array('images', 8), async (req, res) => {
    const { v, errors } = venueFromBody(req.body);
    // Hosts choose on the space, so a new venue needs a few angles of it.
    if ((req.files?.length || 0) < MIN_PHOTOS) errors.push(`Add at least ${MIN_PHOTOS} photos of the space – the room, the seating and the setting (JPG, PNG or WebP, up to 5 MB each).`);
    if (errors.length) {
      return res.status(422).render('restaurant/venue-form', { title: 'Add a party venue', venue: { ...req.body, hire_fee: req.body.hire_fee }, images: [], errors, rawFee: true, seatRows: seatRows(postedRows(req.body), { raw: true }) });
    }
    const id = Number((await db.prepare(
      'INSERT INTO venues (restaurant_id, name, description, amenities, ambience, min_pax, max_pax, hire_fee, extra_time_fee, dinner_start, dinner_minutes, mosque_name, mosque_walk_minutes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(req.restaurant.id, v.name, v.description, v.amenities, v.ambience, v.min_pax, v.max_pax, v.hire_fee, v.extra_time_fee, v.dinner_start, v.dinner_minutes, v.mosque_name, v.mosque_walk_minutes)).lastInsertRowid);
    await seating.saveRows(db, id, v.units);
    const ins = db.prepare('INSERT INTO venue_images (venue_id, filename, sort_order) VALUES (?, ?, ?)');
    for (const [i, name] of (await storage.saveImages(req.files)).entries()) await ins.run(id, name, i);
    req.flash('success', `${v.name} is live. Hosts can now find and book it.`);
    res.redirect('/restaurant/venues');
  });

  router.get('/venues/:id/edit', async (req, res) => {
    const venue = await ownVenue(req);
    if (!venue) return notFound(res);
    const images = await db.prepare('SELECT * FROM venue_images WHERE venue_id = ? ORDER BY sort_order, id').all(venue.id);
    res.render('restaurant/venue-form', { title: `Edit ${venue.name}`, venue, images, errors: [], seatRows: seatRows(await seating.units(db, venue.id)) });
  });

  router.post('/venues/:id', imageUpload.array('images', 8), async (req, res) => {
    const venue = await ownVenue(req);
    if (!venue) {
      return notFound(res);
    }
    const { v, errors } = venueFromBody(req.body);
    const images = await db.prepare('SELECT * FROM venue_images WHERE venue_id = ? ORDER BY sort_order, id').all(venue.id);
    if (errors.length) {
      return res.status(422).render('restaurant/venue-form', { title: `Edit ${venue.name}`, venue: { ...req.body, id: venue.id }, images, errors, rawFee: true, seatRows: seatRows(postedRows(req.body), { raw: true }) });
    }
    await db.prepare('UPDATE venues SET name=?, description=?, amenities=?, ambience=?, min_pax=?, max_pax=?, hire_fee=?, extra_time_fee=?, dinner_start=?, dinner_minutes=?, mosque_name=?, mosque_walk_minutes=? WHERE id=?')
      .run(v.name, v.description, v.amenities, v.ambience, v.min_pax, v.max_pax, v.hire_fee, v.extra_time_fee, v.dinner_start, v.dinner_minutes, v.mosque_name, v.mosque_walk_minutes, venue.id);
    await seating.saveRows(db, venue.id, v.units);
    const ins = db.prepare('INSERT INTO venue_images (venue_id, filename, sort_order) VALUES (?, ?, ?)');
    const added = await storage.saveImages(req.files);
    for (const [i, name] of added.entries()) await ins.run(venue.id, name, images.length + i);
    const photos = images.length + added.length;
    req.flash('success', photos < MIN_PHOTOS
      ? `Venue updated. Add ${MIN_PHOTOS - photos} more photo${MIN_PHOTOS - photos === 1 ? '' : 's'} – hosts pick venues by how the space looks.`
      : 'Venue updated.');
    res.redirect(`/restaurant/venues/${venue.id}/edit`);
  });

  router.post('/venues/:id/images/:imageId/delete', async (req, res) => {
    const venue = await ownVenue(req);
    if (!venue) return notFound(res);
    const count = (await db.prepare('SELECT COUNT(*) AS n FROM venue_images WHERE venue_id = ?').get(venue.id)).n;
    const img = await db.prepare('SELECT * FROM venue_images WHERE id = ? AND venue_id = ?').get(req.params.imageId, venue.id);
    if (img && count <= 1) req.flash('error', 'Keep at least one photo – upload a replacement first.');
    else if (img) {
      await db.prepare('DELETE FROM venue_images WHERE id = ?').run(img.id);
      await storage.remove(img.filename);
      req.flash('success', 'Photo removed.');
    }
    res.redirect(`/restaurant/venues/${venue.id}/edit`);
  });

  router.post('/venues/:id/toggle', async (req, res) => {
    const venue = await ownVenue(req);
    if (!venue) return notFound(res);
    await db.prepare('UPDATE venues SET active = 1 - active WHERE id = ?').run(venue.id);
    req.flash('success', venue.active ? `${venue.name} is hidden from search. Existing bookings are unaffected.` : `${venue.name} is listed again.`);
    res.redirect('/restaurant/venues');
  });

  // ---- Menus ----
  const dishCatalog = async (rid) => await db.prepare('SELECT * FROM dishes WHERE restaurant_id = ? AND active = 1 ORDER BY name').all(rid);
  const menuForm = async (req, res, { title, menu, def = {}, errors = [], rawPrice = false, status = 200 }) =>
    res.status(status).render('restaurant/menu-form', {
      title, menu, def, errors, rawPrice, courses: packages.COURSES, dishes: await dishCatalog(req.restaurant.id),
      minDishes: await require('../services/settings').minPackageDishes(db),
    });

  /** Validate + persist a set menu or package in one transaction. Returns the menu id or null with errors rendered. */
  async function saveMenu(req, res, existing) {
    const { m, errors } = menuFromBody(req.body);
    const def = m.kind === 'package' ? await packages.parseDefinition(db, req.restaurant.id, req.body) : null;
    if (def) errors.push(...def.errors);
    if (errors.length) {
      await menuForm(req, res, {
        title: existing ? `Edit ${existing.name}` : 'Add a menu or package', menu: { ...req.body, id: existing?.id },
        def: req.body, errors, rawPrice: true, status: 422,
      });
      return null;
    }
    return transaction(db, async () => {
      let id = existing?.id;
      if (existing) {
        // Existing bookings keep the price and dishes they were quoted (stored on the booking).
        await db.prepare('UPDATE menus SET kind=?, meal=?, name=?, description=?, items=?, diet=?, price_per_person=?, min_pax=? WHERE id=?')
          .run(m.kind, m.meal, m.name, m.description, m.items, m.diet, m.price_per_person, m.min_pax, id);
      } else {
        id = Number((await db.prepare('INSERT INTO menus (restaurant_id, kind, meal, name, description, items, diet, price_per_person, min_pax) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(req.restaurant.id, m.kind, m.meal, m.name, m.description, m.items, m.diet, m.price_per_person, m.min_pax)).lastInsertRowid);
      }
      await packages.saveDefinition(db, id, def || { rules: [], dishIds: [] });
      return id;
    });
  }

  router.get('/menus/new', async (req, res) => {
    const kind = req.query.kind === 'package' ? 'package' : 'set';
    const meal = sessions.normalizeMeal(req.query.meal);
    await menuForm(req, res, { title: kind === 'package' ? 'Add a package' : `Add a${meal === 'iftar' ? 'n' : ''} ${sessions.mealLabel(meal)} menu`, menu: { kind, meal, diet: 'non-veg', min_pax: 1 } });
  });

  router.post('/menus', async (req, res) => {
    const id = await saveMenu(req, res, null);
    if (!id) return;
    req.flash('success', `${req.body.kind === 'package' ? 'Package' : 'Menu'} “${str(req.body.name, 120)}” added.`);
    res.redirect('/restaurant/menus');
  });

  router.get('/menus/:id/edit', async (req, res) => {
    const menu = await ownMenu(req);
    if (!menu) return notFound(res);
    await menuForm(req, res, { title: `Edit ${menu.name}`, menu, def: await packages.definitionForForm(db, menu.id) });
  });

  router.post('/menus/:id', async (req, res) => {
    const menu = await ownMenu(req);
    if (!menu) return notFound(res);
    if (!await saveMenu(req, res, menu)) return;
    req.flash('success', 'Saved. Existing bookings keep their original price and dishes.');
    res.redirect('/restaurant/menus');
  });

  // ---- Dish catalogue (used to build packages) ----
  router.get('/dishes', async (req, res) => {
    const all = await db.prepare('SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY active DESC, name').all(req.restaurant.id);
    const groups = packages.COURSES.map(([course, label]) => ({ course, label, dishes: all.filter((d) => d.course === course) }));
    res.render('restaurant/dishes', { title: 'Dish catalogue', groups, courses: packages.COURSES, form: {}, errors: [], editing: null });
  });

  router.post('/dishes', async (req, res) => {
    const { d, errors } = dishFromBody(req.body);
    if (errors.length) {
      req.flash('error', errors.join(' '));
      return res.redirect('/restaurant/dishes');
    }
    await db.prepare('INSERT INTO dishes (restaurant_id, name, course, diet, description) VALUES (?, ?, ?, ?, ?)')
      .run(req.restaurant.id, d.name, d.course, d.diet, d.description);
    req.flash('success', `${d.name} added to ${packages.courseLabel(d.course).toLowerCase()}.`);
    res.redirect(`/restaurant/dishes#${d.course}`);
  });

  const ownDish = async (req) => await db.prepare('SELECT * FROM dishes WHERE id = ? AND restaurant_id = ?').get(req.params.id, req.restaurant.id);

  router.post('/dishes/:id', async (req, res) => {
    const dish = await ownDish(req);
    if (!dish) return notFound(res);
    const { d, errors } = dishFromBody(req.body);
    if (errors.length) req.flash('error', errors.join(' '));
    else {
      await db.prepare('UPDATE dishes SET name=?, course=?, diet=?, description=? WHERE id=?').run(d.name, d.course, d.diet, d.description, dish.id);
      if (d.course !== dish.course) await db.prepare('DELETE FROM menu_dishes WHERE dish_id = ?').run(dish.id); // no longer eligible in its old course
      req.flash('success', 'Dish updated.');
    }
    res.redirect(`/restaurant/dishes#${d.course || dish.course}`);
  });

  router.post('/dishes/:id/toggle', async (req, res) => {
    const dish = await ownDish(req);
    if (!dish) return notFound(res);
    await db.prepare('UPDATE dishes SET active = 1 - active WHERE id = ?').run(dish.id);
    req.flash('success', dish.active ? `${dish.name} is unavailable – hidden from all packages.` : `${dish.name} is available again.`);
    res.redirect(`/restaurant/dishes#${dish.course}`);
  });

  router.post('/menus/:id/toggle', async (req, res) => {
    const menu = await ownMenu(req);
    if (!menu) return notFound(res);
    await db.prepare('UPDATE menus SET active = 1 - active WHERE id = ?').run(menu.id);
    req.flash('success', menu.active ? `“${menu.name}” is no longer offered.` : `“${menu.name}” is offered again.`);
    res.redirect('/restaurant/menus');
  });

  // ---- Reviews (published only; replies are moderated) ----
  router.get('/reviews', async (req, res) => {
    res.render('restaurant/reviews', {
      title: 'Reviews', summary: await reviews.summary(db, req.restaurant.id), list: await reviews.published(db, req.restaurant.id, 100),
      pending: (await db.prepare(`SELECT COUNT(*) n FROM reviews WHERE restaurant_id = ? AND status = 'pending'`).get(req.restaurant.id)).n,
    });
  });

  router.post('/reviews/:id/reply', async (req, res) => {
    try {
      await reviews.submitReply(db, Number(req.params.id), req.restaurant.id, req.body.reply);
      req.flash('success', 'Reply submitted. It will appear under the review once approved.');
    } catch (err) {
      if (!(err instanceof reviews.ReviewError)) throw err;
      req.flash('error', err.message);
    }
    res.redirect(`/restaurant/reviews#review-${Number(req.params.id)}`);
  });

  // ---- Packages & add-ons ----
  const ownAddon = async (req) => await db.prepare('SELECT * FROM addons WHERE id = ? AND restaurant_id = ?').get(req.params.id, req.restaurant.id);
  const addonForm = (res, title, addon, errors, rawPrice = false, status = 200) =>
    res.status(status).render('restaurant/addon-form', { title, addon, errors, rawPrice, categories: ADDON_CATEGORIES });

  router.get('/addons/new', (req, res) => addonForm(res, 'Add an extra', { pricing: 'per_guest', category: 'food' }, []));

  router.post('/addons', async (req, res) => {
    const { a, errors } = addonFromBody(req.body);
    if (errors.length) return addonForm(res, 'Add an extra', req.body, errors, true, 422);
    await db.prepare('INSERT INTO addons (restaurant_id, name, description, category, pricing, price) VALUES (?, ?, ?, ?, ?, ?)')
      .run(req.restaurant.id, a.name, a.description, a.category, a.pricing, a.price);
    req.flash('success', `Extra “${a.name}” added. Hosts can add it to any booking.`);
    res.redirect('/restaurant/addons');
  });

  router.get('/addons/:id/edit', async (req, res) => {
    const addon = await ownAddon(req);
    if (!addon) return notFound(res);
    addonForm(res, `Edit ${addon.name}`, addon, []);
  });

  router.post('/addons/:id', async (req, res) => {
    const addon = await ownAddon(req);
    if (!addon) return notFound(res);
    const { a, errors } = addonFromBody(req.body);
    if (errors.length) return addonForm(res, `Edit ${addon.name}`, { ...req.body, id: addon.id }, errors, true, 422);
    await db.prepare('UPDATE addons SET name=?, description=?, category=?, pricing=?, price=? WHERE id=?')
      .run(a.name, a.description, a.category, a.pricing, a.price, addon.id);
    req.flash('success', 'Extra updated. Existing bookings keep the price they paid.');
    res.redirect('/restaurant/addons');
  });

  router.post('/addons/:id/toggle', async (req, res) => {
    const addon = await ownAddon(req);
    if (!addon) return notFound(res);
    await db.prepare('UPDATE addons SET active = 1 - active WHERE id = ?').run(addon.id);
    req.flash('success', addon.active ? `“${addon.name}” is no longer offered.` : `“${addon.name}” is offered again.`);
    res.redirect('/restaurant/addons');
  });

  return router;
};
