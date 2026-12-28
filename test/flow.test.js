'use strict';
const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const { makeApp, csrf, futureDate, signupRestaurant, signupHost, signinAdmin, PNG, request } = require('./helpers');

describe('end-to-end: list → search → reserve → pay → invite → RSVP', () => {
  const { db, app } = makeApp();
  let restaurant, host, venueId, menuId, bookingId;
  const date = futureDate(30);

  before(async () => {
    restaurant = await signupRestaurant(app);
    host = await signupHost(app);
  });

  test('restaurant adds a venue with photos and a menu', async () => {
    let token = await csrf(restaurant, '/restaurant/venues/new');
    await restaurant.post(`/restaurant/venues?_csrf=${token}`)
      .field('name', 'Shahi Darbar').field('min_pax', '20').field('max_pax', '100').field('hire_fee', '10000')
      .field('description', 'Grand venue').field('amenities', 'Stage').field('ambience', 'private_hall').field('ambience', 'prayer_area')
      .attach('images', PNG, { filename: 'venue1.png', contentType: 'image/png' })
      .attach('images', PNG, { filename: 'venue2.png', contentType: 'image/png' })
      .attach('images', PNG, { filename: 'venue3.png', contentType: 'image/png' })
      .expect(303);
    venueId = (await db.prepare('SELECT id FROM venues').get()).id;
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM venue_images WHERE venue_id = ?').get(venueId)).n, 3);
    assert.equal((await db.prepare('SELECT ambience FROM venues WHERE id = ?').get(venueId)).ambience, 'private_hall,prayer_area');
    assert.equal((await db.prepare('SELECT hire_fee FROM venues').get()).hire_fee, 1000000);

    token = await csrf(restaurant, '/restaurant/menus/new');
    await restaurant.post('/restaurant/menus').type('form').send({
      _csrf: token, name: 'Classic Iftar', price_per_person: '950', min_pax: '20', diet: 'non-veg', items: 'Dates\nHaleem\nBiryani',
    }).expect(303);
    menuId = (await db.prepare('SELECT id FROM menus').get()).id;
  });

  test('a new venue needs at least 3 photos and an ambience tag', async () => {
    let token = await csrf(restaurant, '/restaurant/venues/new');
    let res = await restaurant.post(`/restaurant/venues?_csrf=${token}`)
      .field('name', 'No Photo Venue').field('min_pax', '10').field('max_pax', '20').expect(422);
    assert.match(res.text, /at least 3 photos of the space/);
    assert.match(res.text, /Tick at least one option under “The space”/);
    token = await csrf(restaurant, '/restaurant/venues/new');
    res = await restaurant.post(`/restaurant/venues?_csrf=${token}`)
      .field('name', 'Two Photo Venue').field('min_pax', '10').field('max_pax', '20').field('ambience', 'garden')
      .attach('images', PNG, { filename: 'x1.png', contentType: 'image/png' })
      .attach('images', PNG, { filename: 'x2.png', contentType: 'image/png' }).expect(422);
    assert.match(res.text, /at least 3 photos/);
    assert.equal((await db.prepare(`SELECT COUNT(*) n FROM venues WHERE name IN ('No Photo Venue', 'Two Photo Venue')`).get()).n, 0);
  });

  test('new restaurants stay hidden until an admin approves them', async () => {
    assert.equal((await db.prepare('SELECT status FROM restaurants').get()).status, 'pending');
    assert.ok(!(await request(app).get('/search?location=bandra')).text.includes('Shahi Darbar'));
    await request(app).get(`/venues/${venueId}`).expect(404);
    await restaurant.get(`/venues/${venueId}`).expect(200); // owner can preview
    const admin = await signinAdmin(app, db);
    const token = await csrf(admin, '/admin/restaurants');
    const rid = (await db.prepare('SELECT id FROM restaurants').get()).id;
    await admin.post(`/admin/restaurants/${rid}/status`).type('form').send({ _csrf: token, status: 'approved' }).expect(303);
    assert.equal((await db.prepare('SELECT status FROM restaurants').get()).status, 'approved');
  });

  test('search finds the venue by location, menu, price and capacity', async () => {
    const hit = (q) => request(app).get(`/search?${new URLSearchParams(q)}`).then((r) => r.text.includes('Shahi Darbar'));
    assert.ok(await hit({ location: 'bandra' }));
    assert.ok(await hit({ menu: 'haleem' }));
    assert.ok(await hit({ max_price: '1000' }));
    assert.ok(await hit({ guests: '50', date }));
    assert.ok(!(await hit({ location: 'delhi' })));
    assert.ok(!(await hit({ max_price: '500' })));
    assert.ok(!(await hit({ guests: '500' })));
  });

  test('restaurants cannot book; guests outside capacity are refused', async () => {
    let token = await csrf(restaurant, `/venues/${venueId}`);
    await restaurant.post(`/venues/${venueId}/reserve`).type('form').send({ _csrf: token, date, guests: 50, menu_id: menuId }).expect(403);
    token = await csrf(host, `/venues/${venueId}`);
    await host.post(`/venues/${venueId}/reserve`).type('form').send({ _csrf: token, date, guests: 500, menu_id: menuId }).expect(303);
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM bookings').get()).n, 0);
  });

  test('host reserves: price is computed server-side and venue is held', async () => {
    const token = await csrf(host, `/venues/${venueId}`);
    const res = await host.post(`/venues/${venueId}/reserve`).type('form')
      .send({ _csrf: token, date, guests: 50, menu_id: menuId, arrival_time: '18:15' }).expect(303);
    bookingId = Number(res.headers.location.match(/\/bookings\/(\d+)\/checkout/)[1]);
    const b = await db.prepare('SELECT * FROM bookings WHERE id = ?').get(bookingId);
    assert.equal(b.status, 'pending_payment');
    assert.equal(b.food_total, 95000 * 50);
    assert.equal(b.hire_fee, 1000000);
    assert.equal(b.platform_fee, Math.round((95000 * 50 + 1000000) * 0.05));
    assert.equal(b.total_amount, b.food_total + b.hire_fee + b.platform_fee);
    assert.equal(b.title, 'Iftar Party by Meraj Ahmed');
  });

  test('a second host cannot grab the same night while it is held', async () => {
    const other = await signupHost(app, 'Sara Ali', 'sara@host.test');
    const token = await csrf(other, `/venues/${venueId}`);
    await other.post(`/venues/${venueId}/reserve`).type('form').send({ _csrf: token, date, guests: 40, menu_id: menuId }).expect(303);
    assert.equal((await db.prepare(`SELECT COUNT(*) n FROM bookings WHERE venue_id = ? AND event_date = ?`).get(venueId, date)).n, 1);
    // ...and cannot see the first host's booking
    await other.get(`/bookings/${bookingId}/checkout`).expect(404);
  });

  test('host pays and the venue shows "Iftar Party by <name>"', async () => {
    let token = await csrf(host, `/bookings/${bookingId}/checkout`);
    const pay = await host.post(`/bookings/${bookingId}/pay`).type('form').send({ _csrf: token }).expect(303);
    const orderId = new URL(pay.headers.location, 'http://x').searchParams.get('order');
    assert.match(orderId, new RegExp(`^IP-${bookingId}-`));
    assert.equal((await db.prepare('SELECT status FROM payments WHERE order_id = ?').get(orderId)).status, 'created');
    token = await csrf(host, pay.headers.location);
    await host.post(`/bookings/${bookingId}/demo-pay`).type('form').send({ _csrf: token, order_id: 'IP-999-forged' }).expect(303);
    assert.equal((await db.prepare('SELECT status FROM bookings WHERE id = ?').get(bookingId)).status, 'pending_payment', 'forged order ignored');
    const done = await host.post(`/bookings/${bookingId}/demo-pay`).type('form').send({ _csrf: token, order_id: orderId }).expect(303);
    assert.equal((await db.prepare('SELECT payment_ref FROM bookings WHERE id = ?').get(bookingId)).payment_ref, orderId);
    assert.match(done.headers.location, new RegExp(`/bookings/${bookingId}\\?welcome=1`));
    assert.equal((await db.prepare('SELECT status FROM bookings WHERE id = ?').get(bookingId)).status, 'confirmed');

    const page = await request(app).get(`/venues/${venueId}`);
    assert.match(page.text, /Reserved · <strong>Iftar Party by Meraj Ahmed<\/strong>/);
    const avail = await request(app).get(`/api/venues/${venueId}/availability?date=${date}`);
    assert.equal(avail.body.available, false);
    assert.equal(avail.body.label, 'Reserved · Iftar Party by Meraj Ahmed');
    assert.deepEqual(avail.body.sessions.map((s) => [s.key, s.offered, s.available]), [['iftar', true, false], ['iftar_dinner', false, false], ['dinner', false, false]]);
    const search = await request(app).get(`/search?date=${date}`);
    assert.ok(!search.text.includes('Shahi Darbar'), 'booked venue hidden from date search');
  });

  test('host uploads invite list (CSV) and invites go out on both channels', async () => {
    const token = await csrf(host, `/bookings/${bookingId}`);
    const csv = 'Name,Email,Mobile\nAisha Khan,aisha@example.com,98765 43210\nOmar,,+44 7700 900123\nBad Row,not-an-email,\nNo Contact,,\nAisha Dup,AISHA@example.com,\n';
    await host.post(`/bookings/${bookingId}/guests?_csrf=${token}`)
      .field('consent', 'on').field('send_now', 'on')
      .attach('file', Buffer.from(csv), { filename: 'guests.csv', contentType: 'text/csv' })
      .expect(303);
    const guests = await db.prepare('SELECT * FROM guests WHERE booking_id = ? ORDER BY id').all(bookingId);
    assert.deepEqual(guests.map((g) => [g.name, g.email, g.phone]), [
      ['Aisha Khan', 'aisha@example.com', '+919876543210'],
      ['Omar', null, '+447700900123'],
    ]);
    assert.ok(guests.every((g) => g.invited_at));
    assert.equal(guests[0].email_status, 'logged');
    assert.equal(guests[0].whatsapp_status, 'logged');
    assert.equal(guests[1].email_status, 'not_sent');
    const log = await db.prepare("SELECT channel, COUNT(*) n FROM message_log WHERE kind = 'invite' GROUP BY channel ORDER BY channel").all();
    assert.deepEqual(log.map((r) => [r.channel, r.n]), [['email', 1], ['whatsapp', 2]]);
  });

  test('pasted list skips guests already invited', async () => {
    const token = await csrf(host, `/bookings/${bookingId}`);
    await host.post(`/bookings/${bookingId}/guests?_csrf=${token}`)
      .field('consent', 'on')
      .field('list', 'Aisha Again, aisha@example.com\nFatima, fatima@example.com, ')
      .expect(303);
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM guests WHERE booking_id = ?').get(bookingId)).n, 3);
    const fatima = await db.prepare(`SELECT * FROM guests WHERE name = 'Fatima'`).get();
    assert.equal(fatima.invited_at, null, 'not sent without send_now');
  });

  test('guests RSVP via their personal link and the host sees the counts', async () => {
    const [aisha, omar, fatima] = await db.prepare('SELECT * FROM guests WHERE booking_id = ? ORDER BY id').all(bookingId);
    const guestAgent = request.agent(app);
    const page = await guestAgent.get(`/rsvp/${aisha.rsvp_token}`).expect(200);
    assert.match(page.text, /Iftar Party by Meraj Ahmed/);
    assert.match(page.text, /Dear Aisha Khan/);
    let token = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
    await guestAgent.post(`/rsvp/${aisha.rsvp_token}`).type('form').send({ _csrf: token, status: 'yes', party_size: '4', note: 'Bringing kids' }).expect(303);

    const omarAgent = request.agent(app);
    token = await csrf(omarAgent, `/rsvp/${omar.rsvp_token}`);
    await omarAgent.post(`/rsvp/${omar.rsvp_token}`).type('form').send({ _csrf: token, status: 'no', party_size: '3' }).expect(303);

    const g = await db.prepare('SELECT rsvp_status, party_size, note FROM guests WHERE id IN (?, ?) ORDER BY id').all(aisha.id, omar.id);
    assert.deepEqual(g.map((x) => ({ ...x })), [
      { rsvp_status: 'yes', party_size: 4, note: 'Bringing kids' },
      { rsvp_status: 'no', party_size: 0, note: '' },
    ]);

    const party = await host.get(`/bookings/${bookingId}`).expect(200);
    const stat = (label) => Number(party.text.match(new RegExp(`stat-n">(\\d+)</span><span class="muted">${label}`))[1]);
    assert.equal(stat('Attending'), 1);
    assert.equal(stat('Total heads \\(incl\\. family\\)'), 4);
    assert.equal(stat('Declined'), 1);
    assert.equal(stat('Awaiting reply'), 1);

    const list = await host.get('/my-parties').expect(200);
    assert.match(list.text, /stat-n">4<\/span><span class="muted small">Total heads/);
    assert.ok(fatima);
  });

  test('restaurant dashboard shows the booking with RSVP heads', async () => {
    const res = await restaurant.get('/restaurant').expect(200);
    assert.match(res.text, /Iftar Party by Meraj Ahmed/);
    assert.match(res.text, /<strong>4<\/strong> confirmed by RSVP/);
    assert.match((await restaurant.get('/restaurant/bookings').expect(200)).text, /<td>1 \(4\)<\/td>/);
  });

  test('RSVP export neutralises spreadsheet formulas', async () => {
    await db.prepare(`UPDATE guests SET note = '=HYPERLINK("x")' WHERE booking_id = ? AND rsvp_status = 'yes'`).run(bookingId);
    const res = await host.get(`/bookings/${bookingId}/guests.csv`).expect(200);
    assert.match(res.text, /"'=HYPERLINK\(""x""\)"/);
  });

  test('contacts file (.vcf) from a phone: mobile preferred, names decoded, unusable contacts reported', async () => {
    const token = await csrf(host, `/bookings/${bookingId}`);
    const vcf = [
      'BEGIN:VCARD', 'VERSION:3.0', 'N:Rahman;Zainab;;;', 'FN:Zainab Rahman', 'TEL;type=HOME:022 2640 1111', 'TEL;type=CELL;type=pref:+91 99887 76655', 'END:VCARD',
      'BEGIN:VCARD', 'VERSION:2.1', 'FN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:=E0=A4=AB=E0=A4=BE=E0=A4=A4=E0=A4=BF=E0=A4=AE=E0=A4=BE', 'TEL;CELL:09988776644', 'END:VCARD',
      'BEGIN:VCARD', 'VERSION:3.0', 'FN:Landline Only Uncle', 'END:VCARD',
    ].join('\r\n');
    const res = await host.post(`/bookings/${bookingId}/guests?_csrf=${token}`)
      .field('consent', 'on')
      .attach('file', Buffer.from(vcf), { filename: 'Iftar guests.vcf', contentType: 'text/vcard' })
      .expect(303);
    const added = await db.prepare(`SELECT name, phone FROM guests WHERE phone IN ('+919988776655', '+919988776644') ORDER BY phone DESC`).all();
    assert.deepEqual(added.map((g) => [g.name, g.phone]), [['Zainab Rahman', '+919988776655'], ['फातिमा', '+919988776644']]);
    const page = await host.get(res.headers.location.replace('#guests', ''));
    assert.match(page.text, /2 guests added/);
    assert.match(page.text, /1 contact skipped \(Landline Only Uncle has no mobile number or email\)/);
  });

  test('adding guests requires confirming they expect the invite', async () => {
    const token = await csrf(host, `/bookings/${bookingId}`);
    const before = (await db.prepare('SELECT COUNT(*) n FROM guests WHERE booking_id = ?').get(bookingId)).n;
    await host.post(`/bookings/${bookingId}/guests?_csrf=${token}`).field('list', 'Stranger, , 98765 11111').expect(303);
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM guests WHERE booking_id = ?').get(bookingId)).n, before);
    assert.match((await host.get(`/bookings/${bookingId}`)).text, /confirm your guests know you/);
  });
});

describe('security & edge cases', () => {
  const { db, app } = makeApp();

  test('POST without CSRF token is rejected', async () => {
    await request(app).post('/login').type('form').send({ email: 'a@b.c', password: 'x' }).expect(403);
  });

  test('protected pages redirect to login', async () => {
    const res = await request(app).get('/my-parties').expect(302);
    assert.equal(res.headers.location, '/login');
    await request(app).get('/restaurant').expect(302);
  });

  test('a restaurant cannot edit another restaurant’s venue', async () => {
    const a = await signupRestaurant(app);
    const token = await csrf(a, '/restaurant/venues/new');
    await a.post(`/restaurant/venues?_csrf=${token}`).field('name', 'Venue A').field('min_pax', '1').field('max_pax', '10').field('ambience', 'garden')
      .attach('images', PNG, { filename: 'a1.png', contentType: 'image/png' })
      .attach('images', PNG, { filename: 'a2.png', contentType: 'image/png' })
      .attach('images', PNG, { filename: 'a3.png', contentType: 'image/png' }).expect(303);
    const vid = (await db.prepare('SELECT id FROM venues').get()).id;

    const b = request.agent(app);
    const t2 = await csrf(b, '/signup?role=restaurant');
    await b.post('/signup').type('form').send({ _csrf: t2, role: 'restaurant', name: 'Other', email: 'other@r.test', phone: '9000000000',
      password: 'password123', restaurant_name: 'Other', city: 'Pune' }).expect(303);
    await b.get(`/restaurant/venues/${vid}/edit`).expect(404);
    const t3 = await csrf(b, '/restaurant');
    await b.post(`/restaurant/venues/${vid}/toggle`).type('form').send({ _csrf: t3 }).expect(404);
    assert.equal((await db.prepare('SELECT active FROM venues WHERE id = ?').get(vid)).active, 1);
  });

  test('wrong password fails, right one signs in', async () => {
    await signupHost(app, 'Zed', 'zed@host.test');
    const agent = request.agent(app);
    let token = await csrf(agent);
    await agent.post('/login').type('form').send({ _csrf: token, email: 'zed@host.test', password: 'nope' }).expect(401);
    token = await csrf(agent);
    const ok = await agent.post('/login').type('form').send({ _csrf: token, email: 'ZED@host.test', password: 'password123' }).expect(303);
    assert.equal(ok.headers.location, '/my-parties');
  });

  test('unknown RSVP tokens 404', async () => {
    await request(app).get('/rsvp/doesnotexist123').expect(404);
  });
});
