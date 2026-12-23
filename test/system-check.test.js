'use strict';
process.env.QUIET_DEMO_EMAIL = '1';
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
// helpers first: it sets the test environment (BASE_URL, in-memory database) before config loads.
const { makeApp, csrf, seedMarketplace, signin, signinAdmin, request } = require('./helpers');
const config = require('../src/config');
const notify = require('../src/services/notify');
const payments = require('../src/services/payments');
const systemcheck = require('../src/services/systemcheck');
const { runDaily } = require('../src/services/daily');

describe('admin system check', () => {
  const { db, app } = makeApp();
  const realFetch = global.fetch;
  after(() => { global.fetch = realFetch; });

  test('only admins can open it, and secrets are never shown', async () => {
    const fx = await seedMarketplace(db);
    const host = await signin(app, 'host@fixture.test');
    await host.get('/admin/system').expect((r) => assert.notEqual(r.status, 200));
    config.cashfree.appId = 'cf-app-id-visible?';
    config.cashfree.secretKey = 'cf-super-secret-value';
    global.fetch = async () => new Response(JSON.stringify({ message: 'order not found', code: 'order_not_found' }), { status: 404 });
    try {
      const admin = await signinAdmin(app, db);
      const r = await admin.get('/admin/system').expect(200);
      assert.match(r.text, /System check/);
      assert.match(r.text, /Database/);
      assert.match(r.text, /Keys accepted by Cashfree sandbox/);
      assert.doesNotMatch(r.text, /cf-super-secret-value/);
      assert.ok(fx);
    } finally {
      config.cashfree.appId = ''; config.cashfree.secretKey = ''; global.fetch = realFetch;
    }
  });

  test('Cashfree keys: 404 means accepted, 401 means rejected', async () => {
    config.cashfree.appId = 'id'; config.cashfree.secretKey = 'secret';
    try {
      global.fetch = async () => new Response(JSON.stringify({ message: 'order not found' }), { status: 404 });
      assert.equal((await payments.checkCredentials()).ok, true);
      global.fetch = async () => new Response(JSON.stringify({ message: 'authentication Failed' }), { status: 401 });
      const bad = await payments.checkCredentials();
      assert.equal(bad.ok, false);
      const { list } = await systemcheck.runAll(db);
      assert.equal(list.find((c) => c.key === 'cashfree').status, 'fail');
    } finally {
      config.cashfree.appId = ''; config.cashfree.secretKey = ''; global.fetch = realFetch;
    }
  });

  test('test email goes to the admin (logged when SMTP is off)', async () => {
    const admin = await signinAdmin(app, db);
    notify.outbox.length = 0;
    const token = await csrf(admin, '/admin/system');
    await admin.post('/admin/system/email-test').type('form').send({ _csrf: token }).expect(303).expect('Location', '/admin/system#email');
    assert.equal(notify.outbox.length, 1);
    assert.equal(notify.outbox[0].to, 'admin@test.local');
    assert.match(notify.outbox[0].subject, /IftarParty test email/);
    const page = await admin.get('/admin/system');
    assert.match(page.text, /only written to the log/);
  });

  test('test WhatsApp uses the chosen AiSensy campaign', async () => {
    const admin = await signinAdmin(app, db);
    const calls = [];
    config.whatsapp.aisensy.apiKey = 'test-key';
    global.fetch = async (url, opts) => { calls.push(JSON.parse(opts.body)); return new Response('{}', { status: 200 }); };
    try {
      const token = await csrf(admin, '/admin/system');
      await admin.post('/admin/system/whatsapp-test').type('form').send({ _csrf: token, phone: '9876543210', kind: 'cancel' }).expect(303);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].campaignName, config.whatsapp.aisensy.cancelCampaign);
      assert.equal(calls[0].templateParams.length, 4);
      const page = await admin.get('/admin/system');
      assert.match(page.text, /Party cancelled test sent/);
      const audit = await db.prepare(`SELECT detail FROM admin_actions WHERE action = 'whatsapp.test' ORDER BY id DESC`).get();
      assert.match(audit.detail, /XXXX/);
      assert.doesNotMatch(audit.detail, /9876543210/);
    } finally {
      config.whatsapp.aisensy.apiKey = ''; global.fetch = realFetch;
    }
  });

  test('a bad number is refused', async () => {
    const admin = await signinAdmin(app, db);
    const token = await csrf(admin, '/admin/system');
    await admin.post('/admin/system/whatsapp-test').type('form').send({ _csrf: token, phone: '12', kind: 'invite' }).expect(303);
    assert.match((await admin.get('/admin/system')).text, /Enter a valid mobile number/);
  });

  test('the reminders check shows the last daily run', async () => {
    let cron = (await systemcheck.runAll(db)).list.find((c) => c.key === 'cron');
    assert.match(cron.detail, /Hasn’t run yet/);
    await runDaily(db);
    cron = (await systemcheck.runAll(db)).list.find((c) => c.key === 'cron');
    assert.equal(cron.status, 'ok');
    assert.match(cron.detail, /Last run .* IST \(0 bookings reminded\)/);
  });
});

describe('optional WhatsApp messages with AiSensy', () => {
  const { db } = makeApp();
  const notifications = require('../src/services/notifications');
  const wa = require('../src/services/whatsapp-messages');
  const realFetch = global.fetch;
  after(() => { global.fetch = realFetch; config.whatsapp.aisensy.apiKey = ''; config.whatsapp.aisensy.confirmCampaign = ''; config.whatsapp.more.PAYOUT.campaign = ''; });

  test('a campaign name alone turns a message on, and numbers get the country code', async () => {
    const calls = [];
    config.whatsapp.aisensy.apiKey = 'test-key';
    global.fetch = async (url, opts) => { calls.push(JSON.parse(opts.body)); return new Response('{}', { status: 200 }); };
    assert.equal(wa.enabled('confirm'), false);
    assert.equal(wa.enabled('invite'), true);
    let r = await notifications.whatsapp(db, { key: 'confirm', to: '98765 43210', name: 'Aisha', params: ['a'], kind: 'confirmation' });
    assert.equal(r.status, 'skipped');
    config.whatsapp.aisensy.confirmCampaign = 'booking_confirmed';
    assert.ok(systemcheck.whatsappTests().some((t) => t.key === 'confirm' && t.campaign === 'booking_confirmed'));
    assert.ok(!systemcheck.whatsappTests().some((t) => t.key === 'reminder'));
    r = await notifications.whatsapp(db, { key: 'confirm', to: '98765 43210', name: 'Aisha', params: ['a'], kind: 'confirmation' });
    assert.equal(r.status, 'sent');
    assert.equal(calls[0].campaignName, 'booking_confirmed');
    assert.equal(calls[0].destination, '+919876543210');
  });

  test('every message has a sample matching its variables, and the table lists them all', async () => {
    for (const m of wa.MESSAGES) assert.equal(m.sample('Test').length, m.vars.length, m.key);
    config.whatsapp.more.PAYOUT.campaign = 'payout_sent';
    config.whatsapp.aisensy.apiKey = 'test-key';
    const row = systemcheck.whatsappTable().find((m) => m.key === 'payout');
    assert.equal(row.on, true);
    assert.equal(row.envVar, 'AISENSY_PAYOUT_CAMPAIGN');
    assert.equal(row.name, 'payout_sent');
    config.whatsapp.aisensy.apiKey = '';
  });
});

describe('every email has a WhatsApp twin once turned on', () => {
  const { db } = makeApp();
  const { futureDate, paidBooking: paid } = require('./helpers');
  const notifications = require('../src/services/notifications');
  const wa = require('../src/services/whatsapp-messages');
  const svc = require('../src/services/bookings');
  const checkout = require('../src/services/checkout');
  const alerts = require('../src/services/alerts');
  const realFetch = global.fetch;
  const sent = [];
  const saved = { more: JSON.parse(JSON.stringify(config.whatsapp.more)), alert: config.alertWhatsApp, alerts: alerts.state.enabled };

  test('setup: AiSensy with every campaign named', () => {
    config.whatsapp.aisensy.apiKey = 'test-key';
    config.whatsapp.aisensy.confirmCampaign = 'c_confirm';
    config.whatsapp.aisensy.restaurantCampaign = 'c_restaurant';
    config.whatsapp.aisensy.reminderCampaign = 'c_reminder';
    for (const k of Object.keys(config.whatsapp.more)) config.whatsapp.more[k].campaign = `c_${k.toLowerCase()}`;
    config.alertWhatsApp = ['9000000001'];
    global.fetch = async (url, opts) => { sent.push(JSON.parse(opts.body)); return new Response('{}', { status: 200 }); };
    assert.ok(wa.MESSAGES.every((m) => wa.enabled(m.key)));
  });
  after(() => {
    global.fetch = realFetch;
    config.whatsapp.aisensy.apiKey = ''; config.whatsapp.aisensy.confirmCampaign = ''; config.whatsapp.aisensy.restaurantCampaign = ''; config.whatsapp.aisensy.reminderCampaign = '';
    config.whatsapp.more = saved.more; config.alertWhatsApp = saved.alert; alerts.state.enabled = saved.alerts;
  });

  const to = (campaign) => sent.filter((m) => m.campaignName === campaign).map((m) => m.destination);

  test('booking, reminders, requests, payout, listing, cancellation and errors', async () => {
    const fx = await seedMarketplace(db);
    const id = await paid(db, { ...fx, date: futureDate(1), guests: 20 });
    assert.deepEqual(to('c_confirm'), ['+919812312312']);
    assert.deepEqual(to('c_restaurant'), ['+919800000000']);

    await notifications.sendReminders(db, { date: futureDate(1) });
    assert.deepEqual(to('c_host_reminder'), ['+919812312312']);
    assert.deepEqual(to('c_restaurant_reminder'), ['+919800000000']);

    const b = await svc.getDetailed(db, id);
    await notifications.requestCreated(db, { kind: 'change', message: 'Two more guests' }, b);
    assert.deepEqual(to('c_request_received'), ['+919812312312']);
    assert.deepEqual(to('c_team_request'), ['+919000000001']);
    await notifications.requestResolved(db, { kind: 'change', status: 'resolved', resolution: 'Done' }, b);
    assert.deepEqual(to('c_request_update'), ['+919812312312']);

    await notifications.payoutSent(db, fx.restaurantId, 'UTR123', [id]);
    assert.deepEqual(to('c_payout'), ['+919800000000']);
    const payout = sent.find((m) => m.campaignName === 'c_payout');
    assert.equal(payout.templateParams[3], 'UTR123');

    await notifications.restaurantStatus(db, fx.restaurantId, 'suspended', 'Menu update');
    assert.equal(sent.find((m) => m.campaignName === 'c_listing_status').templateParams[2], 'is paused on IftarParty');

    await checkout.cancelBooking(db, id, { reason: 'Venue flooded', refundAmount: 0, notifyGuests: false });
    assert.match(sent.find((m) => m.campaignName === 'c_booking_cancelled').templateParams[3], /Venue flooded/);

    alerts.state.enabled = true;
    await alerts.report(db, new Error('Boom for WhatsApp'));
    assert.deepEqual(to('c_team_error'), ['+919000000001']);

    const logged = await db.prepare(`SELECT DISTINCT kind FROM message_log WHERE channel = 'whatsapp'`).all();
    assert.ok(logged.some((r) => r.kind === 'alert'));
    // No template variable may be empty or contain a newline (Meta and AiSensy reject the message).
    for (const m of sent) for (const p of m.templateParams) assert.ok(p && !/\n/.test(p), `${m.campaignName}: "${p}"`);
  });
});

test('every WhatsApp message has template wording with exactly its variables', () => {
  const wa = require('../src/services/whatsapp-messages');
  for (const m of wa.MESSAGES) {
    const found = [...new Set((m.wording.match(/\{\{(\d+)\}\}/g) || []))].length;
    assert.equal(found, m.vars.length, m.key);
    assert.doesNotMatch(m.wording, /^\{\{|\}\}$/, `${m.key} must start and end with text`);
    // AiSensy / Meta rules: text between variables, at most 1024 characters, sample values filled in.
    assert.doesNotMatch(m.wording, /\}\}\s*\{\{/, `${m.key}: two variables next to each other`);
    assert.ok(m.wording.length <= 1024, m.key);
    assert.doesNotMatch(wa.sampleMessage(m.key), /\{\{|\[undefined\]/, m.key);
  }
});

describe('change password', () => {
  const { db, app } = makeApp();
  test('a signed-in user changes their password with the current one', async () => {
    await seedMarketplace(db);
    const agent = await signin(app, 'host@fixture.test');
    const page = await agent.get('/account/password').expect(200);
    assert.match(page.text, /Change your password/);
    let token = await csrf(agent, '/account/password');
    const wrong = await agent.post('/account/password').type('form').send({ _csrf: token, current: 'nope', password: 'newpassword1', confirm: 'newpassword1' });
    assert.equal(wrong.status, 422);
    assert.match(wrong.text, /current password is incorrect/);
    token = await csrf(agent, '/account/password');
    await agent.post('/account/password').type('form').send({ _csrf: token, current: 'password123', password: 'newpassword1', confirm: 'newpassword1' }).expect(303);
    await signin(app, 'host@fixture.test', 'newpassword1');
  });

  test('admins need at least 12 characters', async () => {
    const admin = await signinAdmin(app, db);
    const token = await csrf(admin, '/account/password');
    const r = await admin.post('/account/password').type('form').send({ _csrf: token, current: 'admin-password-123', password: 'short-pw1', confirm: 'short-pw1' });
    assert.equal(r.status, 422);
    assert.match(r.text, /at least 12 characters/);
  });

  test('signed-out visitors are sent to sign in', async () => {
    const r = await request(app).get('/account/password');
    assert.equal(r.status, 302);
  });
});
