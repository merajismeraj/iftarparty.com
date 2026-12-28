'use strict';
/**
 * Admin → System check: is every integration set up and working on this deployment?
 * Each check returns { key, label, status: 'ok' | 'warn' | 'fail' | 'off', detail, fix }.
 * Live checks (database, Cashfree keys, SMTP login, photo storage) make harmless calls only: nothing is
 * created, charged or sent. Secrets are never shown.
 */
const config = require('../config');
const { SCHEMA_VERSION } = require('../db');
const payments = require('./payments');
const notify = require('./notify');
const storage = require('./storage');
const google = require('./google');
const alerts = require('./alerts');
const settings = require('./settings');
const waMessages = require('./whatsapp-messages');

const check = (key, label, status, detail, fix = '') => ({ key, label, status, detail, fix });

async function database(db) {
  const t = process.hrtime.bigint();
  try {
    await db.prepare('SELECT 1').get();
    const ms = (Number(process.hrtime.bigint() - t) / 1e6).toFixed(1);
    const { v } = await db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get();
    if (db.kind !== 'postgres' && config.isProduction) {
      return check('database', 'Database', 'fail', `Using the built-in PGlite database (${config.onVercel ? 'in memory: data is lost on every restart' : 'on local disk'}).`, 'Set DATABASE_URL (or POSTGRES_URL) to your Supabase pooled connection string.');
    }
    if (v < SCHEMA_VERSION) return check('database', 'Database', 'warn', `Connected (${ms} ms), schema v${v} of v${SCHEMA_VERSION}.`, 'Migrations run on the first request after a deploy; reload this page.');
    return check('database', 'Database', 'ok', `${db.kind === 'postgres' ? 'Postgres' : 'PGlite'} connected in ${ms} ms · schema v${v}.`);
  } catch (err) {
    return check('database', 'Database', 'fail', `Not reachable: ${err.message}`, 'Check DATABASE_URL and that the Supabase project is running.');
  }
}

function site() {
  const out = [];
  const url = config.baseUrl;
  if (!/^https:\/\//.test(url) && config.isProduction) out.push(check('site', 'Site address', 'fail', `BASE_URL is ${url}.`, 'Set BASE_URL to https://iftarparty.com (links in emails and payment return pages use it).'));
  else if (config.isProduction && /localhost|\.vercel\.app$/.test(new URL(url).host)) out.push(check('site', 'Site address', 'warn', `Links in emails and payments point to ${url}.`, 'Set BASE_URL to your own domain, e.g. https://iftarparty.com.'));
  else out.push(check('site', 'Site address', 'ok', `Links in emails and payments use ${url}.`));
  out.push(config.sessionSecret === 'dev-only-secret-change-me'
    ? check('session', 'Sign-in cookies', config.isProduction ? 'fail' : 'warn', 'SESSION_SECRET is not set.', 'Set SESSION_SECRET to a long random string.')
    : check('session', 'Sign-in cookies', 'ok', 'SESSION_SECRET is set.'));
  return out;
}

async function cashfree() {
  if (!payments.isLive()) {
    return check('cashfree', 'Payments (Cashfree)', config.demoPayments ? 'warn' : 'fail',
      config.demoPayments ? 'No keys: the demo payment page is used and no money is taken.' : 'No keys: hosts can’t pay, and demo payments are off in production.',
      'Set CASHFREE_APP_ID, CASHFREE_SECRET_KEY and CASHFREE_ENV=production.');
  }
  const env = config.cashfree.env;
  if (config.isProduction && env !== 'production') {
    return check('cashfree', 'Payments (Cashfree)', 'fail', 'CASHFREE_ENV is “sandbox”: test payments only, and live keys are rejected.', 'Set CASHFREE_ENV=production (with production keys).');
  }
  const r = await payments.checkCredentials();
  if (r.ok === false) return check('cashfree', 'Payments (Cashfree)', 'fail', r.detail, `Use the ${env} keys from Cashfree → Developers → API Keys, matching CASHFREE_ENV.`);
  return check('cashfree', 'Payments (Cashfree)', r.ok ? 'ok' : 'warn',
    `${r.detail}. Returns to ${config.baseUrl}/bookings/…/payment-return; payment results come to ${config.baseUrl}/webhooks/cashfree.`);
}

async function email() {
  if (!config.smtp.host) {
    return check('email', 'Email (SMTP)', config.isProduction ? 'fail' : 'warn', 'SMTP_HOST is not set: emails are only written to the log.', 'Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS and MAIL_FROM.');
  }
  const r = await notify.verifySmtp();
  if (!r.ok) return check('email', 'Email (SMTP)', 'fail', r.detail, 'Check SMTP_HOST, SMTP_PORT, SMTP_SECURE (true for port 465), SMTP_USER and SMTP_PASS.');
  return check('email', 'Email (SMTP)', 'ok', `${r.detail}. Sending as ${config.smtp.from}.`, 'Send a test below to confirm delivery (check spam too).');
}

function whatsapp() {
  const prov = notify.whatsappProvider();
  const w = config.whatsapp;
  if (!prov) return check('whatsapp', 'WhatsApp', config.isProduction ? 'warn' : 'off', 'Not configured: everything goes by email only (WhatsApp messages are logged).', 'Set AISENSY_API_KEY (or WHATSAPP_TOKEN and WHATSAPP_PHONE_NUMBER_ID).');
  const all = waMessages.MESSAGES;
  const on = all.filter((m) => waMessages.enabled(m.key));
  const off = all.filter((m) => !waMessages.enabled(m.key));
  // AiSensy's API Campaign key is a JWT ("eyJ…", several hundred characters). Anything else is the wrong key.
  if (prov === 'aisensy' && !/^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(w.aisensy.apiKey)) {
    return check('whatsapp', 'WhatsApp', 'fail', `AISENSY_API_KEY doesn’t look like an AiSensy API key (${w.aisensy.apiKey.length} characters, starts “${w.aisensy.apiKey.slice(0, 3)}…”), so AiSensy will answer 401 Unauthorized.`,
      'In AiSensy open Manage → Developer API (API Campaign key), copy the whole key (it starts with “eyJ”), paste it into AISENSY_API_KEY in Vercel → Settings → Environment Variables (Production), then redeploy.');
  }
  const via = prov === 'aisensy' ? 'AiSensy' : `Meta Cloud API${w.appSecret && w.verifyToken ? ' (delivery receipts on)' : ''}`;
  const teamNote = config.alertWhatsApp.length ? `Team alerts go to ${config.alertWhatsApp.length} number${config.alertWhatsApp.length === 1 ? '' : 's'} (ALERT_WHATSAPP).` : 'ALERT_WHATSAPP is not set, so team alerts (host requests, errors) go by email only.';
  const fix = [
    off.length ? `To turn on the rest, approve each template and set its ${prov === 'aisensy' ? 'AISENSY_<NAME>_CAMPAIGN' : 'WHATSAPP_<NAME>_TEMPLATE'} (see the table below).` : '',
    prov === 'aisensy' ? 'A key alone doesn’t prove a campaign is Live: send a test of each message below.' : 'Send a test below to confirm each template is approved.',
  ].filter(Boolean).join(' ');
  return check('whatsapp', 'WhatsApp', off.length ? 'warn' : 'ok', `${via}: ${on.length} of ${all.length} messages on. ${teamNote}`, fix);
}

const SUGGESTED = { confirm: 'iftar_booking_confirmed', restaurant: 'iftar_new_booking', reminder: 'iftar_guest_reminder', listing_status: 'iftar_listing_update', request_update: 'iftar_request_reply', review_owner: 'iftar_owner_review', waitlist_open: 'iftar_waitlist_notice', payout: 'iftar_payout_sent', review_host: 'iftar_review_update', partner_welcome: 'iftar_partner_account' };

/** Every WhatsApp message with whether it's on and which name turns it on, for the table on the page. */
function whatsappTable() {
  const prov = notify.whatsappProvider();
  return waMessages.MESSAGES.map((m) => {
    const n = waMessages.names(m.key);
    return {
      key: m.key, label: m.label, to: m.to, when: m.when, vars: m.vars, wording: m.wording, sampleMessage: waMessages.sampleMessage(m.key), suggested: m.core ? (n.template || n.campaign) : (SUGGESTED[m.key] || `iftar_${m.key}`), core: Boolean(m.core), on: waMessages.enabled(m.key),
      name: prov === 'aisensy' ? n.campaign : n.template,
      envVar: prov === 'meta' ? `WHATSAPP_${m.env}_TEMPLATE` : `AISENSY_${m.env}_CAMPAIGN`,
    };
  });
}

async function photos() {
  if (!storage.remote()) {
    return check('photos', 'Venue photos', config.onVercel ? 'fail' : 'ok',
      config.onVercel ? 'Saved to the server’s temporary disk: photos disappear after a restart.' : `Saved on this server in ${config.uploadDir}.`,
      config.onVercel ? 'Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.' : '');
  }
  try {
    await storage.ensureBucket();
    return check('photos', 'Venue photos', 'ok', `Supabase Storage bucket “${config.supabase.bucket}” is ready.`);
  } catch (err) {
    return check('photos', 'Venue photos', 'fail', err.message, 'Check SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (the service role key, not the anon key).');
  }
}

function googleSignIn() {
  return google.enabled()
    ? check('google', 'Google sign-in', 'ok', `On. Authorised redirect URI: ${config.baseUrl}/auth/google/callback`)
    : check('google', 'Google sign-in', 'off', 'Off: the “Continue with Google” button is hidden.', 'Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.');
}

async function reminders(db) {
  let last = null;
  try { last = JSON.parse(await settings.get(db, 'daily_last_run') || 'null'); } catch { /* never ran */ }
  const lastText = last ? `Last run ${new Date(last.at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST (${last.bookings} booking${last.bookings === 1 ? '' : 's'} reminded).` : 'Hasn’t run yet.';
  if (config.onVercel && !config.cronSecret) {
    return check('cron', 'Daily reminders', config.isProduction ? 'fail' : 'warn', `CRON_SECRET is not set, so Vercel Cron can’t run /cron/daily. ${lastText}`, 'Set CRON_SECRET in Vercel (any long random string) and redeploy.');
  }
  const stale = last && Date.now() - new Date(last.at).getTime() > 26 * 3600_000;
  return check('cron', 'Daily reminders', stale ? 'warn' : 'ok',
    `${config.onVercel ? 'Vercel Cron, daily at 10:00 IST.' : 'Runs hourly on this server.'} ${lastText}`,
    stale ? 'It should run every day: check Vercel → Settings → Cron Jobs.' : '');
}

function opsChecks() {
  const out = [];
  out.push(alerts.state.enabled
    ? check('alerts', 'Error alerts', 'ok', `Server errors are emailed to ${config.alertEmail}, at most once an hour per error.`, config.smtp.host ? '' : 'Needs SMTP to actually send.')
    : check('alerts', 'Error alerts', 'off', 'Off (on automatically in production).', 'Set ERROR_ALERTS=true to turn on here.'));
  out.push(check('verify', 'Email confirmation before paying', config.requireEmailVerification ? 'ok' : 'off',
    config.requireEmailVerification ? 'On: new hosts confirm their email before paying.' : 'Off: new hosts can pay without confirming their email.',
    'REQUIRE_EMAIL_VERIFICATION=true/false overrides the default (on when SMTP is set).'));
  const missing = [['LEGAL_NAME', process.env.LEGAL_NAME], ['LEGAL_ADDRESS', config.legal.address], ['CONTACT_EMAIL', process.env.CONTACT_EMAIL], ['GRIEVANCE_OFFICER', config.legal.grievanceOfficer]]
    .filter(([, v]) => !v).map(([k]) => k);
  out.push(missing.length
    ? check('legal', 'Legal details', 'warn', `Not set: ${missing.join(', ')}. The Privacy Policy and Terms show defaults or leave them out.`, 'Indian rules expect a business name, address and grievance officer on these pages.')
    : check('legal', 'Legal details', 'ok', `${config.legal.name}, ${config.legal.email}.`));
  return out;
}

async function runAll(db) {
  const [dbc, cf, mail, pics, cron] = await Promise.all([database(db), cashfree(), email(), photos(), reminders(db)]);
  let wa = whatsapp();
  if (notify.whatsappProvider() === 'aisensy' && wa.status !== 'fail') {
    const k = await notify.checkAiSensyKey({ fresh: true });
    if (k.state === 'rejected') {
      wa = check('whatsapp', 'WhatsApp', 'fail', 'AiSensy rejects AISENSY_API_KEY (401 Unauthorized), so no WhatsApp message is being sent.',
        'Copy the API Campaign key from AiSensy → Manage → Developer API into AISENSY_API_KEY in Vercel (Production), then redeploy. Failed messages are retried automatically.');
    } else if (k.state === 'accepted') {
      wa = { ...wa, detail: `${wa.detail} AiSensy accepts the API key.` };
    }
  }
  const list = [dbc, ...site(), cf, mail, wa, pics, googleSignIn(), cron, ...opsChecks()];
  const count = (s) => list.filter((c) => c.status === s).length;
  return { list, summary: { fail: count('fail'), warn: count('warn'), ok: count('ok'), off: count('off') } };
}

/** The WhatsApp messages an admin can test: those turned on, with sample variables in template order. */
function whatsappTests() {
  return waMessages.MESSAGES.filter((m) => waMessages.enabled(m.key))
    .map((m) => ({ key: m.key, label: m.label, ...waMessages.names(m.key), params: m.sample }));
}

module.exports = { runAll, whatsappTests, whatsappTable, whatsappCheck: whatsapp };
