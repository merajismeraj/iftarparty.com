'use strict';
process.env.QUIET_DEMO_EMAIL = '1';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
// helpers first: it sets the test environment (BASE_URL, in-memory database) before config loads.
const {
  makeApp, csrf, futureDate, seedMarketplace, paidBooking, signin, signinAdmin, signupHost, request,
} = require('./helpers');
const config = require('../src/config');
const notify = require('../src/services/notify');
const checkout = require('../src/services/checkout');
const svc = require('../src/services/bookings');
const alerts = require('../src/services/alerts');

const outbox = notify.outbox;
const mailTo = (to) => outbox.filter((m) => m.to === to);
const linkIn = (mail, path) => {
  const m = mail.text.match(new RegExp(`http://test\\.local(${path}[A-Za-z0-9_\\-/]+)`));
  return m && m[1];
};

describe('booking confirmation, receipt and restaurant alert', () => {
  const { db, app } = makeApp();
  let fx;
  let bookingId;

  test('paying sends the host a confirmation and the restaurant an alert, once', async () => {
    fx = await seedMarketplace(db);
    outbox.length = 0;
    bookingId = await paidBooking(db, { ...fx, date: futureDate(20), guests: 25 });
    const owner = await db.prepare('SELECT email FROM users WHERE id = ?').get(fx.ownerId);
    const host = mailTo('host@fixture.test');
    assert.equal(host.length, 1);
    assert.match(host[0].subject, /^Booking confirmed: Iftar Party by Fixture Host/);
    assert.match(host[0].text, /Total paid: ₹/);
    assert.match(host[0].text, new RegExp(`/bookings/${bookingId}/receipt`));
    const rest = mailTo(owner.email);
    assert.equal(rest.length, 1);
    assert.match(rest[0].subject, /New booking: Fixture Venue/);
    assert.match(rest[0].text, /Guests: 25/);
    assert.match(rest[0].text, /Your payout: ₹/);

    // The webhook and the return page both settle the same order: no second round of messages.
    const p = await db.prepare('SELECT order_id FROM payments WHERE booking_id = ?').get(bookingId);
    assert.equal((await checkout.settleOrder(db, p.order_id)).state, 'confirmed');
    assert.equal(outbox.length, 2);
    const kinds = await db.prepare('SELECT kind, channel FROM message_log WHERE booking_id = ? ORDER BY kind').all(bookingId);
    assert.deepEqual(kinds.map((k) => k.kind), ['confirmation', 'new_booking']);
  });

  test('WhatsApp confirmation goes out only when its template is configured', async () => {
    config.whatsapp.confirmTemplate = 'iftar_booking_confirmed';
    try {
      const id = await paidBooking(db, { ...fx, date: futureDate(21) });
      const wa = await db.prepare(`SELECT * FROM message_log WHERE booking_id = ? AND channel = 'whatsapp'`).all(id);
      assert.equal(wa.length, 1);
      assert.equal(wa[0].kind, 'confirmation');
      assert.equal(wa[0].recipient, '+919812312312');
    } finally {
      config.whatsapp.confirmTemplate = '';
    }
  });

  test('the host (and admins) can open a printable receipt; other hosts cannot', async () => {
    const hostAgent = await signin(app, 'host@fixture.test');
    const r = await hostAgent.get(`/bookings/${bookingId}/receipt`).expect(200);
    assert.match(r.text, /Payment receipt/);
    assert.match(r.text, /not a tax invoice/);
    assert.match(r.text, /Fixture Menu \(25 ×/);
    assert.match((await hostAgent.get(`/bookings/${bookingId}`).expect(200)).text, /receipt<\/a>/);
    const other = await signupHost(app, 'Other Host', 'other@host.test');
    await other.get(`/bookings/${bookingId}/receipt`).expect(404);
    const admin = await signinAdmin(app, db);
    await admin.get(`/bookings/${bookingId}/receipt`).expect(200);
  });
});

describe('restaurant notices', () => {
  const { db, app } = makeApp();

  test('approval, rejection and suspension are emailed to the owner', async () => {
    const fx = await seedMarketplace(db);
    const owner = await db.prepare('SELECT email FROM users WHERE id = ?').get(fx.ownerId);
    await db.prepare(`UPDATE restaurants SET status = 'pending' WHERE id = ?`).run(fx.restaurantId);
    const admin = await signinAdmin(app, db);
    const token = await csrf(admin, `/admin/restaurants/${fx.restaurantId}`);
    outbox.length = 0;
    await admin.post(`/admin/restaurants/${fx.restaurantId}/status`).type('form').send({ _csrf: token, status: 'approved' }).expect(303);
    assert.match(mailTo(owner.email)[0].subject, /listing is live/);
    await admin.post(`/admin/restaurants/${fx.restaurantId}/status`).type('form').send({ _csrf: token, status: 'suspended', note: 'Photos are of another venue' }).expect(303);
    assert.match(mailTo(owner.email)[1].text, /Reason: Photos are of another venue/);
    // Saving the same status again doesn't email twice.
    await admin.post(`/admin/restaurants/${fx.restaurantId}/status`).type('form').send({ _csrf: token, status: 'suspended', note: 'again' }).expect(303);
    assert.equal(mailTo(owner.email).length, 2);
  });

  test('marking a payout paid emails the restaurant, and the bank file lists what is owed', async () => {
    const fx = await seedMarketplace(db, { hostEmail: 'payout-host@test.local' });
    await db.prepare(`UPDATE restaurants SET payout_name = 'Fixture Foods LLP', payout_account = '001122334455', payout_ifsc = 'HDFC0001234' WHERE id = ?`).run(fx.restaurantId);
    const id = await paidBooking(db, { ...fx, date: futureDate(5) });
    await db.prepare(`UPDATE bookings SET event_date = ? WHERE id = ?`).run('2026-01-10', id);
    const admin = await signinAdmin(app, db);
    const csv = await admin.get('/admin/payouts.csv').expect(200);
    assert.match(csv.headers['content-type'], /text\/csv/);
    const line = csv.text.split('\n').find((l) => l.includes('Fixture Foods LLP'));
    assert.ok(line, csv.text);
    assert.match(line, /"001122334455","HDFC0001234","fixture@okicici"/);
    const b = await db.prepare('SELECT total_amount - platform_fee AS share FROM bookings WHERE id = ?').get(id);
    assert.ok(line.includes(`"${(b.share / 100).toFixed(2)}"`));

    const owner = await db.prepare('SELECT email FROM users WHERE id = ?').get(fx.ownerId);
    outbox.length = 0;
    const token = await csrf(admin, '/admin/payouts');
    await admin.post('/admin/payouts').type('form').send({ _csrf: token, restaurant_id: fx.restaurantId, booking_ids: String(id), reference: 'UTR998877' }).expect(303);
    const mail = mailTo(owner.email);
    assert.equal(mail.length, 1);
    assert.match(mail[0].subject, /Payout sent: .* \(ref UTR998877\)/);

    // The restaurant sees it in its payout history and past bookings.
    await db.prepare(`UPDATE users SET password_hash = ? WHERE id = ?`).run(require('bcryptjs').hashSync('password123', 4), fx.ownerId);
    const rest = await signin(app, owner.email);
    const page = await rest.get('/restaurant/payouts').expect(200);
    assert.match(page.text, /UTR998877/);
    const past = await rest.get('/restaurant/bookings?show=past').expect(200);
    assert.match(past.text, new RegExp(`#${id} `));
    assert.match(past.text, /Paid · ref UTR998877/);
  });
});

describe('password reset, email verification and owner login links', () => {
  const { db, app } = makeApp();

  test('forgot password: same answer for unknown emails, a working one-time link for real ones', async () => {
    await signupHost(app, 'Reset Me', 'reset@host.test');
    const agent = request.agent(app);
    let token = await csrf(agent, '/forgot');
    outbox.length = 0;
    const unknown = await agent.post('/forgot').type('form').send({ _csrf: token, email: 'nobody@host.test' }).expect(200);
    assert.match(unknown.text, /If an account exists/);
    assert.equal(outbox.length, 0);
    const known = await agent.post('/forgot').type('form').send({ _csrf: token, email: 'Reset@Host.test' }).expect(200);
    assert.match(known.text, /If an account exists/);
    const link = linkIn(mailTo('reset@host.test')[0], '/reset/');
    assert.ok(link);

    token = await csrf(agent, link);
    const mismatch = await agent.post(link).type('form').send({ _csrf: token, password: 'newpassword1', confirm: 'different1' }).expect(422);
    assert.match(mismatch.text, /don’t match/);
    await agent.post(link).type('form').send({ _csrf: token, password: 'newpassword1', confirm: 'newpassword1' }).expect(303);
    await agent.get('/my-parties').expect(200);
    // The link works once.
    await request(app).get(link).expect(410);
    await signin(app, 'reset@host.test', 'newpassword1');
  });

  test('reset emails are rate limited per address', async () => {
    const agent = request.agent(app);
    const token = await csrf(agent, '/forgot');
    outbox.length = 0;
    for (let i = 0; i < 5; i++) await agent.post('/forgot').type('form').send({ _csrf: token, email: 'reset@host.test' }).expect(200);
    // 3 an hour per address: one went out in the previous test.
    assert.equal(mailTo('reset@host.test').length, 2);
  });

  test('admin-added owners get a set-password link and land on their dashboard', async () => {
    const admin = await signinAdmin(app, db);
    const token = await csrf(admin, '/admin/restaurants/new');
    outbox.length = 0;
    const res = await admin.post('/admin/restaurants').type('form').send({
      _csrf: token, name: 'Bawarchi Grand', city: 'Hyderabad', owner_name: 'Salma Begum', owner_email: 'salma@bawarchi.test', owner_phone: '9845012345', status: 'approved', send_invite: 'on',
    }).expect(303);
    const mail = mailTo('salma@bawarchi.test')[0];
    assert.match(mail.subject, /partner account for Bawarchi Grand/);
    const link = linkIn(mail, '/reset/');
    const owner = request.agent(app);
    const t = await csrf(owner, link);
    const done = await owner.post(link).type('form').send({ _csrf: t, password: 'ownerpass1', confirm: 'ownerpass1' }).expect(303);
    assert.equal(done.headers.location, '/restaurant');
    await owner.get('/restaurant').expect(200);

    // And the admin can send a fresh one from the restaurant page.
    const id = res.headers.location.split('/').pop();
    const t2 = await csrf(admin, `/admin/restaurants/${id}`);
    await admin.post(`/admin/restaurants/${id}/login-link`).type('form').send({ _csrf: t2 }).expect(303);
    assert.equal(mailTo('salma@bawarchi.test').length, 2);
  });

  test('when verification is required, a new host confirms their email before paying', async () => {
    config.requireEmailVerification = true;
    try {
      const fx = await seedMarketplace(db, { hostEmail: 'seed-host@test.local' });
      outbox.length = 0;
      const host = await signupHost(app, 'New Host', 'verify@host.test');
      const user = await db.prepare(`SELECT id FROM users WHERE email = 'verify@host.test'`).get();
      const id = await svc.createHold(db, { venueId: fx.venueId, menuId: fx.menuId, hostId: user.id, eventDate: futureDate(30), guestCount: 20 });
      const page = await host.get(`/bookings/${id}/checkout`).expect(200);
      assert.match(page.text, /confirm your email before paying/);
      let token = await csrf(host, `/bookings/${id}/checkout`);
      const blocked = await host.post(`/bookings/${id}/pay`).type('form').send({ _csrf: token }).expect(303);
      assert.equal(blocked.headers.location, `/bookings/${id}/checkout`);

      const link = linkIn(mailTo('verify@host.test')[0], '/verify/');
      assert.ok(link);
      await host.get(link).expect(302);
      token = await csrf(host, `/bookings/${id}/checkout`);
      const pay = await host.post(`/bookings/${id}/pay`).type('form').send({ _csrf: token }).expect(303);
      assert.match(pay.headers.location, /demo-pay/);
    } finally {
      config.requireEmailVerification = false;
    }
  });
});

describe('host cancel/change requests', () => {
  const { db, app } = makeApp();

  test('host asks, admin sees it in the queue, replies, and cancelling closes it', async () => {
    const fx = await seedMarketplace(db);
    const id = await paidBooking(db, { ...fx, date: futureDate(15) });
    const host = await signin(app, 'host@fixture.test');
    let token = await csrf(host, `/bookings/${id}`);
    assert.match((await host.get(`/bookings/${id}`)).text, /Need to change or cancel\?/);
    outbox.length = 0;
    await host.post(`/bookings/${id}/request`).type('form').send({ _csrf: token, kind: 'change', message: 'Can we add 5 more guests?' }).expect(303);
    assert.match((await host.get(`/bookings/${id}`)).text, /Request open/);
    assert.equal(mailTo(config.alertEmail).length, 1);
    assert.equal(mailTo('host@fixture.test').length, 1);
    // A second request while one is open is not stored.
    await host.post(`/bookings/${id}/request`).type('form').send({ _csrf: token, kind: 'cancel', message: 'Actually cancel please' }).expect(303);
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM booking_requests WHERE booking_id = ?').get(id)).n, 1);

    const admin = await signinAdmin(app, db);
    assert.match((await admin.get('/admin')).text, /1 host request to cancel or change a booking/);
    const list = await admin.get('/admin/bookings?request=open').expect(200);
    assert.match(list.text, new RegExp(`/admin/bookings/${id}`));
    const rq = await db.prepare('SELECT id FROM booking_requests WHERE booking_id = ?').get(id);
    token = await csrf(admin, `/admin/bookings/${id}`);
    outbox.length = 0;
    await admin.post(`/admin/requests/${rq.id}/resolve`).type('form').send({ _csrf: token, status: 'resolved', resolution: 'Done – the restaurant confirmed 25 guests.' }).expect(303);
    assert.match(mailTo('host@fixture.test')[0].text, /restaurant confirmed 25 guests/);
    assert.match((await host.get(`/bookings/${id}`)).text, /Done<\/span> Your last change request/);

    // A cancellation request is closed by the admin's cancel (which emails the host itself).
    token = await csrf(host, `/bookings/${id}`);
    await host.post(`/bookings/${id}/request`).type('form').send({ _csrf: token, kind: 'cancel', message: 'Family emergency, sorry' }).expect(303);
    await checkout.cancelBooking(db, id, { reason: 'Host request', refundAmount: 0, notifyGuests: false });
    const open = await db.prepare(`SELECT COUNT(*) n FROM booking_requests WHERE booking_id = ? AND status = 'open'`).get(id);
    assert.equal(open.n, 0);
  });
});

describe('restaurant closed dates', () => {
  const { db, app } = makeApp();

  test('closing a date hides it from booking, search and availability; booked nights cannot be closed', async () => {
    const fx = await seedMarketplace(db);
    const owner = await db.prepare('SELECT email FROM users WHERE id = ?').get(fx.ownerId);
    await db.prepare(`UPDATE users SET password_hash = ? WHERE id = ?`).run(require('bcryptjs').hashSync('password123', 4), fx.ownerId);
    const rest = await signin(app, owner.email);
    const closed = futureDate(40);
    let token = await csrf(rest, '/restaurant/closed-dates');
    await rest.post('/restaurant/closed-dates').type('form').send({ _csrf: token, date: closed, venue_id: 'all', note: 'Private wedding' }).expect(303);
    assert.match((await rest.get('/restaurant/closed-dates')).text, /Private wedding/);

    await assert.rejects(svc.createHold(db, { venueId: fx.venueId, menuId: fx.menuId, hostId: fx.hostId, eventDate: closed, guestCount: 20 }), /closed for bookings/);
    const avail = await request(app).get(`/api/venues/${fx.venueId}/availability?date=${closed}`).expect(200);
    assert.equal(avail.body.available, false);
    assert.equal(avail.body.label, 'Closed for bookings');
    assert.doesNotMatch((await request(app).get(`/search?date=${closed}`)).text, /Fixture Venue/);
    assert.match((await request(app).get(`/search?date=${futureDate(41)}`)).text, /Fixture Venue/);

    const booked = futureDate(42);
    await paidBooking(db, { ...fx, date: booked });
    token = await csrf(rest, '/restaurant/closed-dates');
    await rest.post('/restaurant/closed-dates').type('form').send({ _csrf: token, date: booked, venue_id: String(fx.venueId) }).expect(303);
    assert.match((await rest.get('/restaurant/closed-dates')).text, /You have bookings on/);
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM closed_dates WHERE date = ?').get(booked)).n, 0);

    const row = await db.prepare('SELECT id FROM closed_dates WHERE date = ?').get(closed);
    await rest.post(`/restaurant/closed-dates/${row.id}/delete`).type('form').send({ _csrf: token }).expect(303);
    assert.ok(await svc.createHold(db, { venueId: fx.venueId, menuId: fx.menuId, hostId: fx.hostId, eventDate: closed, guestCount: 20 }));
  });
});

describe('day-before reminders', () => {
  const { db, app } = makeApp();

  test('the cron endpoint needs its secret', async () => {
    await request(app).get('/cron/daily').expect(404);
    config.cronSecret = 'cron-secret-123';
    try {
      await request(app).get('/cron/daily').set('Authorization', 'Bearer wrong').expect(401);
    } finally {
      config.cronSecret = '';
    }
  });

  test('guests who haven\'t declined, the host and the restaurant are reminded once', async () => {
    const fx = await seedMarketplace(db);
    const id = await paidBooking(db, { ...fx, date: futureDate(1) });
    const later = await paidBooking(db, { ...fx, date: futureDate(3) });
    const ins = db.prepare(`INSERT INTO guests (booking_id, name, email, phone, rsvp_token, rsvp_status, invited_at) VALUES (?, ?, ?, ?, ?, ?, ts_now())`);
    await ins.run(id, 'Aisha Khan', 'aisha@guest.test', '+919800000001', 'tok-a-123456789', 'yes');
    await ins.run(id, 'Omar Ali', 'omar@guest.test', null, 'tok-o-123456789', 'no');
    await ins.run(id, 'Zara Noor', null, '+919800000003', 'tok-z-123456789', 'pending');
    await ins.run(later, 'Later Guest', 'later@guest.test', null, 'tok-l-123456789', 'yes');
    config.cronSecret = 'cron-secret-123';
    config.whatsapp.reminderTemplate = 'iftar_reminder';
    try {
      outbox.length = 0;
      const r = await request(app).get('/cron/daily').set('Authorization', 'Bearer cron-secret-123').expect(200);
      assert.deepEqual(r.body.reminders, { date: futureDate(1), bookings: 1, guests: 2 });
      assert.match(mailTo('aisha@guest.test')[0].subject, /^Tomorrow: /);
      assert.equal(mailTo('omar@guest.test').length, 0);
      assert.equal(mailTo('later@guest.test').length, 0);
      assert.match(mailTo('host@fixture.test')[0].subject, /RSVP summary/);
      const owner = await db.prepare('SELECT email FROM users WHERE id = ?').get(fx.ownerId);
      assert.equal(mailTo(owner.email).length, 1);
      const wa = await db.prepare(`SELECT recipient FROM message_log WHERE kind = 'reminder' AND channel = 'whatsapp' ORDER BY recipient`).all();
      assert.deepEqual(wa.map((w) => w.recipient), ['+919800000001', '+919800000003']);

      const again = await request(app).post('/cron/daily').set('Authorization', 'Bearer cron-secret-123').expect(200);
      assert.equal(again.body.reminders.bookings, 0);
    } finally {
      config.cronSecret = '';
      config.whatsapp.reminderTemplate = '';
    }
  });
});

describe('ops: error alerts and SEO', () => {
  const { db, app } = makeApp();

  test('a server error emails the team once an hour per error', async () => {
    const svcAdmin = require('../src/services/bookings');
    const real = svcAdmin.rsvpSummary;
    const fx = await seedMarketplace(db);
    const id = await paidBooking(db, { ...fx, date: futureDate(9) });
    const host = await signin(app, 'host@fixture.test');
    alerts.state.enabled = true;
    svcAdmin.rsvpSummary = async () => { throw new Error(`boom for booking ${id}`); };
    try {
      outbox.length = 0;
      await host.get(`/bookings/${id}`).expect(500);
      await host.get(`/bookings/${id}`).expect(500);
      const mail = mailTo(config.alertEmail);
      assert.equal(mail.length, 1);
      assert.match(mail[0].subject, /\[IftarParty error\] boom for booking/);
      assert.match(mail[0].text, new RegExp(`GET /bookings/${id}`));
    } finally {
      svcAdmin.rsvpSummary = real;
      alerts.state.enabled = false;
    }
  });

  test('robots.txt, sitemap, canonical and venue structured data; private pages are noindex', async () => {
    const fx = await seedMarketplace(db, { hostEmail: 'seo@test.local' });
    const robots = await request(app).get('/robots.txt').expect(200);
    assert.match(robots.text, /Disallow: \/admin/);
    assert.match(robots.text, /Sitemap: http:\/\/test\.local\/sitemap\.xml/);
    const map = await request(app).get('/sitemap.xml').expect(200);
    assert.match(map.text, new RegExp(`<loc>http://test.local/venues/${fx.venueId}</loc>`));
    const venue = await request(app).get(`/venues/${fx.venueId}`).expect(200);
    assert.match(venue.text, new RegExp(`<link rel="canonical" href="http://test.local/venues/${fx.venueId}">`));
    assert.match(venue.text, /<meta name="description" content="Book Fixture Venue at Fixture Kitchen, Kurla, Mumbai/);
    const ld = JSON.parse(venue.text.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
    assert.equal(ld['@type'], 'Restaurant');
    assert.equal(ld.containsPlace.maximumAttendeeCapacity, 100);
    const login = await request(app).get('/login').expect(200);
    assert.equal(login.headers['x-robots-tag'], 'noindex, nofollow');
    assert.match(login.text, /<meta name="robots" content="noindex, nofollow">/);
    assert.equal((await request(app).get('/')).headers['x-robots-tag'], undefined);
  });
});
