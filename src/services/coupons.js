'use strict';
/*
 * Coupons take money off IftarParty's service fee, never off the restaurant's share.
 * So a booking's restaurant share (total_amount - platform_fee) is the same with or without one:
 * applying a coupon lowers platform_fee and total_amount by the same discount.
 * A coupon is applied on the checkout page, before a payment order exists.
 */
const { transaction } = require('../db');

class CouponError extends Error {}

const CODE_RE = /^[A-Z0-9][A-Z0-9_-]{2,23}$/;
const normalizeCode = (s) => String(s || '').trim().toUpperCase().replace(/\s+/g, '');

/** Discount in minor units for a booking whose service fee before any coupon is `fee`. */
function discountFor(coupon, fee) {
  const raw = coupon.kind === 'percent' ? Math.round((fee * coupon.value) / 100) : coupon.value;
  return Math.max(0, Math.min(fee, raw));
}

/** Confirmed uses plus live holds that carry the coupon. */
async function used(db, couponId, exceptBookingId = 0) {
  return Number((await db.prepare(
    `SELECT COUNT(*) n FROM bookings WHERE coupon_id = ? AND id <> ?
       AND (status = 'confirmed' OR (status = 'pending_payment' AND hold_expires_at > ?))`
  ).get(couponId, exceptBookingId, new Date().toISOString())).n);
}

/** Check a code against a booking. Returns { coupon, discount } or throws CouponError with a host-facing message. */
async function check(db, code, booking, today) {
  const c = await db.prepare('SELECT * FROM coupons WHERE code = ?').get(normalizeCode(code));
  if (!c || !c.active) throw new CouponError('That code isn’t valid.');
  if (c.starts_on && today < c.starts_on) throw new CouponError('That code isn’t active yet.');
  if (c.ends_on && today > c.ends_on) throw new CouponError('That code has expired.');
  const fee = Number(booking.platform_fee) + Number(booking.discount_amount || 0);
  const gross = Number(booking.total_amount) + Number(booking.discount_amount || 0);
  if (c.min_total && gross < c.min_total) throw new CouponError('Your booking is below this code’s minimum amount.');
  if (c.max_uses && await used(db, c.id, booking.id) >= c.max_uses) throw new CouponError('That code has been fully used.');
  if (c.once_per_host) {
    const before = await db.prepare(`SELECT 1 FROM bookings WHERE coupon_id = ? AND host_id = ? AND status = 'confirmed' AND id <> ?`).get(c.id, booking.host_id, booking.id);
    if (before) throw new CouponError('You’ve already used this code.');
  }
  const discount = discountFor(c, fee);
  if (!discount) throw new CouponError('This code doesn’t reduce this booking.');
  return { coupon: c, discount };
}

async function hasOrder(db, bookingId) {
  return Boolean(await db.prepare('SELECT 1 FROM payments WHERE booking_id = ?').get(bookingId));
}

/** Apply (or replace) a coupon on an unpaid hold. */
async function apply(db, bookingId, code, today) {
  return transaction(db, async () => {
    const b = await db.prepare('SELECT * FROM bookings WHERE id = ?').get(bookingId);
    if (!b || b.status !== 'pending_payment') throw new CouponError('Coupons can only be added before payment.');
    if (await hasOrder(db, b.id)) throw new CouponError('Payment has already started for this booking, so a code can’t be added now.');
    const { coupon, discount } = await check(db, code, b, today);
    const fee = Number(b.platform_fee) + Number(b.discount_amount || 0);
    const gross = Number(b.total_amount) + Number(b.discount_amount || 0);
    await db.prepare('UPDATE bookings SET coupon_id = ?, discount_amount = ?, platform_fee = ?, total_amount = ? WHERE id = ?')
      .run(coupon.id, discount, fee - discount, gross - discount, b.id);
    return { coupon, discount };
  });
}

async function remove(db, bookingId) {
  return transaction(db, async () => {
    const b = await db.prepare('SELECT * FROM bookings WHERE id = ?').get(bookingId);
    if (!b || b.status !== 'pending_payment' || !b.coupon_id) return false;
    if (await hasOrder(db, b.id)) throw new CouponError('Payment has already started for this booking.');
    await db.prepare('UPDATE bookings SET coupon_id = NULL, discount_amount = 0, platform_fee = platform_fee + discount_amount, total_amount = total_amount + discount_amount WHERE id = ?').run(b.id);
    return true;
  });
}

/** Validate the admin form. Returns the row to store, or throws CouponError. */
function parseForm(body, toMinor) {
  const code = normalizeCode(body.code);
  if (!CODE_RE.test(code)) throw new CouponError('Use 3–24 letters, numbers, dashes or underscores for the code.');
  const kind = body.kind === 'fixed' ? 'fixed' : 'percent';
  const value = kind === 'percent' ? Number.parseInt(body.value, 10) : toMinor(body.value);
  if (!Number.isInteger(value) || value < 1 || (kind === 'percent' && value > 100)) {
    throw new CouponError(kind === 'percent' ? 'Enter a percentage from 1 to 100.' : 'Enter an amount off.');
  }
  const date = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : null);
  const startsOn = date(body.starts_on);
  const endsOn = date(body.ends_on);
  if (startsOn && endsOn && endsOn < startsOn) throw new CouponError('The end date is before the start date.');
  const maxUses = body.max_uses ? Number.parseInt(body.max_uses, 10) : null;
  if (maxUses !== null && !(maxUses >= 1)) throw new CouponError('Maximum uses must be 1 or more, or empty for no limit.');
  const minTotal = body.min_total ? toMinor(body.min_total) : 0;
  if (!Number.isInteger(minTotal) || minTotal < 0) throw new CouponError('Enter a valid minimum booking amount.');
  return {
    code, kind, value, starts_on: startsOn, ends_on: endsOn, max_uses: maxUses, min_total: minTotal,
    once_per_host: body.once_per_host === 'on' ? 1 : 0, note: String(body.note || '').trim().slice(0, 200),
  };
}

module.exports = { CouponError, normalizeCode, discountFor, check, apply, remove, parseForm, used };
