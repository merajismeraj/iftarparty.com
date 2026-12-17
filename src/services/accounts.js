'use strict';
/**
 * One-time account links sent by email: password reset (1 hour), email verification (3 days) and the
 * "set your password" link an admin sends to a restaurant owner they added (7 days).
 * Only a SHA-256 hash of each token is stored; a link works once.
 */
const crypto = require('node:crypto');
const config = require('../config');
const notifications = require('./notifications');
const unclaimed = require('./unclaimed');

const LIFETIME_HOURS = { reset: 1, verify: 72, invite: 7 * 24 };
const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');

async function issue(db, userId, purpose) {
  const token = crypto.randomBytes(32).toString('base64url');
  // A new link replaces older unused links for the same purpose.
  await db.prepare(`UPDATE auth_tokens SET used_at = ts_now() WHERE user_id = ? AND purpose = ? AND used_at IS NULL`).run(userId, purpose);
  await db.prepare(`INSERT INTO auth_tokens (user_id, purpose, token_hash, expires_at) VALUES (?, ?, ?, ts_now(?::interval))`)
    .run(userId, purpose, hash(token), `${LIFETIME_HOURS[purpose]} hours`);
  return token;
}

/** The user a valid, unused, unexpired token belongs to (with the token row), or null. */
async function lookup(db, token, purposes) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
  const row = await db.prepare(
    `SELECT t.id AS token_id, t.purpose, u.* FROM auth_tokens t JOIN users u ON u.id = t.user_id
     WHERE t.token_hash = ? AND t.used_at IS NULL AND t.expires_at > ts_now()`
  ).get(hash(token));
  return row && purposes.includes(row.purpose) ? row : null;
}

/** Mark a token used. Returns false if it was used concurrently. */
async function consume(db, tokenId) {
  return (await db.prepare('UPDATE auth_tokens SET used_at = ts_now() WHERE id = ? AND used_at IS NULL').run(tokenId)).changes === 1;
}

const canEmail = (user) => user && user.status === 'active' && !unclaimed.isPlaceholderEmail(user.email);

async function sendReset(db, user) {
  if (!canEmail(user)) return null;
  const link = `${config.baseUrl}/reset/${await issue(db, user.id, 'reset')}`;
  return notifications.email(db, {
    to: user.email, kind: 'account', subject: 'Reset your IftarParty password',
    eyebrow: 'Password reset', heading: 'Choose a new password',
    paragraphs: [`Assalamu Alaikum ${user.name.split(/\s+/)[0]}, we received a request to reset the password for ${user.email}.`],
    button: { label: 'Choose a new password', url: link },
    after: ['This link works once and expires in 1 hour. If you didn’t ask for it, ignore this email – your password stays the same.'],
  });
}

async function sendVerification(db, user) {
  if (!canEmail(user) || user.email_verified_at) return null;
  const link = `${config.baseUrl}/verify/${await issue(db, user.id, 'verify')}`;
  return notifications.email(db, {
    to: user.email, kind: 'account', subject: 'Confirm your email for IftarParty',
    eyebrow: 'Confirm your email', heading: 'One quick step',
    paragraphs: [`Assalamu Alaikum ${user.name.split(/\s+/)[0]}, please confirm this is your email address. We send your booking confirmations and receipts here.`],
    button: { label: 'Confirm my email', url: link },
    after: ['The link expires in 3 days. If you didn’t create an IftarParty account, ignore this email.'],
  });
}

/** Admin-added restaurant owners: a link to set a password (Google sign-in keeps working too). */
async function sendInvite(db, user, restaurantName) {
  if (!canEmail(user)) return null;
  const link = `${config.baseUrl}/reset/${await issue(db, user.id, 'invite')}`;
  // WhatsApp only points to the email: a phone number typed by an admin isn't verified, so the
  // one-time link itself never goes there.
  notifications.whatsapp(db, {
    key: 'partner_welcome', to: user.phone, name: user.name, kind: 'account',
    params: [user.name.split(/\s+/)[0], restaurantName, user.email, `${config.baseUrl}/login`],
    previewText: `${restaurantName} is on IftarParty. We emailed ${user.email} a link to set your password.`,
  }).catch(() => {});
  return notifications.email(db, {
    to: user.email, kind: 'account', subject: `Your IftarParty partner account for ${restaurantName}`,
    eyebrow: 'Welcome to IftarParty', heading: `Set up your login for ${restaurantName}`,
    paragraphs: [
      `Assalamu Alaikum ${user.name.split(/\s+/)[0]}, ${restaurantName} has been added to IftarParty, where hosts book Iftar parties at local restaurants.`,
      'Choose a password to open your dashboard: you’ll see your bookings, venues, menus and payouts there.',
    ],
    button: { label: 'Set my password', url: link },
    after: [`You can also sign in with Google using ${user.email}. The link expires in 7 days – ask us for a new one any time.`],
  });
}

module.exports = { issue, lookup, consume, sendReset, sendVerification, sendInvite, LIFETIME_HOURS };
