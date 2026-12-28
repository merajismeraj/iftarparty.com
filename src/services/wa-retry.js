'use strict';
/**
 * Send failed WhatsApp messages again (from the WhatsApp health page, and in the daily job): each failed
 * message from the last 3 days is retried at most twice more. Invites and party-cancelled notices have their
 * own resend on the guest list, so only messages sent through notifications.whatsapp() are retried.
 */
const notifications = require('./notifications');

async function pending(db) {
  return Number((await db.prepare(
    `SELECT COUNT(*) n FROM message_log WHERE channel = 'whatsapp' AND status = 'failed' AND wa_key IS NOT NULL AND retried_at IS NULL AND attempt < 3 AND created_at >= ts_now('-3 days')`
  ).get()).n);
}

async function retryFailed(db, { limit = 40 } = {}) {
  const rows = await db.prepare(
    `SELECT * FROM message_log WHERE channel = 'whatsapp' AND status = 'failed' AND wa_key IS NOT NULL AND retried_at IS NULL AND attempt < 3
     AND created_at >= ts_now('-3 days') ORDER BY id LIMIT ?`
  ).all(limit);
  const out = { tried: 0, sent: 0, failed: 0 };
  for (const m of rows) {
    if (!(await db.prepare('UPDATE message_log SET retried_at = ts_now() WHERE id = ? AND retried_at IS NULL').run(m.id)).changes) continue;
    let params = [];
    try { params = JSON.parse(m.wa_params || '[]'); } catch { /* keep [] */ }
    const r = await notifications.whatsapp(db, {
      key: m.wa_key, to: m.recipient, name: m.wa_name, params, previewText: `Retry of message #${m.id}`,
      kind: m.kind, bookingId: m.booking_id, attempt: m.attempt + 1,
    });
    out.tried++;
    if (r.status === 'failed') out.failed++; else if (r.status !== 'skipped') out.sent++;
  }
  return out;
}

module.exports = { pending, retryFailed };
