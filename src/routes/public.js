'use strict';
const express = require('express');
const config = require('../config');
const money = require('../services/money');
const reviews = require('../services/reviews');
const packages = require('../services/packages');
const pricing = require('../services/pricing');
const settings = require('../services/settings');
const waitlist = require('../services/waitlist');
const ambience = require('../services/ambience');
const sessions = require('../services/sessions');
const seating = require('../services/seating');
const fmt = require('../services/format');
const storage = require('../services/storage');
const { isValidDate, todayISO, upcomingReservations, expireStaleHolds } = require('../services/bookings');

const PAGE_SIZE = 12;
const SORTS = {
  price: 'from_price ASC',
  price_desc: 'from_price DESC',
  capacity: 'max_pax DESC',
  newest: 'id DESC',
  rating: 'rating IS NULL, rating DESC, review_count DESC',
};

// "On the table": lead with the dishes people choose a venue for, not the dates and drinks.
const COURSE_RANK = { mains: 0, rice: 1, starters: 2, desserts: 3, breads: 4, openers: 5, beverages: 6 };
const OPENER_RE = /^(dates?|khajoor|rooh ?afza|water|juice|lemonade|sherbet|fruit(s| chaat| platter)?)\b/i;

/** Adds row.dishes (up to 3 signature dishes) and row.dish_count from each venue's cheapest menu. */
async function attachSignatureDishes(db, rows) {
  const ids = [...new Set(rows.map((r) => r.restaurant_id))];
  if (!ids.length) return;
  const marks = ids.map(() => '?').join(', ');
  const menus = await db.prepare(
    `SELECT DISTINCT ON (restaurant_id) id, restaurant_id, kind, items FROM menus
     WHERE active = 1 AND restaurant_id IN (${marks}) ORDER BY restaurant_id, price_per_person, id`
  ).all(...ids);
  const packageIds = menus.filter((m) => m.kind === 'package').map((m) => m.id);
  const offered = packageIds.length ? await db.prepare(
    `SELECT md.menu_id, d.name, d.course FROM menu_dishes md JOIN dishes d ON d.id = md.dish_id
     WHERE d.active = 1 AND md.menu_id IN (${packageIds.map(() => '?').join(', ')}) ORDER BY d.name`
  ).all(...packageIds) : [];
  const byRestaurant = new Map();
  for (const m of menus) {
    let names;
    if (m.kind === 'package') {
      names = offered.filter((d) => d.menu_id === m.id)
        .sort((a, b) => (COURSE_RANK[a.course] ?? 9) - (COURSE_RANK[b.course] ?? 9)).map((d) => d.name);
    } else {
      const items = String(m.items || '').split(/\r?\n|,/).map((s) => s.trim()).filter(Boolean);
      names = [...items.filter((x) => !OPENER_RE.test(x)), ...items.filter((x) => OPENER_RE.test(x))];
    }
    byRestaurant.set(m.restaurant_id, names);
  }
  for (const row of rows) {
    const names = byRestaurant.get(row.restaurant_id) || [];
    row.dishes = names.slice(0, 3);
    row.dish_count = names.length;
  }
}

/** Search-engine details for a venue page: meta description, share image and schema.org data. */
function venueSeo(venue, images, menus, rating) {
  const abs = (u) => (/^https?:/.test(u) ? u : `${config.baseUrl}${u}`);
  const place = [venue.area, venue.city].filter(Boolean).join(', ');
  const from = menus.length ? Math.min(...menus.map((m) => m.price_per_person)) : null;
  const description = `Book ${venue.name} at ${venue.restaurant_name}${place ? `, ${place}` : ''} for your Iftar party: ${venue.min_pax}–${venue.max_pax} guests${from ? `, menus from ${money.format(from)} per guest` : ''}. Pay online and send WhatsApp invites.`;
  const photos = images.map((i) => abs(storage.photoUrl(i.filename)));
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Restaurant',
    name: venue.restaurant_name,
    ...(venue.cuisine ? { servesCuisine: venue.cuisine } : {}),
    address: { '@type': 'PostalAddress', streetAddress: venue.address || undefined, addressLocality: venue.city || undefined, addressRegion: venue.area || undefined, addressCountry: 'IN' },
    ...(venue.latitude != null && venue.longitude != null ? { geo: { '@type': 'GeoCoordinates', latitude: venue.latitude, longitude: venue.longitude } } : {}),
    ...(photos.length ? { image: photos.slice(0, 5) } : {}),
    url: `${config.baseUrl}/venues/${venue.id}`,
    ...(rating?.count ? { aggregateRating: { '@type': 'AggregateRating', ratingValue: rating.avg, reviewCount: rating.count } } : {}),
    containsPlace: { '@type': 'EventVenue', name: venue.name, maximumAttendeeCapacity: venue.max_pax },
  };
  return { description: description.slice(0, 300), ogImage: photos[0] || null, jsonLd };
}

/** Venue search across location, menu, price, capacity and date availability. */
async function searchVenues(db, q, feePercent = 0) {
  const where = ['v.active = 1', 'm.active = 1', `r.status = 'approved'`];
  const params = [];
  const like = (s) => `%${String(s).trim().replace(/[%_\\]/g, (c) => `\\${c}`)}%`;

  if (q.location?.trim()) {
    where.push(`(r.city ILIKE ? ESCAPE '\\' OR r.area ILIKE ? ESCAPE '\\' OR r.address ILIKE ? ESCAPE '\\' OR r.name ILIKE ? ESCAPE '\\')`);
    params.push(...Array(4).fill(like(q.location)));
  }
  if (q.menu?.trim()) {
    // Matches set-menu text and the dishes offered inside packages.
    where.push(`(m.name ILIKE ? ESCAPE '\\' OR m.items ILIKE ? ESCAPE '\\' OR m.description ILIKE ? ESCAPE '\\' OR r.cuisine ILIKE ? ESCAPE '\\'
      OR EXISTS (SELECT 1 FROM menu_dishes md JOIN dishes d ON d.id = md.dish_id
                 WHERE md.menu_id = m.id AND d.active = 1 AND d.name ILIKE ? ESCAPE '\\'))`);
    params.push(...Array(5).fill(like(q.menu)));
  }
  if (['veg', 'non-veg', 'mixed'].includes(q.diet)) {
    where.push('m.diet = ?');
    params.push(q.diet);
  }
  const guests = Number.parseInt(q.guests, 10);
  if (guests > 0) {
    where.push('v.min_pax <= ? AND v.max_pax >= ? AND m.min_pax <= ?');
    params.push(guests, guests, guests);
  }
  const budget = pricing.parseBudget(q, money.toMinor);
  if (budget?.type === 'guest') {
    where.push('m.price_per_person <= ?');
    params.push(budget.amount);
  } else if (budget?.type === 'total' && guests > 0) {
    // Full estimate before optional extras: (food + venue) plus the platform fee.
    where.push('(m.price_per_person * ?::integer + v.hire_fee) * (100 + ?::numeric) <= ?::numeric * 100');
    params.push(guests, feePercent, budget.amount);
  }
  // Ambience filter chips (e.g. ?vibe=rooftop). Keys are matched as whole entries of the stored list.
  const vibe = typeof q.vibe === 'string' && ambience.isFilter(q.vibe) ? q.vibe : null;
  if (vibe) {
    // "Prayer area" also matches venues with a mosque a short walk away.
    where.push(vibe === 'prayer_area'
      ? `((',' || v.ambience || ',') LIKE ? OR v.mosque_walk_minutes <= ${ambience.NEARBY_MOSQUE_MINUTES})`
      : `(',' || v.ambience || ',') LIKE ?`);
    params.push(`%,${vibe},%`);
  }
  if (isValidDate(q.date)) {
    // A venue stays listed while at least one session it offers is still free that night:
    // Iftar (no Iftar or combo party), Dinner (no Dinner or combo party) or the combo (no party at all).
    // The venue page then shows the exact per-session times.
    const taken = (sessionsSql) => `EXISTS (SELECT 1 FROM bookings b WHERE b.venue_id = v.id AND b.event_date = ?
      AND (b.status = 'confirmed' OR (b.status = 'pending_payment' AND b.hold_expires_at > ?))${sessionsSql ? ` AND b.session IN (${sessionsSql})` : ''})`;
    const serves = (meal) => `EXISTS (SELECT 1 FROM menus mm WHERE mm.restaurant_id = r.id AND mm.active = 1 AND mm.meal = '${meal}')`;
    // Venues with seating inventory are shared, so a date alone doesn't rule them out.
    where.push(`(EXISTS (SELECT 1 FROM venue_units vu WHERE vu.venue_id = v.id AND vu.active = 1)
      OR (${serves('iftar')} AND NOT ${taken(`'iftar', 'iftar_dinner'`)})
      OR (${serves('dinner')} AND NOT ${taken(`'dinner', 'iftar_dinner'`)})
      OR (${serves('combo')} AND NOT ${taken('')}))`);
    where.push(`NOT EXISTS (SELECT 1 FROM closed_dates cd WHERE cd.restaurant_id = r.id AND cd.date = ? AND (cd.venue_id IS NULL OR cd.venue_id = v.id))`);
    const now = new Date().toISOString();
    params.push(q.date, now, q.date, now, q.date, now, q.date);
  }

  const page = Math.max(1, Number.parseInt(q.page, 10) || 1);
  const order = SORTS[q.sort] || SORTS.price;
  const base = `FROM venues v
    JOIN restaurants r ON r.id = v.restaurant_id
    JOIN menus m ON m.restaurant_id = r.id
    WHERE ${where.join(' AND ')}`;

  const total = (await db.prepare(`SELECT COUNT(DISTINCT v.id) AS n ${base}`).get(...params)).n;
  // Grouped in a subquery so the outer ORDER BY can use the computed columns (rating, from_price).
  const rows = await db.prepare(
    `SELECT * FROM (
     SELECT v.id, v.name, v.min_pax, v.max_pax, v.hire_fee, v.description,
            r.name AS restaurant_name, r.area, r.city, r.cuisine,
            MIN(m.price_per_person) AS from_price, COUNT(DISTINCT m.id) AS menu_count,
            string_agg(DISTINCT m.name, ',') AS menu_names,
            (array_agg(m.name ORDER BY m.price_per_person, m.id))[1] AS top_menu,
            (SELECT COUNT(*) FROM venue_images vi WHERE vi.venue_id = v.id) AS image_count,
            (SELECT ROUND(AVG(rv.rating), 1) FROM reviews rv WHERE rv.restaurant_id = r.id AND rv.status = 'approved') AS rating,
            (SELECT COUNT(*) FROM reviews rv WHERE rv.restaurant_id = r.id AND rv.status = 'approved') AS review_count,
            (SELECT filename FROM venue_images vi WHERE vi.venue_id = v.id ORDER BY sort_order, id LIMIT 1) AS image,
            (SELECT string_agg(t.filename, '|' ORDER BY t.sort_order, t.id) FROM
              (SELECT filename, sort_order, id FROM venue_images vi WHERE vi.venue_id = v.id ORDER BY sort_order, id LIMIT 3) t) AS images,
            v.ambience, v.mosque_name, v.mosque_walk_minutes, r.id AS restaurant_id
     ${base}
     GROUP BY v.id, r.id
     ) s ORDER BY ${order}, id DESC LIMIT ? OFFSET ?`
  ).all(...params, PAGE_SIZE, (page - 1) * PAGE_SIZE);

  await attachSignatureDishes(db, rows);
  for (const row of rows) {
    row.images = row.images ? row.images.split('|') : [];
    row.vibes = ambience.labels(row.ambience).filter((l) => l !== ambience.LABEL.get('prayer_area'));
    row.prayer = ambience.prayer(row);
  }

  const budgetNeedsGuests = budget?.type === 'total' && !(guests > 0);
  return { rows, vibe, total: Number(total), page, pages: Math.max(1, Math.ceil(Number(total) / PAGE_SIZE)), budget, budgetNeedsGuests };
}

module.exports = (db) => {
  const router = express.Router();

  router.get('/privacy', (req, res) => res.render('legal/privacy', { title: 'Privacy Policy', legal: config.legal, holdMinutes: config.holdMinutes }));
  router.get('/about', (req, res) => res.render('legal/about', { title: 'About and contact', legal: config.legal }));
  router.get('/contact', (req, res) => res.redirect(301, '/about'));
  // One-click unsubscribe from announcement emails (the link carries a signed token, no sign-in needed).
  const broadcasts = require('../services/broadcasts');
  const unsubUser = async (req) => (broadcasts.validToken(req.params.id, req.params.token)
    ? db.prepare('SELECT id, name, email, email_opt_out FROM users WHERE id = ?').get(Number(req.params.id)) : null);
  router.get('/unsubscribe/:id/:token', async (req, res) => {
    const u = await unsubUser(req);
    if (!u) return res.status(404).render('error', { title: 'Link not valid', message: 'This unsubscribe link isn’t valid. Reply to any of our emails and we’ll take you off the list.' });
    res.set('X-Robots-Tag', 'noindex');
    res.render('unsubscribe', { title: 'Email preferences', u, done: false });
  });
  router.post('/unsubscribe/:id/:token', async (req, res) => {
    const u = await unsubUser(req);
    if (!u) return res.status(404).render('error', { title: 'Link not valid', message: 'This unsubscribe link isn’t valid.' });
    const off = req.body.resubscribe ? 0 : 1;
    await db.prepare('UPDATE users SET email_opt_out = ? WHERE id = ?').run(off, u.id);
    res.render('unsubscribe', { title: 'Email preferences', u: { ...u, email_opt_out: off }, done: true });
  });

  router.get('/terms', (req, res) => res.render('legal/terms', { title: 'Terms of Service', legal: config.legal, holdMinutes: config.holdMinutes }));

  router.get('/', async (req, res) => {
    const cities = await db.prepare(
      `SELECT r.city, COUNT(*) AS n FROM venues v JOIN restaurants r ON r.id = v.restaurant_id
       WHERE v.active = 1 AND r.status = 'approved' AND r.city <> '' GROUP BY r.city ORDER BY n DESC LIMIT 8`
    ).all();
    // Restaurants to browse on the homepage: bookable ones first (photo, area, lowest menu price),
    // then partners that are coming soon.
    const live = await db.prepare(
      `SELECT * FROM (
         SELECT r.id, r.name, r.area, r.city, r.cuisine,
                (SELECT MIN(m.price_per_person) FROM menus m WHERE m.restaurant_id = r.id AND m.active = 1) AS from_price,
                (SELECT v.id FROM venues v WHERE v.restaurant_id = r.id AND v.active = 1 ORDER BY v.id LIMIT 1) AS venue_id,
                (SELECT vi.filename FROM venue_images vi JOIN venues v ON v.id = vi.venue_id
                  WHERE v.restaurant_id = r.id AND v.active = 1 ORDER BY v.id, vi.sort_order, vi.id LIMIT 1) AS image,
                (SELECT ROUND(AVG(rv.rating), 1) FROM reviews rv WHERE rv.restaurant_id = r.id AND rv.status = 'approved') AS rating
         FROM restaurants r
         WHERE r.status = 'approved'
           AND EXISTS (SELECT 1 FROM venues v WHERE v.restaurant_id = r.id AND v.active = 1)
           AND EXISTS (SELECT 1 FROM menus m WHERE m.restaurant_id = r.id AND m.active = 1)
       ) t ORDER BY (t.image IS NULL), t.name LIMIT 16`
    ).all();
    const soon = (await waitlist.comingSoon(db, {})).slice(0, Math.max(0, 12 - live.length));
    const showcase = [...live.map((r) => ({ ...r, live: true })), ...soon.map((r) => ({ ...r, live: false }))];
    // Query params pre-fill the planner when a host taps "Change" on the results page.
    res.render('home', { cities, q: req.query, today: todayISO(), showcase, liveCount: live.length });
  });

  router.get('/search', async (req, res) => {
    await expireStaleHolds(db);
    const result = await searchVenues(db, req.query, await settings.feePercent(db));
    const comingSoon = result.page === 1 ? await waitlist.comingSoon(db, req.query) : [];
    res.render('search', { title: 'Find an Iftar venue', ...result, comingSoon, q: req.query, vibeFilters: ambience.FILTERS.map((k) => [k, k === 'prayer_area' ? 'Prayer space' : ambience.LABEL.get(k)]) });
  });

  router.post('/waitlist/:restaurantId', async (req, res) => {
    const loc = typeof req.body.location === 'string' && req.body.location.trim() ? String(req.body.location).trim().slice(0, 80) : '';
    const qs = (extra) => `/search?${new URLSearchParams({ ...(loc ? { location: loc } : {}), ...extra })}`;
    const r = await waitlist.join(db, Number(req.params.restaurantId), { name: req.body.name || req.user?.name, contact: req.body.contact, userId: req.user?.id });
    if (r.error) {
      req.flash('error', r.error);
      return res.redirect(qs({}));
    }
    // Confirmation shows in the card itself, which is where the page lands.
    res.redirect(`${qs({ joined: String(r.restaurant.id), via: r.email ? 'email' : 'mobile' })}#soon-${r.restaurant.id}`);
  });

  router.get('/venues/:id', async (req, res) => {
    const venue = await db.prepare(
      `SELECT v.*, r.name AS restaurant_name, r.description AS restaurant_description, r.cuisine, r.status AS restaurant_status,
              r.address, r.area, r.city, r.latitude, r.longitude, r.phone AS restaurant_phone
       FROM venues v JOIN restaurants r ON r.id = v.restaurant_id WHERE v.id = ?`
    ).get(req.params.id);
    const privileged = venue && (venue.restaurant_id === req.restaurant?.id || req.user?.role === 'admin');
    if (!venue || (!privileged && (!venue.active || venue.restaurant_status !== 'approved'))) {
      return res.status(404).render('error', { title: 'Venue not found', message: 'This venue is not listed any more.' });
    }
    const images = await db.prepare('SELECT * FROM venue_images WHERE venue_id = ? ORDER BY sort_order, id').all(venue.id);
    const budget = pricing.parseBudget(req.query, money.toMinor);
    const guestsQ = Number.parseInt(req.query.guests, 10) || 0;
    const feePct = await settings.feePercent(db);
    const minDishes = await settings.minPackageDishes(db);
    const menuRows = await db.prepare('SELECT * FROM menus WHERE restaurant_id = ? AND active = 1 ORDER BY price_per_person').all(venue.restaurant_id);
    const menus = (await Promise.all(menuRows.map(async (m) => {
      const rules = m.kind === 'package' ? await packages.load(db, m.id) : null;
      const fit = pricing.budgetFit(budget, { pricePerPerson: m.price_per_person, guestCount: guestsQ, hireFee: venue.hire_fee, feePercent: feePct });
      return { ...m, rules, fit };
    })))
      // A package whose available dishes can't reach the platform minimum can't be booked.
      .filter((m) => m.kind === 'set' || packages.maxPicks(m.rules) >= minDishes);
    const pickedDishes = new Set([].concat(req.query.dish || []).map(String));
    const addons = await db.prepare(
      `SELECT * FROM addons WHERE restaurant_id = ? AND active = 1
       ORDER BY CASE category WHEN 'food' THEN 0 WHEN 'decor' THEN 1 WHEN 'service' THEN 2 ELSE 3 END, price`
    ).all(venue.restaurant_id);
    const picked = new Set([].concat(req.query.addon || []).map(String));
    const reservations = await upcomingReservations(db, venue.id);
    const date = isValidDate(req.query.date) ? req.query.date : '';
    const included = await settings.includedMinutes(db);
    const meals = new Set(menus.map((m) => m.meal));
    // Session times need a date (Iftar follows sunset); before one is picked, show today's as a guide.
    const units = await seating.units(db, venue.id);
    const slots = await sessions.availability(db, venue, date || sessions.nowIST().date, { includedMinutes: included, meals, units, guests: guestsQ });
    // Without a date, show every offered session (and full seating counts) as a guide.
    if (!date) slots.forEach((s) => { if (s.offered) { s.available = true; s.reason = null; if (s.units) s.units = Object.fromEntries(units.map((u) => [u.id, u.quantity])); } });
    const wanted = slots.find((s) => s.key === req.query.session && s.offered);
    const session = (wanted || slots.find((s) => s.available) || slots.find((s) => s.offered) || slots[0]).key;
    const taken = date && !slots.some((s) => s.available) ? (slots.find((s) => s.offered && s.reason) || { reason: 'Not available' }) : null;
    // Nights the restaurant has closed for this venue, so the calendar can grey them out.
    const closedDates = (await db.prepare(
      `SELECT DISTINCT date FROM closed_dates WHERE restaurant_id = ? AND (venue_id IS NULL OR venue_id = ?) AND date >= ? ORDER BY date LIMIT 400`
    ).all(venue.restaurant_id, venue.id, todayISO())).map((r) => r.date);
    res.render('venue', {
      closedDates,
      title: `${venue.name} at ${venue.restaurant_name}`, venue, images, menus, addons, picked, pickedDishes, reservations, budget, minDishes,
      rating: await reviews.summary(db, venue.restaurant_id), reviewList: await reviews.published(db, venue.restaurant_id, 20),
      form: { date, guests: req.query.guests || '', menu_id: req.query.menu || '', session, extra: Number(req.query.extra) || 0, unit: Number(req.query.unit) || 0 },
      slots, includedMinutes: included, units,
      extras: pricing.durationOptions({ includedMinutes: 0, feePerBlock: venue.extra_time_fee }),
      taken, today: todayISO(),
      ...venueSeo(venue, images, menus, await reviews.summary(db, venue.restaurant_id)),
    });
  });

  router.get('/robots.txt', (req, res) => {
    res.type('text/plain').send([
      'User-agent: *',
      ...['/admin', '/restaurant', '/bookings', '/my-parties', '/rsvp', '/welcome', '/reset', '/verify', '/forgot', '/auth', '/cron', '/api', '/webhooks'].map((p) => `Disallow: ${p}`),
      '',
      `Sitemap: ${config.baseUrl}/sitemap.xml`,
      '',
    ].join('\n'));
  });

  router.get('/sitemap.xml', async (req, res) => {
    const venues = await db.prepare(
      `SELECT v.id, GREATEST(v.created_at, r.created_at) AS updated FROM venues v JOIN restaurants r ON r.id = v.restaurant_id
       WHERE v.active = 1 AND r.status = 'approved' ORDER BY v.id`
    ).all();
    const url = (loc, lastmod, priority) => `  <url><loc>${config.baseUrl}${loc}</loc>${lastmod ? `<lastmod>${lastmod.slice(0, 10)}</lastmod>` : ''}<priority>${priority}</priority></url>`;
    res.type('application/xml').set('Cache-Control', 'public, max-age=3600').send([
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
      url('/', null, '1.0'), url('/search', null, '0.9'),
      ...venues.map((v) => url(`/venues/${v.id}`, v.updated, '0.8')),
      url('/about', null, '0.3'), url('/privacy', null, '0.2'), url('/terms', null, '0.2'),
      '</urlset>', '',
    ].join('\n'));
  });

  /** Lightweight availability check used by the venue page date picker. */
  router.get('/api/venues/:id/availability', async (req, res) => {
    const { date } = req.query;
    if (!isValidDate(date)) return res.status(400).json({ error: 'invalid date' });
    await expireStaleHolds(db);
    const venue = await db.prepare('SELECT v.*, r.city, r.latitude, r.longitude FROM venues v JOIN restaurants r ON r.id = v.restaurant_id WHERE v.id = ?').get(req.params.id);
    if (!venue) return res.status(404).json({ error: 'not found' });
    const meals = new Set((await db.prepare('SELECT DISTINCT meal FROM menus WHERE restaurant_id = ? AND active = 1').all(venue.restaurant_id)).map((m) => m.meal));
    const units = await seating.units(db, venue.id);
    const guests = Number.parseInt(req.query.guests, 10) || 0;
    const slots = await sessions.availability(db, venue, date, { includedMinutes: await settings.includedMinutes(db), meals, units, guests });
    const open = slots.filter((s) => s.available);
    res.json({
      date, maghrib: slots[0].maghrib, available: open.length > 0,
      label: open.length ? null : (slots.find((s) => s.offered && s.reason) || {}).reason || 'Not available',
      sessions: slots.map((s) => ({ key: s.key, label: s.label, start: s.start, minutes: s.minutes, range: fmt.timeRange(s.start, s.minutes), offered: s.offered, available: s.available, reason: s.reason, ...(s.units ? { units: s.units } : {}) })),
    });
  });

  router.get('/guest-list-template.csv', (req, res) => {
    res.type('text/csv').attachment('iftar-guest-list.csv')
      .send('name,email,mobile\nAisha Khan,aisha@example.com,+919876543210\nOmar Siddiqui,,9876501234\nFatima Rahman,fatima@example.com,\n');
  });

  return router;
};

module.exports.searchVenues = searchVenues;
