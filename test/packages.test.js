'use strict';
const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const { makeApp, csrf, futureDate, seedMarketplace, signin, request } = require('./helpers');

describe('budget / tier packages with dish choices', () => {
  const { db, app } = makeApp();
  let fx;
  let owner;
  let host;
  let silver;
  let gold;
  const dish = async (name) => (await db.prepare('SELECT id FROM dishes WHERE name = ?').get(name)).id;

  before(async () => {
    fx = await seedMarketplace(db);
    const bcrypt = require('bcryptjs');
    await db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync('password123', 4), fx.ownerId);
    owner = await signin(app, (await db.prepare('SELECT email FROM users WHERE id = ?').get(fx.ownerId)).email);
    host = await signin(app, 'host@fixture.test');
  });

  test('restaurant builds a dish catalogue', async () => {
    const add = async (name, course, diet = 'non-veg') => {
      const token = await csrf(owner, '/restaurant/dishes');
      await owner.post('/restaurant/dishes').type('form').send({ _csrf: token, name, course, diet }).expect(303);
    };
    for (const [n, c, d] of [['Chicken samosa', 'starters'], ['Paneer tikka', 'starters', 'veg'], ['Chicken 65', 'starters'],
      ['Galouti kebab', 'starters'], ['Phirni', 'desserts', 'veg'], ['Kheer', 'desserts', 'veg'], ['Mutton haleem', 'mains']]) await add(n, c, d);
    const token = await csrf(owner, '/restaurant/dishes');
    await owner.post('/restaurant/dishes').type('form').send({ _csrf: token, name: 'Mystery', course: 'appetisers' }).expect(303);
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM dishes').get()).n, 7);
    assert.match((await owner.get('/restaurant/dishes')).text, /Galouti kebab/);
  });

  test('package definitions are validated', async () => {
    let token = await csrf(owner, '/restaurant/menus/new?kind=package');
    let res = await owner.post('/restaurant/menus').type('form').send({ _csrf: token, kind: 'package', name: 'Empty', price_per_person: '700' }).expect(422);
    assert.match(res.text, /at least one course/);
    token = await csrf(owner, '/restaurant/menus/new?kind=package');
    res = await owner.post('/restaurant/menus').type('form').send({
      _csrf: token, kind: 'package', name: 'Too greedy', price_per_person: '700', choose_starters: '3', dishes_starters: [await dish('Chicken samosa'), await dish('Paneer tikka')],
    }).expect(422);
    assert.match(res.text, /tick at least 3 eligible dishes/);
  });

  test('a package must allow at least the minimum number of dishes', async () => {
    const token = await csrf(owner, '/restaurant/menus/new?kind=package');
    const res = await owner.post('/restaurant/menus').type('form').send({
      _csrf: token, kind: 'package', name: 'Mini', price_per_person: '500',
      choose_starters: '2', dishes_starters: [await dish('Chicken samosa'), await dish('Paneer tikka')],
      choose_desserts: '1', dishes_desserts: [await dish('Phirni')],
    }).expect(422);
    assert.match(res.text, /at least 4 dishes in total, but this package only allows 3/);
  });

  test('Silver and Gold tiers with different eligible dishes', async () => {
    let token = await csrf(owner, '/restaurant/menus/new?kind=package');
    await owner.post('/restaurant/menus').type('form').send({
      _csrf: token, kind: 'package', name: 'Silver Package', price_per_person: '700', min_pax: '10', diet: 'mixed',
      choose_starters: '2', dishes_starters: [await dish('Chicken samosa'), await dish('Paneer tikka'), await dish('Chicken 65')],
      choose_desserts: '2', dishes_desserts: [await dish('Phirni'), await dish('Kheer')],
      choose_mains: '0', dishes_mains: [await dish('Mutton haleem')], // 0 = course not included
    }).expect(303);
    token = await csrf(owner, '/restaurant/menus/new?kind=package');
    await owner.post('/restaurant/menus').type('form').send({
      _csrf: token, kind: 'package', name: 'Gold Package', price_per_person: '1000', min_pax: '10', diet: 'mixed',
      choose_starters: '3', dishes_starters: [await dish('Chicken samosa'), await dish('Paneer tikka'), await dish('Chicken 65'), await dish('Galouti kebab')],
      choose_mains: '1', dishes_mains: [await dish('Mutton haleem')],
      choose_desserts: '2', dishes_desserts: [await dish('Phirni'), await dish('Kheer')],
    }).expect(303);
    silver = await db.prepare(`SELECT * FROM menus WHERE name = 'Silver Package'`).get();
    gold = await db.prepare(`SELECT * FROM menus WHERE name = 'Gold Package'`).get();
    assert.equal(silver.kind, 'package');
    assert.deepEqual((await db.prepare('SELECT course, choose FROM menu_rules WHERE menu_id = ? ORDER BY course').all(silver.id)).map((r) => `${r.course}:${r.choose}`), ['desserts:2', 'starters:2']);

    const page = await request(app).get(`/venues/${fx.venueId}`).expect(200);
    assert.match(page.text, /Choose 2 starters · 2 desserts/);
    assert.match(page.text, /minimum 4 dishes/);
    assert.match(page.text, /Choose 3 starters · 1 main · 2 desserts/);
    assert.match(page.text, new RegExp(`data-picker-for="${gold.id}"`));
    const dash = await owner.get('/restaurant/menus').expect(200);
    assert.match(dash.text, /2 starters · 2 desserts/);
  });

  async function reserve(menuId, dishIds, date) {
    const token = await csrf(host, `/venues/${fx.venueId}`);
    const res = await host.post(`/venues/${fx.venueId}/reserve`).type('form')
      .send({ _csrf: token, date, guests: '20', menu_id: String(menuId), dish_ids: dishIds.map(String) }).expect(303);
    const m = res.headers.location.match(/^\/bookings\/(\d+)\/checkout/);
    return { id: m ? Number(m[1]) : null, location: res.headers.location };
  }

  test('host picks dishes within the quota; anything else is refused', async () => {
    const date = futureDate(30);
    let r = await reserve(silver.id, [await dish('Chicken samosa'), await dish('Paneer tikka'), await dish('Chicken 65'), await dish('Phirni')], date);
    assert.equal(r.id, null, 'three starters on a two-starter package');
    assert.match(r.location, /dish=/, 'picks are kept on the error redirect');
    r = await reserve(silver.id, [await dish('Galouti kebab'), await dish('Chicken samosa'), await dish('Phirni'), await dish('Kheer')], date);
    assert.equal(r.id, null, 'Gold-only dish on Silver');
    r = await reserve(silver.id, [await dish('Chicken samosa'), await dish('Paneer tikka'), await dish('Chicken 65')].slice(0, 2), date);
    assert.equal(r.id, null, 'dessert missing');
    r = await reserve(silver.id, [await dish('Chicken samosa'), await dish('Paneer tikka'), await dish('Kheer')], date);
    assert.equal(r.id, null, 'only 3 dishes – below the minimum of 4');
    const flash = await host.get(r.location);
    assert.match(flash.text, /pick at least 4 dishes in total/);

    r = await reserve(silver.id, [await dish('Chicken samosa'), await dish('Paneer tikka'), await dish('Kheer'), await dish('Phirni')], date);
    assert.ok(r.id);
    const b = await db.prepare('SELECT * FROM bookings WHERE id = ?').get(r.id);
    assert.equal(b.price_per_person, 70000);
    const picks = (await db.prepare('SELECT name, course FROM booking_dishes WHERE booking_id = ? ORDER BY course, name').all(r.id)).map((x) => `${x.course}:${x.name}`);
    assert.deepEqual(picks, ['desserts:Kheer', 'desserts:Phirni', 'starters:Chicken samosa', 'starters:Paneer tikka']);
    const checkout = await host.get(`/bookings/${r.id}/checkout`).expect(200);
    assert.match(checkout.text, /Starters:<\/span> Chicken samosa, Paneer tikka/);
  });

  test('set menus still book without dish picks', async () => {
    const r = await reserve(fx.menuId, [await dish('Phirni')], futureDate(31));
    assert.ok(r.id);
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM booking_dishes WHERE booking_id = ?').get(r.id)).n, 0);
  });

  test('host can change dishes until 2 days before, then the menu is final', async () => {
    const { paidBooking } = require('./helpers');
    const id = await paidBooking(db, { ...fx, menuId: gold.id, date: futureDate(20), dishIds: [] }).catch(() => null);
    assert.equal(id, null, 'package booking without picks is refused by the service too');
    const svc = require('../src/services/bookings');
    const bid = await svc.createHold(db, { venueId: fx.venueId, menuId: gold.id, hostId: fx.hostId, eventDate: futureDate(20), guestCount: 20,
      dishIds: [await dish('Chicken samosa'), await dish('Paneer tikka'), await dish('Chicken 65'), await dish('Mutton haleem'), await dish('Phirni'), await dish('Kheer')] });
    await db.prepare(`UPDATE bookings SET status = 'confirmed', payment_ref = 'x' WHERE id = ?`).run(bid);

    const party = await host.get(`/bookings/${bid}`).expect(200);
    assert.match(party.text, /Change dishes/);
    let token = await csrf(host, `/bookings/${bid}/menu`);
    await host.post(`/bookings/${bid}/menu`).type('form').send({ _csrf: token, dish_ids: [await dish('Galouti kebab'), await dish('Chicken 65'), await dish('Paneer tikka'), await dish('Mutton haleem'), await dish('Kheer')].map(String) }).expect(303);
    assert.deepEqual((await db.prepare(`SELECT name FROM booking_dishes WHERE booking_id = ? AND course = 'starters' ORDER BY name`).all(bid)).map((x) => x.name),
      ['Chicken 65', 'Galouti kebab', 'Paneer tikka']);
    token = await csrf(host, `/bookings/${bid}/menu`);
    await host.post(`/bookings/${bid}/menu`).type('form').send({ _csrf: token, dish_ids: [await dish('Kheer')].map(String) }).expect(422);

    await db.prepare(`UPDATE bookings SET event_date = to_char((now() AT TIME ZONE 'utc')::date + 1, 'YYYY-MM-DD') WHERE id = ?`).run(bid);
    await host.get(`/bookings/${bid}/menu`).expect(302);
    token = await csrf(host, '/my-parties');
    await host.post(`/bookings/${bid}/menu`).type('form').send({ _csrf: token, dish_ids: [await dish('Chicken samosa')].map(String) }).expect(303);
    assert.equal((await db.prepare(`SELECT COUNT(*) n FROM booking_dishes WHERE booking_id = ? AND name = 'Galouti kebab'`).get(bid)).n, 1, 'unchanged after cutoff');
    assert.doesNotMatch((await host.get(`/bookings/${bid}`)).text, /Change dishes/);
  });

  test('unavailable dishes disappear from packages but stay on existing bookings', async () => {
    const token = await csrf(owner, '/restaurant/dishes');
    await owner.post(`/restaurant/dishes/${await dish('Galouti kebab')}/toggle`).type('form').send({ _csrf: token }).expect(303);
    const page = await request(app).get(`/venues/${fx.venueId}`);
    assert.doesNotMatch(page.text, /Galouti kebab/);
    assert.equal((await db.prepare(`SELECT COUNT(*) n FROM booking_dishes WHERE name = 'Galouti kebab'`).get()).n, 1);
  });

  test('search: dish names inside packages, per-guest and total budgets', async () => {
    const listed = async (qs) => new RegExp(`href="/venues/${fx.venueId}[?"]`).test((await request(app).get(`/search?${qs}`)).text);
    assert.ok(await listed('menu=paneer+tikka'), 'dish inside a package');
    assert.ok(!(await listed('menu=galouti')), 'unavailable dish no longer matches');
    assert.ok(await listed('budget=500&budget_type=guest'), 'set menu at ₹500 fits');
    assert.ok(!(await listed('budget=400&budget_type=guest')));
    // 20 guests × ₹500 + ₹1,000 venue = ₹11,000 + 5% = ₹11,550
    assert.ok(await listed('guests=20&budget=11550&budget_type=total'));
    assert.ok(!(await listed('guests=20&budget=11549&budget_type=total')));
    const res = await request(app).get('/search?budget=11550&budget_type=total');
    assert.match(res.text, /Add the number of guests/);
    const card = await request(app).get('/search?guests=20&budget=15000&budget_type=total');
    assert.match(card.text, /≈ ₹11,550 for 20/);
  });

  test('venue page marks each menu and package against the budget', async () => {
    const page = await request(app).get(`/venues/${fx.venueId}?guests=20&budget=15000&budget_type=total`).expect(200);
    // Silver: 20×700+1000 = 15,000 + 5% = 15,750 → over by 750. Set menu fits.
    assert.match(page.text, /Over budget by ₹750/);
    assert.match(page.text, /Within budget/);
    assert.match(page.text, /data-budget="1500000" data-budget-type="total"/);
  });

  test('guests see the chosen dishes on their invitation', async () => {
    const bid = (await db.prepare(`SELECT booking_id FROM booking_dishes WHERE name = 'Galouti kebab'`).get()).booking_id;
    const invites = require('../src/services/invites');
    const token = invites.newToken();
    await db.prepare(`INSERT INTO guests (booking_id, name, email, rsvp_token) VALUES (?, 'Guest', 'g@x.test', ?)`).run(bid, token);
    const page = await request(app).get(`/rsvp/${token}`).expect(200);
    assert.match(page.text, /Galouti kebab/);
  });

  test('admins can change the minimum; packages that can no longer reach it are hidden', async () => {
    const { signinAdmin } = require('./helpers');
    const admin = await signinAdmin(app, db);
    let token = await csrf(admin, '/admin/settings');
    await admin.post('/admin/settings').type('form').send({ _csrf: token, platform_fee_percent: '5', min_package_dishes: '0' }).expect(422);
    token = await csrf(admin, '/admin/settings');
    await admin.post('/admin/settings').type('form').send({ _csrf: token, platform_fee_percent: '5', min_package_dishes: '5' }).expect(303);
    // Silver allows 2 + 2 = 4 picks → hidden; Gold allows 3 + 1 + 2 = 6 (one starter is unavailable → 3 starters still possible) → shown.
    const page = await request(app).get(`/venues/${fx.venueId}`);
    assert.doesNotMatch(page.text, /Silver Package/);
    assert.match(page.text, /Gold Package/);
    assert.match(page.text, /minimum 5 dishes/);
    token = await csrf(admin, '/admin/settings');
    await admin.post('/admin/settings').type('form').send({ _csrf: token, platform_fee_percent: '5', min_package_dishes: '4' }).expect(303);
  });
});
