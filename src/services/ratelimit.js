'use strict';
/**
 * Fixed-window rate limits kept in the database, so every server instance (each Vercel function
 * instance has its own memory) counts against the same limit. Keys are hashed before storage.
 */
const crypto = require('node:crypto');

const hash = (key) => crypto.createHash('sha256').update(String(key)).digest('base64url');

/**
 * Count one attempt against `key`. Returns true when this attempt is over `limit` within the
 * current window of `windowSeconds` (the window starts at the first attempt).
 */
async function hit(db, key, { limit, windowSeconds }) {
  const row = await db.prepare(
    `INSERT INTO rate_limits (key, window_start, hits) VALUES (?, now(), 1)
     ON CONFLICT (key) DO UPDATE SET
       hits = CASE WHEN rate_limits.window_start <= now() - make_interval(secs => ?) THEN 1 ELSE rate_limits.hits + 1 END,
       window_start = CASE WHEN rate_limits.window_start <= now() - make_interval(secs => ?) THEN now() ELSE rate_limits.window_start END
     RETURNING hits`
  ).get(hash(key), windowSeconds, windowSeconds);
  // Now and then, drop windows that ended long ago so the table stays small.
  if (Math.random() < 0.02) {
    db.prepare(`DELETE FROM rate_limits WHERE window_start < now() - interval '1 day'`).run()
      .catch((err) => console.error('[ratelimit] cleanup', err.message));
  }
  return row.hits > limit;
}

/** Has `key` already used up `limit` in its current window? Doesn't count an attempt. */
async function over(db, key, { limit, windowSeconds }) {
  const row = await db.prepare(
    'SELECT hits FROM rate_limits WHERE key = ? AND window_start > now() - make_interval(secs => ?)'
  ).get(hash(key), windowSeconds);
  return Boolean(row && row.hits >= limit);
}

/** Forget a key (e.g. after a successful sign-in). */
async function clear(db, key) {
  await db.prepare('DELETE FROM rate_limits WHERE key = ?').run(hash(key));
}

module.exports = { hit, over, clear };
