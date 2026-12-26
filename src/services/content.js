'use strict';
/**
 * Homepage words and the site-wide announcement bar, editable from the admin (settings row "site_content").
 * Read on every public page, so it's cached briefly per instance; saving clears this instance's cache.
 */
const KEY = 'site_content';
const TONES = ['lemon', 'teal', 'rose'];

const DEFAULTS = Object.freeze({
  headline: 'Plan your Iftar party',
  highlight: 'Iftar',
  lead: 'You focus on the guest, we take care of the rest!',
  trust: 'Pay online · Venue reserved instantly · WhatsApp & email invites',
  rail_title: 'Restaurants on IftarParty',
  banner_on: false,
  banner_text: '',
  banner_link: '',
  banner_link_label: '',
  banner_tone: 'lemon',
});

let cache = null;
const TTL = 30_000;

async function get(db) {
  if (cache && Date.now() - cache.at < TTL) return cache.value;
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').get(KEY).catch(() => null);
  let saved = {};
  try { saved = row ? JSON.parse(row.value) : {}; } catch { saved = {}; }
  const value = { ...DEFAULTS, ...saved };
  cache = { at: Date.now(), value };
  return value;
}

function parse(body) {
  const t = (k, max) => String(body[k] ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  const c = {
    headline: t('headline', 80), highlight: t('highlight', 40), lead: t('lead', 160), trust: t('trust', 160),
    rail_title: t('rail_title', 60), banner_on: body.banner_on === 'on' || body.banner_on === '1' || body.banner_on === true,
    banner_text: t('banner_text', 160), banner_link: t('banner_link', 300), banner_link_label: t('banner_link_label', 40),
    banner_tone: TONES.includes(body.banner_tone) ? body.banner_tone : 'lemon',
  };
  const errors = [];
  if (!c.headline) errors.push('The headline can’t be empty.');
  if (c.highlight && !c.headline.includes(c.highlight)) errors.push('The highlighted word must be part of the headline.');
  if (!c.rail_title) c.rail_title = DEFAULTS.rail_title;
  if (c.banner_on && !c.banner_text) errors.push('Write the announcement, or turn it off.');
  if (c.banner_link && !/^(https:\/\/|\/)/.test(c.banner_link)) errors.push('The announcement link must start with https:// or /.');
  if (c.banner_link && !c.banner_link_label) c.banner_link_label = 'Learn more';
  return { c, errors };
}

async function set(db, value) {
  await db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(KEY, JSON.stringify(value));
  cache = null;
}

/** Headline split around the highlighted word: [before, word, after]. */
function headlineParts(c) {
  const i = c.highlight ? c.headline.indexOf(c.highlight) : -1;
  return i < 0 ? [c.headline, '', ''] : [c.headline.slice(0, i), c.highlight, c.headline.slice(i + c.highlight.length)];
}

const clearCache = () => { cache = null; };

module.exports = { DEFAULTS, TONES, get, set, parse, headlineParts, clearCache };
