'use strict';
const crypto = require('node:crypto');
const express = require('express');
const config = require('../config');
const { runDaily } = require('../services/daily');

/** Scheduled jobs, called by Vercel Cron with "Authorization: Bearer $CRON_SECRET". */
module.exports = (db) => {
  const router = express.Router();
  const authorised = (req) => {
    if (!config.cronSecret) return false;
    const given = Buffer.from(String(req.get('authorization') || ''));
    const expected = Buffer.from(`Bearer ${config.cronSecret}`);
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  };
  router.all('/daily', async (req, res) => {
    if (!authorised(req)) return res.status(config.cronSecret ? 401 : 404).json({ error: config.cronSecret ? 'unauthorised' : 'CRON_SECRET is not set' });
    const result = await runDaily(db);
    console.log('[cron] daily', JSON.stringify(result));
    res.json({ ok: true, ...result });
  });
  return router;
};
