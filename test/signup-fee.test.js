'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const config = require('../src/config');
const notify = require('../src/services/notify');
const payments = require('../src/services/payments');
const fees = require('../src/services/fees');
const { makeApp, request, csrf, signinAdmin, seedMarketplace, signin } = require('./helpers');

const redirect = (res) => assert.ok([302, 303].includes(res.status), `expected a redirect, got ${res.status}`);

async function ownerAgent(app, db, fx) {
  await db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(require('bcryptjs').hashSync('password123', 4), fx.ownerId);
  return signin(app, (await db.prepare('SELECT email FROM users WHERE id = ?').get(fx.ownerId)).email);
}

/** Read the newest sign-up code emailed to `email`. */
function lastCode(email) {
  const mail = [...notify.outbox].reverse().find((m) => m.to === email && / is your IftarParty code/.test(m.subject));
  return mail && mail.subject.slice(0, 6);
}

/** Email → password → emailed code, as the new sign-up pages do it. Returns the signed-in agent. */
async function codeSignup(app, email, role) {
  const agent = request.agent(app);
  let token = await csrf(agent, `/signup?role=${role}`);
  await agent.post('/signup/start').type('form').send({ _csrf: token, email, role }).expect(redirect).expect('location', '/signup/password');
  token = await csrf(agent, '/signup/password');
  await agent.post('/signup/password').type('form').send({ _csrf: token, password: 'weak' }).expect(422);
  await agent.post('/signup/password').type('form').send({ _csrf: token, password: 'Iftar2027ok' }).expect(redirect).expect('location', '/signup/code');
  token = await csrf(agent, '/signup/code');
  const code = lastCode(email);
  assert.match(code, /^\d{6}$/);
  const wrong = code === '000000' ? '111111' : '000000';
  await agent.post('/signup/code').type('form').send({ _csrf: token, code: wrong }).expect(422);
  await agent.post('/signup/code').type('form').send({ _csrf: token, code }).expect(redirect).expect('location', '/welcome?start=1');
  return agent;
}

/** Answer one onboarding question; returns the supertest request so callers can chain .expect(). */
function step(agent, fields) {
  const go = (async () => {
    const token = await csrf(agent, `/welcome?step=${fields.step}`);
    return agent.post('/welcome').type('form').send({ _csrf: token, ...fields });
  })();
  const checks = [];
  const chain = {
    expect(...a) { checks.push(a); return chain; },
    then(ok, bad) {
      return go.then((res) => {
        for (const a of checks) {
          if (typeof a[0] === 'function') a[0](res);
          else if (typeof a[0] === 'number') assert.equal(res.status, a[0], res.text.slice(0, 300));
          else if (a[0] === 'location') assert.match(res.headers.location, a[1] instanceof RegExp ? a[1] : new RegExp(`^${a[1].replace(/[.?*+^$()[\]{}|\\]/g, '\\$&')}$`));
        }
        return res;
      }).then(ok, bad);
    },
  };
  return chain;
}

describe('sign-up with an emailed code, then one question per screen', () => {
  test('a host signs up and answers name and phone', async () => {
    const { db, app } = makeApp();
    const agent = await codeSignup(app, 'new.host@example.test', 'host');
    const user = await db.prepare(`SELECT * FROM users WHERE email = 'new.host@example.test'`).get();
    assert.equal(user.role, 'host');
    assert.ok(user.email_verified_at, 'the code proves the address');
    assert.match((await agent.get('/welcome?start=1').expect(200)).text, /Let’s start your journey/);
    assert.match((await agent.get('/welcome').expect(200)).text, /What’s your name\?/);
    await step(agent, { step: 'name', name: 'A' }).expect(422);
    await step(agent, { step: 'name', name: 'Sana Mirza' }).expect(redirect).expect('location', '/welcome?step=phone');
    await step(agent, { step: 'phone', phone: '98765 43210' }).expect(redirect);
    assert.equal((await db.prepare('SELECT phone FROM users WHERE id = ?').get(user.id)).phone, '+919876543210');
    await agent.get('/welcome').expect(redirect);
  });

  test('an existing email is sent to sign in instead', async () => {
    const { db, app } = makeApp();
    await seedMarketplace(db);
    const agent = request.agent(app);
    const token = await csrf(agent, '/signup');
    await agent.post('/signup/start').type('form').send({ _csrf: token, email: 'host@fixture.test', role: 'host' })
      .expect(redirect).expect('location', /^\/login\?email=/);
  });

  test('a restaurant answers every step, pays the onboarding fee and lands on the ready page', async () => {
    const { db, app } = makeApp();
    const agent = await codeSignup(app, 'owner@newcafe.test', 'restaurant');
    await step(agent, { step: 'name', name: 'Ayesha Khan' }).expect(redirect);
    await step(agent, { step: 'phone', phone: '9876512345' }).expect(redirect);
    await step(agent, { step: 'rname', restaurant_name: 'Bawarchi House' }).expect(redirect);
    const kinds = (await agent.get('/welcome?step=kind').expect(200)).text;
    assert.match(kinds, /value="restaurant"/);
    assert.match(kinds, /value="cafe"/);
    assert.doesNotMatch(kinds, /value="banquet"|value="hotel"/, 'only restaurants and cafés are onboarded');
    await step(agent, { step: 'kind', kind: 'banquet' }).expect(422);
    await step(agent, { step: 'kind', kind: 'cafe' }).expect(redirect);
    await step(agent, { step: 'place', city: 'Hyderabad', area: 'Masab Tank' }).expect(redirect);
    await step(agent, { step: 'cuisine', cuisine: ['Hyderabadi', 'Biryani'] }).expect(redirect).expect('location', '/restaurant/fee');

    const r = await db.prepare(`SELECT * FROM restaurants WHERE name = 'Bawarchi House'`).get();
    assert.deepEqual([r.kind, r.city, r.area, r.cuisine, r.status, r.fee_due, r.fee_paid_at], ['cafe', 'Hyderabad', 'Masab Tank', 'Hyderabadi, Biryani', 'pending', 200000, null]);

    const page = (await agent.get('/restaurant/fee').expect(200)).text;
    assert.match(page, /Activate your listing/);
    assert.match(page, /Pay ₹2,000/);
    // Until it's paid, the dashboard asks for it.
    assert.match((await agent.get('/restaurant').expect(200)).text, /Pay the onboarding fee to go live/);

    let token = await csrf(agent, '/restaurant/fee');
    const go = await agent.post('/restaurant/fee').type('form').send({ _csrf: token }).expect(303);
    assert.match(go.headers.location, /^\/restaurant\/fee\/demo\?order=OF-/);
    const orderId = decodeURIComponent(go.headers.location.split('order=')[1]);
    assert.equal(fees.restaurantIdFromOrder(orderId), r.id);
    // Somebody else's order id is refused.
    token = await csrf(agent, go.headers.location);
    await agent.post('/restaurant/fee/demo').type('form').send({ _csrf: token, order_id: 'OF-999-abc' }).expect(303).expect('location', '/restaurant/fee');
    await agent.post('/restaurant/fee/demo').type('form').send({ _csrf: token, order_id: orderId }).expect(303).expect('location', '/welcome/ready?paid=1');

    const paid = await db.prepare('SELECT * FROM restaurants WHERE id = ?').get(r.id);
    assert.ok(paid.fee_paid_at);
    assert.equal((await db.prepare('SELECT status, amount FROM restaurant_fees WHERE order_id = ?').get(orderId)).status, 'paid');
    assert.ok(notify.outbox.some((m) => m.to === 'owner@newcafe.test' && /Payment received: IftarParty onboarding fee/.test(m.subject)));
    assert.match((await agent.get('/welcome/ready?paid=1').expect(200)).text, /onboarding fee paid/);
    await agent.get('/restaurant/fee').expect(redirect).expect('location', '/restaurant');
    assert.doesNotMatch((await agent.get('/restaurant').expect(200)).text, /Pay the onboarding fee/);
    // Settling twice is harmless and sends one receipt.
    await fees.settle(db, orderId);
    assert.equal(notify.outbox.filter((m) => m.to === 'owner@newcafe.test' && /Payment received/.test(m.subject)).length, 1);

    const admin = await signinAdmin(app, db);
    assert.match((await admin.get(`/admin/restaurants/${r.id}`).expect(200)).text, /Onboarding fee \(₹2,000\):\s*<strong class="ok">paid/);
  });
});

describe('onboarding fee: gateway, webhook and admin', () => {
  test('a Cashfree webhook for an OF- order marks the fee paid after re-fetching the order', async (t) => {
    const { db, app } = makeApp();
    const fx = await seedMarketplace(db);
    await db.prepare('UPDATE restaurants SET fee_due = 200000 WHERE id = ?').run(fx.restaurantId);
    const orderId = fees.newOrderId(fx.restaurantId);
    await db.prepare(`INSERT INTO restaurant_fees (restaurant_id, provider, order_id, amount, currency) VALUES (?, 'cashfree', ?, 200000, 'INR')`).run(fx.restaurantId, orderId);

    const saved = { ...config.cashfree };
    Object.assign(config.cashfree, { appId: 'app', secretKey: 'secret' });
    t.after(() => Object.assign(config.cashfree, saved));
    t.mock.method(payments, 'getOrder', async () => ({ status: 'PAID', amount: 200000, currency: 'INR', ref: 'cf_1' }));
    t.mock.method(payments, 'createOrder', async () => { throw new Error('not used'); });

    const body = JSON.stringify({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: orderId } } });
    const ts = String(Date.now());
    const sig = crypto.createHmac('sha256', 'secret').update(ts + body).digest('base64');
    await request(app).post('/webhooks/cashfree').set('content-type', 'application/json')
      .set('x-webhook-timestamp', ts).set('x-webhook-signature', sig).send(body).expect(200);
    assert.ok((await db.prepare('SELECT fee_paid_at FROM restaurants WHERE id = ?').get(fx.restaurantId)).fee_paid_at);
    assert.equal((await db.prepare('SELECT provider_ref FROM restaurant_fees WHERE order_id = ?').get(orderId)).provider_ref, 'cf_1');
  });

  test('an underpaid order does not count', async (t) => {
    const { db } = makeApp();
    const fx = await seedMarketplace(db);
    await db.prepare('UPDATE restaurants SET fee_due = 200000 WHERE id = ?').run(fx.restaurantId);
    const orderId = fees.newOrderId(fx.restaurantId);
    await db.prepare(`INSERT INTO restaurant_fees (restaurant_id, provider, order_id, amount, currency) VALUES (?, 'cashfree', ?, 200000, 'INR')`).run(fx.restaurantId, orderId);
    t.mock.method(payments, 'getOrder', async () => ({ status: 'PAID', amount: 100, currency: 'INR', ref: 'x' }));
    assert.equal((await fees.settle(db, orderId)).state, 'mismatch');
    assert.equal((await db.prepare('SELECT fee_paid_at FROM restaurants WHERE id = ?').get(fx.restaurantId)).fee_paid_at, null);
  });

  test('restaurants listed before the fee owe nothing; an admin can waive it', async () => {
    const { db, app } = makeApp();
    const fx = await seedMarketplace(db);
    const owner = await ownerAgent(app, db, fx);
    await owner.get('/restaurant/fee').expect(redirect).expect('location', '/restaurant');

    await db.prepare('UPDATE restaurants SET fee_due = 200000 WHERE id = ?').run(fx.restaurantId);
    const admin = await signinAdmin(app, db);
    assert.match((await admin.get('/admin/restaurants').expect(200)).text, /Fee unpaid/);
    const token = await csrf(admin, `/admin/restaurants/${fx.restaurantId}`);
    await admin.post(`/admin/restaurants/${fx.restaurantId}/fee-waive`).type('form').send({ _csrf: token }).expect(redirect);
    assert.equal((await db.prepare('SELECT fee_waived FROM restaurants WHERE id = ?').get(fx.restaurantId)).fee_waived, 1);
    await owner.get('/restaurant/fee').expect(redirect);
    assert.ok(await db.prepare(`SELECT 1 FROM admin_actions WHERE action = 'restaurant.fee_waive'`).get());
  });
});

describe('restaurant workspace pages', () => {
  test('venues, menus, extras, calendar and the bookings CSV', async () => {
    const { db, app } = makeApp();
    const fx = await seedMarketplace(db);
    const owner = await ownerAgent(app, db, fx);
    const dash = (await owner.get('/restaurant').expect(200)).text;
    assert.match(dash, /Next 14 nights/);
    assert.match(dash, /class="rx-nav"/);
    assert.match((await owner.get('/restaurant/venues').expect(200)).text, /Fixture Venue/);
    assert.match((await owner.get('/restaurant/menus').expect(200)).text, /Fixture Menu/);
    await owner.get('/restaurant/addons').expect(200);
    const cal = (await owner.get('/restaurant/calendar?m=2030-02').expect(200)).text;
    assert.match(cal, /February 2030/);
    assert.match(cal, /href="\?m=2030-03"/);
    const csv = await owner.get('/restaurant/bookings.csv').expect(200);
    assert.match(csv.headers['content-type'], /text\/csv/);
    assert.match(csv.text, /^Booking,Date,Arrival,Party,Host/);
  });

  test('the venue page calendar greys out nights the restaurant closed', async () => {
    const { db, app } = makeApp();
    const fx = await seedMarketplace(db);
    const { futureDate } = require('./helpers');
    const day = futureDate(20);
    await db.prepare('INSERT INTO closed_dates (restaurant_id, venue_id, date) VALUES (?, NULL, ?)').run(fx.restaurantId, day);
    const page = (await request(app).get(`/venues/${fx.venueId}`).expect(200)).text;
    assert.match(page, new RegExp(`data-availability data-closed="${day}"`));
  });
});
