'use strict';
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const config = require('../src/config');
const { makeApp, csrf, signin, signinAdmin, seedMarketplace, paidBooking, futureDate } = require('./helpers');

describe('payouts and financial data: super admin only', () => {
  const { db, app } = makeApp();
  let ops; // a regular admin
  let boss; // the super admin
  let fx;
  let bookingId;

  before(async () => {
    config.superAdminEmail = 'boss@test.local';
    ops = await signinAdmin(app, db);
    await db.prepare(`INSERT INTO users (name, email, password_hash, role) VALUES ('Boss', 'boss@test.local', ?, 'admin')`).run(bcrypt.hashSync('password123', 4));
    boss = await signin(app, 'boss@test.local');
    fx = await seedMarketplace(db);
    await db.prepare(`UPDATE restaurants SET payout_upi = 'fixture@okicici', payout_account = '123456789012' WHERE id = ?`).run(fx.restaurantId);
    bookingId = await paidBooking(db, { ...fx, date: futureDate(10) });
  });
  after(() => { config.superAdminEmail = ''; });

  test('other admins can’t open payouts, exports or backups', async () => {
    for (const path of ['/admin/payouts', '/admin/payouts.csv', '/admin/bookings.csv', '/admin/backup']) {
      await ops.get(path).expect(403);
      await boss.get(path).expect(200);
    }
    const token = await csrf(ops, '/admin');
    await ops.post('/admin/payouts').type('form').send({ _csrf: token, restaurant_id: fx.restaurantId, reference: 'X' }).expect(403);
  });

  test('revenue, payout details and the payment ledger are hidden from other admins', async () => {
    const overview = (await ops.get('/admin').expect(200)).text;
    assert.doesNotMatch(overview, /Platform revenue|Gross bookings|href="\/admin\/payouts"/);
    assert.match((await boss.get('/admin').expect(200)).text, /Platform revenue/);

    const restaurant = (await ops.get(`/admin/restaurants/${fx.restaurantId}`).expect(200)).text;
    assert.doesNotMatch(restaurant, /123456789012|fixture@okicici/);
    assert.match(restaurant, /Payout details: on file/);
    assert.match((await boss.get(`/admin/restaurants/${fx.restaurantId}`)).text, /123456789012/);

    const booking = (await ops.get(`/admin/bookings/${bookingId}`).expect(200)).text;
    assert.doesNotMatch(booking, /Payments ledger|Restaurant share|Full refund/);
    assert.match(booking, /Ask the super admin to cancel it/);
    assert.match((await boss.get(`/admin/bookings/${bookingId}`)).text, /Payments ledger/);
  });

  test('other admins can’t cancel a paid booking (refund) or change the platform fee', async () => {
    let token = await csrf(ops, `/admin/bookings/${bookingId}`);
    await ops.post(`/admin/bookings/${bookingId}/cancel`).type('form').send({ _csrf: token, reason: 'Test', refund: 'full' }).expect(303);
    assert.equal((await db.prepare('SELECT status FROM bookings WHERE id = ?').get(bookingId)).status, 'confirmed');

    const settings = require('../src/services/settings');
    const before = await settings.feePercent(db);
    token = await csrf(ops, '/admin/settings');
    await ops.post('/admin/settings').type('form').send({ _csrf: token, platform_fee_percent: '25', included_minutes: '90' }).expect(303);
    assert.equal(await settings.feePercent(db), before);
  });

  test('managing a listing: no payouts tab or bank details for other admins, and saving keeps them', async () => {
    let token = await csrf(ops, `/admin/restaurants/${fx.restaurantId}`);
    await ops.post(`/admin/restaurants/${fx.restaurantId}/manage`).type('form').send({ _csrf: token }).expect(303);
    await ops.get('/restaurant/payouts').expect(403);
    const profile = (await ops.get('/restaurant/profile').expect(200)).text;
    assert.doesNotMatch(profile, /123456789012/);
    token = await csrf(ops, '/restaurant/profile');
    await ops.post('/restaurant/profile').type('form').send({ _csrf: token, name: 'Fixture Kitchen', city: 'Mumbai', area: 'Kurla', payout_account: '' }).expect(303);
    assert.equal((await db.prepare('SELECT payout_account FROM restaurants WHERE id = ?').get(fx.restaurantId)).payout_account, '123456789012');
  });

  test('the super admin can’t be removed by another admin', async () => {
    const id = (await db.prepare(`SELECT id FROM users WHERE email = 'boss@test.local'`).get()).id;
    const token = await csrf(ops, '/admin/users');
    await ops.post(`/admin/users/${id}/revoke-admin`).type('form').send({ _csrf: token }).expect(303);
    assert.equal((await db.prepare('SELECT role FROM users WHERE id = ?').get(id)).role, 'admin');
  });
});
