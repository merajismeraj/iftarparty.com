'use strict';
require('dotenv').config({ quiet: true });
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const env = process.env;

// On Vercel the filesystem is read-only except /tmp, and the URL comes from the platform.
const onVercel = Boolean(env.VERCEL);
// Vercel previews must never touch production data, even when an integration shares its variables
// with the Preview environment. Opt in explicitly with ALLOW_PREVIEW_DATABASE=true.
const isolatedPreview = env.VERCEL_ENV === 'preview' && env.ALLOW_PREVIEW_DATABASE !== 'true';
const sharedOk = (v) => (isolatedPreview ? '' : v);
const vercelUrl = env.VERCEL_ENV === 'production' && env.VERCEL_PROJECT_PRODUCTION_URL
  ? env.VERCEL_PROJECT_PRODUCTION_URL : env.VERCEL_URL;

// AiSensy API campaigns for the optional WhatsApp messages, as created in the IftarParty project.
const AISENSY_CAMPAIGNS = {
  CONFIRM: 'iftar_booking_confirmed', RESTAURANT: 'iftar_new_booking', REMINDER: 'iftar_guest_reminder',
  HOST_REMINDER: 'iftar_host_reminder', RESTAURANT_REMINDER: 'iftar_restaurant_reminder',
  BOOKING_CANCELLED: 'iftar_booking_cancelled', LISTING_STATUS: 'iftar_listing_update', PAYOUT: 'iftar_payout_sent',
  REQUEST_RECEIVED: 'iftar_request_received', REQUEST_UPDATE: 'iftar_request_reply', TEAM_REQUEST: 'iftar_team_request',
  TEAM_ERROR: 'iftar_team_error', PARTNER_WELCOME: 'iftar_partner_account', REVIEW_HOST: 'iftar_review_update',
  REVIEW_OWNER: 'iftar_owner_review', WAITLIST_OPEN: 'iftar_waitlist_notice',
};
/** A pasted secret without stray spaces, line breaks or wrapping quotes (each makes AiSensy answer 401). */
const secret = (v) => String(v || '').trim().replace(/^(['"])(.*)\1$/s, '$2').replace(/\s+/g, '');

function campaign(k) {
  const v = String(env[`AISENSY_${k}_CAMPAIGN`] || '').trim();
  if (/^(off|none|false|0)$/i.test(v)) return '';
  return v || AISENSY_CAMPAIGNS[k];
}

const config = {
  root,
  port: Number(env.PORT || 3000),
  baseUrl: (env.BASE_URL || (vercelUrl ? `https://${vercelUrl}` : `http://localhost:${env.PORT || 3000}`)).replace(/\/$/, ''),
  // Previews share SESSION_SECRET with production but run a demo database with known logins, so their
  // cookies are signed with a derived key: a preview session can never be replayed on production.
  sessionSecret: env.SESSION_SECRET
    ? (isolatedPreview ? require('node:crypto').createHmac('sha256', env.SESSION_SECRET).update('preview-sessions').digest('base64url') : env.SESSION_SECRET)
    : 'dev-only-secret-change-me',
  // Postgres connection (Supabase: the pooled "Transaction" URL). The Supabase Vercel integration sets POSTGRES_URL.
  databaseUrl: sharedOk(env.DATABASE_URL || env.POSTGRES_URL || ''),
  // Without a URL, an in-process PGlite database: on disk locally, in memory on Vercel previews.
  databasePath: env.DATABASE_PATH || (onVercel ? ':memory:' : path.join(root, 'data', 'pglite')),
  uploadDir: path.resolve(root, env.UPLOAD_DIR || (onVercel ? '/tmp/uploads' : 'uploads')),
  // Supabase Storage for venue photos (falls back to UPLOAD_DIR on local disk when unset).
  supabase: {
    url: sharedOk(env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/$/, ''),
    serviceKey: sharedOk(env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SECRET_KEY || ''),
    bucket: env.SUPABASE_BUCKET || 'venue-photos',
  },
  // Demo mode seeds sample data into an empty database on start. On by default only for Vercel
  // deployments without a real database (previews).
  demoMode: isolatedPreview || env.DEMO_MODE === 'true' || (onVercel && !(env.DATABASE_URL || env.POSTGRES_URL) && env.DEMO_MODE !== 'false'),
  onVercel,
  // The simulated payment page confirms bookings without money changing hands: never in a real
  // production deployment, only locally, in tests and on demo previews.
  demoPayments: env.NODE_ENV !== 'production' || isolatedPreview || env.DEMO_MODE === 'true',
  currency: (env.CURRENCY || 'INR').toUpperCase(),
  platformFeePercent: Number(env.PLATFORM_FEE_PERCENT ?? 5),
  // One-time fee a new restaurant or café pays to be listed, in rupees (0 turns it off).
  onboardingFee: Math.max(0, Math.round(Number(env.ONBOARDING_FEE ?? 2000) * 100)),
  holdMinutes: Number(env.BOOKING_HOLD_MINUTES || 30),
  // The company that runs IftarParty, shown on About, the Privacy Policy, the Terms and in the footer.
  legal: {
    name: env.LEGAL_NAME || 'Trillion Ventures Private Limited',
    email: env.CONTACT_EMAIL || 'team@iftarparty.com',
    address: env.LEGAL_ADDRESS || 'EdVenture Park HQ, Masab Tank, Hyderabad 500028, Telangana, India',
    phone: env.CONTACT_PHONE || '+91 80191 36163',
    grievanceOfficer: env.GRIEVANCE_OFFICER || '',
    jurisdiction: env.LEGAL_JURISDICTION || 'Hyderabad, Telangana',
    effectiveDate: env.LEGAL_EFFECTIVE_DATE || '12 November 2026',
  },
  defaultCountryCode: String(env.DEFAULT_COUNTRY_CODE || '91'),
  cashfree: {
    appId: env.CASHFREE_APP_ID || '',
    secretKey: env.CASHFREE_SECRET_KEY || '',
    env: env.CASHFREE_ENV === 'production' ? 'production' : 'sandbox',
    apiVersion: env.CASHFREE_API_VERSION || '2023-08-01',
  },
  // Google sign-in (OAuth 2.0 / OpenID Connect). Register `${baseUrl}/auth/google/callback` as a redirect URI.
  google: {
    clientId: env.GOOGLE_CLIENT_ID || '',
    clientSecret: env.GOOGLE_CLIENT_SECRET || '',
  },
  smtp: {
    host: String(env.SMTP_HOST || '').trim(),
    port: Number(env.SMTP_PORT || 587),
    // Port 465 is TLS from the first byte ("SSL"); 587 and 25 upgrade with STARTTLS. Guessing wrong hangs
    // the connection, so 465 means secure unless SMTP_SECURE says otherwise.
    secure: env.SMTP_SECURE ? env.SMTP_SECURE === 'true' : Number(env.SMTP_PORT) === 465,
    user: String(env.SMTP_USER || '').trim(),
    pass: env.SMTP_PASS || '',
    from: env.MAIL_FROM || 'IftarParty <team@iftarparty.com>',
    // Replies to any email go to the team inbox (set MAIL_REPLY_TO to change).
    replyTo: env.MAIL_REPLY_TO || env.CONTACT_EMAIL || 'team@iftarparty.com',
  },
  // Official WhatsApp Cloud API (Meta). Messages use pre-approved templates; see README.
  whatsapp: {
    token: env.WHATSAPP_TOKEN || '',
    phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID || '',
    templateName: env.WHATSAPP_TEMPLATE_NAME || 'iftar_invite',
    cancelTemplateName: env.WHATSAPP_CANCEL_TEMPLATE_NAME || 'iftar_cancelled',
    // Optional templates, off until set (each needs an approved template / live AiSensy campaign):
    // booking confirmation to the host, new-booking alert to the restaurant, day-before reminder to guests.
    confirmTemplate: env.WHATSAPP_CONFIRM_TEMPLATE || '',
    restaurantTemplate: env.WHATSAPP_RESTAURANT_TEMPLATE || '',
    reminderTemplate: env.WHATSAPP_REMINDER_TEMPLATE || '',
    templateLang: env.WHATSAPP_TEMPLATE_LANG || 'en',
    apiVersion: env.WHATSAPP_API_VERSION || 'v23.0',
    // Delivery webhooks: app secret signs payloads; the verify token answers Meta's subscription check.
    appSecret: env.WHATSAPP_APP_SECRET || '',
    verifyToken: env.WHATSAPP_VERIFY_TOKEN || '',
    // AiSensy (Meta BSP) instead of calling Meta directly: set the API Campaign key. Each message type is
    // a "Live" API campaign in AiSensy tied to an approved template with the same variables, in order.
    aisensy: {
      apiKey: secret(env.AISENSY_API_KEY),
      inviteCampaign: env.AISENSY_INVITE_CAMPAIGN || 'iftar_invite',
      cancelCampaign: env.AISENSY_CANCEL_CAMPAIGN || 'iftar_cancelled',
      // The API campaigns made in IftarParty's AiSensy project are the defaults; set AISENSY_<NAME>_CAMPAIGN
      // to use another, or to "off" to stop that message.
      confirmCampaign: campaign('CONFIRM'),
      restaurantCampaign: campaign('RESTAURANT'),
      reminderCampaign: campaign('REMINDER'),
      endpoint: 'https://backend.aisensy.com/campaign/t1/api/v2',
    },
    // The other optional messages (see services/whatsapp-messages.js). With AiSensy each uses its default
    // campaign below; with Meta each is off until its template name is set, e.g. WHATSAPP_PAYOUT_TEMPLATE.
    more: Object.fromEntries(['HOST_REMINDER', 'RESTAURANT_REMINDER', 'BOOKING_CANCELLED', 'LISTING_STATUS', 'PAYOUT',
      'REQUEST_RECEIVED', 'REQUEST_UPDATE', 'TEAM_REQUEST', 'TEAM_ERROR', 'PARTNER_WELCOME', 'REVIEW_HOST', 'REVIEW_OWNER', 'WAITLIST_OPEN']
      .map((k) => [k, { template: env[`WHATSAPP_${k}_TEMPLATE`] || '', campaign: campaign(k) }])),
  },
  // Team WhatsApp numbers for host requests and error alerts (comma-separated, with or without +91).
  alertWhatsApp: String(env.ALERT_WHATSAPP || '').split(',').map((s) => s.trim()).filter(Boolean),
  // Where server error alerts and host requests go (falls back to ADMIN_EMAIL, then the contact email).
  alertEmail: env.ALERT_EMAIL || env.CONTACT_EMAIL || 'team@iftarparty.com',
  // Vercel Cron sends "Authorization: Bearer $CRON_SECRET" to /cron/daily.
  cronSecret: env.CRON_SECRET || '',
  // Hosts confirm their email before paying. On by default once email can actually be delivered (SMTP set).
  requireEmailVerification: env.REQUIRE_EMAIL_VERIFICATION ? env.REQUIRE_EMAIL_VERIFICATION === 'true' : Boolean(env.SMTP_HOST),
  isProduction: env.NODE_ENV === 'production',
  // The one admin who sees money: payouts, revenue, restaurants' bank details, refunds, exports and
  // backups. Other admins run operations only. Unset = every admin (local development and tests).
  superAdminEmail: String(env.SUPER_ADMIN_EMAIL || env.ADMIN_EMAIL || '').trim().toLowerCase(),
};

if (config.isProduction && config.sessionSecret === 'dev-only-secret-change-me') {
  throw new Error('SESSION_SECRET must be set in production');
}

module.exports = config;
