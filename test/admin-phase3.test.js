'use strict';
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { makeApp, csrf, futureDate, seedMarketplace, paidBooking, signin, signinAdmin } = require('./helpers');
const config = require('../src/config');
const svc = require('../src/services/bookings');
const checkout = require('../src/services/checkout');

describe('admin phase 3: coupons, analytics, statements and roles', () => {
  const { db, app } = makeApp();
  let admin;
  let host;
  let fx;

  before(async () => {
    fx = await seedMarketplace(db);
    admin = await signinAdmin(app, db);
    host = await signin(app, 'host@fixture.test');
    await paidBooking(db, { ...fx, date: futureDate(4) });
  });

  test('an admin creates a coupon; bad input is refused', async () => {
    const token = await csrf(admin, '/admin/coupons');
    await admin.post('/admin/coupons').type('form').send({ _csrf: token, code: 'ramadan50', kind: 'percent', value: '50', max_uses: '2', once_per_host: 'on' }).expect(303);
    await admin.post('/admin/coupons').type('form').send({ _csrf: token, code: 'BIG', kind: 'percent', value: '150' }).expect(303);
    await admin.post('/admin/coupons').type('form').send({ _csrf: token, code: 'RAMADAN50', kind: 'fixed', value: '10' }).expect(303);
    const rows = await db.prepare('SELECT code, kind, value, max_uses FROM coupons').all();
    assert.deepEqual(rows, [{ code: 'RAMADAN50', kind: 'percent', value: 50, max_uses: 2 }]);
    const r = await admin.get('/admin/coupons').expect(200);
    assert.match(r.text, /RAMADAN50/);
    assert.match(r.text, /50% off/);
  });

  test('a host applies a coupon at checkout: only the service fee goes down', async () => {
    const id = await svc.createHold(db, { ...fx, eventDate: futureDate(8), guestCount: 20 });
    const before = await db.prepare('SELECT * FROM bookings WHERE id = ?').get(id);
    const token = await csrf(host, `/bookings/${id}/checkout`);
    await host.post(`/bookings/${id}/coupon`).type('form').send({ _csrf: token, code: 'nope' }).expect(303);
    assert.equal((await db.prepare('SELECT coupon_id FROM bookings WHERE id = ?').get(id)).coupon_id, null);

    await host.post(`/bookings/${id}/coupon`).type('form').send({ _csrf: token, code: ' ramadan50 ' }).expect(303);
    const b = await db.prepare('SELECT * FROM bookings WHERE id = ?').get(id);
    const discount = Math.round(before.platform_fee / 2);
    assert.equal(b.discount_amount, discount);
    assert.equal(b.platform_fee, before.platform_fee - discount);
    assert.equal(b.total_amount, before.total_amount - discount);
    assert.equal(b.total_amount - b.platform_fee, before.total_amount - before.platform_fee, 'restaurant share unchanged');
    let r = await host.get(`/bookings/${id}/checkout`).expect(200);
    assert.match(r.text, /Coupon RAMADAN50/);

    // Remove and re-apply; then pay. Once payment starts the code is locked.
    await host.post(`/bookings/${id}/coupon`).type('form').send({ _csrf: token, remove: '1' }).expect(303);
    assert.equal((await db.prepare('SELECT total_amount FROM bookings WHERE id = ?').get(id)).total_amount, before.total_amount);
    await host.post(`/bookings/${id}/coupon`).type('form').send({ _csrf: token, code: 'RAMADAN50' }).expect(303);
    const held = await svc.getDetailed(db, id);
    const { orderId } = await checkout.startPayment(db, held, { id: fx.hostId, name: held.host_name, email: held.host_email, phone: held.host_phone });
    await host.post(`/bookings/${id}/coupon`).type('form').send({ _csrf: token, remove: '1' }).expect(303);
    assert.equal((await db.prepare('SELECT discount_amount FROM bookings WHERE id = ?').get(id)).discount_amount, discount);
    assert.equal((await checkout.settleOrder(db, orderId)).state, 'confirmed');
    const paid = await db.prepare('SELECT amount FROM payments WHERE order_id = ?').get(orderId);
    assert.equal(paid.amount, before.total_amount - discount);

    // Once per host: a second booking by the same host is refused.
    const id2 = await svc.createHold(db, { ...fx, eventDate: futureDate(10), guestCount: 20 });
    await host.post(`/bookings/${id2}/coupon`).type('form').send({ _csrf: token, code: 'RAMADAN50' }).expect(303);
    assert.equal((await db.prepare('SELECT coupon_id FROM bookings WHERE id = ?').get(id2)).coupon_id, null);
    r = await admin.get(`/admin/bookings/${id}`).expect(200);
    assert.match(r.text, /Coupon RAMADAN50/);
    r = await admin.get('/admin/coupons').expect(200);
    assert.match(r.text, /1\/2 used/);
  });

  test('analytics shows charts, the funnel and rankings', async () => {
    for (const range of ['30d', '90d', '12m', 'bogus']) {
      const r = await admin.get(`/admin/analytics?range=${range}`).expect(200);
      assert.match(r.text, /Booking funnel/);
      assert.match(r.text, /class="chart"/);
      assert.match(r.text, /Gross bookings/);
      assert.match(r.text, /Fixture Kitchen/);
    }
  });

  test('statements list restaurants, open a statement, export CSV and email it', async () => {
    const month = futureDate(4).slice(0, 7);
    let r = await admin.get(`/admin/statements?month=${month}`).expect(200);
    assert.match(r.text, /Fixture Kitchen/);
    r = await admin.get(`/admin/statements?month=${month}&restaurant=${fx.restaurantId}`).expect(200);
    assert.match(r.text, /Restaurant share/);
    assert.match(r.text, /data-print/);
    r = await admin.get(`/admin/statements.csv?month=${month}&restaurant=${fx.restaurantId}`).expect(200);
    assert.match(r.headers['content-type'], /text\/csv/);
    assert.match(r.text, /^booking,event_date,venue/);
    const token = await csrf(admin, '/admin/statements');
    await admin.post('/admin/statements/send').type('form').send({ _csrf: token, restaurant: fx.restaurantId, month }).expect(303);
    assert.ok(await db.prepare(`SELECT 1 FROM admin_actions WHERE action = 'payout.statement_sent'`).get());
    await admin.get('/admin/statements?restaurant=999999').expect(404);
  });

  describe('with a super admin configured', () => {
    const bcrypt = require('bcryptjs');
    let boss;
    let staffId;
    before(async () => {
      config.superAdminEmail = 'boss@test.local';
      await db.prepare(`INSERT INTO users (name, email, password_hash, role) VALUES ('Boss', 'boss@test.local', ?, 'admin')`).run(bcrypt.hashSync('password123', 4));
      boss = await signin(app, 'boss@test.local');
      staffId = (await db.prepare(`SELECT id FROM users WHERE email = 'admin@test.local'`).get()).id;
    });
    after(() => { config.superAdminEmail = ''; });

    test('ops admins see counts but not money, and cannot open money pages or change roles', async () => {
      let r = await admin.get('/admin/analytics').expect(200);
      assert.doesNotMatch(r.text, /Platform revenue|Gross bookings \(GMV\)/);
      assert.match(r.text, /Confirmed bookings/);
      for (const url of ['/admin/coupons', '/admin/statements']) await admin.get(url).expect(403);
      const token = await csrf(admin, '/admin');
      await admin.post(`/admin/users/${staffId}/role`).type('form').send({ _csrf: token, admin_role: 'finance' }).expect(303);
      assert.equal((await db.prepare('SELECT admin_role FROM users WHERE id = ?').get(staffId)).admin_role, 'ops');
    });

    test('the super admin makes someone Finance, then Support', async () => {
      const token = await csrf(boss, `/admin/users/${staffId}`);
      await boss.post(`/admin/users/${staffId}/role`).type('form').send({ _csrf: token, admin_role: 'finance' }).expect(303);
      await admin.get('/admin/coupons').expect(200);
      assert.match((await admin.get('/admin/analytics')).text, /Platform revenue/);

      await boss.post(`/admin/users/${staffId}/role`).type('form').send({ _csrf: token, admin_role: 'support' }).expect(303);
      await admin.get('/admin/coupons').expect(403);
      const t2 = await csrf(admin, `/admin/restaurants/${fx.restaurantId}`);
      await admin.post(`/admin/restaurants/${fx.restaurantId}/status`).type('form').send({ _csrf: t2, status: 'suspended', note: 'x' }).expect(303);
      assert.equal((await db.prepare('SELECT status FROM restaurants WHERE id = ?').get(fx.restaurantId)).status, 'approved', 'support cannot change restaurants');
      await admin.post('/admin/notes').type('form').send({ _csrf: t2, entity_type: 'restaurant', entity_id: fx.restaurantId, body: 'Support can still write notes' }).expect(303);
      assert.ok(await db.prepare(`SELECT 1 FROM admin_notes WHERE body = 'Support can still write notes'`).get());
      const r = await admin.get(`/admin/users/${staffId}`).expect(200);
      assert.match(r.text, /Support admin/);
      assert.ok(await db.prepare(`SELECT 1 FROM admin_actions WHERE action = 'admin.role'`).get());
    });
  });
});
