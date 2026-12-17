'use strict';
/**
 * Email the team about server errors. The same error (same type, message shape and place in the code) is
 * emailed at most once an hour, counted in the database so all server instances share the limit.
 * On in production, or anywhere with ERROR_ALERTS=true; ALERT_EMAIL (or ADMIN_EMAIL) receives them.
 */
const crypto = require('node:crypto');
const config = require('../config');
const notify = require('./notify');
const ratelimit = require('./ratelimit');

const state = { enabled: config.isProduction || process.env.ERROR_ALERTS === 'true' };
const PER_ERROR = { limit: 1, windowSeconds: 60 * 60 };

/** Errors that differ only in ids, dates or amounts share one signature. */
function signature(err) {
  const message = String(err?.message || err).replace(/\d+/g, 'N').replace(/'[^']*'|"[^"]*"/g, 'S').slice(0, 200);
  const frame = String(err?.stack || '').split('\n').find((l) => /^\s+at /.test(l) && !l.includes('node_modules') && !l.includes('node:')) || '';
  return crypto.createHash('sha1').update(`${err?.name || 'Error'}|${message}|${frame.trim()}`).digest('hex').slice(0, 16);
}

async function report(db, err, req = null) {
  if (!state.enabled || !config.alertEmail) return false;
  try {
    const sig = signature(err);
    if (await ratelimit.hit(db, `alert|${sig}`, PER_ERROR)) return false;
    const where = req ? `${req.method} ${req.originalUrl.split('?')[0]}` : 'background task';
    const text = [
      `An error reached the error handler on ${config.baseUrl}.`,
      '',
      `Where: ${where}`,
      req?.user ? `User: #${req.user.id} (${req.user.role})` : 'User: signed out',
      `When: ${new Date().toISOString()}`,
      `Signature: ${sig} (repeats are not emailed again for an hour)`,
      '',
      `${err?.name || 'Error'}: ${err?.message || err}`,
      err?.sql ? `SQL: ${String(err.sql).replace(/\s+/g, ' ').slice(0, 600)}` : null,
      '',
      String(err?.stack || '').split('\n').slice(0, 12).join('\n'),
    ].filter((l) => l !== null).join('\n');
    const html = `<pre style="font-family:ui-monospace,Menlo,monospace;font-size:12px;white-space:pre-wrap">${text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</pre>`;
    const [r] = await Promise.all([
      notify.sendEmail({ to: config.alertEmail, subject: `[IftarParty error] ${String(err?.message || err).slice(0, 80)}`, text, html }),
      require('./notifications').team(db, 'team_error', {
        kind: 'alert',
        params: [String(err?.message || err).slice(0, 200), where, new Date().toISOString()],
        previewText: `IftarParty error: ${String(err?.message || err).slice(0, 200)} (${where})`,
      }).catch(() => []),
    ]);
    return r.status !== 'failed';
  } catch (e) {
    console.error('[alerts] could not send alert:', e.message);
    return false;
  }
}

module.exports = { report, signature, state };
