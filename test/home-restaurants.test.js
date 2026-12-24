'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { makeApp, seedMarketplace, request } = require('./helpers');

test('the homepage shows a rail of bookable restaurants, then coming-soon ones', async () => {
  const { db, app } = makeApp();
  let page = (await request(app).get('/').expect(200)).text;
  assert.doesNotMatch(page, /Restaurants on IftarParty/, 'hidden when there is nothing to show');

  const fx = await seedMarketplace(db);
  await db.prepare(`INSERT INTO venue_images (venue_id, filename, sort_order) VALUES (?, 'cover.jpg', 0)`).run(fx.venueId);
  const uid = Number((await db.prepare(`INSERT INTO users (name, email, password_hash, role) VALUES ('Soon', 'soon@x.test', '', 'restaurant')`).run()).lastInsertRowid);
  await db.prepare(`INSERT INTO restaurants (owner_id, name, area, city, status) VALUES (?, 'Shah Ghouse', 'Tolichowki', 'Hyderabad', 'approved')`).run(uid);

  page = (await request(app).get('/').expect(200)).text;
  assert.match(page, /<h2 class="home-h2">Restaurants on IftarParty<\/h2>/);
  assert.match(page, /1 bookable now · 1 coming soon/);
  const live = page.indexOf(`href="/venues/${fx.venueId}"`);
  const soon = page.indexOf('Shah Ghouse');
  assert.ok(live > 0 && soon > live, 'bookable first, then coming soon');
  assert.match(page, /Fixture Kitchen<\/strong>\s*<span class="rcard-meta">Kurla<\/span>\s*<span class="rcard-price">from <strong>₹500<\/strong>\/guest/);
  assert.match(page, /<span class="rcard-pill">Coming soon<\/span>/);
  assert.match(page, /href="\/search"><span>See all venues →<\/span>/);
});
