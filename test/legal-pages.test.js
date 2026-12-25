'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { makeApp } = require('./helpers');

test('About page and footer name the company behind IftarParty', async () => {
  const { app } = makeApp();
  const r = await request(app).get('/about').expect(200);
  assert.match(r.text, /Trillion Ventures Private Limited/);
  assert.match(r.text, /EdVenture Park HQ, Masab Tank, Hyderabad 500028/);
  assert.match(r.text, /wa\.me\/918019136163/);
  assert.match(r.text, /operated by Trillion Ventures Private Limited/);
  await request(app).get('/contact').expect(301).expect('Location', '/about');
  const terms = await request(app).get('/terms').expect(200);
  assert.match(terms.text, /operated by Trillion Ventures Private Limited/);
  const map = await request(app).get('/sitemap.xml').expect(200);
  assert.match(map.text, /\/about</);
});
