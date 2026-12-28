'use strict';
const path = require('node:path');
const express = require('express');
const helmet = require('helmet');
const cookieSession = require('cookie-session');
const config = require('./config');
const money = require('./services/money');
const fmt = require('./services/format');
const payments = require('./services/payments');
const settings = require('./services/settings');
const packages = require('./services/packages');
const google = require('./services/google');
const storage = require('./services/storage');
const { loadUser, requireProfile } = require('./middleware/auth');
const { flash, csrf } = require('./middleware/session-helpers');

// Account, dashboard and one-time-link pages: kept out of search engines.
const PRIVATE_PATH = /^\/(admin|restaurant|bookings|my-parties|rsvp|welcome|reset|verify|forgot|login|signup|auth|cron|api|webhooks)(\/|$)/;

function createApp(db) {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(config.root, 'views'));
  if (config.isProduction) app.set('trust proxy', 1);

  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        'default-src': ["'self'"],
        'script-src': ["'self'", 'https://sdk.cashfree.com'],
        'connect-src': ["'self'", 'https://sdk.cashfree.com', 'https://*.cashfree.com'],
        'frame-src': ["'self'", 'https://*.cashfree.com'],
        'img-src': ["'self'", 'data:', ...(config.supabase.url ? [config.supabase.url] : [])],
        'style-src': ["'self'", 'https://fonts.googleapis.com'],
        'font-src': ["'self'", 'https://fonts.gstatic.com'],
        // The Cashfree SDK hands off to its hosted checkout via a form post.
        'form-action': ["'self'", 'https://*.cashfree.com'],
        'upgrade-insecure-requests': config.isProduction ? [] : null,
      },
    },
  }));

  // Payment webhooks need the raw body to verify signatures, so mount before body parsers.
  app.use('/webhooks', require('./routes/webhooks')(db));
  app.use('/cron', require('./routes/cron')(db));

  // Liveness for the platform's health check: the process is up and the database answers.
  app.get('/healthz', async (req, res) => {
    const t = process.hrtime.bigint();
    try {
      await db.prepare('SELECT 1').get();
      if (req.query.whatsapp !== undefined) {
        const k = await require('./services/notify').checkAiSensyKey();
        return res.type('text').send(`whatsapp key: ${k.state}`);
      }
      // Database round trip in ms: ~1–3 when functions and database share a region.
      res.set('X-DB-Time', (Number(process.hrtime.bigint() - t) / 1e6).toFixed(1)).type('text').send('ok');
    } catch {
      res.status(503).type('text').send('db unavailable');
    }
  });
  // Versioned asset URLs (?v=<content hash>) are cached for a year; a deploy that changes CSS/JS changes the URL.
  const assetVersion = require('node:crypto').createHash('sha1')
    .update(['css/style.css', 'js/app.js'].map((f) => require('node:fs').readFileSync(path.join(config.root, 'public', f))).join('\0'))
    .digest('hex').slice(0, 10);
  app.use('/static', express.static(path.join(config.root, 'public'), {
    setHeaders: (res) => {
      if (!config.isProduction) return res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Cache-Control', res.req.query.v ? 'public, max-age=31536000, immutable' : 'public, max-age=300');
    },
  }));
  app.use('/uploads', express.static(config.uploadDir, { maxAge: '30d', fallthrough: false }));
  app.use(express.urlencoded({ extended: false, limit: '1mb' }));
  app.use(cookieSession({
    name: 'ip_sess',
    keys: [config.sessionSecret],
    maxAge: 14 * 24 * 60 * 60 * 1000,
    sameSite: 'lax',
    httpOnly: true,
    secure: config.isProduction,
  }));
  app.use(flash);
  app.use(async (req, res, next) => {
    Object.assign(res.locals, {
      legalName: config.legal.name,
      money, fmt, packages, path: req.path, query: req.query,
      currency: config.currency, feePercent: await settings.feePercent(db), includedMinutes: await settings.includedMinutes(db), holdMinutes: config.holdMinutes, defaultCountryCode: config.defaultCountryCode,
      baseUrl: config.baseUrl, legal: config.legal, description: null, ogImage: null, jsonLd: null, noindex: PRIVATE_PATH.test(req.path),
      paymentsLive: payments.isLive(), requireEmailVerification: config.requireEmailVerification, googleEnabled: google.enabled(), photoUrl: storage.photoUrl, assetVersion, ambience: require('./services/ambience'), sessions: require('./services/sessions'), seating: require('./services/seating'), title: null, user: null, restaurant: null, csrfToken: '',
    });
    next();
  });

  app.use((req, res, next) => {
    if (res.locals.noindex) res.set('X-Robots-Tag', 'noindex, nofollow');
    next();
  });

  // Homepage words and the announcement bar (edited in Admin → Homepage).
  const content = require('./services/content');
  app.use(async (req, res, next) => {
    if (req.method === 'GET' && !/^\/(admin|cron|api|webhooks|static)(\/|$)/.test(req.path)) {
      res.locals.site = await content.get(db).catch(() => content.DEFAULTS);
    } else {
      res.locals.site = content.DEFAULTS;
    }
    next();
  });

  // Post/Redirect/Get: after a form post, always redirect with 303 so the browser follows with a GET.
  // (A plain 302 is delivered as 307 on Vercel, which makes browsers re-POST to the new URL.)
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const redirect = res.redirect.bind(res);
      res.redirect = (status, url) => (typeof status === 'number' ? redirect(status, url) : redirect(303, status));
    }
    next();
  });
  app.use(csrf);
  app.use(loadUser(db));
  app.use(requireProfile);
  app.use(require('./routes/public')(db));
  app.use(require('./routes/auth')(db));
  app.use('/restaurant', require('./routes/restaurant')(db));
  app.use('/admin', require('./routes/admin')(db));
  app.use(require('./routes/bookings')(db));
  app.use(require('./routes/rsvp')(db));

  app.use((req, res) => res.status(404).render('error', { title: 'Page not found', message: 'We couldn’t find that page.' }));
  app.use(async (err, req, res, next) => {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).render('error', { title: 'File too large', message: 'Images must be under 5 MB and guest lists under 1 MB.' });
    }
    if (err.status === 404 || err.statusCode === 404) return res.status(404).end();
    // Bad requests (malformed bodies, oversized forms) are the client's problem: no alert.
    const status = err.status || err.statusCode;
    if (status >= 400 && status < 500) return res.status(status).render('error', { title: 'Bad request', message: 'That request couldn’t be read. Please go back and try again.' });
    console.error(err.sql ? `${err.message}\n  in SQL: ${err.sql.replace(/\s+/g, " ").slice(0, 600)}` : err);
    // Awaited: on serverless the function may be frozen as soon as the response is sent.
    await require('./services/alerts').report(db, err, req);
    if (res.headersSent) return next(err);
    res.status(500).render('error', { title: 'Something went wrong', message: 'Please try again in a moment.' });
  });

  return app;
}

module.exports = { createApp };
