'use strict';
/**
 * Every WhatsApp message the app can send, in one place. Each mirrors an email. "invite" and "cancel" are
 * always on once WhatsApp is configured; the rest are off until their approved template (Meta) or Live
 * API campaign (AiSensy) is named in the environment. Each template's body variables are {{1}}, {{2}}, …
 * in the order of `vars`; the README has suggested wording for each.
 */
const config = require('../config');

const more = (k) => ({ template: () => config.whatsapp.more[k].template, campaign: () => config.whatsapp.more[k].campaign, env: k });
const W = () => config.whatsapp;
const A = () => config.whatsapp.aisensy;
const WHEN = 'Friday, 20 February 2026, 6:00 PM – 7:30 PM';

const MESSAGES = [
  { key: 'invite', label: 'Guest invitation', to: 'Guests', when: 'The host sends invites', core: true,
    template: () => W().templateName, campaign: () => A().inviteCampaign, env: 'INVITE',
    vars: ['guest first name', 'party title', 'date and time', 'venue', 'RSVP link'],
    sample: (n) => [n, 'IftarParty test invitation', WHEN, 'Test venue, IftarParty', `${config.baseUrl}/`] },
  { key: 'cancel', label: 'Party cancelled', to: 'Invited guests', when: 'A booking is cancelled', core: true,
    template: () => W().cancelTemplateName, campaign: () => A().cancelCampaign, env: 'CANCEL',
    vars: ['guest first name', 'party title', 'date', 'venue'],
    sample: (n) => [n, 'IftarParty test invitation', 'Friday, 20 February 2026', 'Test venue, IftarParty'] },
  { key: 'confirm', label: 'Booking confirmed', to: 'Host', when: 'After payment',
    template: () => W().confirmTemplate, campaign: () => A().confirmCampaign, env: 'CONFIRM',
    vars: ['host first name', 'party title', 'date and time', 'venue', 'booking link'],
    sample: (n) => [n, 'IftarParty test booking', WHEN, 'Test venue, IftarParty', `${config.baseUrl}/my-parties`] },
  { key: 'restaurant', label: 'New booking', to: 'Restaurant', when: 'After payment',
    template: () => W().restaurantTemplate, campaign: () => A().restaurantCampaign, env: 'RESTAURANT',
    vars: ['restaurant name', 'venue', 'date and time', 'guests and menu', 'dashboard link'],
    sample: () => ['Test Restaurant', 'Test venue', WHEN, '25 guests, Test menu', `${config.baseUrl}/restaurant/bookings`] },
  { key: 'reminder', label: 'Reminder: Iftar tomorrow', to: 'Guests', when: 'Day before, 10:00 IST',
    template: () => W().reminderTemplate, campaign: () => A().reminderCampaign, env: 'REMINDER',
    vars: ['guest first name', 'party title', 'date and time', 'venue', 'RSVP link'],
    sample: (n) => [n, 'IftarParty test invitation', WHEN, 'Test venue, IftarParty', `${config.baseUrl}/`] },
  { key: 'host_reminder', label: 'Your Iftar is tomorrow', to: 'Host', when: 'Day before, 10:00 IST', ...more('HOST_REMINDER'),
    vars: ['host first name', 'party title', 'date and time', 'RSVP summary', 'guest list link'],
    sample: (n) => [n, 'IftarParty test booking', WHEN, '18 coming, 3 maybe, 4 no reply', `${config.baseUrl}/my-parties`] },
  { key: 'restaurant_reminder', label: 'Booking tomorrow', to: 'Restaurant', when: 'Day before, 10:00 IST', ...more('RESTAURANT_REMINDER'),
    vars: ['restaurant name', 'venue', 'date and time', 'guests, menu and RSVPs', 'dashboard link'],
    sample: () => ['Test Restaurant', 'Test venue', WHEN, '25 guests, Test menu, 18 confirmed', `${config.baseUrl}/restaurant/bookings`] },
  { key: 'booking_cancelled', label: 'Booking cancelled', to: 'Host', when: 'Admin cancels a booking', ...more('BOOKING_CANCELLED'),
    vars: ['host first name', 'party title', 'date and venue', 'reason and refund', 'link'],
    sample: (n) => [n, 'IftarParty test booking', 'Friday, 20 February 2026 at Test venue', 'Test reason. A refund of ₹1,000 has been initiated.', `${config.baseUrl}/my-parties`] },
  { key: 'listing_status', label: 'Listing approved / not approved / paused', to: 'Restaurant', when: 'Admin changes a listing', ...more('LISTING_STATUS'),
    vars: ['owner first name', 'restaurant name', 'what happened', 'details', 'dashboard link'],
    sample: (n) => [n, 'Test Restaurant', 'is live on IftarParty', 'Hosts can now find and book your venues.', `${config.baseUrl}/restaurant`] },
  { key: 'payout', label: 'Payout sent', to: 'Restaurant', when: 'Admin records a payout', ...more('PAYOUT'),
    vars: ['owner first name', 'amount', 'bookings', 'transfer reference (UTR)', 'payout history link'],
    sample: (n) => [n, '₹10,000.00', '2 bookings', 'TEST123456', `${config.baseUrl}/restaurant/payouts`] },
  { key: 'request_received', label: 'Request received', to: 'Host', when: 'Host asks to change or cancel', ...more('REQUEST_RECEIVED'),
    vars: ['host first name', 'change or cancellation', 'party title', 'booking link'],
    sample: (n) => [n, 'change', 'IftarParty test booking', `${config.baseUrl}/my-parties`] },
  { key: 'request_update', label: 'Update on your request', to: 'Host', when: 'Admin answers a request', ...more('REQUEST_UPDATE'),
    vars: ['host first name', 'change or cancellation', 'party title', 'our reply', 'booking link'],
    sample: (n) => [n, 'change', 'IftarParty test booking', 'Test reply from the team.', `${config.baseUrl}/my-parties`] },
  { key: 'team_request', label: 'Team: new host request', to: 'Team (ALERT_WHATSAPP)', when: 'Host asks to change or cancel', ...more('TEAM_REQUEST'), team: true,
    vars: ['change or cancellation', 'booking number and title', 'host name', 'host’s message', 'admin link'],
    sample: () => ['change', '#0 IftarParty test booking', 'Test Host', 'Test message', `${config.baseUrl}/admin`] },
  { key: 'team_error', label: 'Team: server error', to: 'Team (ALERT_WHATSAPP)', when: 'A server error (once an hour per error)', ...more('TEAM_ERROR'), team: true,
    vars: ['error message', 'where', 'time'],
    sample: () => ['Test error from the system check', 'GET /admin/system', new Date().toISOString()] },
  { key: 'partner_welcome', label: 'Restaurant login set up', to: 'Restaurant', when: 'Admin sends a login link', ...more('PARTNER_WELCOME'),
    vars: ['owner first name', 'restaurant name', 'email the link was sent to', 'login link'],
    sample: (n) => [n, 'Test Restaurant', 'owner@example.com', `${config.baseUrl}/login`] },
  { key: 'review_host', label: 'Your review is live / needs changes', to: 'Host', when: 'Admin moderates a review', ...more('REVIEW_HOST'),
    vars: ['host first name', 'restaurant name', 'update', 'link'],
    sample: (n) => [n, 'Test Restaurant', 'Your review is now published.', `${config.baseUrl}/`] },
  { key: 'review_owner', label: 'New review / reply needs changes', to: 'Restaurant', when: 'A review is published, or a reply is not', ...more('REVIEW_OWNER'),
    vars: ['restaurant name', 'update', 'reviews link'],
    sample: () => ['Test Restaurant', 'New 5★ review of Test venue.', `${config.baseUrl}/restaurant/reviews`] },
  { key: 'waitlist_open', label: 'Restaurant now taking bookings', to: 'Waitlist', when: 'Admin notifies a waitlist', ...more('WAITLIST_OPEN'),
    vars: ['first name', 'restaurant name', 'venue link'],
    sample: (n) => [n, 'Test Restaurant', `${config.baseUrl}/`] },
];

/** Suggested template wording (Utility category, English): body text with {{n}} in `vars` order. */
const WORDING = {
  "invite": "Assalamu Alaikum {{1}},\n\nYou're invited to {{2}}.\n\nWhen: {{3}}\nWhere: {{4}}\n\nPlease RSVP here: {{5}}\n\nWe look forward to breaking our fast together.",
  "cancel": "Assalamu Alaikum {{1}},\n\n{{2}} on {{3}} at {{4}} has been cancelled.\n\nWe're sorry for the inconvenience.",
  "confirm": "Assalamu Alaikum {{1}},\n\nYour booking for {{2}} is confirmed.\n\nWhen: {{3}}\nWhere: {{4}}\n\nAdd your guest list and see your receipt here: {{5}}\n\nThank you for booking with IftarParty.",
  "restaurant": "New booking for {{1}}.\n\nVenue: {{2}}\nWhen: {{3}}\nBooking: {{4}}\n\nDetails are on your dashboard: {{5}}\n\nPlease keep this slot free for the host.",
  "reminder": "Assalamu Alaikum {{1}},\n\nThis is a reminder about the Iftar you were invited to, {{2}}, which is tomorrow.\n\nDate and time: {{3}}\nVenue: {{4}}\n\nYou can view or change your RSVP here: {{5}}\n\nThis reminder was sent because you were invited to this event.",
  "host_reminder": "Assalamu Alaikum {{1}},\n\nYour Iftar {{2}} is tomorrow.\n\nWhen: {{3}}\nGuests so far: {{4}}\n\nYour guest list: {{5}}\n\nWe hope it's a blessed evening.",
  "restaurant_reminder": "Reminder for {{1}}: a booking tomorrow.\n\nVenue: {{2}}\nWhen: {{3}}\nBooking: {{4}}\n\nDetails: {{5}}\n\nThank you for hosting with IftarParty.",
  "booking_cancelled": "Assalamu Alaikum {{1}},\n\nYour booking {{2}} on {{3}} has been cancelled.\n\n{{4}}\n\nYour bookings: {{5}}\n\nReply here if you have any questions.",
  "listing_status": "Assalamu Alaikum {{1}},\n\nThe status of your restaurant listing for {{2}} has changed. Your listing {{3}}.\n\nDetails: {{4}}\n\nYou can view your listing in your dashboard: {{5}}\n\nThis is an account notification from IftarParty.",
  "payout": "Assalamu Alaikum {{1}},\n\nYour payout of {{2}} for {{3}} has been sent.\nTransfer reference (UTR): {{4}}\n\nPayout history: {{5}}\n\nIt can take a few hours to show in your bank account.",
  "request_received": "Assalamu Alaikum {{1}},\n\nWe've received your {{2}} request for {{3}}.\n\nYour booking: {{4}}\n\nWe'll reply within a day. Your booking stays confirmed until then.",
  "request_update": "Assalamu Alaikum {{1}},\n\nWe have replied to your {{2}} request for your booking {{3}}.\n\nOur reply: {{4}}\n\nYou can view your booking here: {{5}}\n\nThis is an update on a request you made.",
  "team_request": "New host request: {{1}}.\n\nBooking: {{2}}\nHost: {{3}}\nMessage: {{4}}\n\nOpen it here: {{5}}\n\nPlease reply within a day.",
  "team_error": "IftarParty alert: a server error.\n\nError: {{1}}\nWhere: {{2}}\nWhen: {{3}}\n\nDetails are in your email.",
  "partner_welcome": "Assalamu Alaikum {{1}},\n\nA partner account for {{2}} has been created on IftarParty.\n\nWe've emailed {{3}} a link to set your password.\n\nSign in here: {{4}}\n\nIf you did not expect this, please reply to this message.",
  "review_host": "Assalamu Alaikum {{1}},\n\nAbout your review of {{2}}:\n\n{{3}}\n\nSee it here: {{4}}\n\nThank you for sharing your experience.",
  "review_owner": "A review for your restaurant {{1}} on IftarParty has been updated.\n\nUpdate: {{2}}\n\nYou can view and reply to reviews in your dashboard: {{3}}\n\nThis is an account notification.",
  "waitlist_open": "Assalamu Alaikum {{1}},\n\nYou joined the waitlist to be told when {{2}} opens bookings. Bookings are now open on IftarParty.\n\nBooking page: {{3}}\n\nThis is the notification you asked for when you joined the waitlist."
};
for (const m of MESSAGES) m.wording = WORDING[m.key];

/** The "sample message" AiSensy asks for: the wording with each {{n}} replaced by [sample value]. */
function sampleMessage(key, name = 'Aisha') {
  const m = byKey[key];
  const values = m.sample(name);
  return m.wording.replace(/\{\{(\d+)\}\}/g, (_, n) => `[${values[Number(n) - 1]}]`);
}

const byKey = Object.fromEntries(MESSAGES.map((m) => [m.key, m]));

/** Template and campaign for a message right now (config can change in tests). */
function names(key) {
  const m = byKey[key];
  if (!m) throw new Error(`Unknown WhatsApp message ${key}`);
  const template = m.template() || '';
  return { template, campaign: m.campaign() || template };
}

/** Is this message turned on? Optional ones need their template (Meta) or campaign (AiSensy) name. */
function enabled(key) {
  const provider = require('./notify').whatsappProvider();
  const m = byKey[key];
  if (m.core) return true;
  // Without a provider messages are only logged (demo mode), so either name turns one on for previews.
  return provider === 'meta' ? Boolean(m.template()) : Boolean(m.campaign() || m.template());
}

/** The message text a recipient sees: the wording with {{n}} filled from params. */
function render(key, params = []) {
  const m = byKey[key];
  return m ? m.wording.replace(/\{\{(\d+)\}\}/g, (_, n) => String(params[Number(n) - 1] ?? '')) : '';
}

/** Has this message got a template (Meta) or campaign (AiSensy) name? */
function configured(key) {
  const m = byKey[key];
  return Boolean(m.core || m.template() || m.campaign());
}

module.exports = { MESSAGES, byKey, names, enabled, configured, render, WORDING, sampleMessage };
