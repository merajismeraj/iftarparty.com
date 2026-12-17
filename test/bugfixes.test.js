'use strict';
const { describe, test, before, mock } = require('node:test');
const assert = require('node:assert/strict');
const { makeApp, request, csrf, futureDate, seedMarketplace, signin, signupRestaurant } = require('./helpers');
const { createApp } = require('../src/create-app');
const svc = require('../src/services/bookings');
const checkout = require('../src/services/checkout');
const sessions = require('../src/services/sessions');
const sunset = require('../src/services/sunset');

describe('Iftar and Dinner at one venue on the same night', () => {
  const { db } = makeApp();
  let fx;
  let dinnerMenu;
  let otherHost;
  before(async () => {
    fx = await seedMarketplace(db);
    dinnerMenu = Number((await db.prepare(`INSERT INTO menus (restaurant_id, meal, name, items, price_per_person) VALUES (?, 'dinner', 'Nihari Dinner', 'Nihari', 80000)`)
      .run(fx.restaurantId)).lastInsertRowid);
    otherHost = Number((await db.prepare(`INSERT INTO users (name, email, phone, password_hash, role) VALUES ('Sana Sheikh', 'sana@fixture.test', '+919800066666', 'x', 'host')`)
      .run()).lastInsertRowid);
  });

  const pay = async (id) => {
    const b = await svc.getDetailed(db, id);
    const { orderId } = await checkout.startPayment(db, b, { id: b.host_id, name: b.host_name, email: b.host_email, phone: b.host_phone });
    return checkout.settleOrder(db, orderId);
  };

  test('two hosts can both pay and both bookings are confirmed', async () => {
    const date = futureDate(40);
    const iftar = await svc.createHold(db, { venueId: fx.venueId, menuId: fx.menuId, hostId: fx.hostId, eventDate: date, guestCount: 20, session: 'iftar' });
    const dinner = await svc.createHold(db, { venueId: fx.venueId, menuId: dinnerMenu, hostId: otherHost, eventDate: date, guestCount: 20, session: 'dinner' });
    assert.equal((await pay(iftar)).state, 'confirmed');
    assert.equal((await pay(dinner)).state, 'confirmed');
    const rows = await db.prepare(`SELECT session, status FROM bookings WHERE venue_id = ? AND event_date = ? ORDER BY id`).all(fx.venueId, date);
    assert.deepEqual(rows, [{ session: 'iftar', status: 'confirmed' }, { session: 'dinner', status: 'confirmed' }]);
  });

  test('an overlapping payment that lands after its hold lapsed is still refused and refunded', async () => {
    const date = futureDate(41);
    const late = await svc.createHold(db, { venueId: fx.venueId, menuId: fx.menuId, hostId: otherHost, eventDate: date, guestCount: 20, session: 'iftar' });
    const b = await svc.getDetailed(db, late);
    const { orderId } = await checkout.startPayment(db, b, { id: otherHost, name: b.host_name, email: b.host_email, phone: b.host_phone });
    await db.prepare(`UPDATE bookings SET hold_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?`).run(late);
    const taken = await svc.createHold(db, { venueId: fx.venueId, menuId: fx.menuId, hostId: fx.hostId, eventDate: date, guestCount: 20, session: 'iftar' });
    assert.equal((await pay(taken)).state, 'confirmed');
    assert.equal((await checkout.settleOrder(db, orderId)).state, 'conflict_refunded');
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM bookings WHERE venue_id = ? AND event_date = ? AND status = ?').get(fx.venueId, date, 'confirmed')).n, 1);
  });
});

describe('dates follow Indian time, not the server clock', () => {
  test('just after midnight IST it is already the next day', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-16T19:00:00Z') }); // 00:30 IST on the 17th
    assert.equal(svc.todayISO(), '2026-12-17');
    assert.equal(sessions.nowIST().date, svc.todayISO());
  });
  test('late evening IST is still the same day', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-17T18:00:00Z') }); // 23:30 IST on the 17th
    assert.equal(svc.todayISO(), '2026-12-17');
  });
});

describe('Iftar times outside the known cities', () => {
  test('city names are matched loosely and many more cities are known', () => {
    for (const c of ['Guwahati', 'Banjara Hills, Hyderabad', 'Hyderabad, Telangana', 'new delhi 110001', 'Calicut', 'Malegaon']) {
      assert.ok(sunset.isKnownCity(c), c);
    }
    assert.equal(sunset.isKnownCity('Atlantis'), false);
    // Guwahati's sunset is about an hour before Hyderabad's: the old fallback was that far off.
    assert.ok(sunset.maghrib('2027-02-15', 'Hyderabad') - sunset.maghrib('2027-02-15', 'Guwahati') > 50);
  });

  test("a restaurant's own coordinates set its Iftar time", () => {
    const venue = { dinner_start: '21:30', dinner_minutes: 120, latitude: 26.1445, longitude: 91.7362 };
    const [iftar] = sessions.windows(venue, 'Some Village', '2027-02-15', 90);
    assert.equal(iftar.maghrib, sessions.toHHMM(sunset.maghrib('2027-02-15', 'Guwahati')));
  });

  test('restaurants see a warning for an unknown city and can save a map location', async () => {
    const { app, db } = makeApp();
    const owner = await signupRestaurant(app);
    await db.prepare(`UPDATE restaurants SET city = 'Atlantis'`).run();
    assert.match((await owner.get('/restaurant').expect(200)).text, /don’t recognise the city “Atlantis”/);

    const token = await csrf(owner, '/restaurant/profile');
    const save = (location) => owner.post('/restaurant/profile').type('form').send({ _csrf: token, name: 'Noor Mahal', city: 'Atlantis', location });
    assert.match((await save('somewhere').expect(422)).text, /Map location should be latitude, longitude/);
    await save('26.1445, 91.7362').expect(303);
    const r = await db.prepare('SELECT latitude, longitude FROM restaurants').get();
    assert.deepEqual(r, { latitude: 26.1445, longitude: 91.7362 });
    assert.doesNotMatch((await owner.get('/restaurant').expect(200)).text, /don’t recognise the city/);
    assert.match((await owner.get('/restaurant/profile').expect(200)).text, /value="26.1445, 91.7362"/);
    await save('').expect(303);
    assert.deepEqual(await db.prepare('SELECT latitude, longitude FROM restaurants').get(), { latitude: null, longitude: null });
  });

  test('the venue page uses the coordinates for its session times', async () => {
    const { app, db } = makeApp();
    const fx = await seedMarketplace(db);
    await db.prepare(`UPDATE restaurants SET city = 'Atlantis', latitude = 26.1445, longitude = 91.7362 WHERE id = ?`).run(fx.restaurantId);
    const date = futureDate(30);
    const json = (await request(app).get(`/api/venues/${fx.venueId}/availability?date=${date}`).expect(200)).body;
    assert.equal(json.maghrib, sessions.toHHMM(sunset.maghrib(date, 'Guwahati')));
  });
});

describe('sign-in and sign-up limits are shared by every server instance', () => {
  const login = async (app, email, password, status) => {
    const agent = request.agent(app);
    const token = await csrf(agent);
    return agent.post('/login').type('form').send({ _csrf: token, email, password }).expect(status);
  };

  test('wrong passwords for one account are limited across instances, and a success resets the count', async () => {
    const { db, app } = makeApp();
    const second = createApp(db); // another instance, same database
    await seedMarketplace(db);
    for (let i = 0; i < 9; i++) await login(i % 2 ? second : app, 'host@fixture.test', 'wrong', 401);
    await login(second, 'host@fixture.test', 'password123', 303); // 10th attempt, correct: allowed and resets
    for (let i = 0; i < 10; i++) await login(i % 2 ? second : app, 'host@fixture.test', 'wrong', 401);
    const blocked = await login(second, 'host@fixture.test', 'password123', 429);
    assert.match(blocked.text, /Too many attempts/);
  });

  test('many failed logins from one IP block further attempts on other accounts', async () => {
    const { db, app } = makeApp();
    await seedMarketplace(db);
    for (let i = 0; i < 30; i++) await login(app, `nobody${i}@fixture.test`, 'wrong', 401);
    await login(app, 'host@fixture.test', 'password123', 429);
  });

  test('successful logins from a shared IP are not limited', async () => {
    const { db, app } = makeApp();
    await seedMarketplace(db);
    for (let i = 0; i < 15; i++) await login(app, 'host@fixture.test', 'password123', 303);
  });

  test('sign-ups are limited per IP', async () => {
    const { app } = makeApp();
    const signup = async (i, status) => {
      const agent = request.agent(app);
      const token = await csrf(agent, '/signup');
      return agent.post('/signup').type('form').send({ _csrf: token, role: 'host', name: 'Test Host', email: `h${i}@x.test`, phone: `98765${String(i).padStart(5, '0')}`, password: 'password123' }).expect(status);
    };
    for (let i = 0; i < 10; i++) await signup(i, 303);
    assert.match((await signup(10, 429)).text, /Too many sign-ups/);
  });

  test('stored keys are hashes, not emails or IPs', async () => {
    const { db, app } = makeApp();
    await login(app, 'someone@private.test', 'wrong', 401);
    const keys = (await db.prepare('SELECT key FROM rate_limits').all()).map((r) => r.key).join(' ');
    assert.doesNotMatch(keys, /someone|private|127\.0\.0\.1|::/);
  });
});
