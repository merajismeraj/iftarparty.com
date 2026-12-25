# IftarParty.com

Reserve private party venues at local restaurants for Iftar gatherings, pay online, and invite guests on WhatsApp and email with RSVP tracking.

## What it does

**Restaurants**
- Sign up as a restaurant partner. Add venues with min/max guest count (pax), a venue hire fee and photos (JPG/PNG/WebP, up to 8).
- Add Iftar menus with a per-guest price, minimum guests, veg/non-veg flag and the dishes included.
- Build a **dish catalogue** (openers, starters, mains, biryani & rice, breads, desserts, beverages; veg or non-veg).
- Offer **set menus** (a fixed list of dishes) and/or **packages**: budget tiers like *Silver ₹699 · Gold ₹999 · Platinum ₹1,499* per guest. Each package sets how many dishes the host chooses per course (e.g. *3 starters · 2 mains · 2 desserts*) and which dishes are eligible, so premium dishes can be kept for higher tiers. Marking a dish unavailable removes it from every package at once.
- Add **extras** such as a live grill, dessert counter, décor or photography, priced **per guest** or **per event**.
- Read published reviews and reply. Replies are moderated before they appear.
- The dashboard shows upcoming parties, each host's contact details, the RSVP headcount and the payout. **Bookings** lists upcoming, past and cancelled bookings with each one's payout status; **Payouts** shows what's due, what's coming and every transfer with its UTR.
- **Closed dates**: block a night (or a range) for one venue or all of them. Hosts can't book it, search and the date picker show it as closed, and a night that's already booked can't be closed.
- **Emails**: a new-booking alert the moment a host pays (with guests, menu, dishes, extras and the payout), a reminder the day before, a notice when the listing is approved, rejected or suspended, and a note when a payout is sent. A WhatsApp alert is optional (see below).
- Owners added by an admin get an emailed link to set a password; anyone can also use **Forgot your password?** or Google sign-in.

**Hosts**
- Search by **location**, **date**, **guest count**, **menu, dish or cuisine** (dish names inside packages match too), **budget** and diet. The budget can be **per guest** or a **total for the event**: food + venue + service fee for your guest count, before extras. Cards show a *Fits budget* estimate. Sort by price, top rated, size or newest.
- On a venue page, every menu and package is marked **Within budget** or **Over budget by ₹X**. Pick a date, guest count and menu or package, choose dishes per course (the picker stops at each course's limit) and any extras. Hosts must pick **at least 4 dishes in total** (at least one from every course in the package). The minimum is an admin setting, and packages that can't reach it are hidden. The **full price shows live**, along with how much of your budget is left.
- Dish picks and extras are saved with the booking at their quoted prices. Hosts can **change dishes until 2 days before the Iftar**; after that the menu is final for the kitchen. Picks appear on the checkout page, the host's party page, the restaurant dashboard, the admin booking page and the guests' invitations. The server recalculates it, so a client can't change the price.
- Reserving holds the venue for 30 minutes while you pay. After payment the venue shows **"Reserved · Iftar Party by <host name>"** for that evening, and search hides it for that date.
- After payment you're sent straight to **add guests from your phone's contacts**. On Android the browser's contact picker opens and you tick people. On iPhone (and anywhere the picker isn't available) you import a contacts file (`.vcf`) exported from the Contacts app. You review the list (remove people, choose which number) before adding. CSV upload and typing or pasting still work. Websites can't read a whole address book, so only the contacts you pick are shared. Each guest gets a personalised **WhatsApp** message and **email** with a private RSVP link.
- After paying, the host gets a **confirmation email with the receipt**, and a printable **receipt page** (`/bookings/:id/receipt`; a payment receipt, not a tax invoice).
- Hosts can't cancel or change a paid booking themselves: they send a **change or cancellation request** from the booking page. The team sees it under *Needs attention*, agrees changes with the restaurant, and replies (or cancels with a refund), and the host is emailed either way.
- The day before the Iftar, guests who haven't declined get a **reminder** (email, and WhatsApp if the reminder template is set up), and the host gets an RSVP summary.
- Password sign-ups confirm their email address. When email delivery is configured, hosts confirm before they can pay. **Forgot your password?** sends a one-time reset link (1 hour).
- Guests reply Yes, Maybe or No with the number of people coming and a note. The host's dashboard shows **attending, total heads, maybe, declined and awaiting reply**, plus a bar comparing confirmed heads to guests booked. You can send reminders to anyone who hasn't replied and export the RSVPs to CSV.
- The RSVP page shows **who's coming**: the confirmed guests as "First L." with any "+N" family members, plus a total headcount. The guest viewing it appears first as "You". Contact details, declines and maybes are never shown, and the host can switch the list off in their invitation settings.

**Reviews (verified, moderated)**
- Only the host of a **confirmed booking whose Iftar has taken place** can review the venue, once per booking. They give an overall rating plus optional food, service and ambience ratings.
- Every review waits in the admin **moderation queue**. Editing a published review takes it offline until it's approved again. If a review is rejected, the host sees the reason and can resubmit.
- Venue pages show the average rating, the star distribution, the sub-ratings and published reviews. Reviewers are shown as "First L." with a *Verified booking* badge. Search cards show the rating, and results can be sorted by **Top rated**.

## Run it

Requires Node.js 22. The database is **Postgres**: Supabase in production. Locally and in tests it uses **PGlite**, a full Postgres compiled to WebAssembly that runs in-process, so there is nothing to install. Data is kept in `data/pglite`.

```bash
npm install
cp .env.example .env      # optional – works with defaults
npm run seed              # demo restaurants, venues, menus and a booked party
npm start                 # http://localhost:3000
npm test                  # 165+ integration + unit tests on PGlite (Cashfree, Google, Supabase Storage faked)
TEST_DATABASE_URL=postgres://postgres@localhost:5432/postgres npm test   # same suite on a real Postgres server
```

Demo logins (password `password123`): admin `admin@demo.test`; host `host@demo.test`; restaurants `owner@noor.test`, `owner@charminar.test`, `owner@arabian.test`, plus `owner@zaffran.test`, which is pending approval.

## Integrations

Each integration runs in **demo mode** until you add its keys, so you can use the whole flow locally.

| Feature | Demo mode | Production |
|---|---|---|
| Payments | Simulated checkout. Refunds succeed instantly | **Cashfree Payment Gateway**: `CASHFREE_APP_ID`, `CASHFREE_SECRET_KEY`, `CASHFREE_ENV=sandbox\|production` |
| Email | Printed to the server log | `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` (any SMTP provider, e.g. SES, Postmark, SendGrid) |
| Google sign-in | Button hidden; email + password only | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (see below) |
| WhatsApp | Printed to the server log | **Meta WhatsApp Cloud API** (official): `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`; delivery receipts with `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN` |

### Cashfree

1. **Create the order on the server.** We call `POST /pg/orders` with API version `2023-08-01`. Cashfree returns a `payment_session_id`, which the Cashfree JS SDK uses to open its hosted checkout. The host pays there by UPI, card, netbanking or wallet.
2. **Confirm the payment two ways.** Cashfree sends the host back to `/bookings/:id/payment-return`, and it also sends a signed webhook to **`<BASE_URL>/webhooks/cashfree`**. Add that URL in *Cashfree Dashboard → Developers → Webhooks* and subscribe to **Payment success** and **Refund status**. In both cases we re-fetch the order from Cashfree and only confirm the booking if `order_status = PAID` and the amount matches.
3. **Check the webhook signature.** Each webhook must carry a valid `x-webhook-signature`: an HMAC-SHA256 of the timestamp plus the raw body, signed with your secret key. Webhooks older than 10 minutes are rejected.
4. **Record every attempt in a ledger.** Each order and refund is stored in the `payments` table. If money arrives that can't buy a booking, it is **refunded automatically** through `POST /pg/orders/{id}/refunds`. That covers three cases: a second payment for a booking that's already paid, a late payment after someone else took the night, and a payment for a booking that was cancelled in the meantime.
5. **Order ids look like `IP-<bookingId>-<random>`**, so a webhook can always be matched to its booking.

Test it with Cashfree **sandbox** keys and their test UPI ID or cards before switching `CASHFREE_ENV=production`.

### Google sign-in

1. In *Google Cloud Console → APIs & Services → Credentials*, create an **OAuth client ID** of type **Web application**.
2. **Authorized JavaScript origin:** your `BASE_URL` (e.g. `https://iftarparty.com`).
3. **Authorized redirect URI:** **`<BASE_URL>/auth/google/callback`**. It must match `BASE_URL` exactly, so set `BASE_URL` in production. Add `http://localhost:3000/auth/google/callback` for local development.
4. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. The *Continue with Google* button then appears on sign-in and sign-up.

How it works: authorization-code flow with PKCE, `state` and `nonce` held in the session. The ID token is fetched server-to-server and its issuer, audience, expiry, nonce and `email_verified` are checked. A verified Google email that matches an existing account is linked to it. Google gives no mobile number, so new users are asked for one once (restaurants also give their name and city) before they can continue.

### WhatsApp (Meta Cloud API)

Invites and cancellation notices go out through Meta's official **WhatsApp Cloud API**, as pre-approved message templates. Meta allows about 80 messages a second, so large guest lists send in seconds.

1. **Create the app.** At developers.facebook.com create a *Business* app, add the **WhatsApp** product and connect a WhatsApp Business Account with your business phone number. Complete business verification to lift the starter messaging limits.
2. **Get a permanent token.** In Business Settings → System users, create a system user with access to the app and the WhatsApp account, and generate a token with `whatsapp_business_messaging` and `whatsapp_business_management`. Temporary tokens expire after 24 hours.
3. **Submit two templates** (WhatsApp Manager → Message templates, category **Utility**, language `en`). The variables are filled in this order:

   **`iftar_invite`**
   ```
   Assalamu Alaikum {{1}},

   You're invited to {{2}}.

   When: {{3}}
   Where: {{4}}

   Please RSVP here: {{5}}

   We look forward to breaking our fast together.
   ```
   `{{1}}` guest's first name · `{{2}}` party title · `{{3}}` date and time · `{{4}}` venue, restaurant, area · `{{5}}` RSVP link

   **`iftar_cancelled`**
   ```
   Assalamu Alaikum {{1}},

   {{2}} on {{3}} at {{4}} has been cancelled.

   We're sorry for the inconvenience.
   ```
   `{{1}}` first name · `{{2}}` party title · `{{3}}` date · `{{4}}` venue

   Meta rejects templates that start or end with a variable, which is why both end with a sentence. You can rename them or use another language with `WHATSAPP_TEMPLATE_NAME`, `WHATSAPP_CANCEL_TEMPLATE_NAME` and `WHATSAPP_TEMPLATE_LANG`, but the variable count and order must stay the same.
4. **Configure IftarParty:** `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID` (the phone number's ID from *API Setup*, not the number itself).
5. **Delivery receipts (recommended).** In the app → WhatsApp → Configuration, set the callback URL to **`<BASE_URL>/webhooks/whatsapp`**, choose any verify token, and subscribe to **messages**. Then set `WHATSAPP_VERIFY_TOKEN` to that value and `WHATSAPP_APP_SECRET` to the app secret (App settings → Basic). Every webhook is checked against its `X-Hub-Signature-256`. Hosts then see *delivered* and *read* on their guest list, and **Admin → Messages** shows failures with Meta's reason (for example "#131026 not on WhatsApp"), with one-click resend.

**Using AiSensy instead of Meta directly.** If your number is managed through AiSensy, set `AISENSY_API_KEY` (AiSensy → Developer → API Campaign key) instead of `WHATSAPP_TOKEN`. In AiSensy, get the two templates above approved, then create two **API campaigns** (Campaigns → + Launch → API Campaign), one on each template, and set them **Live**. Their names go in `AISENSY_INVITE_CAMPAIGN` (default `iftar_invite`) and `AISENSY_CANCEL_CAMPAIGN` (default `iftar_cancelled`). The variable count and order must match exactly, or AiSensy rejects the message. AiSensy does not send delivery receipts to IftarParty, so guests show as *sent*; delivery and read reports are in the AiSensy dashboard.

**Optional WhatsApp messages.** With AiSensy these are on by default: each uses the API campaign already created in IftarParty's AiSensy project (names in `src/config.js`). Set `AISENSY_<NAME>_CAMPAIGN` to use another campaign, or to `off` to stop one. Email goes out either way. Submit each as a **Utility** template. With Meta, set the template name (`WHATSAPP_*_TEMPLATE`). With AiSensy, create a Live API campaign on it and set its name in `AISENSY_CONFIRM_CAMPAIGN` / `AISENSY_RESTAURANT_CAMPAIGN` / `AISENSY_REMINDER_CAMPAIGN` (or set the template name and name the campaign the same).

   **`iftar_booking_confirmed`**, to the host after payment (`WHATSAPP_CONFIRM_TEMPLATE`)
   ```
   Assalamu Alaikum {{1}},

   Your booking for {{2}} is confirmed.

   When: {{3}}
   Where: {{4}}

   Add your guest list and see your receipt here: {{5}}

   Thank you for booking with IftarParty.
   ```
   `{{1}}` host's first name · `{{2}}` party title · `{{3}}` date and time · `{{4}}` venue, restaurant, area · `{{5}}` booking link

   **`iftar_new_booking`**, to the restaurant's phone (`WHATSAPP_RESTAURANT_TEMPLATE`)
   ```
   New booking for {{1}}.

   Venue: {{2}}
   When: {{3}}
   Booking: {{4}}

   Details are on your dashboard: {{5}}

   Please keep this slot free for the host.
   ```
   `{{1}}` restaurant name · `{{2}}` venue · `{{3}}` date and time · `{{4}}` guests and menu · `{{5}}` dashboard link

   **`iftar_guest_reminder`**, to guests the day before (`WHATSAPP_REMINDER_TEMPLATE`)
   ```
   Assalamu Alaikum {{1}},

   A reminder that {{2}} is tomorrow.

   When: {{3}}
   Where: {{4}}

   Your RSVP: {{5}}

   See you there, in shaa Allah.
   ```
   `{{1}}` guest's first name · `{{2}}` party title · `{{3}}` date and time · `{{4}}` venue, restaurant, area · `{{5}}` RSVP link

**The other WhatsApp messages.** Every email has a WhatsApp twin. With AiSensy each one uses its default campaign (the template and campaign names below are already approved and live), so nothing needs setting; `AISENSY_<NAME>_CAMPAIGN=off` stops one. With Meta, each stays off until `WHATSAPP_<NAME>_TEMPLATE` names its approved template. **Admin → System check** lists every message, whether it's on, its setting and its variables, and sends a test of each. Team alerts go to the numbers in `ALERT_WHATSAPP` (comma-separated).

| `<NAME>` | Suggested template | To | When | Variables |
|---|---|---|---|---|
| `HOST_REMINDER` | `iftar_host_reminder` | Host | Day before | `{{1}}` first name · `{{2}}` party title · `{{3}}` date and time · `{{4}}` RSVP summary · `{{5}}` guest list link |
| `RESTAURANT_REMINDER` | `iftar_restaurant_reminder` | Restaurant | Day before | `{{1}}` restaurant · `{{2}}` venue · `{{3}}` date and time · `{{4}}` guests, menu and RSVPs · `{{5}}` dashboard link |
| `BOOKING_CANCELLED` | `iftar_booking_cancelled` | Host | Admin cancels a booking | `{{1}}` first name · `{{2}}` party title · `{{3}}` date and venue · `{{4}}` reason and refund · `{{5}}` link |
| `LISTING_STATUS` | `iftar_listing_update` | Restaurant | Listing approved, not approved or paused | `{{1}}` first name · `{{2}}` restaurant · `{{3}}` what happened · `{{4}}` details · `{{5}}` dashboard link |
| `PAYOUT` | `iftar_payout_sent` | Restaurant | Payout recorded | `{{1}}` first name · `{{2}}` amount · `{{3}}` bookings · `{{4}}` UTR · `{{5}}` payout history link |
| `REQUEST_RECEIVED` | `iftar_request_received` | Host | Host asks to change or cancel | `{{1}}` first name · `{{2}}` change/cancellation · `{{3}}` party title · `{{4}}` booking link |
| `REQUEST_UPDATE` | `iftar_request_reply` | Host | Admin answers the request | `{{1}}` first name · `{{2}}` change/cancellation · `{{3}}` party title · `{{4}}` reply · `{{5}}` link |
| `TEAM_REQUEST` | `iftar_team_request` | Team | Host asks to change or cancel | `{{1}}` change/cancellation · `{{2}}` booking · `{{3}}` host · `{{4}}` message · `{{5}}` admin link |
| `TEAM_ERROR` | `iftar_team_error` | Team | Server error (once an hour per error) | `{{1}}` error · `{{2}}` where · `{{3}}` time |
| `PARTNER_WELCOME` | `iftar_partner_account` | Restaurant | Admin sends a login link | `{{1}}` first name · `{{2}}` restaurant · `{{3}}` email the link went to · `{{4}}` login page |
| `REVIEW_HOST` | `iftar_review_update` | Host | Review published or sent back | `{{1}}` first name · `{{2}}` restaurant · `{{3}}` update · `{{4}}` link |
| `REVIEW_OWNER` | `iftar_owner_review` | Restaurant | New review, or reply sent back | `{{1}}` restaurant · `{{2}}` update · `{{3}}` reviews link |
| `WAITLIST_OPEN` | `iftar_waitlist_notice` | Waitlist | Restaurant starts taking bookings | `{{1}}` first name · `{{2}}` restaurant · `{{3}}` venue link |

Example wording (each must start and end with text, not a variable):

```
Assalamu Alaikum {{1}},

Your payout of {{2}} for {{3}} has been sent.
Transfer reference (UTR): {{4}}

See your payout history: {{5}}

It can take a few hours to show in your bank account.
```

```
IftarParty alert: a server error.

Error: {{1}}
Where: {{2}}
When: {{3}}

Details are in your email.
```

Password-reset and email-confirmation links go by **email only**: phone numbers aren't verified, so a mistyped number would hand a stranger the link. The partner welcome on WhatsApp just points to the email.

Without `WHATSAPP_TOKEN` and `WHATSAPP_PHONE_NUMBER_ID` (or `AISENSY_API_KEY`), messages are printed to the server log instead.

### Daily jobs, alerts and CI

- **Reminders** go out from `/cron/daily`. On Vercel, `vercel.json` schedules it for 04:30 UTC (10:00 IST); set `CRON_SECRET` in the project's environment variables and Vercel sends it automatically. A long-running server (`npm start`) runs the same job every hour by itself. It's safe to run more than once: each booking is reminded once.
- **Error alerts**: in production every server error is emailed to `ALERT_EMAIL` (or `ADMIN_EMAIL`), at most once an hour for the same error. Host cancel/change requests are emailed there too. With `ALERT_WHATSAPP` set (and the `TEAM_ERROR` / `TEAM_REQUEST` messages on), both also go to those WhatsApp numbers.
- **CI**: `.github/workflows/test.yml` runs the test suite on every pull request and on pushes to `main`.

> **Policy:** WhatsApp only allows business-initiated messages to people who expect them. Hosts add guests they know personally, but keep the templates factual and transactional. Meta may reclassify promotional-sounding text as *Marketing*, which costs more and can be filtered.

## Admin portal (`/admin`)

Admin accounts can't be created from the website. Use the command line:

```bash
npm run admin -- create ops@iftarparty.com "Ops Team"   # asks for a password (12+ chars), or set ADMIN_PASSWORD
npm run admin -- promote someone@example.com
```

| Section | What it does |
|---|---|
| **Overview** | GMV, platform revenue, refunds, live restaurants and upcoming RSVPs. A *Needs attention* queue lists host cancel/change requests, pending approvals, payouts owed, failed or processing refunds, unrefunded payments and failed invites. |
| **Restaurants** | Approve, reject, suspend or reinstate; the owner is emailed. New sign-ups stay **pending** and hidden from search until approved. Rejecting or suspending needs a reason, which the restaurant sees. Hide individual venues. View payout details. **Email login link** sends the owner a one-time link to set a password (also offered when you add a restaurant). |
| **Bookings** | Filter by status, refund state, event dates or free text, including the order id. Export to CSV for accounting. Each booking shows the event, RSVPs, the money breakdown and the full **payments ledger**. **Cancel with a full, partial or no refund** through Cashfree. The host is emailed, invited guests are told by WhatsApp and email (optional), their RSVP links show the cancellation, and the night becomes free again. Re-check stuck orders with the gateway and retry failed refunds. |
| **Reviews** | Moderation queue for reviews and restaurant replies: approve, reject or unpublish, with a reason the author sees. Includes booking context and the reviewer's history. |
| **Payouts** | Lists what each restaurant is owed (total minus platform fee) for Iftars that have already happened, with their UPI and bank details. **Download bank transfer file (CSV)** gives one row per restaurant (payee, account, IFSC, UPI, amount, narration) for your bank's bulk upload. Record the bank reference (UTR) to mark them paid; the restaurant is emailed and sees it in its payout history. |
| **Users** | Search, then suspend or reactivate hosts and restaurant owners. A suspended user is signed out immediately and can't sign back in. |
| **Messages** | Every message sent (invites, confirmations, restaurant alerts, reminders, account emails…). WhatsApp and email delivery rates for the last 7 days, failed sends with the error from the provider, and one-click resend. |
| **Settings** | The platform fee percentage, which applies only to new bookings (each booking keeps the fee it was quoted), and the **minimum dishes per package**, default 4. |
| **System check** | Live checks of this deployment: database and schema, site address, Cashfree keys (a harmless order lookup: 404 means the keys are accepted), SMTP login, WhatsApp provider and campaigns, photo storage, Google sign-in, the daily reminder run, error alerts and legal details. Each problem comes with its fix. Buttons send a test email and a test of each WhatsApp message. No secrets are shown. |
| **Audit log** | Every admin action, with who did it, when, and the details. |

## Architecture

- **Express 5 + EJS** server-rendered pages, with a small vanilla JS file for the live quote, availability check and hold countdown.
- **Warm, modern visual design.** An ivory background with white cards that lift off it, a deep aubergine-to-terracotta "dusk" gradient for the hero, call-to-action and footer bands, a saffron-terracotta accent for primary actions, soft peach/saffron/plum/sage tints for badges, and Plus Jakarta Sans headings over Inter body text. There is no themed decoration. Colour tokens live at the top of `public/css/style.css`, and the theme layer is at the end of it.
- **Mobile-first UI.** Base styles target phones and are layered up at 640px and 960px. On phones the site uses a menu-button drawer, a collapsible search summary, swipeable venue photos, a sticky *Reserve* bar with the live total, and tables that turn into stacked cards. Tap targets are at least 44px and inputs use 16px text (no iOS zoom). Everything is checked for horizontal overflow at 320, 375, 768 and 1280px. The site still works without JS: the nav and search simply render expanded.
- **Dates and Iftar times** use Indian Standard Time regardless of the server's time zone. Iftar starts 20 minutes before sunset, worked out for the restaurant's map location if it has one (Restaurant profile → Map location), otherwise its city from the list in `src/services/sunset.js`. Unrecognised cities fall back to `DEFAULT_CITY` (Hyderabad), and the restaurant dashboard and admin page then ask for a map location.
- **Postgres** (`src/db.js`): Supabase through `pg` when `DATABASE_URL`/`POSTGRES_URL` is set, otherwise in-process PGlite. A small async adapter (`db.prepare(sql).get/all/run`, `?` placeholders) keeps queries readable. Migrations live in `schema_migrations` and run automatically under an advisory lock, so concurrent serverless cold starts are safe. Row Level Security is enabled on every table, which closes Supabase's public REST API; the app connects as the table owner. Money is stored as integer minor units (paise).
- **Photos** go to **Supabase Storage** (a public bucket, `venue-photos`, created automatically) when `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are set, otherwise to `UPLOAD_DIR`. Browsers shrink photos to 1600px JPEG before upload, which keeps requests under Vercel's 4.5 MB limit.
- **Double-booking protection:** holds are taken inside a transaction that holds an advisory lock, so check-then-insert is serialised; a test fires six simultaneous reservations and exactly one wins. Confirmation re-checks for an overlapping session in the same locked transaction, so a venue can host an Iftar and a later Dinner on one night but never two overlapping parties. If a payment arrives after the hold lapsed and someone else has taken that time, the payment is refunded automatically instead of double-booking.
- **Security:** bcrypt passwords, signed httpOnly session cookies, CSRF tokens on every form, Helmet CSP, ownership checks on every restaurant and booking route, image-only uploads with size limits, login, sign-up and password-reset rate limits stored in the database (so every serverless instance shares them, and only hashed keys are kept), one-time account links stored only as SHA-256 hashes (reset 1 hour, verification 3 days, owner set-up 7 days), and spreadsheet-formula escaping in CSV exports.
- **SEO:** `robots.txt`, `sitemap.xml` (home, search and every live venue), a meta description, canonical URL and Open Graph tags on public pages, and schema.org `Restaurant` data on venue pages. Account, dashboard, booking and RSVP pages send `noindex`.

```
src/
  app.js, server.js, config.js, db.js
  routes/      public (search, venue, SEO) · auth (incl. reset/verify) · restaurant · bookings · rsvp · admin · webhooks · cron
  services/    bookings (holds/confirm) · packages · reviews · checkout (ledger, refunds) · payments (Cashfree) · storage (Supabase) · google · pricing · settings · audit · invites · notify · notifications (confirmations, alerts, reminders) · accounts (one-time links) · alerts (error emails) · daily · guestlist
views/         EJS pages + email template
public/        CSS, JS
scripts/seed.js, scripts/create-admin.js
test/
```

## Deploying

### Production: Vercel + Supabase
The app runs as one Vercel function, and data lives in Supabase Postgres with photos in Supabase Storage. **The function region in `vercel.json` must match the Supabase project's region.** Each page makes several sequential queries, so a cross-region database adds ~190 ms per query. `/healthz` reports the round trip in `X-DB-Time`: 1–3 ms means the regions match. The project currently runs in `iad1`, next to its Supabase database (US East). For Indian users, move both to Mumbai (`bom1` + Supabase `ap-south-1`).

1. **Create the Supabase project in the same region as the functions.** Mumbai (`ap-south-1`, with `bom1`) is best for Indian users. The easiest way is Vercel → Project → **Storage → Supabase** (Marketplace), which creates the project and adds its variables. **Connect it to Production only.** If previews shared it, they would write into the live database.
2. **Variables (Production):**

   | Variable | Value |
   |---|---|
   | `POSTGRES_URL` (or `DATABASE_URL`) | Supabase **transaction pooler** URL (port 6543). Added by the integration |
   | `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | Added by the integration. Used server-side only, for photo storage |
   | `DEMO_MODE` | `false` |
   | `ADMIN_EMAIL` | First admin. While no admin exists, whoever signs in with Google using this address becomes the admin, so no password is stored. Alternatively add `ADMIN_PASSWORD` (12+ chars) to create the account at boot |
   | `SESSION_SECRET`, `BASE_URL`, `GOOGLE_*`, `CASHFREE_*`, `SMTP_*`, `WHATSAPP_*` | As above |
3. **Redeploy.** The first request migrates the schema (about a second) and creates the `venue-photos` bucket.
4. **Backups:** Supabase takes daily backups. *Admin → Settings → Download database backup* exports every table as JSON on demand.

Previews always run on an in-memory PGlite database seeded with demo data, even if an integration shares its variables with the Preview environment. Set `ALLOW_PREVIEW_DATABASE=true` to opt out. They're safe to click through, and everything resets.

Notes:
- `DATABASE_CA_CERT` (Supabase → Database → SSL certificate) turns on full TLS certificate verification. Without it the connection is encrypted but the certificate isn't verified.

### Elsewhere (Docker)
The `Dockerfile` runs the same app on any container host (Railway, Render, Fly.io, a VPS). Set `DATABASE_URL` to Postgres, or leave it unset to keep PGlite on a persistent volume at `/data`.

## Production notes

- Set `NODE_ENV=production`, a long random `SESSION_SECRET` and `BASE_URL`, which is used in RSVP links.
- For large guest lists, move `sendInvites` to a job queue. It already sends with limited concurrency.
