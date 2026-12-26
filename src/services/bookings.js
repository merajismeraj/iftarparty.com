'use strict';
const config = require('../config');
const { transaction } = require('../db');
const pricing = require('./pricing');
const settings = require('./settings');
const sessions = require('./sessions');
const seating = require('./seating');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

class BookingError extends Error {}

/** Today's date in India (IST), whatever the server's own time zone is (UTC on Vercel). */
function todayISO() {
  return sessions.nowIST().date;
}

/** The ISO date `days` after `iso`. */
function addDays(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The restaurant's closure for this venue (or all its venues) on a date, if any. */
async function closedOn(db, venue, date) {
  return db.prepare(
    `SELECT * FROM closed_dates WHERE restaurant_id = ? AND date = ? AND (venue_id IS NULL OR venue_id = ?) ORDER BY venue_id NULLS FIRST LIMIT 1`
  ).get(venue.restaurant_id, date, venue.id);
}

function isValidDate(s) {
  if (!DATE_RE.test(s || '')) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Release venue holds whose payment window has lapsed. */
async function expireStaleHolds(db) {
  await db.prepare(
    `UPDATE bookings SET status = 'expired'
     WHERE status = 'pending_payment' AND hold_expires_at <= ?`
  ).run(new Date().toISOString());
}

/** Upcoming confirmed reservations for a venue, labelled "Iftar Party by <host>". */
async function upcomingReservations(db, venueId) {
  return await db
    .prepare(
      `SELECT b.event_date, b.title FROM bookings b
       WHERE b.venue_id = ? AND b.status = 'confirmed' AND b.event_date >= ?
       ORDER BY b.event_date LIMIT 60`
    )
    .all(venueId, todayISO());
}

function partyTitle(hostName) {
  return `Iftar Party by ${String(hostName).trim()}`;
}

/**
 * Validate a reservation request and place a time-limited hold on the venue.
 * Runs in a single synchronous transaction, so two hosts cannot hold the same night.
 */
async function createHold(db, { venueId, menuId, hostId, eventDate, guestCount, session, extraMinutes, durationMinutes, unitId, addonIds = [], dishIds = [] }) {
  const guests = Number.parseInt(guestCount, 10);
  if (!isValidDate(eventDate)) throw new BookingError('Please choose a valid date.');
  if (eventDate < todayISO()) throw new BookingError('Please choose a date in the future.');
  if (!Number.isInteger(guests) || guests < 1) throw new BookingError('Please enter the number of guests.');
  const sessionKey = session == null || session === '' ? 'iftar' : session;
  if (!sessions.isSession(sessionKey)) throw new BookingError('Please choose Iftar only, Iftar & Dinner or Dinner only.');

  return transaction(db, async () => {
    await expireStaleHolds(db);
    const venue = await db.prepare(
      `SELECT v.*, r.city, r.latitude, r.longitude FROM venues v JOIN restaurants r ON r.id = v.restaurant_id
       WHERE v.id = ? AND v.active = 1 AND r.status = 'approved'`
    ).get(venueId);
    if (!venue) throw new BookingError('This venue is no longer available.');
    if (await closedOn(db, venue, eventDate)) throw new BookingError(`${venue.name} is closed for bookings on that date. Please pick another date.`);
    const menu = await db
      .prepare('SELECT * FROM menus WHERE id = ? AND restaurant_id = ? AND active = 1')
      .get(menuId, venue.restaurant_id);
    if (!menu) throw new BookingError('Please choose a menu offered by this restaurant.');
    const kind = sessions.get(sessionKey);
    if (menu.meal !== kind.meal) throw new BookingError(`The ${menu.name} menu isn’t served for ${kind.label}. Please pick one of its menus.`);
    if (guests < venue.min_pax || guests > venue.max_pax) {
      throw new BookingError(`${venue.name} hosts between ${venue.min_pax} and ${venue.max_pax} guests.`);
    }
    if (guests < menu.min_pax) throw new BookingError(`The ${menu.name} menu needs at least ${menu.min_pax} guests.`);
    // Lazy require: packages depends on this module.
    const packages = require('./packages');
    const dishes = menu.kind === 'package' ? await packages.validateSelection(db, menu, dishIds) : [];
    const included = await settings.includedMinutes(db);
    const win = sessions.windows(venue, venue.city, eventDate, included).find((w) => w.key === sessionKey);
    const now = sessions.nowIST();
    if (eventDate < now.date || (eventDate === now.date && win.startMin <= now.min)) {
      throw new BookingError(`${kind.label} on that date has already started. Please pick another date.`);
    }

    const wanted = [...new Set([].concat(addonIds || []).map(Number).filter(Number.isInteger))];
    const addons = wanted.length
      ? await db.prepare(`SELECT * FROM addons WHERE restaurant_id = ? AND active = 1 AND id IN (${wanted.map(() => '?').join(',')})`)
        .all(venue.restaurant_id, ...wanted)
      : [];
    if (addons.length !== wanted.length) throw new BookingError('One of the selected packages is no longer offered. Please review your selection.');

    // Extra time is sold on top of the session's own length. Legacy forms send a total duration for Iftar.
    let extra = extraMinutes;
    if ((extra == null || extra === '') && durationMinutes != null && durationMinutes !== '') extra = Number(durationMinutes) - win.minutes;
    let time;
    try {
      time = pricing.extraTime({ durationMinutes: win.minutes + (extra == null || extra === '' ? 0 : Number(extra)), includedMinutes: win.minutes, feePerBlock: venue.extra_time_fee });
    } catch (err) {
      throw new BookingError(/valid duration/.test(err.message) ? 'Please choose valid extra time (30-minute steps, up to 3 hours).' : err.message);
    }
    const booked = await sessions.activeBookings(db, venue.id, eventDate);
    const venueUnits = await seating.units(db, venue.id);
    let unit = null;
    let unitQty = null;
    let hireFee = venue.hire_fee;
    if (venueUnits.length) {
      // Shared venue: the party takes halls or tables of one type; others can book the rest.
      unit = venueUnits.find((u) => u.id === Number(unitId));
      if (!unit) throw new BookingError(`Please choose your seating: ${venueUnits.map((u) => u.label).join(', ')}.`);
      unitQty = seating.needed(unit, guests);
      if (unitQty == null) {
        throw new BookingError(unit.kind === 'hall'
          ? `${unit.label} seats up to ${unit.seats} guests. Please choose larger seating or fewer guests.`
          : `${unit.label} can’t seat ${guests} guests – the venue has ${unit.quantity} of them for ${unit.quantity * unit.seats} guests.`);
      }
      const left = seating.remaining(unit, booked, win.startMin, time.minutes);
      if (left < unitQty) {
        throw new BookingError(left
          ? `Only ${left} × ${unit.label} left for ${kind.label} that evening – ${guests} guests need ${unitQty}. Try other seating, fewer guests or another date.`
          : `${unit.label} is fully booked for ${kind.label} that evening. Please choose other seating, another session or another date.`);
      }
      hireFee = unit.fee * unitQty;
    } else {
      const busy = sessions.clash(booked, win.startMin, time.minutes);
      if (busy) {
        throw new BookingError(busy.session === sessionKey || busy.session === 'iftar_dinner' || sessionKey === 'iftar_dinner'
          ? `Sorry, ${kind.label} is already reserved at this venue that evening. Please pick another date or session.`
          : 'Sorry, that overlaps another party at this venue that evening. Try less extra time, another session or another date.');
      }
    }
    const host = await db.prepare('SELECT name FROM users WHERE id = ?').get(hostId);
    const q = pricing.quote({
      pricePerPerson: menu.price_per_person, guestCount: guests, hireFee, addons, extraTimeTotal: time.total,
      feePercent: await settings.feePercent(db),
    });
    const holdExpires = new Date(Date.now() + config.holdMinutes * 60_000).toISOString();
    const info = await db
      .prepare(
        `INSERT INTO bookings (venue_id, menu_id, host_id, event_date, session, unit_id, unit_qty, arrival_time, duration_minutes, guest_count, title,
           price_per_person, food_total, hire_fee, addons_total, extra_time_total, platform_fee, total_amount, currency, hold_expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(venue.id, menu.id, hostId, eventDate, sessionKey, unit ? unit.id : null, unitQty, win.start, time.minutes, guests, partyTitle(host.name),
        q.pricePerPerson, q.foodTotal, q.hireFee, q.addonsTotal, q.extraTimeTotal, q.platformFee, q.total, config.currency, holdExpires);
    const bookingId = Number(info.lastInsertRowid);
    const insAddon = db.prepare(
      'INSERT INTO booking_addons (booking_id, addon_id, name, pricing, unit_price, quantity, total) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    for (const a of addons) {
      const line = pricing.addonLine(a, guests);
      await insAddon.run(bookingId, a.id, a.name, a.pricing, a.price, line.quantity, line.total);
    }
    if (dishes.length) await packages.saveSelection(db, bookingId, dishes);
    return bookingId;
  });
}

/**
 * Mark a booking paid. Idempotent. Returns { ok, conflict }.
 * conflict=true means payment landed after the hold lapsed and someone else took the night.
 */
async function confirmPayment(db, bookingId, { provider, ref }) {
  return transaction(db, async () => {
    const b = await db.prepare('SELECT * FROM bookings WHERE id = ?').get(bookingId);
    if (!b) throw new BookingError('Booking not found.');
    if (b.status === 'confirmed') return { ok: true, conflict: false };
    if (b.status === 'cancelled') return { ok: false, conflict: false };
    const [start, end] = sessions.interval(b);
    const active = await sessions.activeBookings(db, b.venue_id, b.event_date);
    let other;
    if (b.unit_id) {
      const unit = await db.prepare('SELECT * FROM venue_units WHERE id = ?').get(b.unit_id);
      other = seating.remaining(unit, active, start, end - start, b.id) < (b.unit_qty || 1);
    } else {
      other = sessions.clash(active, start, end - start, b.id);
    }
    if (other) {
      await db.prepare(`UPDATE bookings SET status = 'cancelled', payment_provider = ?, payment_ref = ? WHERE id = ?`)
        .run(provider, ref, b.id);
      console.error(`[booking ${b.id}] paid after hold lapsed and night was taken – refund ${ref} via ${provider}`);
      return { ok: false, conflict: true };
    }
    await db.prepare(
      `UPDATE bookings SET status = 'confirmed', payment_provider = ?, payment_ref = ?, paid_at = ts_now()
       WHERE id = ?`
    ).run(provider, ref, b.id);
    return { ok: true, conflict: false };
  });
}

/** Full booking with venue, restaurant and menu details. */
async function getDetailed(db, bookingId) {
  return await db
    .prepare(
      `SELECT b.*, v.name AS venue_name, v.restaurant_id, r.name AS restaurant_name, r.address, r.area, r.city,
              r.phone AS restaurant_phone, m.name AS menu_name, m.items AS menu_items, m.diet, m.kind AS menu_kind,
              u.name AS host_name, u.email AS host_email, u.phone AS host_phone,
              vu.label AS unit_label, vu.kind AS unit_kind, vu.seats AS unit_seats, cp.code AS coupon_code,
              (SELECT filename FROM venue_images WHERE venue_id = v.id ORDER BY sort_order, id LIMIT 1) AS image
       FROM bookings b
       JOIN venues v ON v.id = b.venue_id
       JOIN restaurants r ON r.id = v.restaurant_id
       JOIN menus m ON m.id = b.menu_id
       JOIN users u ON u.id = b.host_id
       LEFT JOIN venue_units vu ON vu.id = b.unit_id
       LEFT JOIN coupons cp ON cp.id = b.coupon_id
       WHERE b.id = ?`
    )
    .get(bookingId);
}

async function bookingAddons(db, bookingId) {
  return await db.prepare('SELECT * FROM booking_addons WHERE booking_id = ? ORDER BY id').all(bookingId);
}

async function rsvpSummary(db, bookingId) {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS invited,
              COUNT(*) FILTER (WHERE rsvp_status = 'yes') AS yes,
              COUNT(*) FILTER (WHERE rsvp_status = 'no') AS no,
              COUNT(*) FILTER (WHERE rsvp_status = 'maybe') AS maybe,
              COUNT(*) FILTER (WHERE rsvp_status = 'pending') AS pending,
              COALESCE(SUM(CASE WHEN rsvp_status = 'yes' THEN party_size ELSE 0 END), 0) AS headcount
       FROM guests WHERE booking_id = ?`
    )
    .get(bookingId);
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Number(v)]));
}

/**
 * Move a confirmed booking to another date at the same venue, keeping its session, seating, length and price.
 * The start time follows the new date's Maghrib. Checks closures, clashes and seating like a new booking.
 * Returns { from, to, arrival } or throws BookingError.
 */
async function moveBooking(db, bookingId, newDate) {
  if (!isValidDate(newDate)) throw new BookingError('Please choose a valid date.');
  if (newDate < todayISO()) throw new BookingError('Please choose today or a later date.');
  return transaction(db, async () => {
    await expireStaleHolds(db);
    const b = await db.prepare('SELECT * FROM bookings WHERE id = ?').get(bookingId);
    if (!b) throw new BookingError('Booking not found.');
    if (b.status !== 'confirmed') throw new BookingError('Only confirmed bookings can be moved.');
    if (b.event_date === newDate) throw new BookingError('That is already the booking’s date.');
    const venue = await db.prepare(
      `SELECT v.*, r.city, r.latitude, r.longitude FROM venues v JOIN restaurants r ON r.id = v.restaurant_id WHERE v.id = ?`
    ).get(b.venue_id);
    if (await closedOn(db, venue, newDate)) throw new BookingError(`${venue.name} is closed for bookings on that date.`);
    const kind = sessions.get(b.session);
    const win = sessions.windows(venue, venue.city, newDate, await settings.includedMinutes(db)).find((w) => w.key === kind.key);
    const now = sessions.nowIST();
    if (newDate === now.date && win.startMin <= now.min) throw new BookingError(`${kind.label} on that date has already started.`);
    const minutes = Number(b.duration_minutes) || win.minutes;
    const booked = await sessions.activeBookings(db, venue.id, newDate);
    if (b.unit_id) {
      const unit = (await seating.units(db, venue.id, { activeOnly: false })).find((u) => u.id === b.unit_id);
      const left = unit ? seating.remaining(unit, booked, win.startMin, minutes, b.id) : 0;
      if (left < (Number(b.unit_qty) || 1)) throw new BookingError(`Not enough ${unit ? unit.label : 'seating'} free for ${kind.label} on that date.`);
    } else {
      const busy = sessions.clash(booked, win.startMin, minutes, b.id);
      if (busy) throw new BookingError(`${venue.name} already has ${busy.title} at that time on that date.`);
    }
    await db.prepare('UPDATE bookings SET event_date = ?, arrival_time = ?, reminder_sent_at = NULL WHERE id = ?').run(newDate, win.start, b.id);
    return { from: b.event_date, to: newDate, arrival: win.start };
  });
}

module.exports = {
  BookingError, todayISO, addDays, closedOn, isValidDate, expireStaleHolds, upcomingReservations,
  partyTitle, createHold, moveBooking, confirmPayment, getDetailed, rsvpSummary, bookingAddons,
};
