'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { makeApp, request } = require('./helpers');

test('team@iftarparty.com is the sender, reply-to, contact and alert address by default', () => {
  const out = execFileSync(process.execPath, ['-e', `const c=require(${JSON.stringify(path.join(__dirname, '../src/config'))});process.stdout.write(JSON.stringify([c.smtp.from,c.smtp.replyTo,c.legal.email,c.alertEmail]))`],
    { env: { PATH: process.env.PATH, ADMIN_EMAIL: 'someone@example.com' } });
  assert.deepEqual(JSON.parse(out), ['IftarParty <team@iftarparty.com>', 'team@iftarparty.com', 'team@iftarparty.com', 'team@iftarparty.com']);
});

test('pages show the team address', async () => {
  const { app } = makeApp();
  const text = (await request(app).get('/privacy').expect(200)).text;
  assert.match(text, /mailto:team@iftarparty\.com/);
  assert.doesNotMatch(text, /support@iftarparty\.com/);
});
