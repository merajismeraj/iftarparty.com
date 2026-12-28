'use strict';
const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const { makeApp, csrf, futureDate, seedMarketplace, paidBooking, signin, signinAdmin, request } = require('./helpers');

describe('admin: Today, Inbox and search', () => {
  const { db, app } = makeApp();
  let admin;
  let fx;
  let id;

  before(async () => {
    fx = await seedMarketplace(db);
    admin = await signinAdmin(app, db);
    id = await paidBooking(db, { ...fx, date: futureDate(5) });
  });

  test('Today shows the Maghrib countdown, KPIs and the new navigation', async () => {
    const r = await admin.get('/admin').expect(200);
    assert.match(r.text, /data-maghrib="\d+"/);
    assert.match(r.text, /Maghrib in Hyderabad at <strong>\d{1,2}:\d{2} (AM|PM)<\/strong>/);
    assert.match(r.text, /Tonight’s Iftars/);
    assert.match(r.text, /class="adm-side"/);
    assert.match(r.text, /href="\/admin\/inbox"/);
    assert.match(r.text, /\/static\/css\/admin\.css/);
    assert.doesNotMatch(r.text, /class="site-header"/, 'admin has its own shell, not the public header');
  });

  test('tonight’s Iftars list today’s confirmed bookings', async () => {
    // Book a future date, then move it to today: booking today itself is refused once today's Iftar has
    // started (after sunset in India), which would make this test depend on the time it runs.
    const svc = require('../src/services/bookings');
    const today = await paidBooking(db, { ...fx, date: futureDate(3) });
    await db.prepare('UPDATE bookings SET event_date = ? WHERE id = ?').run(svc.todayISO(), today);
    const title = (await db.prepare('SELECT title FROM bookings WHERE id = ?').get(today)).title;
    const r = await admin.get('/admin').expect(200);
    assert.match(r.text, new RegExp(`href="/admin/bookings/${today}"[\\s\\S]*${title}`));
  });

  test('Inbox lists open host requests and resolves them in place', async () => {
    const hostId = (await db.prepare('SELECT host_id FROM bookings WHERE id = ?').get(id)).host_id;
    const rq = await db.prepare(`INSERT INTO booking_requests (booking_id, host_id, kind, message) VALUES (?, ?, 'change', 'Move to 7pm please') RETURNING id`).get(id, hostId);
    let r = await admin.get('/admin/inbox').expect(200);
    assert.match(r.text, /Move to 7pm please/);
    assert.match(r.text, /Restaurants to approve/);
    const token = await csrf(admin, '/admin/inbox');
    r = await admin.post(`/admin/requests/${rq.id}/resolve`).type('form')
      .send({ _csrf: token, status: 'resolved', resolution: 'Done, moved to 7pm.', back: '/admin/inbox#requests' }).expect(303);
    assert.equal(r.headers.location, '/admin/inbox#requests');
    assert.equal((await db.prepare('SELECT status FROM booking_requests WHERE id = ?').get(rq.id)).status, 'resolved');
    assert.doesNotMatch((await admin.get('/admin/inbox')).text, /Move to 7pm please/);
  });

  test('search finds bookings by number, restaurants and people', async () => {
    let r = await admin.get(`/admin/search.json?q=%23${id}`).expect(200);
    const bookings = r.body.groups.find((g) => g.label === 'Bookings');
    assert.equal(bookings.items[0].href, `/admin/bookings/${id}`);
    r = await admin.get('/admin/search.json?q=host%40fixture').expect(200);
    assert.ok(r.body.groups.find((g) => g.label === 'People').items.length);
    r = await admin.get('/admin/search.json?q=').expect(200);
    assert.deepEqual(r.body.groups, []);
    r = await admin.get('/admin/search?q=50%25_off').expect(200);
    assert.match(r.text, /Nothing matches/);
  });

  test('hosts cannot use admin search', async () => {
    const host = await signin(app, 'host@fixture.test');
    await host.get('/admin/search.json?q=a').expect(403);
    await request(app).get('/admin/inbox').expect(302);
  });
});
