'use strict';
/**
 * Transactional messages beyond guest invites: booking confirmations and receipts, new-booking alerts
 * to restaurants, restaurant status and payout notices, host request updates and day-before reminders.
 *
 * Email always goes out (or is logged in demo mode). WhatsApp is used only where an approved template
 * is configured (WHATSAPP_CONFIRM_TEMPLATE, WHATSAPP_RESTAURANT_TEMPLATE, WHATSAPP_REMINDER_TEMPLATE).
 * Every attempt is recorded in message_log. Failures are logged, never thrown: a confirmation that can't be
 * emailed must not undo a payment.
 */
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const ejs = require('ejs');
const config = require('../config');
const notify = require('./notify');
const fmt = require('./format');
const money = require('./money');
const sessions = require('./sessions');
const invites = require('./invites');
const unclaimed = require('./unclaimed');
const waMessages = require('./whatsapp-messages');
const switches = require('./switches');

/**
 * Preview mode: while a preview runs (services/previews.js), email() and whatsapp() record what they
 * would send in this list instead of sending or logging anything.
 */
const capture = new AsyncLocalStorage();

/** The notice email as HTML. */
function renderNotice({ eyebrow = '', heading, paragraphs = [], rows = [], button = null, after = [], footer = FOOTER, unsubscribeUrl = null }) {
  return ejs.renderFile(NOTICE_TEMPLATE, { eyebrow, heading, paragraphs, rows, button, after, footer, unsubscribeUrl });
}

const NOTICE_TEMPLATE = path.join(config.root, 'views', 'emails', 'notice.ejs');
const FOOTER = 'IftarParty · Iftar venues at local restaurants';

const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || 'there';
const url = (p) => `${config.baseUrl}${p}`;
const deliverable = (email) => Boolean(email) && !unclaimed.isPlaceholderEmail(email);

/** Plain-text version of a notice, for clients that don't show HTML. */
function noticeText({ heading, paragraphs = [], rows = [], button, after = [] }) {
  return [
    heading, '',
    ...paragraphs.flatMap((p) => [p, '']),
    ...rows.map(([label, value]) => `${label}: ${value}`),
    rows.length ? '' : null,
    button ? `${button.label}: ${button.url}` : null,
    button ? '' : null,
    ...after,
    '', '– IftarParty',
  ].filter((l) => l !== null).join('\n');
}

/** Render and send one notice email, and log it. Returns the send result. */
async function email(db, { to, subject, eyebrow = '', heading, paragraphs = [], rows = [], button = null, after = [], footer = FOOTER, kind, bookingId = null, unsubscribeUrl = null }) {
  const cap = capture.getStore();
  if (cap) {
    cap.push({ channel: 'email', kind, to, subject, notice: { eyebrow, heading, paragraphs, rows, button, after, footer, unsubscribeUrl } });
    return { status: 'logged' };
  }
  if (!deliverable(to)) return { status: 'skipped' };
  try {
    if (await switches.isOff(db, 'email', kind)) return { status: 'skipped', detail: 'switched off' };
    const html = await renderNotice({ eyebrow, heading, paragraphs, rows, button, after, footer, unsubscribeUrl });
    const text = noticeText({ heading, paragraphs, rows, button, after }) + (unsubscribeUrl ? `\n\nUnsubscribe: ${unsubscribeUrl}` : '');
    const headers = unsubscribeUrl ? { 'List-Unsubscribe': `<${unsubscribeUrl}>` } : undefined;
    const r = await notify.sendEmail({ to, subject, html, text, headers });
    await invites.log(db, null, 'email', to, r, kind, bookingId);
    return r;
  } catch (err) {
    console.error(`[notify:${kind}] email to ${to} failed:`, err.message);
    return { status: 'failed', detail: err.message };
  }
}

/**
 * Send one of the WhatsApp messages in services/whatsapp-messages.js if it's turned on, and log it.
 * The number is normalised first (a 10-digit number gets the default country code).
 */
async function whatsapp(db, { key, to: raw, name, params, previewText, kind, bookingId = null, attempt = 1 }) {
  const to = require('./guestlist').normalizePhone(raw);
  const cap = capture.getStore();
  if (cap) {
    cap.push({ channel: 'whatsapp', kind, key, to: to || raw || '', params });
    return { status: 'logged' };
  }
  if (!to || !waMessages.enabled(key)) return { status: 'skipped' };
  try {
    if (await switches.isOff(db, 'whatsapp', key)) return { status: 'skipped', detail: 'switched off' };
    const r = await notify.sendWhatsApp({ to, name, params, previewText, ...waMessages.names(key) });
    await invites.log(db, null, 'whatsapp', to, r, kind, bookingId, { key, name, params, attempt });
    if (r.status === 'failed' && /AiSensy HTTP 401/.test(r.detail || '')) {
      // A rejected key stops every WhatsApp message: tell the team at once (once an hour), not silently.
      require('./alerts').report(db, new Error('AiSensy rejected AISENSY_API_KEY (401 Unauthorized): no WhatsApp messages are being sent. Copy the API Campaign key from AiSensy → Manage → Developer API into AISENSY_API_KEY in Vercel and redeploy. Failed messages are retried automatically once it works.')).catch(() => {});
    }
    return r;
  } catch (err) {
    console.error(`[notify:${kind}] WhatsApp to ${to} failed:`, err.message);
    return { status: 'failed', detail: err.message };
  }
}

function whenLine(b) {
  return `${fmt.longDate(b.event_date)}, ${fmt.timeRange(b.arrival_time, b.duration_minutes || 90)}`;
}

/** The price breakdown of a booking as [label, value, strong] rows (receipts, confirmations). */
function priceRows(b, addons = []) {
  const m = (v) => money.format(v, b.currency);
  return [
    [`${b.menu_name} (${b.guest_count} × ${m(b.price_per_person)})`, m(b.food_total)],
    ...addons.map((a) => [a.pricing === 'per_guest' ? `${a.name} (${a.quantity} × ${m(a.unit_price)})` : a.name, m(a.total)]),
    ['Venue fee', m(b.hire_fee)],
    ...(b.extra_time_total ? [['Extra time', m(b.extra_time_total)]] : []),
    ['Service fee', m(b.platform_fee + Number(b.discount_amount || 0))],
    ...(Number(b.discount_amount) ? [[`Coupon ${b.coupon_code || ''}`.trim(), `−${m(b.discount_amount)}`]] : []),
    ['Total paid', m(b.total_amount), true],
  ];
}

/** Send a team message (host requests, error alerts) to every ALERT_WHATSAPP number. */
async function team(db, key, { params, previewText, kind, bookingId = null }) {
  return Promise.all(config.alertWhatsApp.map((to) => whatsapp(db, { key, to, name: 'IftarParty team', params, previewText, kind, bookingId })));
}

async function restaurantContact(db, restaurantId) {
  return db.prepare(
    `SELECT r.id, r.name, r.phone, u.name AS owner_name, u.email AS owner_email, u.phone AS owner_phone
     FROM restaurants r JOIN users u ON u.id = r.owner_id WHERE r.id = ?`
  ).get(restaurantId);
}

/**
 * A booking was just paid: email the host a confirmation with the receipt, and alert the restaurant.
 * Claimed once per booking, so the webhook and the return page can both call it safely.
 */
async function bookingConfirmed(db, bookingId) {
  const claimed = (await db.prepare(
    `UPDATE bookings SET confirmation_sent_at = ts_now() WHERE id = ? AND status = 'confirmed' AND confirmation_sent_at IS NULL`
  ).run(bookingId)).changes;
  if (!claimed) return false;
  const svc = require('./bookings');
  const b = await svc.getDetailed(db, bookingId);
  const addons = await svc.bookingAddons(db, b.id);
  const session = sessions.get(b.session).label;
  const venue = `${b.venue_name}, ${b.restaurant_name}`;
  const where = [b.address, b.area, b.city].filter(Boolean).join(', ');

  await Promise.all([
    email(db, {
      to: b.host_email, kind: 'confirmation', bookingId: b.id,
      subject: `Booking confirmed: ${b.title} – ${fmt.shortDate(b.event_date)}`,
      eyebrow: 'Booking confirmed', heading: b.title,
      paragraphs: [
        `Assalamu Alaikum ${firstName(b.host_name)}, your Iftar is booked and paid. ${b.restaurant_name} has been told to expect you.`,
        `${session} · ${whenLine(b)}`,
        `${venue}${where ? ` – ${where}` : ''}`,
      ],
      rows: [...priceRows(b, addons), ['Payment reference', b.payment_ref || '—']],
      button: { label: 'Add your guest list', url: url(`/bookings/${b.id}#guests`) },
      after: [
        `Receipt: ${url(`/bookings/${b.id}/receipt`)}`,
        'Need to change or cancel? Open your booking and use “Request a change or cancellation”.',
      ],
    }),
    whatsapp(db, {
      to: b.host_phone, name: b.host_name, kind: 'confirmation', bookingId: b.id,
      key: 'confirm',
      // {{1}} host first name, {{2}} party title, {{3}} when, {{4}} venue, {{5}} booking link
      params: [firstName(b.host_name), b.title, whenLine(b), invites.venueLine(b), url(`/bookings/${b.id}`)],
      previewText: `Booking confirmed: ${b.title}, ${whenLine(b)} at ${venue}.`,
    }),
    restaurantNewBooking(db, b, addons),
  ]);
  return true;
}

async function restaurantNewBooking(db, b, addons) {
  const r = await restaurantContact(db, b.restaurant_id);
  if (!r) return;
  const dishes = await require('./packages').bookingSelection(db, b.id).catch(() => []);
  const payout = b.total_amount - b.platform_fee;
  await Promise.all([
    email(db, {
      to: r.owner_email, kind: 'new_booking', bookingId: b.id,
      subject: `New booking: ${b.venue_name}, ${fmt.shortDate(b.event_date)} – ${b.guest_count} guests`,
      eyebrow: 'New booking', heading: `${b.venue_name} · ${fmt.longDate(b.event_date)}`,
      paragraphs: [`Assalamu Alaikum ${firstName(r.owner_name)}, ${b.host_name} has booked and paid for an Iftar at ${r.name}.`],
      rows: [
        ['Session', `${sessions.get(b.session).label}, ${fmt.timeRange(b.arrival_time, b.duration_minutes || 90)}`],
        ['Guests', String(b.guest_count)],
        ['Menu', b.menu_name],
        ...dishes.map((g) => [g.label, g.dishes.map((d) => d.name).join(', ')]),
        ...addons.map((a) => ['Extra', a.pricing === 'per_guest' ? `${a.name} × ${a.quantity}` : a.name]),
        ['Host', `${b.host_name}${b.host_phone ? ` · ${b.host_phone}` : ''}`],
        ['Your payout', money.format(payout, b.currency), true],
      ],
      button: { label: 'Open your dashboard', url: url('/restaurant/bookings') },
      after: ['The payout is transferred after the event. Please keep this night and space free for the host.'],
    }),
    whatsapp(db, {
      to: r.owner_phone || r.phone, name: r.owner_name, kind: 'new_booking', bookingId: b.id,
      key: 'restaurant',
      // {{1}} restaurant name, {{2}} venue, {{3}} when, {{4}} guests and menu, {{5}} dashboard link
      params: [r.name, b.venue_name, whenLine(b), `${b.guest_count} guests, ${b.menu_name}`, url('/restaurant/bookings')],
      previewText: `New booking at ${r.name}: ${b.venue_name}, ${whenLine(b)}, ${b.guest_count} guests.`,
    }),
  ]);
}

const STATUS_NOTICE = {
  approved: { whatsapp: 'is live on IftarParty', subject: 'Your listing is live on IftarParty', eyebrow: 'Listing approved', heading: (r) => `${r.name} is live`,
    text: () => 'Your venues now appear in search and hosts can book them. Keep your menus, photos and closed dates up to date.' },
  rejected: { whatsapp: 'wasn’t approved yet', subject: 'Your IftarParty listing needs changes', eyebrow: 'Listing not approved', heading: (r) => `${r.name} wasn’t approved`,
    text: (note) => `Our team couldn’t approve your listing yet. Reason: ${note}. Update your listing and reply to this email when it’s ready for another look.` },
  suspended: { whatsapp: 'is paused on IftarParty', subject: 'Your IftarParty listing is paused', eyebrow: 'Listing suspended', heading: (r) => `${r.name} is paused`,
    text: (note) => `Your venues are hidden from search for now. Reason: ${note}. Existing bookings stay in place. Reply to this email if you have questions.` },
};

/** Tell a restaurant owner their listing was approved, rejected or suspended. */
async function restaurantStatus(db, restaurantId, status, note = '') {
  const n = STATUS_NOTICE[status];
  if (!n) return null;
  const r = await restaurantContact(db, restaurantId);
  if (!r) return null;
  const [mail] = await Promise.all([
    email(db, {
      to: r.owner_email, kind: 'restaurant_status', subject: n.subject, eyebrow: n.eyebrow, heading: n.heading(r),
      paragraphs: [`Assalamu Alaikum ${firstName(r.owner_name)},`, n.text(note || 'not given')],
      button: { label: 'Open your dashboard', url: url('/restaurant') },
    }),
    whatsapp(db, {
      key: 'listing_status', to: r.owner_phone || r.phone, name: r.owner_name, kind: 'restaurant_status',
      params: [firstName(r.owner_name), r.name, n.whatsapp, n.text(note || 'not given'), url('/restaurant')],
      previewText: `${r.name} ${n.whatsapp}. ${n.text(note || 'not given')}`,
    }),
  ]);
  return mail;
}

/** Tell a restaurant a payout was sent. */
async function payoutSent(db, restaurantId, reference, bookingIds) {
  if (!bookingIds.length) return null;
  const r = await restaurantContact(db, restaurantId);
  if (!r) return null;
  const rows = await db.prepare(
    `SELECT b.id, b.event_date, b.guest_count, b.total_amount - b.platform_fee AS amount, b.currency, v.name AS venue_name
     FROM bookings b JOIN venues v ON v.id = b.venue_id WHERE b.id IN (${bookingIds.map(() => '?').join(',')}) ORDER BY b.event_date`
  ).all(...bookingIds);
  const total = rows.reduce((s, x) => s + x.amount, 0);
  const currency = rows[0]?.currency || config.currency;
  whatsapp(db, {
    key: 'payout', to: r.owner_phone || r.phone, name: r.owner_name, kind: 'payout',
    params: [firstName(r.owner_name), money.format(total, currency), `${rows.length} booking${rows.length === 1 ? '' : 's'}`, reference, url('/restaurant/payouts')],
    previewText: `Payout sent: ${money.format(total, currency)} for ${rows.length} booking(s), ref ${reference}.`,
  }).catch(() => {});
  return email(db, {
    to: r.owner_email, kind: 'payout', subject: `Payout sent: ${money.format(total, currency)} (ref ${reference})`,
    eyebrow: 'Payout sent', heading: money.format(total, currency),
    paragraphs: [`Assalamu Alaikum ${firstName(r.owner_name)}, we’ve transferred your payout for ${rows.length} booking${rows.length === 1 ? '' : 's'}.`],
    rows: [
      ...rows.map((x) => [`#${x.id} · ${x.venue_name}, ${fmt.shortDate(x.event_date)} (${x.guest_count} guests)`, money.format(x.amount, x.currency)]),
      ['Transfer reference (UTR)', reference, true],
    ],
    button: { label: 'Payout history', url: url('/restaurant/payouts') },
    after: ['It can take a few hours to show in your bank account. Reply to this email if anything doesn’t match.'],
  });
}

/** A host asked to cancel or change a booking: tell the team and acknowledge to the host. */
async function requestCreated(db, request, b) {
  const label = request.kind === 'cancel' ? 'cancellation' : 'change';
  await Promise.all([
    email(db, {
      to: config.alertEmail, kind: 'request', bookingId: b.id,
      subject: `Host ${label} request: booking #${b.id} (${fmt.shortDate(b.event_date)})`,
      eyebrow: `New ${label} request`, heading: b.title,
      paragraphs: [`${b.host_name} (${b.host_email}) asked for a ${label}:`, request.message || '(no details given)'],
      rows: [['Venue', `${b.venue_name}, ${b.restaurant_name}`], ['Date', whenLine(b)], ['Paid', money.format(b.total_amount, b.currency)]],
      button: { label: 'Open the booking', url: url(`/admin/bookings/${b.id}#requests`) },
    }),
    email(db, {
      to: b.host_email, kind: 'request', bookingId: b.id,
      subject: `We received your ${label} request – ${b.title}`,
      eyebrow: 'Request received', heading: b.title,
      paragraphs: [
        `Assalamu Alaikum ${firstName(b.host_name)}, we’ve received your request and will get back to you within a day.`,
        `Your message: ${request.message || '(no details given)'}`,
        'Your booking stays confirmed until we reply.',
      ],
      button: { label: 'View your booking', url: url(`/bookings/${b.id}`) },
    }),
    whatsapp(db, {
      key: 'request_received', to: b.host_phone, name: b.host_name, kind: 'request', bookingId: b.id,
      params: [firstName(b.host_name), label, b.title, url(`/bookings/${b.id}`)],
      previewText: `We received your ${label} request for ${b.title}. We’ll reply within a day.`,
    }),
    team(db, 'team_request', {
      kind: 'request', bookingId: b.id,
      params: [label, `#${b.id} ${b.title}`, b.host_name, request.message || '(no details given)', url(`/admin/bookings/${b.id}#requests`)],
      previewText: `New ${label} request on booking #${b.id} from ${b.host_name}: ${request.message || '(no details given)'}`,
    }),
  ]);
}

/** Tell the host what was decided on their request. */
async function requestResolved(db, request, b) {
  const label = request.kind === 'cancel' ? 'cancellation' : 'change';
  const reply = request.resolution || (request.status === 'declined' ? 'We couldn’t make this change.' : 'Your request has been handled.');
  whatsapp(db, {
    key: 'request_update', to: b.host_phone, name: b.host_name, kind: 'request', bookingId: b.id,
    params: [firstName(b.host_name), label, b.title, reply, url(b.status === 'confirmed' ? `/bookings/${b.id}` : '/my-parties')],
    previewText: `Update on your ${label} request for ${b.title}: ${reply}`,
  }).catch(() => {});
  return email(db, {
    to: b.host_email, kind: 'request', bookingId: b.id,
    subject: `Update on your ${label} request – ${b.title}`,
    eyebrow: request.status === 'declined' ? 'Request declined' : 'Request done', heading: b.title,
    paragraphs: [`Assalamu Alaikum ${firstName(b.host_name)},`, request.resolution || (request.status === 'declined' ? 'We couldn’t make this change.' : 'Your request has been handled.')],
    button: { label: 'View your booking', url: url(b.status === 'confirmed' ? `/bookings/${b.id}` : '/my-parties') },
  });
}

/** A day before each Iftar: remind guests who haven't declined, and send the host and restaurant a summary. */
async function sendReminders(db, { date } = {}) {
  const svc = require('./bookings');
  const target = date || svc.addDays(svc.todayISO(), 1);
  const due = await db.prepare(`SELECT id FROM bookings WHERE status = 'confirmed' AND event_date = ? AND reminder_sent_at IS NULL ORDER BY id`).all(target);
  let bookings = 0;
  let guests = 0;
  for (const { id } of due) {
    const claimed = (await db.prepare(`UPDATE bookings SET reminder_sent_at = ts_now() WHERE id = ? AND reminder_sent_at IS NULL`).run(id)).changes;
    if (!claimed) continue;
    bookings++;
    try {
      guests += await remindOne(db, await svc.getDetailed(db, id));
    } catch (err) {
      console.error(`[reminders] booking ${id} failed:`, err);
    }
  }
  return { date: target, bookings, guests };
}

async function remindOne(db, b) {
  const svc = require('./bookings');
  const list = await db.prepare(
    `SELECT * FROM guests WHERE booking_id = ? AND invited_at IS NOT NULL AND rsvp_status <> 'no' ORDER BY name`
  ).all(b.id);
  const where = `${b.venue_name}, ${b.restaurant_name}${[b.address, b.area, b.city].filter(Boolean).length ? ` – ${[b.address, b.area, b.city].filter(Boolean).join(', ')}` : ''}`;
  for (const g of list) {
    const link = invites.rsvpUrl(g);
    const pending = g.rsvp_status === 'pending' || g.rsvp_status === 'maybe';
    await Promise.all([
      g.email && email(db, {
        to: g.email, kind: 'reminder', bookingId: b.id,
        subject: `Tomorrow: ${b.title}`, eyebrow: 'See you tomorrow', heading: b.title,
        paragraphs: [
          `Assalamu Alaikum ${firstName(g.name)}, a reminder that ${b.host_name}’s Iftar is tomorrow.`,
          `When: ${whenLine(b)}`, `Where: ${where}`,
          pending ? 'Please let the host know if you can make it.' : 'Your RSVP is in – see you there!',
        ],
        button: { label: pending ? 'RSVP now' : 'View or change your RSVP', url: link },
        footer: `Sent on behalf of ${b.host_name} via IftarParty`,
      }),
      g.phone && whatsapp(db, {
        to: g.phone, name: g.name, kind: 'reminder', bookingId: b.id,
        key: 'reminder',
        // {{1}} guest first name, {{2}} party title, {{3}} when, {{4}} venue, {{5}} RSVP link
        params: [firstName(g.name), b.title, whenLine(b), invites.venueLine(b), link],
        previewText: `Reminder: ${b.title} is tomorrow, ${whenLine(b)} at ${b.venue_name}. ${link}`,
      }),
    ]);
    await db.prepare('UPDATE guests SET reminded_at = ts_now() WHERE id = ?').run(g.id).catch(() => {});
  }
  const r = await svc.rsvpSummary(db, b.id);
  const rsvpRows = [['Coming', `${r.yes} (${r.headcount} people)`], ['Maybe', String(r.maybe)], ['No reply yet', String(r.pending)], ['Can’t come', String(r.no)]];
  const contact = await restaurantContact(db, b.restaurant_id);
  await Promise.all([
    email(db, {
      to: b.host_email, kind: 'reminder', bookingId: b.id,
      subject: `Tomorrow: ${b.title} – RSVP summary`, eyebrow: 'Your Iftar is tomorrow', heading: b.title,
      paragraphs: [`Assalamu Alaikum ${firstName(b.host_name)}, here’s where your guest list stands. ${list.length ? `We’ve reminded ${list.length} guest${list.length === 1 ? '' : 's'}.` : 'You haven’t invited anyone through IftarParty yet.'}`, `${whenLine(b)} · ${where}`],
      rows: [...rsvpRows, ['Booked for', `${b.guest_count} guests`, true]],
      button: { label: 'Open your guest list', url: url(`/bookings/${b.id}#guests`) },
      after: [`Restaurant contact: ${b.restaurant_name}${b.restaurant_phone ? `, ${b.restaurant_phone}` : ''}`],
    }),
    contact && email(db, {
      to: contact.owner_email, kind: 'reminder', bookingId: b.id,
      subject: `Tomorrow: ${b.venue_name} – ${b.guest_count} guests`, eyebrow: 'Booking tomorrow', heading: `${b.venue_name} · ${fmt.longDate(b.event_date)}`,
      paragraphs: [`Assalamu Alaikum ${firstName(contact.owner_name)}, a reminder of tomorrow’s Iftar booking.`],
      rows: [
        ['Session', `${sessions.get(b.session).label}, ${fmt.timeRange(b.arrival_time, b.duration_minutes || 90)}`],
        ['Booked for', `${b.guest_count} guests · ${b.menu_name}`],
        ['RSVPs so far', `${r.headcount} people confirmed`],
        ['Host', `${b.host_name}${b.host_phone ? ` · ${b.host_phone}` : ''}`],
      ],
      button: { label: 'Booking details', url: url('/restaurant/bookings') },
    }),
    whatsapp(db, {
      key: 'host_reminder', to: b.host_phone, name: b.host_name, kind: 'reminder', bookingId: b.id,
      params: [firstName(b.host_name), b.title, whenLine(b), `${r.yes} coming (${r.headcount} people), ${r.maybe} maybe, ${r.pending} no reply`, url(`/bookings/${b.id}#guests`)],
      previewText: `Your Iftar ${b.title} is tomorrow, ${whenLine(b)}. ${r.headcount} people coming so far.`,
    }),
    contact && whatsapp(db, {
      key: 'restaurant_reminder', to: contact.owner_phone || contact.phone, name: contact.owner_name, kind: 'reminder', bookingId: b.id,
      params: [contact.name, b.venue_name, whenLine(b), `${b.guest_count} guests, ${b.menu_name}, ${r.headcount} confirmed`, url('/restaurant/bookings')],
      previewText: `Booking tomorrow at ${b.venue_name}: ${whenLine(b)}, ${b.guest_count} guests.`,
    }),
  ]);
  return list.length;
}

module.exports = {
  capture, renderNotice, remindOne, email, whatsapp, team, priceRows, bookingConfirmed, restaurantStatus, payoutSent, requestCreated, requestResolved, sendReminders, noticeText,
};
