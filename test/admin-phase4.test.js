'use strict';
const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { request, makeApp, csrf, futureDate, seedMarketplace, paidBooking, signinAdmin } = require('./helpers');
const notify = require('../src/services/notify');
const notifications = require('../src/services/notifications');
const broadcasts = require('../src/services/broadcasts');
const switches = require('../src/services/switches');
const svc = require('../src/services/bookings');

describe('admin phase 4: message switches and previews, WhatsApp health, announcements, homepage', () => {
  const { db, app } = makeApp();
  let admin;
  let fx;
  let bookingId;
  const count = async (sql, ...p) => Number((await db.prepare(sql).get(...p)).n);

  before(async () => {
    fx = await seedMarketplace(db);
    admin = await signinAdmin(app, db);
    bookingId = await paidBooking(db, { ...fx, date: svc.addDays(svc.todayISO(), 1) });
  });

  test('the messages page lists every message; optional emails pause and resume, locked ones refuse', async () => {
    const r = await admin.get('/admin/messages/setup').expect(200);
    assert.match(r.text, /Guest invitation/);
    assert.match(r.text, /Day-before reminders/);
    assert.match(r.text, /Always on/);
    const token = await csrf(admin, '/admin/messages/setup');
    await admin.post('/admin/messages/switch').type('form').send({ _csrf: token, channel: 'email', key: 'confirmation', on: '0' }).expect(303);
    assert.equal(await switches.isOff(db, 'email', 'confirmation'), false);

    // Pause reminder emails: the day-before run sends none, and the switch is audited.
    await admin.post('/admin/messages/switch').type('form').send({ _csrf: token, channel: 'email', key: 'reminder', on: '0' }).expect(303);
    assert.equal(await switches.isOff(db, 'email', 'reminder'), true);
    const before = await count(`SELECT COUNT(*) n FROM message_log WHERE kind = 'reminder'`);
    await notifications.sendReminders(db);
    assert.equal(await count(`SELECT COUNT(*) n FROM message_log WHERE kind = 'reminder'`), before);
    assert.ok(await db.prepare(`SELECT 1 FROM admin_actions WHERE action = 'messages.off'`).get());

    // Back on: reminders go out again (reset the claim so the booking is due once more).
    await admin.post('/admin/messages/switch').type('form').send({ _csrf: token, channel: 'email', key: 'reminder', on: '1' }).expect(303);
    await db.prepare('UPDATE bookings SET reminder_sent_at = NULL WHERE id = ?').run(bookingId);
    await notifications.sendReminders(db);
    assert.ok(await count(`SELECT COUNT(*) n FROM message_log WHERE kind = 'reminder'`) > before);

    // WhatsApp switches are stored per message.
    await admin.post('/admin/messages/switch').type('form').send({ _csrf: token, channel: 'whatsapp', key: 'invite', on: '0' }).expect(303);
    assert.equal(await switches.isOff(db, 'whatsapp', 'invite'), true);
    await admin.post('/admin/messages/switch').type('form').send({ _csrf: token, channel: 'whatsapp', key: 'invite', on: '1' }).expect(303);
    await admin.post('/admin/messages/switch').type('form').send({ _csrf: token, channel: 'whatsapp', key: 'nope', on: '0' }).expect(303);
    assert.deepEqual([...(await switches.offList(db))], []);
  });

  test('previews show real messages for a real booking, and change nothing', async () => {
    const snapshot = async () => ({
      log: await count('SELECT COUNT(*) n FROM message_log'),
      outbox: notify.outbox.length,
      booking: await db.prepare('SELECT confirmation_sent_at, reminder_sent_at FROM bookings WHERE id = ?').get(bookingId),
      guests: await count('SELECT COUNT(*) n FROM guests'),
      tokens: await count('SELECT COUNT(*) n FROM auth_tokens'),
    });
    const was = await snapshot();
    for (const s of ['confirmed', 'reminder', 'request', 'payout', 'listing', 'reset']) {
      const r = await admin.get(`/admin/messages/preview?s=${s}&b=${bookingId}`).expect(200);
      assert.match(r.text, /pv-frame|wa-bubble/, s);
    }
    const r = await admin.get(`/admin/messages/preview?s=confirmed&b=${bookingId}`).expect(200);
    assert.match(r.text, /Booking confirmed/);
    assert.match(r.text, /host@fixture\.test/);
    const frame = await admin.get(`/admin/messages/preview/frame?s=confirmed&b=${bookingId}&i=0`).expect(200);
    assert.match(frame.headers['content-security-policy'], /default-src 'none'; style-src 'unsafe-inline'/);
    assert.match(frame.text, /<table role="presentation"/);
    assert.deepEqual(await snapshot(), was);
  });

  test('WhatsApp health summarises sends and failures', async () => {
    await db.prepare(`INSERT INTO message_log (channel, kind, recipient, status, detail) VALUES ('whatsapp', 'confirmation', '+919800000001', 'failed', 'AiSensy HTTP 401: Unauthorized')`).run();
    await db.prepare(`INSERT INTO message_log (channel, kind, recipient, status, detail) VALUES ('whatsapp', 'invite', '+919800000002', 'sent', 'ok')`).run();
    const r = await admin.get('/admin/whatsapp').expect(200);
    assert.match(r.text, /WhatsApp isn’t connected/);
    assert.match(r.text, /AiSensy HTTP 401/);
    assert.match(r.text, /API key in Vercel is wrong/);
    assert.match(r.text, /class="chart"/);
  });

  describe('announcements', () => {
    let draftId;
    before(async () => {
      const hash = bcrypt.hashSync('password123', 4);
      for (let i = 0; i < 30; i++) {
        await db.prepare(`INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, 'host')`).run(`Guest Host ${i}`, `h${i}@hosts.test`, hash);
      }
      await db.prepare(`INSERT INTO users (name, email, password_hash, role, status) VALUES ('Gone', 'gone@hosts.test', ?, 'host', 'suspended')`).run(hash);
    });

    test('a draft is validated, previewed and test-sent', async () => {
      const token = await csrf(admin, '/admin/broadcasts');
      await admin.post('/admin/broadcasts').type('form').send({ _csrf: token, audience: 'hosts', subject: '', heading: 'x', body: 'short' }).expect(303);
      assert.equal(await count('SELECT COUNT(*) n FROM broadcasts'), 0);
      const r = await admin.post('/admin/broadcasts').type('form').send({
        _csrf: token, audience: 'hosts', subject: 'Ramadan is coming', heading: 'Book early, {first_name}',
        body: 'Assalamu Alaikum {first_name},\n\nThe best dates go fast.', button_label: 'Find a venue', button_url: '/search',
      }).expect(303);
      draftId = Number(r.headers.location.split('/').pop());
      const page = await admin.get(`/admin/broadcasts/${draftId}`).expect(200);
      assert.match(page.text, /Send to 31 people/, '30 new hosts + the fixture host; the suspended one is left out');
      const frame = await admin.get(`/admin/broadcasts/${draftId}/frame`).expect(200);
      assert.match(frame.text, /Book early, Ops<\/h1>/);
      assert.match(frame.text, /Unsubscribe from IftarParty announcements/);
      const n = notify.outbox.length;
      await admin.post(`/admin/broadcasts/${draftId}/test`).type('form').send({ _csrf: token }).expect(303);
      assert.equal(notify.outbox.length, n + 1);
      assert.match(notify.outbox.at(-1).subject, /^\[Test\] Ramadan is coming/);
    });

    test('sending goes in batches, personalises, and lets people unsubscribe', async () => {
      const token = await csrf(admin, `/admin/broadcasts/${draftId}`);
      await admin.post(`/admin/broadcasts/${draftId}/send`).type('form').send({ _csrf: token }).expect(303);
      let b = await db.prepare('SELECT * FROM broadcasts WHERE id = ?').get(draftId);
      assert.equal(b.status, 'sending');
      assert.equal(b.total, 31);
      assert.equal(await count(`SELECT COUNT(*) n FROM broadcast_recipients WHERE broadcast_id = ? AND status = 'sent'`, draftId), broadcasts.BATCH);
      const page = await admin.get(`/admin/broadcasts/${draftId}`).expect(200);
      assert.match(page.text, /data-continue/);

      // Editing or deleting a sent announcement is refused.
      await admin.post(`/admin/broadcasts/${draftId}/delete`).type('form').send({ _csrf: token }).expect(303);
      assert.ok(await db.prepare('SELECT 1 FROM broadcasts WHERE id = ?').get(draftId));

      // The daily job finishes the rest.
      await broadcasts.finishPending(db);
      b = await db.prepare('SELECT * FROM broadcasts WHERE id = ?').get(draftId);
      assert.equal(b.status, 'sent');
      assert.equal(await count(`SELECT COUNT(*) n FROM message_log WHERE kind = 'broadcast'`), 31 + 1);
      const mail = notify.outbox.find((m) => m.to === 'h3@hosts.test');
      assert.match(mail.subject, /Ramadan is coming/);
      assert.match(mail.text, /Assalamu Alaikum Guest,/);
      const unsub = mail.headers['List-Unsubscribe'].slice(1, -1);
      assert.match(mail.html, new RegExp(unsub.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

      // Unsubscribe with the link from the email (no sign-in).
      const path = new URL(unsub).pathname;
      const visitor = request.agent(app);
      const pageU = await visitor.get(path).expect(200);
      assert.match(pageU.text, /Unsubscribe from announcements\?/);
      const t = pageU.text.match(/name="_csrf" value="([^"]+)"/)[1];
      await visitor.post(path).type('form').send({ _csrf: t }).expect(200);
      assert.equal((await db.prepare(`SELECT email_opt_out FROM users WHERE email = 'h3@hosts.test'`).get()).email_opt_out, 1);
      assert.equal((await broadcasts.recipients(db, 'hosts')).length, 30);
      await visitor.get(path.replace(/[^/]+$/, 'forged-token-123456789012')).expect(404);
    });
  });

  test('the homepage words and announcement bar are editable, validated and resettable', async () => {
    let token = await csrf(admin, '/admin/homepage');
    await admin.post('/admin/homepage').type('form').send({ _csrf: token, headline: 'Host a blessed Iftar', highlight: 'Suhoor' }).expect(303);
    let home = await request(app).get('/').expect(200);
    assert.match(home.text, /Plan your <em>Iftar<\/em> party/);

    await admin.post('/admin/homepage').type('form').send({
      _csrf: token, headline: 'Host a blessed Iftar', highlight: 'blessed', lead: 'Venues, food and invites in one place.',
      trust: 'Trusted by hosts', rail_title: 'Top Iftar spots', banner_on: 'on', banner_text: 'Use RAMADAN50 for half off', banner_link: '/search', banner_link_label: 'Book now', banner_tone: 'teal',
    }).expect(303);
    home = await request(app).get('/').expect(200);
    assert.match(home.text, /Host a <em>blessed<\/em> Iftar/);
    assert.match(home.text, /Venues, food and invites in one place\./);
    assert.match(home.text, /Top Iftar spots/);
    assert.match(home.text, /site-banner tone-teal/);
    assert.match(home.text, /Use RAMADAN50 for half off/);
    assert.match((await request(app).get('/search').expect(200)).text, /Use RAMADAN50/);
    assert.doesNotMatch((await admin.get('/admin').expect(200)).text, /class="site-banner/);
    assert.ok(await db.prepare(`SELECT 1 FROM admin_actions WHERE action = 'homepage.update'`).get());

    token = await csrf(admin, '/admin/homepage');
    await admin.post('/admin/homepage').type('form').send({ _csrf: token, reset: '1' }).expect(303);
    home = await request(app).get('/').expect(200);
    assert.match(home.text, /Plan your <em>Iftar<\/em> party/);
    assert.doesNotMatch(home.text, /class="site-banner/);
  });
});
