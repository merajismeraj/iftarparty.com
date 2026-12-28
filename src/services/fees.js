'use strict';
/**
 * The one-time onboarding fee a new restaurant or café pays to be listed.
 *
 * `restaurants.fee_due` is what the restaurant owes (set when it signs up; 0 for restaurants listed
 * before the fee existed), `fee_paid_at` is set once a gateway order for it is paid, and `fee_waived`
 * lets the team let a partner in without paying. `restaurant_fees` is the ledger of gateway orders.
 *
 * Payment uses the same Cashfree adapter as bookings. Order ids start with "OF-" so the shared
 * webhook can tell a fee from a booking.
 */
const crypto = require('node:crypto');
const config = require('../config');
const payments = require('./payments');
const money = require('./money');

const owes = (r) => Boolean(r && r.fee_due > 0 && !r.fee_paid_at && !r.fee_waived);
const settled = (r) => Boolean(r && (r.fee_paid_at || r.fee_waived));

function newOrderId(restaurantId) {
  return `OF-${restaurantId}-${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
}

function restaurantIdFromOrder(orderId) {
  const m = /^OF-(\d+)-[a-z0-9]+$/.exec(String(orderId || ''));
  return m ? Number(m[1]) : null;
}

/** Create a gateway order for what the restaurant owes. Returns { orderId, sessionId, demo }. */
async function start(db, restaurant, owner) {
  const orderId = newOrderId(restaurant.id);
  const prov = payments.provider();
  const id = Number((await db.prepare(
    'INSERT INTO restaurant_fees (restaurant_id, provider, order_id, amount, currency) VALUES (?, ?, ?, ?, ?)'
  ).run(restaurant.id, prov, orderId, restaurant.fee_due, config.currency)).lastInsertRowid);
  try {
    const order = await payments.createOrder({
      orderId,
      amount: restaurant.fee_due,
      currency: config.currency,
      customer: { id: `restaurant_${restaurant.id}`, name: owner.name || restaurant.name, email: owner.email, phone: owner.phone || restaurant.phone },
      returnUrl: `${config.baseUrl}/restaurant/fee/return?order_id={order_id}`,
      notifyUrl: `${config.baseUrl}/webhooks/cashfree`,
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      note: `IftarParty onboarding fee – ${restaurant.name}`,
    });
    return { orderId, sessionId: order.sessionId, demo: prov === 'demo' };
  } catch (err) {
    await db.prepare(`UPDATE restaurant_fees SET status = 'failed' WHERE id = ?`).run(id);
    throw err;
  }
}

/**
 * Reconcile one fee order (return page and webhook may both call it).
 * Returns { state: 'paid' | 'unpaid' | 'unknown' | 'mismatch', restaurantId }.
 */
async function settle(db, orderId) {
  const f = await db.prepare('SELECT * FROM restaurant_fees WHERE order_id = ?').get(orderId);
  if (!f) return { state: 'unknown', restaurantId: null };
  if (f.status !== 'paid') {
    let ref = null;
    if (f.provider === 'cashfree') {
      const order = await payments.getOrder(orderId);
      if (order.status !== 'PAID') return { state: 'unpaid', restaurantId: f.restaurant_id };
      if (order.amount !== f.amount || order.currency !== f.currency) {
        console.error(`[fee ${orderId}] amount mismatch: paid ${order.amount} ${order.currency}, expected ${f.amount} ${f.currency}`);
        return { state: 'mismatch', restaurantId: f.restaurant_id };
      }
      ref = order.ref;
    } else if (f.provider !== 'demo') {
      return { state: 'unknown', restaurantId: f.restaurant_id };
    }
    const claimed = await db.prepare(`UPDATE restaurant_fees SET status = 'paid', paid_at = ts_now(), provider_ref = COALESCE(?, provider_ref)
                                      WHERE id = ? AND status <> 'paid'`).run(ref, f.id);
    await db.prepare('UPDATE restaurants SET fee_paid_at = COALESCE(fee_paid_at, ts_now()) WHERE id = ?').run(f.restaurant_id);
    if (claimed.changes) await receipt(db, f).catch((err) => console.error(`[fee ${orderId}] receipt failed:`, err.message));
  }
  return { state: 'paid', restaurantId: f.restaurant_id };
}

async function receipt(db, f) {
  const r = await db.prepare(
    `SELECT r.name, u.name AS owner_name, u.email FROM restaurants r JOIN users u ON u.id = r.owner_id WHERE r.id = ?`
  ).get(f.restaurant_id);
  if (!r) return;
  await require('./notifications').email(db, {
    to: r.email,
    kind: 'account',
    subject: `Payment received: IftarParty onboarding fee for ${r.name}`,
    eyebrow: 'Payment received',
    heading: `Thank you, ${(r.owner_name || '').split(' ')[0] || 'partner'}.`,
    paragraphs: [`We’ve received the onboarding fee for ${r.name}. Our team will review your listing, usually within a day, and let you know on WhatsApp and email once it’s live.`],
    rows: [['Onboarding fee', money.format(f.amount, f.currency)], ['Payment reference', f.order_id]],
    button: { url: `${config.baseUrl}/restaurant`, label: 'Open your dashboard' },
  });
}

/** Latest fee order for a restaurant (for the dashboard and admin). */
function latest(db, restaurantId) {
  return db.prepare('SELECT * FROM restaurant_fees WHERE restaurant_id = ? ORDER BY id DESC LIMIT 1').get(restaurantId);
}

module.exports = { owes, settled, start, settle, latest, newOrderId, restaurantIdFromOrder };
