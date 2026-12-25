'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
require('./helpers');

test('AiSensy campaign names default to the IftarParty campaigns, and "off" stops one', () => {
  const keys = Object.keys(process.env).filter((k) => /^AISENSY_.*_CAMPAIGN$/.test(k));
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  process.env.AISENSY_PAYOUT_CAMPAIGN = 'off';
  process.env.AISENSY_REVIEW_OWNER_CAMPAIGN = 'my_reviews';
  delete require.cache[require.resolve('../src/config')];
  try {
    const config = require('../src/config');
    assert.equal(config.whatsapp.aisensy.confirmCampaign, 'iftar_booking_confirmed');
    assert.equal(config.whatsapp.aisensy.reminderCampaign, 'iftar_guest_reminder');
    assert.equal(config.whatsapp.more.PARTNER_WELCOME.campaign, 'iftar_partner_account');
    assert.equal(config.whatsapp.more.TEAM_ERROR.campaign, 'iftar_team_error');
    assert.equal(config.whatsapp.more.PAYOUT.campaign, '');
    assert.equal(config.whatsapp.more.REVIEW_OWNER.campaign, 'my_reviews');
    assert.equal(config.whatsapp.more.PAYOUT.template, '');
  } finally {
    delete process.env.AISENSY_REVIEW_OWNER_CAMPAIGN;
    Object.assign(process.env, saved);
    delete require.cache[require.resolve('../src/config')];
  }
});
