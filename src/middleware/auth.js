'use strict';
const config = require('../config');

/** Payouts, revenue, bank details, refunds, exports and backups: the super admin and finance admins. */
function canFinance(user) {
  if (!user || user.role !== 'admin') return false;
  return !config.superAdminEmail || String(user.email || '').toLowerCase() === config.superAdminEmail || user.admin_role === 'finance';
}

/** The super admin (or every admin when no super admin is configured): may change admin roles. */
function isSuperAdmin(user) {
  if (!user || user.role !== 'admin') return false;
  return !config.superAdminEmail || String(user.email || '').toLowerCase() === config.superAdminEmail;
}

/** Attach req.user (and req.restaurant for restaurant accounts) from the session. */
function loadUser(db) {
  return async (req, res, next) => {
    const id = req.session?.userId;
    if (id) {
      req.user = await db.prepare(`SELECT id, name, email, phone, role, admin_role, email_verified_at FROM users WHERE id = ? AND status = 'active'`).get(id) || null;
      if (!req.user) req.session.userId = null; // deleted or suspended: sign out everywhere
      else if (req.user.role === 'restaurant') {
        req.restaurant = await db.prepare('SELECT * FROM restaurants WHERE owner_id = ?').get(req.user.id) || null;
      } else if (req.user.role === 'admin' && req.session.manageRestaurantId) {
        // Admin "manage listing" mode: the restaurant dashboard works on this restaurant.
        req.restaurant = await db.prepare('SELECT * FROM restaurants WHERE id = ?').get(req.session.manageRestaurantId) || null;
        if (req.restaurant) req.managing = true;
        else req.session.manageRestaurantId = null;
      }
    }
    if (req.user) {
      // Google sign-ups arrive without a mobile number (and partners without a restaurant).
      req.user.needsProfile = (req.user.role !== 'admin' && (!req.user.phone || !req.user.name)) || (req.user.role === 'restaurant' && !req.restaurant);
    }
    res.locals.user = req.user || null;
    res.locals.restaurant = req.restaurant || null;
    res.locals.managing = req.managing ? req.restaurant : null;
    // Restaurant owners see their own money; admins only if they are the super admin.
    res.locals.canFinance = req.user?.role === 'restaurant' ? true : canFinance(req.user);
    next();
  };
}

/** Send signed-in users with an incomplete profile to /welcome before anything else. */
function requireProfile(req, res, next) {
  if (!req.user?.needsProfile || /^\/(welcome|logout)$/.test(req.path)) return next();
  if (req.method === 'GET' && !req.session.returnTo && !/^\/(login|signup|auth\/)/.test(req.path)) req.session.returnTo = req.originalUrl;
  res.redirect('/welcome');
}

/** For a form POST we can't replay, send the user back to the page the form was on. */
function refererPath(req) {
  try {
    const ref = new URL(req.get('referer') || '');
    return ref.host === req.get('host') ? `${ref.pathname}${ref.search}` : null;
  } catch {
    return null;
  }
}

function requireAuth(role) {
  return (req, res, next) => {
    if (!req.user) {
      req.session.returnTo = req.method === 'GET' ? req.originalUrl : refererPath(req);
      req.flash('info', 'Please sign in to continue.');
      return res.redirect('/login');
    }
    // An admin managing a listing may use the restaurant dashboard.
    if (role && req.user.role !== role && !(role === 'restaurant' && req.managing)) {
      const message = {
        host: 'This page is for party hosts. Restaurant and admin accounts can’t book venues – sign in with a host account.',
        restaurant: 'This page is for restaurant partners.',
        admin: 'This page is for IftarParty administrators.',
      }[role];
      return res.status(403).render('error', { title: 'Not allowed', message });
    }
    next();
  };
}

/** Gate a route on finance access (super admin). */
function requireFinance(req, res, next) {
  if (canFinance(req.user)) return next();
  return res.status(403).render('error', { title: 'Not allowed', message: 'Payouts and financial data are limited to the super admin and finance admins.' });
}

module.exports = { loadUser, requireAuth, requireProfile, canFinance, isSuperAdmin, requireFinance };
