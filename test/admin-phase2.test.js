'use strict';
const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const { makeApp, csrf, futureDate, seedMarketplace, paidBooking, signin, signinAdmin } = require('./helpers');

describe('admin: calendar, booking changes, people, notes, bulk and audit', () => {
  const { db, app } = makeApp();
  let admin;
  let fx;
  let id;

  before(async () => {
    fx = await seedMarketplace(db);
    admin = await signinAdmin(app, db);
    id = await paidBooking(db, { ...fx, date: futureDate(6) });
  });

  test('the calendar shows the month with bookings, Maghrib times and a day panel', async () => {
    const date = futureDate(6);
    let r = await admin.get(`/admin/calendar?month=${date.slice(0, 7)}`).expect(200);
    assert.match(r.text, /class="cal-grid"/);
    assert.match(r.text, /Fixture Kitchen/);
    assert.match(r.text, /☾ \d{1,2}:\d{2}/);
    r = await admin.get(`/admin/calendar?day=${date}`).expect(200);
    assert.match(r.text, new RegExp(`href="/admin/bookings/${id}"`));
    r = await admin.get(`/admin/calendar?month=${date.slice(0, 7)}&restaurant=999999`).expect(200);
    assert.doesNotMatch(r.text, /Fixture Kitchen<\/span>/);
    await admin.get('/admin/calendar?month=2026-13').expect(200);
  });

  test('a booking moves to a free date, but not onto a taken night or a closed date', async () => {
    const token = await csrf(admin, `/admin/bookings/${id}`);
    const to = futureDate(9);
    let r = await admin.post(`/admin/bookings/${id}/move`).type('form').send({ _csrf: token, date: to, note: 'As agreed' }).expect(303);
    let b = await db.prepare('SELECT event_date, arrival_time FROM bookings WHERE id = ?').get(id);
    assert.equal(b.event_date, to);
    assert.match(b.arrival_time, /^\d{2}:\d{2}$/);
    assert.ok(await db.prepare(`SELECT 1 FROM admin_actions WHERE action = 'booking.move' AND entity_id = ?`).get(id));

    const other = await paidBooking(db, { ...fx, date: futureDate(12) });
    r = await admin.post(`/admin/bookings/${id}/move`).type('form').send({ _csrf: token, date: futureDate(12) }).expect(303);
    assert.equal((await db.prepare('SELECT event_date FROM bookings WHERE id = ?').get(id)).event_date, to);
    r = await admin.get(`/admin/bookings/${id}`);
    assert.match(r.text, /Not moved/);

    await db.prepare('INSERT INTO closed_dates (restaurant_id, date) VALUES (?, ?)').run(fx.restaurantId, futureDate(14));
    await admin.post(`/admin/bookings/${id}/move`).type('form').send({ _csrf: token, date: futureDate(14) }).expect(303);
    assert.equal((await db.prepare('SELECT event_date FROM bookings WHERE id = ?').get(id)).event_date, to);
    await admin.post(`/admin/bookings/${id}/move`).type('form').send({ _csrf: token, date: '2020-01-01' }).expect(303);
    assert.equal((await db.prepare('SELECT event_date FROM bookings WHERE id = ?').get(id)).event_date, to);
    assert.ok(other);
  });

  test('edit renames a party and shows its guest list', async () => {
    await db.prepare(`INSERT INTO guests (booking_id, name, email, rsvp_token, rsvp_status) VALUES (?, 'Ayesha Khan', 'ayesha@g.test', 'tok-p2', 'yes')`).run(id);
    const token = await csrf(admin, `/admin/bookings/${id}`);
    await admin.post(`/admin/bookings/${id}/edit`).type('form').send({ _csrf: token, title: 'Office Iftar 2027' }).expect(303);
    const b = await db.prepare('SELECT title, show_guest_list FROM bookings WHERE id = ?').get(id);
    assert.equal(b.title, 'Office Iftar 2027');
    assert.equal(Number(b.show_guest_list), 0);
    const r = await admin.get(`/admin/bookings/${id}`).expect(200);
    assert.match(r.text, /Ayesha Khan/);
    assert.match(r.text, /rsvp-yes/);
  });

  test('notes are added and deleted on bookings, users and restaurants', async () => {
    const token = await csrf(admin, `/admin/bookings/${id}`);
    for (const [type, eid, url] of [['booking', id, `/admin/bookings/${id}`], ['user', fx.hostId, `/admin/users/${fx.hostId}`], ['restaurant', fx.restaurantId, `/admin/restaurants/${fx.restaurantId}`]]) {
      await admin.post('/admin/notes').type('form').send({ _csrf: token, entity_type: type, entity_id: eid, body: `Private ${type} note` }).expect(303);
      const r = await admin.get(url).expect(200);
      assert.match(r.text, new RegExp(`Private ${type} note`));
    }
    await admin.post('/admin/notes').type('form').send({ _csrf: token, entity_type: 'payments', entity_id: 1, body: 'x' }).expect(303);
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM admin_notes').get()).n, 3);
    const n = await db.prepare(`SELECT id FROM admin_notes WHERE entity_type = 'booking'`).get();
    await admin.post(`/admin/notes/${n.id}/delete`).type('form').send({ _csrf: token }).expect(303);
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM admin_notes').get()).n, 2);
  });

  test('the user page shows bookings and can send a reset link', async () => {
    let r = await admin.get(`/admin/users/${fx.hostId}`).expect(200);
    assert.match(r.text, /Fixture Host/);
    assert.match(r.text, new RegExp(`href="/admin/bookings/${id}"`));
    assert.match(r.text, /Confirmed Iftars/);
    const token = await csrf(admin, `/admin/users/${fx.hostId}`);
    await admin.post(`/admin/users/${fx.hostId}/reset-link`).type('form').send({ _csrf: token }).expect(303);
    assert.ok(await db.prepare(`SELECT 1 FROM admin_actions WHERE action = 'user.reset_link' AND entity_id = ?`).get(fx.hostId));
    await admin.get('/admin/users/999999').expect(404);
    r = await admin.get(`/admin/search.json?q=host%40fixture`).expect(200);
    assert.equal(r.body.groups.find((g) => g.label === 'People').items[0].href, `/admin/users/${fx.hostId}`);
  });

  test('waitlists are listed across restaurants', async () => {
    await db.prepare(`INSERT INTO waitlist (restaurant_id, name, email) VALUES (?, 'Zara', 'zara@w.test')`).run(fx.restaurantId);
    const r = await admin.get('/admin/waitlist').expect(200);
    assert.match(r.text, /Zara/);
    assert.match(r.text, /zara@w\.test/);
  });

  test('bulk approve restaurants; bulk reject needs a reason', async () => {
    const a = await seedMarketplace(db, { hostEmail: 'h2@fixture.test' });
    const b = await seedMarketplace(db, { hostEmail: 'h3@fixture.test' });
    await db.prepare(`UPDATE restaurants SET status = 'pending' WHERE id IN (?, ?)`).run(a.restaurantId, b.restaurantId);
    const token = await csrf(admin, '/admin/restaurants');
    await admin.post('/admin/restaurants/bulk').type('form').send({ _csrf: token, ids: [a.restaurantId, b.restaurantId], status: 'rejected' }).expect(303);
    assert.equal((await db.prepare('SELECT status FROM restaurants WHERE id = ?').get(a.restaurantId)).status, 'pending');
    await admin.post('/admin/restaurants/bulk').type('form').send({ _csrf: token, ids: [a.restaurantId, b.restaurantId], status: 'approved' }).expect(303);
    const rows = await db.prepare('SELECT status FROM restaurants WHERE id IN (?, ?)').all(a.restaurantId, b.restaurantId);
    assert.deepEqual(rows.map((x) => x.status), ['approved', 'approved']);
    assert.match((await admin.get('/admin/restaurants')).text, /id="bulk-restaurants"/);
  });

  test('the audit log filters by action area, target and text', async () => {
    let r = await admin.get('/admin/audit?area=booking').expect(200);
    assert.match(r.text, /booking\.move/);
    assert.doesNotMatch(r.text, /restaurant\.approved/);
    r = await admin.get(`/admin/audit?type=user&id=${fx.hostId}`).expect(200);
    assert.match(r.text, /user\.reset_link/);
    r = await admin.get('/admin/audit?q=As%20agreed').expect(200);
    assert.match(r.text, /booking\.move/);
    r = await admin.get('/admin/audit?from=2001-01-01&to=2001-01-02').expect(200);
    assert.match(r.text, /No admin actions match/);
  });

  test('hosts cannot reach the new admin pages', async () => {
    const host = await signin(app, 'host@fixture.test');
    for (const url of ['/admin/calendar', '/admin/waitlist', `/admin/users/${fx.hostId}`]) {
      const r = await host.get(url);
      assert.ok([302, 403].includes(r.status), `${url} → ${r.status}`);
    }
  });
});
