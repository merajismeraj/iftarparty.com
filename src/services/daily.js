'use strict';
/**
 * Once-a-day housekeeping: day-before reminders, expired payment holds and stale one-time links.
 * Every step is idempotent, so running it more than once a day (or on several instances) is harmless.
 */
const { expireStaleHolds } = require('./bookings');
const notifications = require('./notifications');

async function runDaily(db) {
  await expireStaleHolds(db);
  const reminders = await notifications.sendReminders(db);
  const broadcasts = await require('./broadcasts').finishPending(db).catch((err) => ({ error: err.message }));
  await require('./signup').cleanup(db).catch(() => {});
  const whatsappRetries = await require('./wa-retry').retryFailed(db, { limit: 200 }).catch((err) => ({ error: err.message }));
  await db.prepare(`DELETE FROM auth_tokens WHERE expires_at < ts_now('-30 days')`).run();
  await db.prepare(`DELETE FROM rate_limits WHERE window_start < now() - interval '1 day'`).run();
  await require('./settings').set(db, 'daily_last_run', JSON.stringify({ at: new Date().toISOString(), ...reminders }));
  return { reminders, broadcasts, whatsappRetries };
}

module.exports = { runDaily };
