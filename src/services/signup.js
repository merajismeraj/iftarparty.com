'use strict';
/**
 * Step-by-step sign-up: email → password → a 6-digit code emailed to that address → account.
 * Until the code is entered nothing exists in users; the attempt lives in signup_attempts, keyed by a
 * random id kept in the session. Only hashes of the password and the code are stored.
 */
const crypto = require('node:crypto');
const config = require('../config');
const notifications = require('./notifications');

const CODE_MINUTES = 15;
const MAX_TRIES = 5;
const RESEND_SECONDS = 30;

const codeHash = (id, code) => crypto.createHmac('sha256', config.sessionSecret).update(`${id}:${code}`).digest('hex');
const toDate = (ts) => new Date(`${String(ts).replace(' ', 'T')}Z`);

/** Password rules, also shown live next to the field. */
const RULES = [
  ['len', 'At least 8 characters', (p) => p.length >= 8],
  ['letter', 'A letter', (p) => /[A-Za-z]/.test(p)],
  ['number', 'A number', (p) => /\d/.test(p)],
];
const passwordProblems = (p) => RULES.filter(([, , ok]) => !ok(String(p || ''))).map(([, label]) => label);

async function start(db, email, role) {
  const id = crypto.randomBytes(18).toString('base64url');
  await db.prepare('INSERT INTO signup_attempts (id, email, role) VALUES (?, ?, ?)').run(id, email, role);
  return id;
}

async function get(db, id) {
  if (typeof id !== 'string' || id.length < 20) return null;
  return await db.prepare(`SELECT * FROM signup_attempts WHERE id = ? AND created_at > ts_now('-1 day')`).get(id) || null;
}

async function setPassword(db, id, hash) {
  await db.prepare('UPDATE signup_attempts SET password_hash = ? WHERE id = ?').run(hash, id);
}

/** Seconds until another code may be sent (0 = now). */
function resendWait(attempt) {
  if (!attempt.code_sent_at) return 0;
  return Math.max(0, Math.ceil(RESEND_SECONDS - (Date.now() - toDate(attempt.code_sent_at).getTime()) / 1000));
}

async function sendCode(db, attempt) {
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  await db.prepare('UPDATE signup_attempts SET code_hash = ?, code_sent_at = ts_now(), tries = 0 WHERE id = ?').run(codeHash(attempt.id, code), attempt.id);
  await notifications.email(db, {
    to: attempt.email, kind: 'account', subject: `${code} is your IftarParty code`,
    eyebrow: 'Confirm your email', heading: code,
    paragraphs: ['Enter this code on IftarParty to finish creating your account.'],
    after: [`It expires in ${CODE_MINUTES} minutes. If you didn’t try to sign up, you can ignore this email.`],
  });
  return code;
}

/** 'ok' | 'wrong' | 'expired' | 'locked' */
async function checkCode(db, attempt, code) {
  if (!attempt.code_hash || Date.now() - toDate(attempt.code_sent_at).getTime() > CODE_MINUTES * 60_000) return 'expired';
  if (attempt.tries >= MAX_TRIES) return 'locked';
  const given = codeHash(attempt.id, String(code || '').replace(/\D/g, ''));
  if (crypto.timingSafeEqual(Buffer.from(given), Buffer.from(attempt.code_hash))) return 'ok';
  await db.prepare('UPDATE signup_attempts SET tries = tries + 1 WHERE id = ?').run(attempt.id);
  return attempt.tries + 1 >= MAX_TRIES ? 'locked' : 'wrong';
}

const finish = (db, id) => db.prepare('DELETE FROM signup_attempts WHERE id = ?').run(id);
const cleanup = (db) => db.prepare(`DELETE FROM signup_attempts WHERE created_at < ts_now('-1 day')`).run();

module.exports = { RULES, passwordProblems, start, get, setPassword, sendCode, checkCode, resendWait, finish, cleanup, CODE_MINUTES };
