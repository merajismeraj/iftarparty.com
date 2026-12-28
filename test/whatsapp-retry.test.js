'use strict';
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { request, makeApp, csrf, seedMarketplace, signinAdmin } = require('./helpers');
const config = require('../src/config');
const notify = require('../src/services/notify');
const notifications = require('../src/services/notifications');
const retry = require('../src/services/wa-retry');

describe('WhatsApp: rejected AiSensy key is detected, alerted and failed messages are retried', () => {
  const { db, app } = makeApp();
  const realFetch = global.fetch;
  let keyOk = false;
  const sent = [];
  let fx;
  let admin;

  before(async () => {
    config.whatsapp.aisensy.apiKey = 'eyJtest.key.sig';
    config.whatsapp.more.LISTING_STATUS.campaign = 'iftar_listing_update';
    config.whatsapp.more.PAYOUT.campaign = 'iftar_payout_sent';
    global.fetch = async (url, opts) => {
      if (!String(url).includes('aisensy')) return realFetch(url, opts);
      const body = JSON.parse(opts.body);
      if (!keyOk) return new Response(JSON.stringify({ name: '_PlatformError', message: 'Unauthorized' }), { status: 401 });
      if (body.campaignName === '__iftarparty_key_check__') return new Response(JSON.stringify({ message: 'Campaign not found' }), { status: 400 });
      sent.push(body);
      return new Response(JSON.stringify({ submitted_message_id: `m${sent.length}` }), { status: 200 });
    };
    fx = await seedMarketplace(db);
    await db.prepare(`UPDATE restaurants SET status = 'pending' WHERE id = ?`).run(fx.restaurantId);
    await db.prepare(`UPDATE users SET phone = '+919811000111' WHERE id = ?`).run(fx.ownerId);
    admin = await signinAdmin(app, db);
  });
  after(() => {
    global.fetch = realFetch;
    config.whatsapp.aisensy.apiKey = '';
    config.whatsapp.more.LISTING_STATUS.campaign = '';
    config.whatsapp.more.PAYOUT.campaign = '';
  });

  test('with a rejected key: approval logs a retryable failure and the health pages say so', async () => {
    const token = await csrf(admin, `/admin/restaurants/${fx.restaurantId}`);
    await admin.post(`/admin/restaurants/${fx.restaurantId}/status`).type('form').send({ _csrf: token, status: 'approved' }).expect(303);
    await new Promise((r) => setTimeout(r, 50));
    const m = await db.prepare(`SELECT * FROM message_log WHERE channel = 'whatsapp' ORDER BY id DESC`).get();
    assert.equal(m.status, 'failed');
    assert.match(m.detail, /AiSensy HTTP 401/);
    assert.equal(m.wa_key, 'listing_status');
    assert.equal(JSON.parse(m.wa_params).length, 5);
    assert.equal(await retry.pending(db), 1);

    assert.equal((await notify.checkAiSensyKey({ fresh: true })).state, 'rejected');
    assert.equal((await request(app).get('/healthz?whatsapp=1').expect(200)).text, 'whatsapp key: rejected');
    const page = await admin.get('/admin/whatsapp').expect(200);
    assert.match(page.text, /AiSensy rejects the API key/);
    assert.match(page.text, /1 failed message/);
    const sys = await admin.get('/admin/system').expect(200);
    assert.match(sys.text, /AiSensy rejects AISENSY_API_KEY/);
    // Retrying while the key is still rejected does nothing.
    await admin.post('/admin/whatsapp/retry').type('form').send({ _csrf: token }).expect(303);
    assert.equal(await retry.pending(db), 1);
  });

  test('once the key works, retry sends the message once, and resend sends the notice again', async () => {
    keyOk = true;
    assert.equal((await notify.checkAiSensyKey({ fresh: true })).state, 'accepted');
    assert.equal((await request(app).get('/healthz?whatsapp=1').expect(200)).text, 'whatsapp key: accepted');
    const token = await csrf(admin, '/admin/whatsapp');
    await admin.post('/admin/whatsapp/retry').type('form').send({ _csrf: token }).expect(303);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].campaignName, 'iftar_listing_update');
    assert.equal(sent[0].destination, '+919811000111');
    assert.equal(await retry.pending(db), 0);
    assert.equal((await retry.retryFailed(db)).tried, 0, 'never sent twice');
    const last = await db.prepare(`SELECT status, attempt FROM message_log WHERE channel = 'whatsapp' ORDER BY id DESC`).get();
    assert.deepEqual(last, { status: 'sent', attempt: 2 });

    await admin.post(`/admin/restaurants/${fx.restaurantId}/status-resend`).type('form').send({ _csrf: token }).expect(303);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(sent.length, 2);
  });

  test('a message that keeps failing stops after three attempts', async () => {
    keyOk = false;
    await notifications.whatsapp(db, { key: 'payout', to: '+919811000222', name: 'X', params: ['a', 'b', 'c', 'd', 'e'], previewText: 't', kind: 'payout' });
    for (let i = 0; i < 4; i++) {
      await db.prepare(`UPDATE message_log SET retried_at = NULL WHERE id = (SELECT MAX(id) FROM message_log WHERE retried_at IS NULL AND status = 'failed' AND channel = 'whatsapp')`).run().catch(() => {});
      await retry.retryFailed(db);
    }
    const attempts = await db.prepare(`SELECT attempt FROM message_log WHERE recipient = '+919811000222' ORDER BY id`).all();
    assert.deepEqual(attempts.map((a) => a.attempt), [1, 2, 3]);
  });
});
