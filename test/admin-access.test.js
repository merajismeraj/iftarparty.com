'use strict';
const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const { makeApp, csrf, signinAdmin, signupHost, seedMarketplace } = require('./helpers');

describe('granting and revoking admin access', () => {
  const { db, app } = makeApp();
  let admin;
  const add = async (body) => {
    const token = await csrf(admin, '/admin/users');
    return admin.post('/admin/admins').type('form').send({ _csrf: token, ...body }).expect(303);
  };
  const role = async (email) => (await db.prepare('SELECT role FROM users WHERE lower(email) = ?').get(email))?.role;

  before(async () => { admin = await signinAdmin(app, db); });

  test('a new email gets a Google sign-in admin account; an existing host is promoted', async () => {
    await add({ email: 'New.Admin@Example.com', name: 'New Admin' });
    const u = await db.prepare(`SELECT * FROM users WHERE email = 'new.admin@example.com'`).get();
    assert.deepEqual([u.role, u.password_hash, u.name], ['admin', '', 'New Admin']);
    assert.match((await admin.get('/admin/users?role=admin')).text, /new\.admin@example\.com is now an admin/);

    await signupHost(app, 'Some Host', 'host@x.test');
    await add({ email: 'host@x.test' });
    assert.equal(await role('host@x.test'), 'admin');
    assert.equal((await db.prepare(`SELECT COUNT(*) n FROM admin_actions WHERE action = 'admin.grant'`).get()).n, 2);
  });

  test('restaurant owners and bad emails are refused; only admins can grant', async () => {
    const fx = await seedMarketplace(db);
    const ownerEmail = (await db.prepare('SELECT email FROM users WHERE id = ?').get(fx.ownerId)).email;
    await add({ email: ownerEmail });
    assert.equal(await role(ownerEmail), 'restaurant');
    await add({ email: 'not-an-email' });
    const host = await signupHost(app, 'Other Host', 'other@x.test');
    const token = await csrf(host, '/');
    await host.post('/admin/admins').type('form').send({ _csrf: token, email: 'other@x.test' }).expect(403);
    assert.equal(await role('other@x.test'), 'host');
  });

  test('admins can be removed, but not yourself', async () => {
    const id = (await db.prepare(`SELECT id FROM users WHERE email = 'host@x.test'`).get()).id;
    let token = await csrf(admin, '/admin/users');
    await admin.post(`/admin/users/${id}/revoke-admin`).type('form').send({ _csrf: token }).expect(303);
    assert.equal(await role('host@x.test'), 'host');
    const self = (await db.prepare(`SELECT id FROM users WHERE email = 'admin@test.local'`).get()).id;
    token = await csrf(admin, '/admin/users');
    await admin.post(`/admin/users/${self}/revoke-admin`).type('form').send({ _csrf: token }).expect(303);
    assert.equal(await role('admin@test.local'), 'admin');
  });
});
