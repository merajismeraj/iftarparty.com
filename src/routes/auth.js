'use strict';
const express = require('express');
const config = require('../config');
const bcrypt = require('bcryptjs');
const { transaction } = require('../db');
const { normalizeEmail, normalizePhone } = require('../services/guestlist');
const google = require('../services/google');
const { requireAuth } = require('../middleware/auth');

const ratelimit = require('../services/ratelimit');
const accounts = require('../services/accounts');
const signup = require('../services/signup');

// Shared across server instances (kept in the database). Per account guards one login against guessing;
// failed logins per IP slow down trying many accounts (successful ones don't count, so a busy office or
// mobile network sharing one IP isn't locked out); sign-ups per IP limit mass account creation.
const LOGIN_PER_ACCOUNT = { limit: 10, windowSeconds: 15 * 60 };
const LOGIN_FAILS_PER_IP = { limit: 30, windowSeconds: 15 * 60 };
const SIGNUP_PER_IP = { limit: 10, windowSeconds: 60 * 60 };
// Reset emails: a few per address per hour (so nobody can flood an inbox), and per IP.
const RESET_PER_EMAIL = { limit: 3, windowSeconds: 60 * 60 };
const RESET_PER_IP = { limit: 20, windowSeconds: 60 * 60 };
const VERIFY_RESEND = { limit: 3, windowSeconds: 60 * 60 };
const CODES_PER_EMAIL = { limit: 6, windowSeconds: 60 * 60 };

/** Restaurant kinds and cuisines offered during onboarding. */
const KINDS = [
  ['restaurant', 'Restaurant', 'A dining room with a private section, rooftop or party hall'],
  ['cafe', 'Café', 'A smaller space for 15 to 60 guests'],
];
const CUISINES = ['Hyderabadi', 'Mughlai', 'Awadhi', 'Arabic', 'Lebanese', 'Turkish', 'North Indian', 'South Indian', 'Kebabs & grills', 'Biryani', 'Chinese', 'Continental', 'Desserts'];
const STEP_ORDER = ['name', 'phone', 'rname', 'kind', 'place', 'cuisine'];

/** Only allow redirects back to our own paths. */
function safeReturn(url, fallback) {
  return typeof url === 'string' && url.startsWith('/') && !url.startsWith('//') ? url : fallback;
}

/** Back to the page the form was on (same host only). */
function refererOr(req, fallback) {
  try {
    const ref = new URL(req.get('referer') || '');
    return ref.host === req.get('host') ? safeReturn(`${ref.pathname}${ref.search}`, fallback) : fallback;
  } catch {
    return fallback;
  }
}

/** The newest sign-up code in the local outbox (only shown when email isn't configured, outside production). */
function lastCode(email) {
  const m = [...require('../services/notify').outbox].reverse().find((e) => e.to === email && / is your IftarParty code$/.test(e.subject));
  return m ? m.subject.slice(0, 6) : null;
}

function homeFor(user) {
  return { restaurant: '/restaurant', admin: '/admin' }[user.role] || '/my-parties';
}

module.exports = (db) => {
  const router = express.Router();

  /* ---------- Step-by-step sign-up: email → password → emailed code ---------- */

  const roleOf = (v) => (v === 'restaurant' ? 'restaurant' : 'host');
  const attemptOf = async (req) => (req.session.signup ? await signup.get(db, req.session.signup) : null);
  const devCode = () => !config.isProduction && !config.smtp.host;

  router.get('/signup', async (req, res) => {
    if (req.user) return res.redirect(homeFor(req.user));
    const role = roleOf(req.query.role);
    const email = normalizeEmail(req.query.email) || '';
    res.render('auth/signup', { title: role === 'restaurant' ? 'List your restaurant' : 'Create your account', role, form: { email }, errors: [] });
  });

  router.post('/signup/start', async (req, res) => {
    const role = roleOf(req.body.role);
    const email = normalizeEmail(req.body.email);
    const view = (errors, code) => res.status(code).render('auth/signup', { title: 'Sign up', role, form: { email: req.body.email || '' }, errors });
    if (!email) return view(['Please enter a valid email address.'], 422);
    if (await db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) {
      req.flash('info', 'You already have an account with this email. Sign in to continue.');
      return res.redirect(`/login?email=${encodeURIComponent(email)}`);
    }
    if (await ratelimit.hit(db, `signup|${req.ip}`, SIGNUP_PER_IP)) return view(['Too many sign-ups from your network. Please try again in an hour.'], 429);
    req.session.signup = await signup.start(db, email, role);
    res.redirect('/signup/password');
  });

  router.get('/signup/password', async (req, res) => {
    const attempt = await attemptOf(req);
    if (!attempt) return res.redirect('/signup');
    res.render('auth/signup-password', { title: 'Create your password', attempt, rules: signup.RULES, error: null });
  });

  router.post('/signup/password', async (req, res) => {
    const attempt = await attemptOf(req);
    if (!attempt) return res.redirect('/signup');
    const view = (error, code) => res.status(code).render('auth/signup-password', { title: 'Create your password', attempt, rules: signup.RULES, error });
    const password = String(req.body.password || '');
    const problems = signup.passwordProblems(password);
    if (problems.length) return view(`Your password needs: ${problems.join(', ').toLowerCase()}.`, 422);
    await signup.setPassword(db, attempt.id, await bcrypt.hash(password, 12));
    if (!attempt.code_sent_at || signup.resendWait(attempt) === 0) {
      if (await ratelimit.hit(db, `signup-code|${attempt.email}`, CODES_PER_EMAIL)) return view('We’ve sent several codes to this email. Please try again in an hour.', 429);
      await signup.sendCode(db, attempt);
    }
    res.redirect('/signup/code');
  });

  router.get('/signup/code', async (req, res) => {
    const attempt = await attemptOf(req);
    if (!attempt?.password_hash || !attempt.code_hash) return res.redirect(attempt ? '/signup/password' : '/signup');
    res.render('auth/signup-code', { title: 'Check your email', attempt, wait: signup.resendWait(attempt), error: null, devCode: devCode() ? lastCode(attempt.email) : null });
  });

  router.post('/signup/code', async (req, res) => {
    const attempt = await attemptOf(req);
    if (!attempt?.password_hash) return res.redirect('/signup');
    const result = await signup.checkCode(db, attempt, req.body.code);
    if (result !== 'ok') {
      const error = {
        wrong: 'That code isn’t right. Check the latest email from IftarParty and try again.',
        expired: 'That code has expired. Send a new one below.',
        locked: 'Too many wrong tries. Send a new code below.',
      }[result];
      return res.status(422).render('auth/signup-code', { title: 'Check your email', attempt, wait: signup.resendWait(attempt), error, devCode: devCode() ? lastCode(attempt.email) : null });
    }
    if (await db.prepare('SELECT 1 FROM users WHERE email = ?').get(attempt.email)) {
      await signup.finish(db, attempt.id);
      req.session.signup = null;
      req.flash('info', 'You already have an account with this email. Sign in to continue.');
      return res.redirect(`/login?email=${encodeURIComponent(attempt.email)}`);
    }
    // The account starts without a name or mobile; /welcome asks for them one at a time.
    const id = Number((await db.prepare(`INSERT INTO users (name, email, phone, password_hash, role, email_verified_at) VALUES ('', ?, NULL, ?, ?, ts_now())`)
      .run(attempt.email, attempt.password_hash, attempt.role)).lastInsertRowid);
    await signup.finish(db, attempt.id);
    req.session.signup = null;
    req.session.onb = null;
    req.session.userId = id;
    res.redirect('/welcome?start=1');
  });

  router.post('/signup/code/resend', async (req, res) => {
    const attempt = await attemptOf(req);
    if (!attempt?.password_hash) return res.redirect('/signup');
    if (signup.resendWait(attempt) > 0) {
      req.flash('error', 'Please wait a few seconds before asking for another code.');
    } else if (await ratelimit.hit(db, `signup-code|${attempt.email}`, CODES_PER_EMAIL)) {
      req.flash('error', 'We’ve sent several codes to this email. Please try again in an hour.');
    } else {
      await signup.sendCode(db, attempt);
      req.flash('success', `New code sent to ${attempt.email}.`);
    }
    res.redirect('/signup/code');
  });

  /** One-step sign-up form (kept for older links and scripts): everything in one POST. */
  router.post('/signup', async (req, res) => {
    const b = req.body;
    const role = b.role === 'restaurant' ? 'restaurant' : 'host';
    const form = { ...b, password: '' };
    if (await ratelimit.hit(db, `signup|${req.ip}`, SIGNUP_PER_IP)) {
      return res.status(429).render('auth/signup', { title: 'Sign up', role, form, errors: ['Too many sign-ups from your network. Please try again in an hour.'] });
    }
    const errors = [];
    const name = String(b.name || '').trim();
    const email = normalizeEmail(b.email);
    const phone = b.phone ? normalizePhone(b.phone) : null;
    if (name.length < 2) errors.push('Please enter your full name.');
    if (!email) errors.push('Please enter a valid email address.');
    if (!phone) errors.push('Please enter a valid mobile number – we use it for payment receipts and WhatsApp updates.');
    if (String(b.password || '').length < 8) errors.push('Password must be at least 8 characters.');
    if (role === 'restaurant') {
      if (!String(b.restaurant_name || '').trim()) errors.push('Please enter your restaurant name.');
      if (!String(b.city || '').trim()) errors.push('Please enter the city.');
    }
    if (email && await db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) {
      errors.push('An account with this email already exists – try signing in.');
    }
    if (errors.length) return res.status(422).render('auth/signup', { title: 'Sign up', role, form, errors });

    const hash = await bcrypt.hash(String(b.password), 12);
    const userId = await transaction(db, async () => {
      const id = Number((await db.prepare('INSERT INTO users (name, email, phone, password_hash, role) VALUES (?, ?, ?, ?, ?)')
        .run(name, email, phone, hash, role)).lastInsertRowid);
      if (role === 'restaurant') {
        await db.prepare(`INSERT INTO restaurants (owner_id, name, cuisine, address, area, city, phone, status, fee_due) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`)
          .run(id, b.restaurant_name.trim(), String(b.cuisine || '').trim(), String(b.address || '').trim(),
            String(b.area || '').trim(), b.city.trim(), phone || '', config.onboardingFee);
      }
      return id;
    });
    req.session.userId = userId;
    await accounts.sendVerification(db, await db.prepare('SELECT * FROM users WHERE id = ?').get(userId))
      .catch((err) => console.error('[signup] verification email failed:', err.message));
    req.flash('success', role === 'restaurant'
      ? 'Welcome aboard! Add your venues and menus now – your listing goes live once our team approves it (usually within 24 hours).'
      : `Welcome, ${name.split(' ')[0]}! Find the perfect venue for your Iftar. We’ve emailed you a link to confirm your address.`);
    res.redirect(role === 'restaurant' ? '/restaurant' : safeReturn(req.session.returnTo, '/search'));
  });

  router.get('/login', (req, res) => {
    if (req.user) return res.redirect(homeFor(req.user));
    res.render('auth/login', { title: 'Sign in', form: { email: normalizeEmail(req.query.email) || '' }, error: null });
  });

  router.post('/login', async (req, res) => {
    const email = normalizeEmail(req.body.email);
    const accountKey = `login|${req.ip}|${email}`;
    const ipKey = `login-fail|${req.ip}`;
    if (await ratelimit.over(db, ipKey, LOGIN_FAILS_PER_IP) || await ratelimit.hit(db, accountKey, LOGIN_PER_ACCOUNT)) {
      return res.status(429).render('auth/login', { title: 'Sign in', form: { email }, error: 'Too many attempts. Please wait 15 minutes and try again.' });
    }
    const user = email && await db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    const ok = user && (await bcrypt.compare(String(req.body.password || ''), user.password_hash));
    if (!ok) {
      await ratelimit.hit(db, ipKey, LOGIN_FAILS_PER_IP);
      const error = user && !user.password_hash
        ? 'This account has no password yet – use “Continue with Google”, or “Forgot your password?” to set one.'
        : 'Incorrect email or password.';
      return res.status(401).render('auth/login', { title: 'Sign in', form: { email }, error });
    }
    if (user.status !== 'active') {
      return res.status(403).render('auth/login', { title: 'Sign in', form: { email }, error: `This account has been suspended. Please contact ${config.legal.email}.` });
    }
    await ratelimit.clear(db, accountKey);
    const returnTo = req.session.returnTo;
    req.session.returnTo = null;
    req.session.userId = user.id;
    res.redirect(safeReturn(returnTo, homeFor(user)));
  });

  /* ---------- Password reset, email verification, set-password links ---------- */

  router.get('/forgot', (req, res) => res.render('auth/forgot', { title: 'Reset your password', email: normalizeEmail(req.query.email) || '', sent: false, error: null }));

  router.post('/forgot', async (req, res) => {
    const email = normalizeEmail(req.body.email);
    if (!email) return res.status(422).render('auth/forgot', { title: 'Reset your password', email: '', sent: false, error: 'Please enter a valid email address.' });
    if (await ratelimit.hit(db, `reset-ip|${req.ip}`, RESET_PER_IP)) {
      return res.status(429).render('auth/forgot', { title: 'Reset your password', email, sent: false, error: 'Too many requests. Please try again in an hour.' });
    }
    // The same answer whether or not the account exists, so this can't be used to find out who has one.
    if (!await ratelimit.hit(db, `reset|${email}`, RESET_PER_EMAIL)) {
      const user = await db.prepare('SELECT * FROM users WHERE lower(email) = ?').get(email);
      if (user) await accounts.sendReset(db, user).catch((err) => console.error('[reset] email failed:', err.message));
    }
    res.render('auth/forgot', { title: 'Reset your password', email, sent: true, error: null });
  });

  router.get('/reset/:token', async (req, res) => {
    const account = await accounts.lookup(db, req.params.token, ['reset', 'invite']);
    res.set('Referrer-Policy', 'no-referrer');
    res.status(account ? 200 : 410).render('auth/reset', { title: 'Choose a password', account, token: req.params.token, error: null });
  });

  router.post('/reset/:token', async (req, res) => {
    const account = await accounts.lookup(db, req.params.token, ['reset', 'invite']);
    const view = (error, code) => res.status(code).render('auth/reset', { title: 'Choose a password', account, token: req.params.token, error });
    if (!account) return view(null, 410);
    const password = String(req.body.password || '');
    if (password.length < 8) return view('Password must be at least 8 characters.', 422);
    if (password !== String(req.body.confirm || '')) return view('The two passwords don’t match.', 422);
    if (account.status !== 'active') return view(`This account has been suspended. Please contact ${config.legal.email}.`, 403);
    if (!await accounts.consume(db, account.token_id)) return view(null, 410);
    // Following an emailed link proves the inbox, so the address counts as verified.
    await db.prepare('UPDATE users SET password_hash = ?, email_verified_at = COALESCE(email_verified_at, ts_now()) WHERE id = ?')
      .run(await bcrypt.hash(password, 12), account.id);
    await db.prepare(`UPDATE auth_tokens SET used_at = ts_now() WHERE user_id = ? AND purpose IN ('reset', 'invite') AND used_at IS NULL`).run(account.id);
    await ratelimit.clear(db, `login|${req.ip}|${normalizeEmail(account.email)}`);
    req.session.returnTo = null;
    req.session.userId = account.id;
    req.flash('success', account.purpose === 'invite' ? 'Password set – welcome to your dashboard.' : 'Password changed. You’re signed in.');
    res.redirect(homeFor(account));
  });

  router.get('/verify/:token', async (req, res) => {
    const account = await accounts.lookup(db, req.params.token, ['verify']);
    if (!account || !await accounts.consume(db, account.token_id)) {
      req.flash('error', 'That confirmation link has expired or was already used.' + (req.user ? ' Use “Resend” to get a new one.' : ' Sign in to get a new one.'));
      return res.redirect(req.user ? homeFor(req.user) : '/login');
    }
    await db.prepare('UPDATE users SET email_verified_at = COALESCE(email_verified_at, ts_now()) WHERE id = ?').run(account.id);
    req.flash('success', `Thanks – ${account.email} is confirmed.`);
    res.redirect(req.user ? safeReturn(req.session.returnTo, homeFor(req.user)) : '/login');
  });

  router.post('/verify/resend', requireAuth(), async (req, res) => {
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (user.email_verified_at) {
      req.flash('info', 'Your email is already confirmed.');
    } else if (await ratelimit.hit(db, `verify|${user.id}`, VERIFY_RESEND)) {
      req.flash('error', 'We’ve sent a few links already – please check your inbox and spam folder, or try again in an hour.');
    } else {
      await accounts.sendVerification(db, user);
      req.flash('success', `We’ve sent a new confirmation link to ${user.email}.`);
    }
    res.redirect(refererOr(req, homeFor(user)));
  });

  /* ---------- Change password (any signed-in account) ---------- */

  const PASSWORD_CHANGE = { limit: 10, windowSeconds: 15 * 60 };
  const passwordView = async (req, res, error = null, code = 200) => {
    const { password_hash: hash } = await db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
    res.status(code).render('auth/password', { title: 'Change password', error, hasPassword: Boolean(hash), minLength: req.user.role === 'admin' ? 12 : 8 });
  };

  router.get('/account/password', requireAuth(), (req, res) => passwordView(req, res));

  router.post('/account/password', requireAuth(), async (req, res) => {
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    const min = user.role === 'admin' ? 12 : 8;
    const next = String(req.body.password || '');
    if (await ratelimit.hit(db, `password|${user.id}`, PASSWORD_CHANGE)) return passwordView(req, res, 'Too many attempts. Please wait 15 minutes and try again.', 429);
    // Google-only accounts have no password yet and can set one; everyone else proves the current one.
    if (user.password_hash && !await bcrypt.compare(String(req.body.current || ''), user.password_hash)) {
      return passwordView(req, res, 'Your current password is incorrect.', 422);
    }
    if (next.length < min) return passwordView(req, res, `Your new password must be at least ${min} characters.`, 422);
    if (next !== String(req.body.confirm || '')) return passwordView(req, res, 'The two new passwords don’t match.', 422);
    await db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await bcrypt.hash(next, 12), user.id);
    // Any password-reset links still out there stop working.
    await db.prepare(`UPDATE auth_tokens SET used_at = ts_now() WHERE user_id = ? AND purpose IN ('reset', 'invite') AND used_at IS NULL`).run(user.id);
    if (user.role === 'admin') await require('../services/audit').log(db, user.id, 'account.password_changed', 'user', user.id, user.email);
    req.flash('success', 'Password changed.');
    res.redirect(homeFor(user));
  });

  /* ---------- Google sign-in ---------- */

  router.get('/auth/google', (req, res) => {
    if (!google.enabled()) return res.status(404).render('error', { title: 'Not available', message: 'Google sign-in is not set up yet.' });
    const { url, pending } = google.begin();
    req.session.google = { ...pending, role: req.query.role === 'restaurant' ? 'restaurant' : 'host' };
    res.redirect(url);
  });

  router.get('/auth/google/callback', async (req, res) => {
    const pending = req.session.google;
    req.session.google = null;
    const fail = (message) => { req.flash('error', message); res.redirect('/login'); };
    if (req.query.error) return fail('Google sign-in was cancelled.');
    let profile;
    try {
      profile = await google.finish(req.query, pending);
    } catch (err) {
      console.warn(`[google] sign-in failed: ${err.message}`);
      return fail('Google sign-in failed. Please try again.');
    }
    const email = normalizeEmail(profile.email);
    if (!email) return fail('Your Google account has no usable email address.');

    let user = await db.prepare('SELECT * FROM users WHERE google_sub = ?').get(profile.sub);
    if (!user) {
      user = await db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      if (user?.google_sub) return fail('This email is linked to a different Google account.');
      // Google has verified the address, so it is safe to link it to the existing account.
      if (user) await db.prepare('UPDATE users SET google_sub = ?, email_verified_at = COALESCE(email_verified_at, ts_now()) WHERE id = ?').run(profile.sub, user.id);
    }
    if (user && user.status !== 'active') return fail(`This account has been suspended. Please contact ${config.legal.email}.`);
    let created = false;
    if (!user) {
      const name = profile.name.length >= 2 ? profile.name : email.split('@')[0];
      const id = Number((await db.prepare(`INSERT INTO users (name, email, phone, password_hash, role, google_sub, email_verified_at) VALUES (?, ?, NULL, '', ?, ?, ts_now())`)
        .run(name, email, pending.role, profile.sub)).lastInsertRowid);
      user = await db.prepare('SELECT * FROM users WHERE id = ?').get(id);
      created = true;
    }
    if (await require('../services/bootstrap').claimFirstAdmin(db, user)) {
      user = await db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
      created = false;
      req.flash('success', 'You are the IftarParty administrator.');
    }
    req.session.userId = user.id;
    if (created) req.flash('success', `Welcome, ${user.name.split(' ')[0]}!`);
    // Missing details (mobile, restaurant) are collected by requireProfile on the next request.
    const returnTo = req.session.returnTo;
    req.session.returnTo = null;
    res.redirect(safeReturn(returnTo, created && user.role === 'host' ? '/search' : homeFor(user)));
  });

  /* ---------- Onboarding: one question per screen ---------- */

  const kindKeys = KINDS.map(([k]) => k);
  const done = (step, user, draft) => ({
    name: Boolean(user.name), phone: Boolean(user.phone), rname: Boolean(draft.restaurant_name),
    kind: Boolean(draft.kind), place: Boolean(draft.city), cuisine: draft.cuisine !== undefined,
  })[step];
  const plan = (req) => {
    const needsRestaurant = req.user.role === 'restaurant' && !req.restaurant;
    if (!req.session.onb || !Array.isArray(req.session.onb.steps)) {
      const steps = STEP_ORDER.filter((s) => (s === 'name' ? !req.user.name : s === 'phone' ? !req.user.phone : needsRestaurant));
      req.session.onb = { steps, draft: {} };
    }
    const { steps, draft } = req.session.onb;
    return { steps, draft, next: steps.find((s) => !done(s, req.user, draft)) || null };
  };
  const cities = async () => (await db.prepare(`SELECT DISTINCT city FROM restaurants WHERE city <> '' AND status = 'approved' ORDER BY city LIMIT 30`).all()).map((r) => r.city);
  const onboardView = async (req, res, step, errors = [], code = 200) => {
    const { steps, draft } = plan(req);
    res.status(code).render('auth/onboard', {
      title: 'Set up your account', bare: true, step, steps, index: steps.indexOf(step), draft, errors,
      kinds: KINDS, cuisines: CUISINES, cities: step === 'place' ? await cities() : [],
    });
  };
  const finishOnboarding = async (req, res) => {
    const draft = req.session.onb?.draft || {};
    req.session.onb = null;
    if (req.user.role === 'restaurant' && !req.restaurant && draft.restaurant_name) {
      await db.prepare(`INSERT INTO restaurants (owner_id, name, kind, cuisine, address, area, city, phone, status, fee_due) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`)
        .run(req.user.id, draft.restaurant_name, draft.kind || '', draft.cuisine || '', draft.address || '', draft.area || '', draft.city, req.user.phone || '', config.onboardingFee);
      return res.redirect(config.onboardingFee ? '/restaurant/fee' : '/welcome/ready');
    }
    const returnTo = req.session.returnTo;
    req.session.returnTo = null;
    req.flash('success', `You’re all set, ${req.user.name.split(' ')[0]}.`);
    res.redirect(safeReturn(returnTo, homeFor(req.user)));
  };

  router.get('/welcome', requireAuth(), async (req, res) => {
    if (!req.user.needsProfile) return res.redirect(homeFor(req.user));
    const { steps, next } = plan(req);
    if (req.query.start) return res.render('auth/journey', { title: 'Welcome', bare: true, role: req.user.role });
    const step = steps.includes(req.query.step) ? req.query.step : next;
    if (!step) return finishOnboarding(req, res);
    await onboardView(req, res, step);
  });

  router.post('/welcome', requireAuth(), async (req, res) => {
    if (!req.user.needsProfile) return res.redirect(homeFor(req.user));
    const b = req.body;
    if (b.step) {
      const { steps, draft } = plan(req);
      const step = steps.includes(b.step) ? b.step : null;
      if (!step) return res.redirect('/welcome');
      const errors = [];
      if (step === 'name') {
        const name = String(b.name || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        if (name.length < 2) errors.push('Please enter your name.');
        else { await db.prepare('UPDATE users SET name = ? WHERE id = ?').run(name, req.user.id); req.user.name = name; }
      } else if (step === 'phone') {
        const phone = normalizePhone(b.phone);
        if (!phone) errors.push('Please enter a valid mobile number, e.g. 98765 43210.');
        else { await db.prepare('UPDATE users SET phone = ? WHERE id = ?').run(phone, req.user.id); req.user.phone = phone; }
      } else if (step === 'rname') {
        const n = String(b.restaurant_name || '').replace(/\s+/g, ' ').trim().slice(0, 120);
        if (n.length < 2) errors.push('Please enter your restaurant’s name.'); else draft.restaurant_name = n;
      } else if (step === 'kind') {
        if (!kindKeys.includes(b.kind)) errors.push('Choose the option closest to your place.'); else draft.kind = b.kind;
      } else if (step === 'place') {
        const city = String(b.city || '').replace(/\s+/g, ' ').trim().slice(0, 60);
        if (!city) errors.push('Please enter the city.');
        else Object.assign(draft, { city, area: String(b.area || '').trim().slice(0, 80), address: String(b.address || '').trim().slice(0, 200) });
      } else if (step === 'cuisine') {
        const picked = [].concat(b.cuisine || []).filter((c) => CUISINES.includes(c));
        const other = String(b.cuisine_other || '').split(',').map((c) => c.trim()).filter(Boolean).slice(0, 3);
        draft.cuisine = [...picked, ...other].join(', ').slice(0, 200);
      }
      if (errors.length) return onboardView(req, res, step, errors, 422);
      req.session.onb = { ...req.session.onb, draft };
      const after = plan(req);
      return after.next ? res.redirect(`/welcome?step=${after.next}`) : finishOnboarding(req, res);
    }

    // All details in one POST (older form and scripts).
    const errors = [];
    const phone = req.user.phone || normalizePhone(b.phone);
    const needsRestaurant = req.user.role === 'restaurant' && !req.restaurant;
    const name = req.user.name || String(b.name || '').trim();
    if (name.length < 2) errors.push('Please enter your name.');
    if (!phone) errors.push('Please enter a valid mobile number – we use it for payment receipts and WhatsApp updates.');
    if (needsRestaurant) {
      if (!String(b.restaurant_name || '').trim()) errors.push('Please enter your restaurant name.');
      if (!String(b.city || '').trim()) errors.push('Please enter the city.');
    }
    if (errors.length) return onboardView(req, res, plan(req).next || 'phone', errors, 422);
    await transaction(db, async () => {
      await db.prepare('UPDATE users SET phone = ?, name = ? WHERE id = ?').run(phone, name, req.user.id);
      if (needsRestaurant) {
        await db.prepare(`INSERT INTO restaurants (owner_id, name, cuisine, area, city, phone, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')`)
          .run(req.user.id, b.restaurant_name.trim(), String(b.cuisine || '').trim(), String(b.area || '').trim(), b.city.trim(), phone);
      }
    });
    req.session.onb = null;
    if (needsRestaurant) req.flash('success', 'Welcome aboard! Add your venues and menus now – your listing goes live once our team approves it.');
    const returnTo = req.session.returnTo;
    req.session.returnTo = null;
    res.redirect(safeReturn(returnTo, homeFor(req.user)));
  });

  /** After a restaurant's onboarding: what happens next. */
  router.get('/welcome/ready', requireAuth('restaurant'), (req, res) => {
    if (!req.restaurant) return res.redirect('/welcome');
    res.render('auth/ready', { title: 'You’re in', bare: true });
  });

  router.post('/logout', (req, res) => {
    req.session = null;
    res.redirect('/');
  });

  return router;
};
