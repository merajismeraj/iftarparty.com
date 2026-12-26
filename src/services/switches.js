'use strict';
/**
 * Admin on/off switches for automatic messages. Stored as one settings row ("messages_off": a JSON list
 * of "whatsapp:<message key>" and "email:<kind>"), so pausing a message needs no deploy. Emails that a
 * booking or an account can't work without (receipts, password resets, payouts…) can't be switched off.
 */
const KEY = 'messages_off';

/** Emails that may be paused, by message_log kind. Everything else always goes out. */
const EMAILS = [
  { kind: 'confirmation', label: 'Booking confirmed + receipt', to: 'Host', locked: 'The host’s receipt' },
  { kind: 'new_booking', label: 'New booking', to: 'Restaurant', locked: 'The restaurant must know to keep the slot' },
  { kind: 'reminder', label: 'Day-before reminders', to: 'Guests, host and restaurant' },
  { kind: 'request', label: 'Change / cancel request updates', to: 'Host and team', locked: 'Hosts are waiting on an answer' },
  { kind: 'restaurant_status', label: 'Listing approved / paused', to: 'Restaurant' },
  { kind: 'payout', label: 'Payouts and statements', to: 'Restaurant', locked: 'Money records' },
  { kind: 'account', label: 'Password reset, email check, partner login', to: 'Anyone', locked: 'People couldn’t sign in' },
  { kind: 'review', label: 'Review updates', to: 'Host and restaurant' },
  { kind: 'waitlist', label: 'Restaurant now open', to: 'Waitlist' },
];
const SWITCHABLE_EMAIL = new Set(EMAILS.filter((e) => !e.locked).map((e) => e.kind));

async function offList(db) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').get(KEY);
  try { return new Set(row ? JSON.parse(row.value) : []); } catch { return new Set(); }
}

async function isOff(db, channel, key) {
  if (channel === 'email' && !SWITCHABLE_EMAIL.has(key)) return false;
  return (await offList(db)).has(`${channel}:${key}`);
}

/** Turn one message on or off. Returns false for an email that can't be switched off. */
async function set(db, channel, key, on) {
  if (channel === 'email' && !SWITCHABLE_EMAIL.has(key)) return false;
  const list = await offList(db);
  if (on) list.delete(`${channel}:${key}`); else list.add(`${channel}:${key}`);
  await db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(KEY, JSON.stringify([...list].sort()));
  return true;
}

module.exports = { EMAILS, SWITCHABLE_EMAIL, offList, isOff, set };
