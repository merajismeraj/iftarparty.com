'use strict';
const express = require('express');
const config = require('../config');
const { requireAuth } = require('../middleware/auth');
const { guestList: guestListUpload } = require('../middleware/uploads');
const svc = require('../services/bookings');
const payments = require('../services/payments');
const checkout = require('../services/checkout');
const { normalizePhone } = require('../services/guestlist');
const invites = require('../services/invites');
const { parseGuestList } = require('../services/guestlist');
const { transaction } = require('../db');
const reviews = require('../services/reviews');
const packages = require('../services/packages');
const settings = require('../services/settings');
const notifications = require('../services/notifications');
const coupons = require('../services/coupons');


function csvCell(v) {
  const s = String(v ?? '');
  // Neutralise spreadsheet formula injection and quote every cell.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

module.exports = (db) => {
  const router = express.Router();
  const host = requireAuth('host');

  /** Load a booking owned by the signed-in host, or render 404. */
  async function ownBooking(req, res) {
    const b = await svc.getDetailed(db, req.params.id);
    if (!b || b.host_id !== req.user.id) {
      res.status(404).render('error', { title: 'Booking not found', message: 'We couldn’t find that booking on your account.' });
      return null;
    }
    return b;
  }

  // Step 1: hold the venue for the chosen night.
  router.post('/venues/:id/reserve', host, async (req, res) => {
    try {
      const id = await svc.createHold(db, {
        venueId: Number(req.params.id), menuId: Number(req.body.menu_id), hostId: req.user.id,
        eventDate: req.body.date, guestCount: req.body.guests, session: req.body.session, unitId: req.body.unit_id,
        extraMinutes: req.body.extra_minutes, durationMinutes: req.body.duration_minutes,
        addonIds: req.body.addon_ids, dishIds: req.body.dish_ids,
      });
      res.redirect(`/bookings/${id}/checkout`);
    } catch (err) {
      if (!(err instanceof svc.BookingError)) throw err;
      req.flash('error', err.message);
      const keep = { date: req.body.date, guests: req.body.guests, menu: req.body.menu_id, session: req.body.session, extra: req.body.extra_minutes, unit: req.body.unit_id };
      const qs = new URLSearchParams(Object.entries(keep).filter(([, v]) => typeof v === 'string' && v !== ''));
      [].concat(req.body.addon_ids || []).forEach((id) => qs.append('addon', id));
      [].concat(req.body.dish_ids || []).forEach((id) => qs.append('dish', id));
      res.redirect(`/venues/${req.params.id}?${qs}#reserve`);
    }
  });

  // Step 2: review the price and pay.
  router.get('/bookings/:id/checkout', host, async (req, res) => {
    const b = await ownBooking(req, res);
    if (!b) return;
    if (b.status === 'confirmed') return res.redirect(`/bookings/${b.id}`);
    const expired = b.status !== 'pending_payment' || b.hold_expires_at <= new Date().toISOString();
    res.render('host/checkout', { title: 'Review & pay', b, expired, addons: await svc.bookingAddons(db, b.id), dishes: await packages.bookingSelection(db, b.id) });
  });

  // Add or remove a coupon on the checkout page, before payment starts.
  router.post('/bookings/:id/coupon', host, async (req, res) => {
    const b = await ownBooking(req, res);
    if (!b) return;
    try {
      if (req.body.remove) {
        if (await coupons.remove(db, b.id)) req.flash('info', 'Coupon removed.');
      } else {
        const { coupon, discount } = await coupons.apply(db, b.id, req.body.code, svc.todayISO());
        req.flash('success', `${coupon.code} applied – you save ${require('../services/money').format(discount, b.currency)}.`);
      }
    } catch (err) {
      if (!(err instanceof coupons.CouponError)) throw err;
      req.flash('error', err.message);
    }
    res.redirect(`/bookings/${b.id}/checkout`);
  });

  router.post('/bookings/:id/pay', host, async (req, res) => {
    const b = await ownBooking(req, res);
    if (!b) return;
    if (b.status === 'confirmed') return res.redirect(`/bookings/${b.id}`);
    if (b.status !== 'pending_payment' || b.hold_expires_at <= new Date().toISOString()) {
      req.flash('error', 'Your hold on this venue expired. Please reserve again.');
      return res.redirect(`/venues/${b.venue_id}?date=${b.event_date}&guests=${b.guest_count}&menu=${b.menu_id}`);
    }
    if (config.requireEmailVerification && !req.user.email_verified_at) {
      req.flash('error', `Please confirm your email address first – we sent a link to ${req.user.email}. Your venue stays held meanwhile.`);
      return res.redirect(`/bookings/${b.id}/checkout`);
    }
    // The gateway needs a mobile number; collect it once for accounts created without one.
    if (!req.user.phone) {
      const phone = normalizePhone(req.body.phone);
      if (!phone) {
        req.flash('error', 'Please enter a valid mobile number to continue to payment.');
        return res.redirect(`/bookings/${b.id}/checkout`);
      }
      await db.prepare('UPDATE users SET phone = ? WHERE id = ?').run(phone, req.user.id);
      req.user.phone = phone;
    }
    if (!payments.isLive() && !config.demoPayments) {
      console.error(`[payment] booking ${b.id}: Cashfree keys are not configured; payment refused`);
      req.flash('error', 'Online payment isn’t available yet. Your venue is held – please try again shortly or contact support.');
      return res.redirect(`/bookings/${b.id}/checkout`);
    }
    let start;
    try {
      start = await checkout.startPayment(db, b, req.user);
    } catch (err) {
      if (!(err instanceof payments.PaymentError)) throw err;
      console.error(`[payment] create order for booking ${b.id} failed:`, err.message);
      req.flash('error', 'We couldn’t reach the payment gateway. Please try again in a moment.');
      return res.redirect(`/bookings/${b.id}/checkout`);
    }
    if (start.demo) return res.redirect(303, `/bookings/${b.id}/demo-pay?order=${encodeURIComponent(start.orderId)}`);
    res.render('host/cashfree', { title: 'Redirecting to payment', b, sessionId: start.sessionId, mode: payments.sdkMode() });
  });

  // Cashfree sends the host back here; the order is re-fetched server-side, never trusted from the URL.
  router.get('/bookings/:id/payment-return', host, async (req, res) => {
    const b = await ownBooking(req, res);
    if (!b) return;
    const orderId = String(req.query.order_id || '');
    if (payments.bookingIdFromOrder(orderId) !== b.id) return res.redirect(`/bookings/${b.id}/checkout`);
    let result;
    try {
      result = await checkout.settleOrder(db, orderId);
    } catch (err) {
      if (!(err instanceof payments.PaymentError)) throw err;
      req.flash('info', 'We’re confirming your payment with the bank. This page will update shortly – please don’t pay again.');
      return res.redirect(`/bookings/${b.id}/checkout`);
    }
    return afterSettle(req, res, b, result);
  });

  // Built-in payment simulator, available only when Cashfree is not configured.
  router.get('/bookings/:id/demo-pay', host, async (req, res) => {
    if (payments.isLive() || !config.demoPayments) return res.redirect(`/bookings/${req.params.id}/checkout`);
    const b = await ownBooking(req, res);
    if (!b) return;
    if (b.status === 'confirmed') return res.redirect(`/bookings/${b.id}`);
    res.render('host/demo-pay', { title: 'Payment', b, orderId: String(req.query.order || '') });
  });

  router.post('/bookings/:id/demo-pay', host, async (req, res) => {
    if (payments.isLive() || !config.demoPayments) return res.status(404).end();
    const b = await ownBooking(req, res);
    if (!b) return;
    const p = await db.prepare(`SELECT * FROM payments WHERE order_id = ? AND booking_id = ? AND provider = 'demo'`).get(String(req.body.order_id || ''), b.id);
    if (!p) {
      req.flash('error', 'Payment session not found. Please start payment again.');
      return res.redirect(`/bookings/${b.id}/checkout`);
    }
    return afterSettle(req, res, b, await checkout.settleOrder(db, p.order_id));
  });

  function afterSettle(req, res, b, result) {
    switch (result.state) {
      case 'confirmed':
        req.flash('success', `Reserved! ${b.venue_name} now shows “${b.title}” on ${b.event_date}. Next: add your guest list.`);
        return res.redirect(`/bookings/${b.id}?welcome=1#guests`);
      case 'unpaid':
        req.flash('error', 'Payment was not completed. You can try again while your hold lasts.');
        return res.redirect(`/bookings/${b.id}/checkout`);
      case 'duplicate_refunded':
        req.flash('info', 'This booking was already paid, so your second payment is being refunded in full.');
        return res.redirect(`/bookings/${b.id}`);
      case 'conflict_refunded':
        req.flash('error', 'Payment received, but the venue was taken after your hold expired. A full refund has been initiated.');
        return res.redirect('/my-parties');
      case 'cancelled_refunded':
        req.flash('error', 'This reservation was cancelled before payment completed. A full refund has been initiated.');
        return res.redirect('/my-parties');
      default:
        req.flash('error', 'We couldn’t verify this payment. Our team has been alerted – please contact support before paying again.');
        return res.redirect(`/bookings/${b.id}/checkout`);
    }
  }

  // Printable payment receipt (not a tax invoice), for the host and for admins.
  router.get('/bookings/:id/receipt', requireAuth(), async (req, res) => {
    const b = await svc.getDetailed(db, req.params.id);
    const allowed = b && (b.host_id === req.user.id || req.user.role === 'admin') && b.paid_at;
    if (!allowed) return res.status(404).render('error', { title: 'Receipt not found', message: 'We couldn’t find a paid booking with that number on your account.' });
    res.render('host/receipt', {
      title: `Receipt #IP-${String(b.id).padStart(5, '0')}`, b, legal: config.legal,
      rows: notifications.priceRows(b, await svc.bookingAddons(db, b.id)),
      payment: await checkout.bookingPayment(db, b),
      back: req.user.role === 'admin' ? `/admin/bookings/${b.id}` : b.status === 'confirmed' ? `/bookings/${b.id}` : '/my-parties',
    });
  });

  // Hosts don't cancel or change paid bookings themselves: they ask, and the team decides (and refunds).
  router.post('/bookings/:id/request', host, async (req, res) => {
    const b = await ownBooking(req, res);
    if (!b) return;
    const kind = req.body.kind === 'cancel' ? 'cancel' : 'change';
    const message = String(req.body.message || '').trim().slice(0, 1000);
    if (b.status !== 'confirmed' || b.event_date < svc.todayISO()) {
      req.flash('error', 'This booking can no longer be changed online. Please contact support.');
      return res.redirect(`/bookings/${b.id}`);
    }
    if (message.length < 5) {
      req.flash('error', kind === 'cancel' ? 'Please tell us why you need to cancel.' : 'Please describe the change you need (date, guests, menu…).');
      return res.redirect(`/bookings/${b.id}#request`);
    }
    if (await db.prepare(`SELECT 1 FROM booking_requests WHERE booking_id = ? AND status = 'open'`).get(b.id)) {
      req.flash('info', 'You already have a request open for this booking – we’ll reply soon.');
      return res.redirect(`/bookings/${b.id}#request`);
    }
    let request;
    try {
      request = await db.prepare('INSERT INTO booking_requests (booking_id, host_id, kind, message) VALUES (?, ?, ?, ?)').get(b.id, req.user.id, kind, message);
    } catch (err) {
      if (err.code !== '23505') throw err; // a double-click: the unique index keeps one open request
      return res.redirect(`/bookings/${b.id}#request`);
    }
    await notifications.requestCreated(db, request, b);
    req.flash('success', `Request sent. We’ll reply by email within a day; your booking stays confirmed until then.`);
    res.redirect(`/bookings/${b.id}#request`);
  });

  router.post('/bookings/:id/cancel', host, async (req, res) => {
    const b = await ownBooking(req, res);
    if (!b) return;
    if (b.status === 'pending_payment') {
      await db.prepare(`UPDATE bookings SET status = 'cancelled' WHERE id = ?`).run(b.id);
      req.flash('success', 'Reservation hold released.');
    }
    res.redirect('/my-parties');
  });

  // ---- Host dashboard ----
  router.get('/my-parties', host, async (req, res) => {
    await svc.expireStaleHolds(db);
    const rows = await db.prepare(
      `SELECT b.id FROM bookings b WHERE b.host_id = ?
         AND (b.status IN ('confirmed', 'pending_payment') OR (b.status = 'cancelled' AND b.cancelled_at IS NOT NULL))
       ORDER BY b.status = 'cancelled', b.event_date < ?, b.event_date`
    ).all(req.user.id, svc.todayISO());
    const parties = await Promise.all(rows.map(async (r) => {
      const b = await svc.getDetailed(db, r.id);
      const notified = b.status === 'cancelled' ? (await db.prepare(
        `SELECT COUNT(DISTINCT ml.guest_id) AS n FROM message_log ml JOIN guests g ON g.id = ml.guest_id
         WHERE g.booking_id = ? AND ml.kind = 'cancellation'`
      ).get(b.id)).n : 0;
      return { ...b, rsvp: await svc.rsvpSummary(db, b.id), payment: await checkout.bookingPayment(db, b), notified, review: await reviews.forBooking(db, b.id) };
    }));
    res.render('host/parties', { title: 'My Iftar parties', parties, today: svc.todayISO() });
  });

  router.get('/bookings/:id', host, async (req, res) => {
    const b = await ownBooking(req, res);
    if (!b) return;
    if (b.status === 'pending_payment') return res.redirect(`/bookings/${b.id}/checkout`);
    if (b.status !== 'confirmed') return res.redirect('/my-parties');
    const guests = await db.prepare(
      `SELECT * FROM guests WHERE booking_id = ?
       ORDER BY CASE rsvp_status WHEN 'yes' THEN 0 WHEN 'maybe' THEN 1 WHEN 'pending' THEN 2 ELSE 3 END, name`
    ).all(b.id);
    res.render('host/party', {
      title: b.title, b, guests, addons: await svc.bookingAddons(db, b.id),
      dishes: await packages.bookingSelection(db, b.id), canEditMenu: b.menu_kind === 'package' && packages.canEditSelection(b), rsvp: await svc.rsvpSummary(db, b.id), welcome: req.query.welcome === '1',
      preview: guests[0] ? invites.buildInvite(b, guests[0]) : invites.buildInvite(b, { name: 'Guest', rsvp_token: 'preview' }),
      past: b.event_date < svc.todayISO(),
      requests: await db.prepare('SELECT * FROM booking_requests WHERE booking_id = ? ORDER BY id DESC').all(b.id),
    });
  });

  router.post('/bookings/:id/details', host, async (req, res) => {
    const b = await ownBooking(req, res);
    if (!b) return;
    const message = String(req.body.invite_message || '').trim().slice(0, 600);
    // The arrival time is fixed by the booked session (Iftar follows Maghrib), so it is not editable here.
    const showList = req.body.show_guest_list === 'on' ? 1 : 0;
    await db.prepare('UPDATE bookings SET invite_message = ?, show_guest_list = ? WHERE id = ?').run(message, showList, b.id);
    req.flash('success', 'Invitation updated.');
    res.redirect(`/bookings/${b.id}#invite`);
  });

  // Step 3: upload the invite list (CSV file or pasted rows) and optionally send immediately.
  router.post('/bookings/:id/guests', host, guestListUpload.single('file'), async (req, res) => {
    const b = await ownBooking(req, res);
    if (!b) return;
    if (b.status !== 'confirmed') return res.redirect(`/bookings/${b.id}`);
    // WhatsApp only allows messages people expect: the host confirms they know their guests.
    if (req.body.consent !== 'on') {
      req.flash('error', 'Please confirm your guests know you and expect your invite.');
      return res.redirect(`/bookings/${b.id}#guests`);
    }
    const text = req.file ? req.file.buffer.toString('utf8') : String(req.body.list || '');
    let parsed;
    try {
      parsed = parseGuestList(text);
    } catch (err) {
      req.flash('error', `We couldn’t read that file: ${err.message}. Use a contacts file (.vcf) or the CSV template (name, email, mobile).`);
      return res.redirect(`/bookings/${b.id}#guests`);
    }

    const existing = await db.prepare('SELECT email, phone FROM guests WHERE booking_id = ?').all(b.id);
    const known = new Set(existing.flatMap((g) => [g.email, g.phone]).filter(Boolean));
    const fresh = parsed.guests.filter((g) => !(g.email && known.has(g.email)) && !(g.phone && known.has(g.phone)));
    const skipped = parsed.guests.length - fresh.length;

    await transaction(db, async () => {
      const ins = db.prepare('INSERT INTO guests (booking_id, name, email, phone, rsvp_token) VALUES (?, ?, ?, ?, ?)');
      for (const g of fresh) await ins.run(b.id, g.name, g.email, g.phone, invites.newToken());
    });

    const notes = [];
    if (fresh.length) notes.push(`${fresh.length} guest${fresh.length === 1 ? '' : 's'} added`);
    if (skipped) notes.push(`${skipped} already on your list`);
    if (parsed.errors.length) {
      const vcard = /^\s*BEGIN:VCARD/im.test(text);
      notes.push(`${parsed.errors.length} ${vcard ? 'contact' : 'row'}${parsed.errors.length === 1 ? '' : 's'} skipped (${parsed.errors.slice(0, 3).map((e) => (vcard ? e.reason : `line ${e.line}: ${e.reason}`)).join('; ')}${parsed.errors.length > 3 ? '…' : ''})`);
    }
    if (!fresh.length && !parsed.errors.length && !skipped) notes.push('No guests found – add one per line as: name, email, mobile');

    if (fresh.length && req.body.send_now === 'on' && !(b.event_date < svc.todayISO())) {
      const sent = await invites.sendInvites(db, b, 'new');
      notes.push(`invites sent to ${sent} via WhatsApp/email`);
    }
    req.flash(parsed.errors.length || !fresh.length ? 'info' : 'success', `${notes.join(' · ')}.`);
    res.redirect(`/bookings/${b.id}#guests`);
  });

  router.post('/bookings/:id/invites', host, async (req, res) => {
    const b = await ownBooking(req, res);
    if (!b) return;
    if (b.status !== 'confirmed' || b.event_date < svc.todayISO()) return res.redirect(`/bookings/${b.id}`);
    const scope = req.body.scope === 'pending' ? 'pending' : 'new';
    const sent = await invites.sendInvites(db, b, scope);
    req.flash(sent ? 'success' : 'info', sent
      ? `${scope === 'pending' ? 'Reminders' : 'Invites'} sent to ${sent} guest${sent === 1 ? '' : 's'}.`
      : scope === 'pending' ? 'Everyone has already replied.' : 'All guests have already been invited.');
    res.redirect(`/bookings/${b.id}#guests`);
  });

  router.post('/bookings/:id/guests/:guestId/resend', host, async (req, res) => {
    const b = await ownBooking(req, res);
    if (!b) return;
    const sent = await invites.sendInvites(db, b, Number(req.params.guestId));
    req.flash(sent ? 'success' : 'error', sent ? 'Invite re-sent.' : 'Guest not found.');
    res.redirect(`/bookings/${b.id}#guests`);
  });

  router.post('/bookings/:id/guests/:guestId/delete', host, async (req, res) => {
    const b = await ownBooking(req, res);
    if (!b) return;
    await db.prepare('DELETE FROM guests WHERE id = ? AND booking_id = ?').run(req.params.guestId, b.id);
    req.flash('success', 'Guest removed.');
    res.redirect(`/bookings/${b.id}#guests`);
  });

  // ---- Change package dish picks (until the cutoff before the Iftar) ----
  async function menuEditGuard(req, res) {
    const b = await ownBooking(req, res);
    if (!b) return null;
    if (b.menu_kind !== 'package' || !packages.canEditSelection(b)) {
      req.flash('info', `Dish selections are final ${packages.EDIT_CUTOFF_DAYS} days before the Iftar. Please call the restaurant for any changes.`);
      res.redirect(`/bookings/${b.id}`);
      return null;
    }
    return b;
  }

  router.get('/bookings/:id/menu', host, async (req, res) => {
    const b = await menuEditGuard(req, res);
    if (!b) return;
    const picked = new Set((await db.prepare('SELECT dish_id FROM booking_dishes WHERE booking_id = ?').all(b.id)).map((r) => String(r.dish_id)));
    res.render('host/menu-edit', { title: 'Your menu', b, rules: await packages.load(db, b.menu_id), picked, error: null, minDishes: await settings.minPackageDishes(db) });
  });

  router.post('/bookings/:id/menu', host, async (req, res) => {
    const b = await menuEditGuard(req, res);
    if (!b) return;
    const menu = await db.prepare('SELECT * FROM menus WHERE id = ?').get(b.menu_id);
    try {
      const dishes = await packages.validateSelection(db, menu, req.body.dish_ids);
      await transaction(db, async () => packages.saveSelection(db, b.id, dishes));
      req.flash('success', 'Menu updated. The restaurant sees your new selection.');
      res.redirect(`/bookings/${b.id}#menu`);
    } catch (err) {
      if (!(err instanceof svc.BookingError)) throw err;
      res.status(422).render('host/menu-edit', {
        title: 'Your menu', b, rules: await packages.load(db, b.menu_id), picked: new Set([].concat(req.body.dish_ids || []).map(String)), error: err.message,
        minDishes: await settings.minPackageDishes(db),
      });
    }
  });

  // ---- Verified review of the venue, after the Iftar ----
  router.get('/bookings/:id/review', host, async (req, res) => {
    const b = await ownBooking(req, res);
    if (!b) return;
    const reason = reviews.ineligibleReason(b, req.user.id);
    if (reason) {
      req.flash('info', reason);
      return res.redirect('/my-parties');
    }
    const existing = await reviews.forBooking(db, b.id);
    res.render('host/review', { title: `Review ${b.restaurant_name}`, b, review: existing || {}, existing, errors: [] });
  });

  router.post('/bookings/:id/review', host, async (req, res) => {
    const b = await ownBooking(req, res);
    if (!b) return;
    try {
      const r = await reviews.submit(db, b, req.user.id, req.body);
      req.flash('success', r.wasPublished
        ? 'Review updated. It will be published again after a quick check by our team.'
        : 'Thank you! Your review will appear once our team has checked it (usually within a day).');
      res.redirect('/my-parties');
    } catch (err) {
      if (!(err instanceof reviews.ReviewError)) throw err;
      res.status(422).render('host/review', { title: `Review ${b.restaurant_name}`, b, review: req.body, existing: await reviews.forBooking(db, b.id), errors: [err.message] });
    }
  });

  router.get('/bookings/:id/guests.csv', host, async (req, res) => {
    const b = await ownBooking(req, res);
    if (!b) return;
    const rows = await db.prepare('SELECT name, email, phone, rsvp_status, party_size, note, responded_at FROM guests WHERE booking_id = ? ORDER BY name').all(b.id);
    const lines = [['name', 'email', 'mobile', 'rsvp', 'party_size', 'note', 'responded_at'].join(',')]
      .concat(rows.map((r) => [r.name, r.email, r.phone, r.rsvp_status, r.party_size, r.note, r.responded_at].map(csvCell).join(',')));
    res.type('text/csv').attachment(`iftar-rsvps-${b.event_date}.csv`).send(`${lines.join('\n')}\n`);
  });

  return router;
};
