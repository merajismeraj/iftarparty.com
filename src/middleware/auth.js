'use strict';

/** Attach req.user (and req.restaurant for restaurant accounts) from the session. */
function loadUser(db) {
  return async (req, res, next) => {
    const id = req.session?.userId;
    if (id) {
      req.user = await db.prepare(`SELECT id, name, email, phone, role, email_verified_at FROM users WHERE id = ? AND status = 'active'`).get(id) || null;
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
      req.user.needsProfile = (req.user.role !== 'admin' && !req.user.phone) || (req.user.role === 'restaurant' && !req.restaurant);
    }
    res.locals.user = req.user || null;
    res.locals.restaurant = req.restaurant || null;
    res.locals.managing = req.managing ? req.restaurant : null;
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

module.exports = { loadUser, requireAuth, requireProfile };
