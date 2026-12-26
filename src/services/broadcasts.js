'use strict';
/**
 * Email announcements to a group of accounts (hosts, hosts who have booked, restaurant partners, the
 * team). Every email carries a one-click unsubscribe link; people who unsubscribed, suspended accounts and
 * placeholder emails are left out. Sending happens in batches so a large list never outlives a serverless
 * request: the admin page continues automatically, and the daily cron finishes anything left.
 *
 * WhatsApp is deliberately not offered: a WhatsApp broadcast needs an approved marketing template and
 * each person's opt-in, which AiSensy manages.
 */
const crypto = require('node:crypto');
const config = require('../config');
const notifications = require('./notifications');
const unclaimed = require('./unclaimed');

const AUDIENCES = {
  hosts: { label: 'All hosts', blurb: 'Everyone with a host account' },
  booked_hosts: { label: 'Hosts who have booked', blurb: 'Hosts with at least one paid booking' },
  restaurants: { label: 'Restaurant partners', blurb: 'Owners of live restaurants' },
  admins: { label: 'The team', blurb: 'Admins only – good for a dry run' },
};

const WHERE = {
  hosts: `u.role = 'host'`,
  booked_hosts: `u.role = 'host' AND EXISTS (SELECT 1 FROM bookings b WHERE b.host_id = u.id AND b.status = 'confirmed')`,
  restaurants: `u.role = 'restaurant' AND EXISTS (SELECT 1 FROM restaurants r WHERE r.owner_id = u.id AND r.status = 'approved')`,
  admins: `u.role = 'admin'`,
};

const BATCH = 25;

async function recipients(db, audience) {
  if (!WHERE[audience]) return [];
  const rows = await db.prepare(
    `SELECT u.id, u.name, u.email FROM users u WHERE ${WHERE[audience]} AND u.status = 'active' AND u.email_opt_out = 0 ORDER BY u.id`
  ).all();
  return rows.filter((u) => u.email && !unclaimed.isPlaceholderEmail(u.email));
}

async function counts(db) {
  const out = {};
  for (const k of Object.keys(AUDIENCES)) out[k] = (await recipients(db, k)).length;
  return out;
}

const token = (userId) => crypto.createHmac('sha256', config.sessionSecret).update(`unsubscribe:${userId}`).digest('base64url').slice(0, 24);
const unsubscribeUrl = (userId) => `${config.baseUrl}/unsubscribe/${userId}/${token(userId)}`;
function validToken(userId, given) {
  const a = Buffer.from(token(userId));
  const b = Buffer.from(String(given || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || 'there';
const fill = (text, person) => String(text).replace(/\{first_name\}/gi, firstName(person.name));

/** The notice for one person (or a sample person for previews). */
function message(b, person) {
  const paragraphs = String(b.body).split(/\n\s*\n/).map((p) => fill(p.replace(/\s*\n\s*/g, ' ').trim(), person)).filter(Boolean);
  return {
    subject: fill(b.subject, person),
    eyebrow: 'From the IftarParty team', heading: fill(b.heading, person), paragraphs,
    button: b.button_label && b.button_url ? { label: b.button_label, url: b.button_url } : null,
    unsubscribeUrl: unsubscribeUrl(person.id || 0),
  };
}

/** Validate a draft from the admin form. */
function parse(body) {
  const d = {
    audience: String(body.audience || ''),
    subject: String(body.subject || '').trim().slice(0, 150),
    heading: String(body.heading || '').trim().slice(0, 120),
    body: String(body.body || '').replace(/\r\n/g, '\n').trim().slice(0, 5000),
    button_label: String(body.button_label || '').trim().slice(0, 40),
    button_url: String(body.button_url || '').trim().slice(0, 300),
  };
  const errors = [];
  if (!AUDIENCES[d.audience]) errors.push('Choose who gets it.');
  if (!d.subject) errors.push('Add a subject line.');
  if (!d.heading) errors.push('Add a heading.');
  if (d.body.length < 10) errors.push('Write the message.');
  if (d.button_url && !/^(https:\/\/|\/)/.test(d.button_url)) errors.push('The button link must start with https:// or /.');
  if (d.button_url.startsWith('/')) d.button_url = `${config.baseUrl}${d.button_url}`;
  if (Boolean(d.button_label) !== Boolean(d.button_url)) errors.push('A button needs both a label and a link.');
  return { d, errors };
}

/** Freeze the recipient list and mark the broadcast as sending. */
async function start(db, b) {
  const list = await recipients(db, b.audience);
  for (const u of list) {
    await db.prepare(`INSERT INTO broadcast_recipients (broadcast_id, user_id, email, name) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`).run(b.id, u.id, u.email, u.name);
  }
  await db.prepare(`UPDATE broadcasts SET status = 'sending', total = ? WHERE id = ? AND status = 'draft'`).run(list.length, b.id);
  return list.length;
}

/** Send up to `limit` pending emails of one broadcast. Returns how many are still pending. */
async function sendBatch(db, broadcastId, limit = BATCH) {
  const b = await db.prepare('SELECT * FROM broadcasts WHERE id = ?').get(broadcastId);
  if (!b || b.status !== 'sending') return 0;
  const batch = await db.prepare(
    `SELECT br.*, u.email_opt_out, u.status AS user_status FROM broadcast_recipients br JOIN users u ON u.id = br.user_id
     WHERE br.broadcast_id = ? AND br.status = 'pending' ORDER BY br.user_id LIMIT ?`
  ).all(b.id, limit);
  for (const r of batch) {
    // Claim the row first so two tabs (or the cron) never send the same email twice.
    const claimed = (await db.prepare(`UPDATE broadcast_recipients SET status = 'failed', detail = 'sending' WHERE broadcast_id = ? AND user_id = ? AND status = 'pending'`).run(b.id, r.user_id)).changes;
    if (!claimed) continue;
    let status = 'skipped';
    let detail = 'unsubscribed or suspended';
    if (!r.email_opt_out && r.user_status === 'active') {
      const m = message(b, { id: r.user_id, name: r.name });
      const res = await notifications.email(db, { to: r.email, kind: 'broadcast', ...m });
      status = ['sent', 'logged'].includes(res.status) ? 'sent' : res.status === 'skipped' ? 'skipped' : 'failed';
      detail = String(res.detail || '').slice(0, 300);
    }
    await db.prepare(`UPDATE broadcast_recipients SET status = ?, detail = ?, sent_at = ts_now() WHERE broadcast_id = ? AND user_id = ?`).run(status, detail, b.id, r.user_id);
  }
  const left = Number((await db.prepare(`SELECT COUNT(*) n FROM broadcast_recipients WHERE broadcast_id = ? AND status = 'pending'`).get(b.id)).n);
  if (!left) await db.prepare(`UPDATE broadcasts SET status = 'sent', sent_at = ts_now() WHERE id = ? AND status = 'sending'`).run(b.id);
  return left;
}

/** Daily cron: finish any broadcast left half-sent. */
async function finishPending(db) {
  const open = await db.prepare(`SELECT id FROM broadcasts WHERE status = 'sending' ORDER BY id`).all();
  let left = 0;
  for (const { id } of open) left += await sendBatch(db, id, 200);
  return { broadcasts: open.length, left };
}

async function stats(db, id) {
  const rows = await db.prepare(`SELECT status, COUNT(*) n FROM broadcast_recipients WHERE broadcast_id = ? GROUP BY status`).all(id);
  const s = { pending: 0, sent: 0, failed: 0, skipped: 0 };
  for (const r of rows) s[r.status] = Number(r.n);
  return s;
}

module.exports = { AUDIENCES, BATCH, recipients, counts, message, parse, start, sendBatch, finishPending, stats, unsubscribeUrl, validToken };
