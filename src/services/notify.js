'use strict';
const nodemailer = require('nodemailer');
const config = require('../config');

let transporter;
function mailer() {
  if (!config.smtp.host) return null;
  transporter ??= nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
    // Fail in seconds, not minutes: a serverless request is cut off long before nodemailer's defaults.
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
  });
  return transporter;
}

/** Emails not sent because SMTP isn't configured (demo mode), newest last – lets tests and previews see them. */
const outbox = [];
let warnedNoSmtp = false;

/** Send an email. Without SMTP configured the message is logged (demo mode). */
async function sendEmail({ to, subject, html, text, headers }) {
  const t = mailer();
  if (!t) {
    if (config.isProduction && !warnedNoSmtp) {
      warnedNoSmtp = true;
      console.error('[email] SMTP_HOST is not set in production: emails (password resets, confirmations, alerts) are NOT sent, only logged.');
    }
    outbox.push({ to, subject, text, html, headers, at: new Date() });
    if (outbox.length > 200) outbox.shift();
    if (!process.env.QUIET_DEMO_EMAIL) console.log(`[email:demo] to=${to} subject="${subject}"\n${text}\n`);
    return { status: 'logged', detail: 'SMTP not configured – logged only' };
  }
  try {
    const info = await t.sendMail({ from: config.smtp.from, replyTo: config.smtp.replyTo, to, subject, html, text, headers });
    return { status: 'sent', detail: info.messageId || '' };
  } catch (err) {
    console.error(`[email] sending "${subject}" failed via ${config.smtp.host}:${config.smtp.port}:`, err.message);
    return { status: 'failed', detail: err.message };
  }
}

/**
 * WhatsApp goes through AiSensy when its API key is set, otherwise Meta's Cloud API when a token and
 * phone number id are set; with neither, messages are only logged.
 */
function whatsappProvider() {
  if (config.whatsapp.aisensy.apiKey) return 'aisensy';
  if (config.whatsapp.token && config.whatsapp.phoneNumberId) return 'meta';
  return null;
}
function whatsappEnabled() {
  return Boolean(whatsappProvider());
}

/**
 * Template parameters may not contain newlines, tabs or more than four consecutive spaces, and may not
 * be empty – Meta rejects the whole message otherwise (error 132018).
 */
function templateParam(value) {
  const text = String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
  return (text || '-').slice(0, 1000);
}

/**
 * Send a WhatsApp message with Meta's WhatsApp Cloud API. Business-initiated messages must use a
 * pre-approved template; ours take positional body parameters ({{1}} guest name, {{2}} party title, …).
 * Returns { status: 'sent', providerId } on acceptance – delivery and read receipts arrive later via the
 * webhook (routes/webhooks.js). Without credentials the message is only logged (demo mode).
 */
async function sendWhatsApp({ to, params = [], previewText, template, name, campaign }) {
  const provider = whatsappProvider();
  if (!provider) {
    if (!process.env.QUIET_DEMO_EMAIL) console.log(`[whatsapp:demo] to=${to}\n${previewText}\n`);
    return { status: 'logged', detail: 'WhatsApp not configured – logged only' };
  }
  if (provider === 'aisensy') return sendViaAiSensy({ to, params, template, name, campaign });
  const { token, phoneNumberId, templateLang, apiVersion } = config.whatsapp;
  try {
    const res = await fetch(`https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: String(to).replace(/\D/g, ''),
        type: 'template',
        template: {
          name: template || config.whatsapp.templateName,
          language: { code: templateLang },
          components: [{ type: 'body', parameters: params.map((p) => ({ type: 'text', text: templateParam(p) })) }],
        },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const e = body?.error || {};
      const why = e.error_data?.details || e.message || `HTTP ${res.status}`;
      return { status: 'failed', detail: e.code ? `(#${e.code}) ${why}` : why };
    }
    const id = body?.messages?.[0]?.id || '';
    return { status: 'sent', detail: id, providerId: id || null };
  } catch (err) {
    return { status: 'failed', detail: `WhatsApp API unreachable: ${err.message}` };
  }
}

/**
 * AiSensy API campaign (https://wiki.aisensy.com/en/articles/11501889-api-reference-docs): POST the
 * campaign name, destination with country code and the template parameters, in template order.
 * AiSensy reports no delivery receipts to us, so a guest stays at "sent".
 */
async function sendViaAiSensy({ to, params, template, name, campaign }) {
  const { apiKey, inviteCampaign, cancelCampaign, endpoint } = config.whatsapp.aisensy;
  const campaignName = campaign || (template && template === config.whatsapp.cancelTemplateName ? cancelCampaign : inviteCampaign);
  const digits = String(to).replace(/\D/g, '');
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apiKey,
        campaignName,
        destination: `+${digits}`,
        userName: templateParam(name || params[0] || 'Guest').slice(0, 100),
        source: 'iftarparty.com',
        templateParams: params.map(templateParam),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    let body = {};
    try { body = JSON.parse(text); } catch { /* plain text */ }
    if (!res.ok) {
      // { message, name: "ERR400", errorCode, errorMessage, aisTraceId }, or { name: "PlatformError", message: "Unauthorized" }
      // for a bad API key. AiSensy support asks for the aisTraceId.
      const why = [body.message, body.errorMessage].filter((x, i, a) => x && a.indexOf(x) === i).join(' – ') || text;
      const hint = res.status === 401 ? ' (check AISENSY_API_KEY: Developer → API Campaign key)' : '';
      return { status: 'failed', detail: `AiSensy HTTP ${res.status}: ${String(why).slice(0, 300)}${hint}${body.aisTraceId ? ` [trace ${body.aisTraceId}]` : ''}` };
    }
    // 200 means accepted and queued, not delivered: delivery failures show in AiSensy's campaign report.
    const id = body.submitted_message_id || '';
    return { status: 'sent', detail: `AiSensy campaign ${campaignName}${id ? ` · ${id}` : ''}`, providerId: id || null };
  } catch (err) {
    return { status: 'failed', detail: `AiSensy unreachable: ${err.message}` };
  }
}

/**
 * Is the AiSensy key accepted? Posts to a campaign name that doesn't exist, so nothing can be sent:
 * AiSensy answers 401 for a bad key and another error (campaign not found) for a good one.
 * Cached for 10 minutes. Returns { state: 'accepted' | 'rejected' | 'unknown' | 'off', detail }.
 */
let keyCache = null;
async function checkAiSensyKey({ fresh = false } = {}) {
  const { apiKey, endpoint } = config.whatsapp.aisensy;
  if (!apiKey) return { state: 'off', detail: 'AISENSY_API_KEY is not set' };
  if (!fresh && keyCache && keyCache.key === apiKey && Date.now() - keyCache.at < 10 * 60_000) return keyCache.result;
  let result;
  try {
    const res = await fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey, campaignName: '__iftarparty_key_check__', destination: '+910000000000', userName: 'Key check', templateParams: [] }),
      signal: AbortSignal.timeout(10_000),
    });
    const text = (await res.text()).slice(0, 200);
    result = res.status === 401
      ? { state: 'rejected', detail: `AiSensy answered 401 Unauthorized: ${text}` }
      : res.status >= 500 ? { state: 'unknown', detail: `AiSensy HTTP ${res.status}` } : { state: 'accepted', detail: `Key accepted (AiSensy HTTP ${res.status} for the test campaign name, as expected)` };
  } catch (err) {
    result = { state: 'unknown', detail: `AiSensy unreachable: ${err.message}` };
  }
  keyCache = { key: apiKey, at: Date.now(), result };
  return result;
}

/** Meta webhook signature: X-Hub-Signature-256 = "sha256=" + HMAC-SHA256(app secret, raw body). */
function verifyWhatsAppSignature(rawBody, header) {
  const secret = config.whatsapp.appSecret;
  if (!secret || typeof header !== 'string' || !header.startsWith('sha256=')) return false;
  const expected = Buffer.from(require('node:crypto').createHmac('sha256', secret).update(rawBody).digest('hex'));
  const given = Buffer.from(header.slice(7));
  return expected.length === given.length && require('node:crypto').timingSafeEqual(expected, given);
}

/** Connect and log in to the SMTP server without sending anything. */
async function verifySmtp() {
  const t = mailer();
  if (!t) return { ok: false, detail: 'SMTP_HOST is not set' };
  try {
    await Promise.race([t.verify(), new Promise((_, no) => setTimeout(() => no(new Error('timed out after 15 s')), 15_000))]);
    return { ok: true, detail: `Connected and signed in to ${config.smtp.host}:${config.smtp.port}` };
  } catch (err) {
    return { ok: false, detail: `${config.smtp.host}:${config.smtp.port} – ${err.message}` };
  }
}

module.exports = { checkAiSensyKey, verifySmtp, outbox, sendEmail, sendWhatsApp, whatsappEnabled, whatsappProvider, templateParam, verifyWhatsAppSignature };
