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
    `${r.detail}. Returns to ${config.baseUrl}/bookings/…/payment-return; payment results come to ${config.baseUrl}/webhooks/cashfree.`,
    env === 'production' ? `Cashfree only takes live payments from approved websites: check ${new URL(config.baseUrl).host} is approved under Developers → Whitelisting.` : '');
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
  const a = w.aisensy;
  const optional = [['Booking confirmation', w.confirmTemplate, a.confirmCampaign], ['Restaurant alert', w.restaurantTemplate, a.restaurantCampaign], ['Guest reminder', w.reminderTemplate, a.reminderCampaign]];
  const opt = optional.map(([label, t, c]) => `${label}: ${t ? (prov === 'aisensy' ? c || t : t) : 'off'}`).join(' · ');
  if (!prov) return check('whatsapp', 'WhatsApp', config.isProduction ? 'warn' : 'off', 'Not configured: invites go by email only (WhatsApp messages are logged).', 'Set AISENSY_API_KEY (or WHATSAPP_TOKEN and WHATSAPP_PHONE_NUMBER_ID).');
  const main = prov === 'aisensy'
    ? `AiSensy. Campaigns: invite “${a.inviteCampaign}”, cancellation “${a.cancelCampaign}”.`
    : `Meta Cloud API. Templates: “${w.templateName}”, “${w.cancelTemplateName}”${w.appSecret && w.verifyToken ? '; delivery receipts on' : '; delivery receipts off'}.`;
  return check('whatsapp', 'WhatsApp', 'ok', `${main} Optional: ${opt}.`,
    prov === 'aisensy' ? 'A key alone doesn’t prove each campaign is Live: send a test of each message below.' : 'Send a test below to confirm the templates are approved.');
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
  const list = [dbc, ...site(), cf, mail, whatsapp(), pics, googleSignIn(), cron, ...opsChecks()];
  const count = (s) => list.filter((c) => c.status === s).length;
  return { list, summary: { fail: count('fail'), warn: count('warn'), ok: count('ok'), off: count('off') } };
}

/** The WhatsApp messages an admin can test, with sample parameters in each template's order. */
function whatsappTests() {
  const w = config.whatsapp;
  const a = w.aisensy;
  const link = `${config.baseUrl}/`;
  const when = 'Friday, 20 February 2026, 6:00 PM – 7:30 PM';
  return [
    { key: 'invite', label: 'Guest invitation', template: w.templateName, campaign: a.inviteCampaign, params: (n) => [n, 'IftarParty test invitation', when, 'Test venue, IftarParty', link] },
    { key: 'cancel', label: 'Cancellation notice', template: w.cancelTemplateName, campaign: a.cancelCampaign, params: (n) => [n, 'IftarParty test invitation', 'Friday, 20 February 2026', 'Test venue, IftarParty'] },
    { key: 'confirm', label: 'Booking confirmation (host)', template: w.confirmTemplate, campaign: a.confirmCampaign || w.confirmTemplate, params: (n) => [n, 'IftarParty test booking', when, 'Test venue, IftarParty', link] },
    { key: 'restaurant', label: 'New-booking alert (restaurant)', template: w.restaurantTemplate, campaign: a.restaurantCampaign || w.restaurantTemplate, params: () => ['Test Restaurant', 'Test venue', when, '25 guests, Test menu', link] },
    { key: 'reminder', label: 'Day-before reminder (guest)', template: w.reminderTemplate, campaign: a.reminderCampaign || w.reminderTemplate, params: (n) => [n, 'IftarParty test invitation', when, 'Test venue, IftarParty', link] },
  ].filter((t) => t.template);
}

module.exports = { runAll, whatsappTests };
