'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('AISENSY_API_KEY is cleaned of spaces, line breaks and quotes; a non-JWT key fails the system check', () => {
  const load = (v) => {
    for (const k of Object.keys(require.cache)) if (k.includes('/src/')) delete require.cache[k];
    process.env.AISENSY_API_KEY = v;
    return { config: require('../src/config'), check: require('../src/services/systemcheck') };
  };
  assert.equal(load(' "eyJhbGci.eyJpZCI6.sig-_1"\n').config.whatsapp.aisensy.apiKey, 'eyJhbGci.eyJpZCI6.sig-_1');
  assert.equal(load("'eyJa.b.c'").config.whatsapp.aisensy.apiKey, 'eyJa.b.c');
  assert.notEqual(load('eyJa.b.c').check.whatsappCheck().status, 'fail');
  const bad = load('abc123-project-key').check.whatsappCheck();
  assert.equal(bad.status, 'fail');
  assert.match(bad.detail, /401 Unauthorized/);
  assert.match(bad.fix, /starts with “eyJ”/);
  delete process.env.AISENSY_API_KEY;
});
