'use strict';
process.env.QUIET_DEMO_EMAIL = '1';
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
// helpers first: it sets the test environment (BASE_URL, in-memory database) before config loads.
const { makeApp, csrf, seedMarketplace, signin, signinAdmin } = require('./helpers');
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
      assert.match(page.text, /Cancellation notice test sent/);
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
  const realFetch = global.fetch;
  after(() => { global.fetch = realFetch; config.whatsapp.aisensy.apiKey = ''; config.whatsapp.aisensy.confirmCampaign = ''; });

  test('a campaign name alone turns a message on, and numbers get the country code', async () => {
    const calls = [];
    config.whatsapp.aisensy.apiKey = 'test-key';
    global.fetch = async (url, opts) => { calls.push(JSON.parse(opts.body)); return new Response('{}', { status: 200 }); };
    assert.equal(notifications.optionalEnabled('', ''), false);
    let r = await notifications.whatsapp(db, { to: '98765 43210', name: 'Aisha', template: '', campaign: '', params: ['a'], kind: 'confirmation' });
    assert.equal(r.status, 'skipped');
    config.whatsapp.aisensy.confirmCampaign = 'booking_confirmed';
    assert.ok(systemcheck.whatsappTests().some((t) => t.key === 'confirm' && t.campaign === 'booking_confirmed'));
    assert.ok(!systemcheck.whatsappTests().some((t) => t.key === 'reminder'));
    r = await notifications.whatsapp(db, { to: '98765 43210', name: 'Aisha', template: '', campaign: 'booking_confirmed', params: ['a'], kind: 'confirmation' });
    assert.equal(r.status, 'sent');
    assert.equal(calls[0].campaignName, 'booking_confirmed');
    assert.equal(calls[0].destination, '+919876543210');
  });
});
