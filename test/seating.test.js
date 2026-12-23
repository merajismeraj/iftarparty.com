'use strict';
const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const { makeApp, csrf, futureDate, seedMarketplace, signin, request, PNG } = require('./helpers');
const seating = require('../src/services/seating');
const money = require('../src/services/money');

describe('seating rules', () => {
  test('halls seat one party if it fits; tables combine for bigger groups', () => {
    const hall = { kind: 'hall', seats: 40, quantity: 2 };
    const table = { kind: 'table', seats: 6, quantity: 10 };
    assert.equal(seating.needed(hall, 40), 1);
    assert.equal(seating.needed(hall, 41), null);
    assert.equal(seating.needed(table, 22), 4);
    assert.equal(seating.needed(table, 61), null, 'more than all ten tables');
  });

  test('form rows: blanks skipped, values validated, fees in paise', () => {
    const { rows, errors } = seating.parseRows([
      { kind: 'hall', label: 'Family hall', seats: '40', quantity: '2', fee: '5000' },
      { kind: 'table', label: '', seats: '', quantity: '' },
      { kind: 'nonsense', label: 'Table for 6', seats: '6', quantity: '10', fee: '' },
    ], money.toMinor);
    assert.deepEqual(errors, []);
    assert.deepEqual(rows.map((r) => [r.kind, r.label, r.seats, r.quantity, r.fee]), [['hall', 'Family hall', 40, 2, 500000], ['table', 'Table for 6', 6, 10, 0]]);
    assert.ok(seating.parseRows([{ label: 'X', seats: '0', quantity: '9999' }], money.toMinor).errors.length >= 2);
  });
});

describe('shared venues: halls and tables', () => {
  const { db, app } = makeApp();
  let fx;
  let hall;
  let tables;
  let host;
  let other;
  const reserve = async (agent, body) => {
    const token = await csrf(agent, `/venues/${fx.venueId}`);
    const res = await agent.post(`/venues/${fx.venueId}/reserve`).type('form').send({ _csrf: token, menu_id: fx.menuId, ...body }).expect(303);
    return Number((res.headers.location.match(/bookings\/(\d+)/) || [])[1]) || null;
  };

  before(async () => {
    fx = await seedMarketplace(db);
    await seating.saveRows(db, fx.venueId, [
      { kind: 'hall', label: 'Family hall', seats: 40, quantity: 1, fee: 300000 },
      { kind: 'table', label: 'Table for 6', seats: 6, quantity: 5, fee: 0 },
    ]);
    [hall, tables] = await seating.units(db, fx.venueId);
    host = await signin(app, 'host@fixture.test');
    await seedMarketplace(db, { hostEmail: 'h2@fixture.test' });
    other = await signin(app, 'h2@fixture.test');
  });

  test('the venue page lists seating with what is left', async () => {
    const page = (await request(app).get(`/venues/${fx.venueId}?date=${futureDate(30)}&guests=20`).expect(200)).text;
    assert.match(page, /<legend>Seating<\/legend>/);
    assert.match(page, new RegExp(`name="unit_id" value="${hall.id}"[^>]*data-kind="hall" data-seats="40" data-qty="1" data-fee="300000"`));
    assert.match(page, /1 of 1 free/);
    assert.match(page, /5 of 5 tables free/);
    assert.match(page, /Table for 6 · 5 × 6 seats/);
  });

  test('several parties share the venue; tables are counted, halls are whole', async () => {
    const date = futureDate(31);
    const a = await reserve(host, { date, guests: '20', unit_id: hall.id });
    const b = await reserve(other, { date, guests: '13', unit_id: tables.id }); // 3 tables
    assert.ok(a && b, 'hall and tables booked the same evening');
    const ba = await db.prepare('SELECT unit_id, unit_qty, hire_fee FROM bookings WHERE id = ?').get(a);
    const bb = await db.prepare('SELECT unit_id, unit_qty, hire_fee FROM bookings WHERE id = ?').get(b);
    assert.deepEqual({ ...ba }, { unit_id: hall.id, unit_qty: 1, hire_fee: 300000 });
    assert.deepEqual({ ...bb }, { unit_id: tables.id, unit_qty: 3, hire_fee: 0 });

    // The hall is gone; 2 tables (12 seats) remain.
    assert.equal(await reserve(host, { date, guests: '15', unit_id: hall.id }), null);
    assert.equal(await reserve(host, { date, guests: '13', unit_id: tables.id }), null, '13 guests need 3 tables, only 2 left');
    assert.ok(await reserve(host, { date, guests: '12', unit_id: tables.id }));
    const avail = (await request(app).get(`/api/venues/${fx.venueId}/availability?date=${date}&guests=10`)).body;
    const iftar = avail.sessions.find((s) => s.key === 'iftar');
    assert.deepEqual(iftar.units, { [hall.id]: 0, [tables.id]: 0 });
    assert.equal(iftar.available, false);
    assert.equal(iftar.reason, 'Fully booked');
  });

  test('seating is required, and must fit the party', async () => {
    const date = futureDate(32);
    assert.equal(await reserve(host, { date, guests: '20' }), null);
    assert.equal(await reserve(host, { date, guests: '45', unit_id: hall.id }), null, 'hall seats 40');
    assert.equal(await reserve(host, { date, guests: '31', unit_id: tables.id }), null, 'five tables seat 30');
  });

  test('an expired hold frees its tables; a late payment for taken tables is refused', async () => {
    const date = futureDate(33);
    const held = await reserve(host, { date, guests: '30', unit_id: tables.id }); // all 5 tables
    assert.equal(await reserve(other, { date, guests: '10', unit_id: tables.id }), null);
    await db.prepare(`UPDATE bookings SET hold_expires_at = '2000-01-01T00:00:00Z' WHERE id = ?`).run(held);
    const taken = await reserve(other, { date, guests: '10', unit_id: tables.id });
    assert.ok(taken, 'expired hold released its tables');
    const svc = require('../src/services/bookings');
    const r = await svc.confirmPayment(db, held, { provider: 'demo', ref: 'late' });
    assert.deepEqual(r, { ok: false, conflict: true });
  });

  test('search keeps a shared venue listed on a busy date', async () => {
    const page = (await request(app).get(`/search?date=${futureDate(31)}&guests=10`).expect(200)).text;
    assert.match(page, new RegExp(`href="/venues/${fx.venueId}\\?`));
  });

  test('restaurants manage seating rows on the venue form; removed rows with bookings are retired', async () => {
    const bcrypt = require('bcryptjs');
    await db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync('password123', 4), fx.ownerId);
    const owner = await signin(app, (await db.prepare('SELECT email FROM users WHERE id = ?').get(fx.ownerId)).email);
    const form = (await owner.get(`/restaurant/venues/${fx.venueId}/edit`).expect(200)).text;
    assert.match(form, /name="units\[0\]\[label\]" maxlength="80" value="Family hall"/);
    assert.match(form, /name="units\[1\]\[fee\]" min="0" step="any" value="0"/);
    assert.match(form, /name="units\[3\]\[label\]"/, 'two blank rows');

    // Keep tables (now 8), drop the hall (it has bookings), add a terrace.
    const token = await csrf(owner, `/restaurant/venues/${fx.venueId}/edit`);
    await owner.post(`/restaurant/venues/${fx.venueId}?_csrf=${token}`)
      .field('name', 'Fixture Venue').field('min_pax', '2').field('max_pax', '100').field('hire_fee', '0').field('ambience', 'rooftop')
      .field('units[0][id]', String(tables.id)).field('units[0][kind]', 'table').field('units[0][label]', 'Table for 6').field('units[0][seats]', '6').field('units[0][quantity]', '8').field('units[0][fee]', '0')
      .field('units[1][kind]', 'hall').field('units[1][label]', 'Terrace').field('units[1][seats]', '25').field('units[1][quantity]', '1').field('units[1][fee]', '2000')
      .attach('images', PNG, { filename: 'a.png', contentType: 'image/png' })
      .expect(303);
    const rows = await seating.units(db, fx.venueId, { activeOnly: false });
    assert.deepEqual(rows.map((u) => [u.label, u.quantity, u.fee, u.active]).sort(), [['Family hall', 1, 300000, 0], ['Table for 6', 8, 0, 1], ['Terrace', 1, 200000, 1]].sort());

    const bad = await owner.post(`/restaurant/venues/${fx.venueId}?_csrf=${await csrf(owner, `/restaurant/venues/${fx.venueId}/edit`)}`)
      .field('name', 'Fixture Venue').field('min_pax', '2').field('max_pax', '100').field('ambience', 'rooftop')
      .field('units[0][label]', 'Big table').field('units[0][seats]', '0').field('units[0][quantity]', '1').expect(422);
    assert.match(bad.text, /Seats for Big table must be a number/);
  });

  test('bookings show their seating to host and restaurant', async () => {
    const date = futureDate(34);
    const id = await reserve(host, { date, guests: '20', unit_id: tables.id });
    const checkout = (await host.get(`/bookings/${id}/checkout`).expect(200)).text;
    assert.match(checkout, /4 × Table for 6/);
  });
});

describe('venues without seating are still booked whole', () => {
  const { db, app } = makeApp();
  test('one party per window, as before', async () => {
    const fx = await seedMarketplace(db);
    const host = await signin(app, 'host@fixture.test');
    const date = futureDate(35);
    let token = await csrf(host, `/venues/${fx.venueId}`);
    await host.post(`/venues/${fx.venueId}/reserve`).type('form').send({ _csrf: token, date, guests: '20', menu_id: fx.menuId }).expect(303);
    assert.doesNotMatch((await request(app).get(`/venues/${fx.venueId}`)).text, /<legend>Seating<\/legend>/);
    token = await csrf(host, `/venues/${fx.venueId}`);
    const res = await host.post(`/venues/${fx.venueId}/reserve`).type('form').send({ _csrf: token, date, guests: '10', menu_id: fx.menuId }).expect(303);
    assert.doesNotMatch(res.headers.location, /bookings\/\d+/);
  });
});
