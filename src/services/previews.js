'use strict';
/**
 * Message previews for the admin: run the real notification code for a real booking inside a database
 * transaction that is always rolled back, with notifications.capture collecting what would be sent.
 * Nothing is sent, logged or changed.
 */
const { transaction } = require('../db');
const notifications = require('./notifications');
const waMessages = require('./whatsapp-messages');
const switches = require('./switches');

const SCENARIOS = [
  { key: 'confirmed', label: 'Booking confirmed', blurb: 'Right after a host pays',
    run: async (db, b) => {
      await db.prepare('UPDATE bookings SET confirmation_sent_at = NULL WHERE id = ?').run(b.id);
      await notifications.bookingConfirmed(db, b.id);
    } },
  { key: 'reminder', label: 'Day before', blurb: '10:00 IST the day before the Iftar',
    run: async (db, b) => {
      // Make sure at least one invited guest exists so the guest reminder shows.
      const g = await db.prepare(`SELECT 1 FROM guests WHERE booking_id = ? AND invited_at IS NOT NULL AND rsvp_status <> 'no'`).get(b.id);
      if (!g) {
        await db.prepare(`INSERT INTO guests (booking_id, name, email, phone, rsvp_token, invited_at) VALUES (?, 'Aisha Khan', 'aisha@example.com', '+919800000000', ?, ts_now())`)
          .run(b.id, `preview-${Date.now()}`);
      }
      await notifications.remindOne(db, await require('./bookings').getDetailed(db, b.id));
    } },
  { key: 'request', label: 'Reply to a request', blurb: 'When the team answers a host’s change request',
    run: (db, b) => notifications.requestResolved(db, { kind: 'change', status: 'done', resolution: 'We’ve moved your arrival to 7:00 PM as you asked. See you then!' }, b) },
  { key: 'payout', label: 'Payout sent', blurb: 'When finance records a bank transfer',
    run: (db, b) => notifications.payoutSent(db, b.restaurant_id, 'UTR000012345', [b.id]) },
  { key: 'listing', label: 'Listing approved', blurb: 'When a restaurant goes live',
    run: (db, b) => notifications.restaurantStatus(db, b.restaurant_id, 'approved') },
  { key: 'reset', label: 'Password reset', blurb: 'When someone forgets their password',
    run: async (db, b, user) => require('./accounts').sendReset(db, await db.prepare('SELECT * FROM users WHERE id = ?').get(user.id)) },
];
const byKey = Object.fromEntries(SCENARIOS.map((s) => [s.key, s]));

const ROLLBACK = new Error('preview rollback');

/** Run one scenario and return what it would send: [{ channel, kind, key?, to, subject?, notice?, text?, on }]. */
async function capture(db, scenarioKey, bookingId, user) {
  const s = byKey[scenarioKey];
  if (!s) return [];
  const out = [];
  try {
    await transaction(db, () => notifications.capture.run(out, async () => {
      const b = await require('./bookings').getDetailed(db, bookingId);
      if (!b) throw ROLLBACK;
      await s.run(db, b, user);
      // Let fire-and-forget WhatsApp calls record themselves before rolling back.
      await new Promise((r) => setImmediate(r));
      throw ROLLBACK;
    }));
  } catch (err) {
    if (err !== ROLLBACK) throw err;
  }
  const off = await switches.offList(db);
  return out.map((m) => (m.channel === 'whatsapp'
    ? { ...m, label: waMessages.byKey[m.key]?.label || m.key, text: waMessages.render(m.key, m.params), on: waMessages.configured(m.key) && !off.has(`whatsapp:${m.key}`), configured: waMessages.configured(m.key) }
    : { ...m, on: !switches.SWITCHABLE_EMAIL.has(m.kind) || !off.has(`email:${m.kind}`), configured: true }));
}

module.exports = { SCENARIOS, byKey, capture };
