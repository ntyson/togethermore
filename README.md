# TogetherMore website

> **New here (or a new Claude chat)?** Start with [`CLAUDE.md`](CLAUDE.md). It covers what TogetherMore is, both apps in this
> repo (this marketing site and the clone demo in [`app/`](app/README.md)), the folder layout, and how Railway deploys them.

The marketing and waitlist site for [togethermore.ai](https://togethermore.ai). It's built to bring in the **founding 1,000 families**.

The landing page is plain static HTML/CSS/JS in `public/`. A small Express server (`start.mjs`) serves it and adds:

- **The waitlist**: signups are saved to Postgres.
- **The paid beta**: after joining the waitlist, people can become founding members. They pay their first month by card
  (**Easy Pay Direct**, EPD) and get the founding price for their first 12 months, plus 3 months free.
- **Accounts**: sign-in with **Clerk**, the same Clerk app as the demo, so it's one account across the site and the app.
- **`/admin`**: prices and page settings, the waitlist and beta members.

The account pages (`/welcome`, `/admin`, `/sign-in`) load JavaScript bundled by esbuild (`npm run build`, from `client/`).
The landing page itself needs no build.

## Run locally

```bash
npm install
npm start
```

Then open http://localhost:3000 (`npm start` builds the account pages first). To save signups locally, start it with
`DATABASE_URL=postgresql://…` pointing at any Postgres database; the tables are created on first start. Without Clerk keys,
local runs have no sign-in at all and `/admin` is open (only off Railway: on Railway, `/admin` stays locked until Clerk is
set up). Without the EPD keys (`EPD_SECRET_KEY`, `EPD_PUBLISHABLE_KEY`), the page still leads with the founding-member offer,
but there's no card form yet: the form says we'll email a payment link.

## Deploy on Railway

`railway.json` runs `npm run build` (the account pages) and starts `node start.mjs` on Railway's `$PORT`, with a health check
on `/` and restart on failure. Signups need a Postgres database: see [Waitlist database](#waitlist-database). The paid beta,
sign-in and `/admin` need the variables in [Paid beta, accounts and admin](#paid-beta-accounts-and-admin).

1. In Railway, click **New Project → Deploy from GitHub repo** and pick `ntyson/togethermore`.
2. In the service's **Settings → Source**, set the branch to deploy from (e.g. `main` once this is merged).
3. In **Settings → Networking**, click **Generate Domain** to get a `*.up.railway.app` URL, or add `togethermore.ai` as a
   custom domain and create the DNS record Railway shows you.

From then on, every push to that branch redeploys.

## Files

| Path | What it is |
| --- | --- |
| `public/index.html` | The landing page: hero ("Be there for them / Even when you can't" + live signup count), the problem (with sourced figures), the answer (comfort, a more active mind, real-time connection), how it works, trust, Founding 1,000, FAQ (with FAQPage structured data), final call to action. Every button leads with the founding-member offer (regular price struck through, founding price), with "or join the waitlist" under it. The form ends with the payment step |
| `public/welcome.html` | `/welcome`: after paying. Confirms the membership, creates or signs in to the account, links the payment to it; card on file, **Update card** and **Cancel membership** |
| `public/admin.html` | `/admin`: the admin dashboard (admins only) |
| `public/auth.html` | `/sign-in` and `/sign-up` (Clerk) |
| `public/terms.html`, `public/privacy.html` | Legal pages (text copied word for word from the current site) |
| `public/css/styles.css` | All styles |
| `public/js/config.js` | **Settings you can edit**: where the form posts, founding counter, share text and email subject |
| `public/js/main.js` | Nav, scroll reveals, live counts, founding mode and prices from `/api/site`, modal helper, share links (WhatsApp, text, email, copy), analytics hook |
| `public/js/waitlist.js` | The form (who it's for, then you), then the founding-member payment (pay now, or stay on the waitlist) |
| `public/js/card.js` | EPD's secure card field (EPD Elements), used by the payment step and by "Update card" on `/welcome` |
| `public/images/`, `public/videos/` | Brand assets (videos re-encoded to MP4 for faster loading) |
| `public/serve.json` | Page addresses (`/`, `/welcome`, `/admin`, `/sign-in`, `/sign-up`), no directory listings, caching and security headers |
| `public/build/` | Built by `npm run build` from `client/` (not in git) |
| `client/` | Browser code for the account pages: `account.js` (Clerk + API helper), `welcome.js`, `admin.js`, `auth-page.js` |
| `start.mjs` | The server: routes for the waitlist, `/api/site`, the beta, EPD's webhook and `/api/admin`, then static files from `public/` |
| `server/db.mjs` | Postgres connection (shared with the demo) and the site's tables |
| `server/waitlist.mjs` | Checks each signup and saves it to Postgres; also passes it on to the old waitlist API |
| `server/settings.mjs` | Prices and page settings (edited in `/admin`, stored in the `settings` table) |
| `server/terms.mjs` | The price in plain words ("Founding member price: $499 a month for your first 12 months, plus 3 months free…"), shared by the page, `/welcome` and the `/admin` preview |
| `server/epd.mjs` | Easy Pay Direct API client: keys, requests, idempotency keys, webhook signatures |
| `server/billing.mjs` | Founding members: card checkout, the hourly billing check, the webhook, linking a payment to a Clerk account, update card, cancel |
| `server/auth.mjs` | Clerk sign-in on the server, and who's an admin |
| `server/admin.mjs` | The `/api/admin` routes behind `/admin` |
| `package.json`, `railway.json` | Dependencies, build and Railway deploy config |

## Waitlist database

The form has two steps (who it's for, then you) and sends **one** request at the end, to this site's own `POST /api/waitlist`:

```json
{ "name": "", "email": "", "careName": "", "careAge": "82", "help": "a-little|some|a-lot", "website": "", "openedAt": 0,
  "source": "hero", "attribution": { "utm_source": "", "utm_campaign": "", "referrer": "", "landingPage": "/?utm_source=…" } }
```

`server/waitlist.mjs` checks it with the same rules as the form, then saves it to the **`waitlist` table** in Postgres. The
answer is `{ "success": true, "id": "12", "member": false }` (`member` is true if that email is already a beta member), or `{ "success": false, "error": "…", "fields": { "email": "…" } }` (shown next to each field).

- **One row per email** (any letter case). If someone signs up again, their row is updated and `submissions` goes up by one.
  Where they first came from (`source`, `utm_*`, `referrer`, `landing_page`) is kept from their first signup.
- `help` is the answer to "How much help do they need day to day?": `a-little`, `some` or `a-lot`.
- `source` is the button that opened the form (`hero`, `nav`, `founding`, `final`, `sticky`). The `utm_*` columns come from the
  link they arrived on, so tag ad and email links like `https://togethermore.ai/?utm_source=facebook&utm_campaign=founding`.
- Spam protection: a hidden honeypot field (bots that fill it are told "success" and nothing is saved), and at most 10 signups
  per IP address every 10 minutes.
- `status` is `waitlist`, or `beta` once that email has paid for the beta.
- Logs never include names or emails, only row numbers.

### Set it up on Railway (once)

1. In the **TogetherMore** project, click **Create → Database → PostgreSQL**.
2. Open the site service, go to **Variables**, and add `DATABASE_URL` with the value `${{Postgres.DATABASE_URL}}` (a reference
   to the new database; Railway suggests it when you start typing). Railway redeploys the site.
3. The site's deploy logs should say `waitlist: saving signups to Postgres`. The table is created automatically.

### See the signups

The easiest way is **`/admin` → Waitlist** (with a CSV download). Or open the Postgres service in Railway and look at the `waitlist` table in its data view, or run SQL there:

```sql
SELECT count(*) FROM waitlist;
SELECT created_at, name, email, care_name, care_age, help, status, source, utm_source FROM waitlist ORDER BY created_at DESC;
SELECT coalesce(utm_source, 'direct') AS channel, count(*) FROM waitlist GROUP BY 1 ORDER BY 2 DESC;
```

### The old waitlist API

Every signup is also passed on to the waitlist API the site used before
(`https://api.iankoncevich.com/api/waitlist/submit-lead.php`), so whatever that system does keeps working. The server
sends it in that API's format: `help` goes in its required `dementia` field (*A little* → `early`, *Some* → `middle`, *A lot* →
`severe`). The browser never sees that field name. `forwarded_at` records when it was accepted.

- With a database, the database is the record: if the old API refuses or is down, the signup still succeeds.
- Without `DATABASE_URL` (or if the database is unreachable), the old API is the only copy, so its answer is what the visitor sees.
- To stop forwarding, set `WAITLIST_FORWARD_URL=off` on the site service. To send to a different address, set it to that URL.

## Wording rules

- **Never mention dementia, memory loss or any health condition, and make no medical or health claims** (no "tracking",
  "cognitive", "care team", "slows decline"). TogetherMore is sold as companionship so it isn't treated as a medical device.
- The core message: it **comforts and engages the person you love so their mind stays active**, and keeps you **connected in
  real time**. Everyday wellness language only: no "therapeutic", "treatment" or "monitoring" without legal sign-off.
- **Social proof must be real.** The signup count comes from the database, statistics carry their source, and quotes must be
  from real families who agreed to be quoted.
- **Never position it as a replacement for family.** It's extra company between calls and visits.
- Keep it simple: one idea per section, short sentences.

`public/terms.html` and `public/privacy.html` still mention dementia. They're legal text, so they change only when new text comes
from whoever writes your legal pages.

## Social proof: the live signup count

"Join N families already on the waitlist" (under the hero button) shows the **real number of rows in the `waitlist` table**.
The founding counter ("N of 1,000 founding spots claimed") shows the **real number of paid founding members** (first month
paid and still a member) while the founding offer is open or full; with the beta closed in `/admin` it counts waitlist signups
instead ("N of 1,000 spots claimed"). Both come from `GET /api/site` (cached for a minute). Set these in
**`/admin` → Pricing & page**:

| Setting | What it does |
| --- | --- |
| Show the live signup count from | Both stay hidden until the count reaches this (default 50), because a tiny number can put people off |
| Signups before the database | Real signups collected before the database existed (e.g. on the old waitlist), added to the live count. Never a made-up number |
| Founding spots | The size of the founding group (default 1,000). Once that many people have paid, checkout closes and the page goes back to the waitlist |

`spotsClaimed` in `public/js/config.js` is `"auto"` (the live count); a number shows that number, `null` hides the counter.
Without a database the count is `null` and both stay hidden.

## Paid beta, accounts and admin

### How the beta works

The beta is sold as becoming a **founding member**, and the hook is **getting in first**: the beta opens soon, families are let
in over the next 30 days, founding members first, and founding members get **3 months free**. Every button on the page leads
with it: "Become a founding member", the regular price struck through next to the founding price and how long it lasts
("~~$999/mo~~ $499/mo for your first 12 months + 3 months free"), and a quieter "or join the waitlist" link. The nav button says "Get early access". The form asks who it's for and who you are (saved to the waitlist), then goes straight to paying the
first month. Skipping the payment, or using the waitlist link, leaves them on the waitlist; the waitlist link still offers the
founding price after they join. The page never says "no credit card".

- The strikethrough is only honest if **$999 a month is a real price you charge** (it's what founding members pay once their
  lock ends). It comes from the regular price in `/admin`, as does "You save $8,997 over your first 15 months" (the first month's
  discount, the free months at the regular price, and 11 months at $499 instead of $999).
- "Over the next 30 days" is plain text in `public/index.html` and `public/welcome.html`: change it there when the dates move.
- `?preview=founding` on the page shows the founding version even when the beta is closed in `/admin`.
- Analytics events carry `intent` (`founding` or `waitlist`), and the waitlist row's `source` says which button was used
  (`hero`, `founding`, `final`, `sticky`, `nav` lead to payment; `hero-waitlist`, `founding-waitlist`, `final-waitlist` are the
  waitlist links).

1. **At sign-up they pay the first month**, on our page. The card goes into EPD's secure card field (an iframe from
   `js.epd.com`), never through our server: EPD hands back a one-time card token. Our server then finds or creates the
   customer in EPD (EPD needs an email, first and last name and a **mobile phone**, each unique per customer), saves the card
   and charges the first month as an EPD order (for a "first month" product it creates itself, one per price).
2. **Their membership starts right away**, with **3 free months** after the paid first month, so the **next payment is 4
   months after they paid**. Then $499 a month for 11 more months (12 paid months at the founding price in all), then the
   regular price. Nobody has to click anything.
3. **Beta access is separate.** In `/admin` → Founding members, click **Give access** when you let someone in (and email
   them). Their welcome page then shows the link to set up their companion. Until then it says founding members get in first,
   over the next 30 days.

- Default prices (all editable in `/admin`): **$999 a month** regular, **$499** first month, **3 free months**, **$499 a
  month for 12 paid months** (counting the first). The page says exactly that: "Founding member price: $499 a month for your
  first 12 months, plus 3 months free. Then it's $999 a month. You pay your first month ($499) today, and your membership starts
  today. Your 3 free months come next, so your next payment is in 4 months. Cancel any time." (`server/terms.mjs`)
- *Free months* set to **0** means the next payment is a month after paying. *Paid months at the locked price* set to **0**
  means locked for as long as they stay a member.
- **Monthly billing.** EPD subscriptions have no free trials, so the site starts each member's EPD subscription itself when
  their free months end: an hourly check (`runSweep` in `server/billing.mjs`) finds members whose first monthly payment is
  due and creates it. EPD charges the first monthly payment right then and every month after (EPD runs renewals daily and
  retries failed ones itself).
- **The founding price in EPD.** The subscription is on a monthly plan at the **regular price**, with a coupon for the
  difference on the locked months (e.g. `TMLOCK-50000-11`: $500 off each of 11 payments, created automatically), so the price
  goes up by itself when the lock ends. EPD plans can only be made in EPD's portal, so **a plan at the regular price has to
  exist there** (see setup below; with the lock set to 0 months, a plan at the locked price instead). Until it does, monthly
  billing can't start: `/admin` → Overview warns, and the member's row says why.
- **A declined payment.** If the first monthly payment is declined, the member shows as *payment failed*, we try again after
  1, 3 and 7 days, and their welcome page asks them to update their card (a new card is charged at once). A later monthly
  payment that fails is retried by EPD, and a card update on `/welcome` retries it at once too. `/admin` → Founding members
  has **Retry payment**.
- **Price changes only apply to new members.** Everyone keeps the terms they paid for (stored on their row).
- **Cancelling.** Members cancel any time on `/welcome` (EPD has no customer portal, so update card and cancel are ours).
  EPD can only cancel a subscription straight away, so we cancel it there at once and the member keeps their membership until
  the time they paid for runs out (the end of the month they paid for, or the end of their free months); the hourly check
  then ends it. **Cancel** in `/admin` ends a membership now.
- **Refunds** are done in EPD's portal. Refunding the first payment ends the membership here (status `refunded`, via the
  webhook) and cancels any EPD subscription. To refund a later monthly payment, refund it in EPD and click **Cancel** in
  `/admin` if they're leaving.
- **No double charges.** Every charge carries an idempotency key, so a retry after a lost answer never charges twice; if the
  page never heard back, paying again finishes the first payment instead of charging again.
- The page shows the founding offer while the beta is open in `/admin` and founding spots are left. Until EPD is set up
  there's no card form: the form says "Your place is saved. We'll email you a secure link to pay your first month", and the
  waitlist `source` tells you who came from a founding button. With the beta closed or full, the page offers the waitlist only.

### What happens after paying

They go to `/welcome`, which confirms the payment and then asks them to **create their account** (Clerk, email prefilled).
The payment is linked to that account. A payment is also linked automatically when someone signs in later with the same
**verified** email. The page shows when their membership started, the date of their next payment, when the lock ends, the
card on file, and **Update card** / **Cancel membership**. Until you give them access it says founding members get in first
and we'll email them (send that email yourself for now); after that it links to the demo app to set up their companion. The
matching waitlist row is marked `beta` at payment.

Paid members are in the **`beta_members` table**: email, name, phone, `user_id` (their Clerk user id, the same id the demo
uses as `owner_id`), EPD ids (`epd_customer_id`, `epd_payment_method_id`, `epd_order_id` for the first month,
`epd_subscription_id` once monthly billing starts), the card's brand and last 4 digits, `status`, the prices and
`free_months` they locked in, `paid_at`, `first_bill_at` (first monthly payment, after the free months), `activated_at`
(monthly billing started), `access_at` (beta access given), `lock_ends_at` and `current_period_end` (paid until). Statuses:
`pending` (checkout started, not paid), `member` (paid: the first month and the free months), `starting` (monthly billing
being set up), `active` (billed monthly), `past_due` (a payment failed), `canceled`, `refunded`. `cancel_at_period_end` marks
someone who canceled but still has paid time left. The demo can look up a user's plan by `user_id` (not built yet; it
doesn't check access either).

### Set it up on Railway (once)

On the **site** service, add these variables:

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}`, the same database as the demo |
| `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` | The same values as the demo, so it's the same accounts |
| `ADMIN_EMAILS` | The same as the demo: comma-separated emails that can open `/admin` (the email must be verified in Clerk) |
| `EPD_SECRET_KEY` | EPD Merchant Portal → API keys: a secret key. Start with a sandbox key (`epd_test_sk_…`), later a live one (`epd_live_sk_…`) |
| `EPD_PUBLISHABLE_KEY` | A publishable key from the same place (`epd_test_pk_…` / `epd_live_pk_…`), for the card field. Must be the same mode as the secret key |
| `EPD_WEBHOOK_SECRET` | From the webhook below (`whsec_…`) |
| `APP_URL` (optional) | Default for the demo's address. It can also be changed in `/admin` |

In EPD's Merchant Portal:

1. **Subscription Templates**: create a plan at the **regular price** ($999, or whatever `/admin` says): billed **every
   month**, **until canceled** (no fixed number of payments), **no setup fee**, active. Its name doesn't matter; the site finds
   it by price. (Lock set to 0 months in `/admin`? Then a plan at the locked price instead.)
2. **Webhooks**: add the endpoint `https://<site address>/api/epd/webhook` with the events `order.succeeded`, `order.failed`,
   `order.refunded`, `subscription.created`, `subscription.charged`, `subscription.updated` and `subscription.canceled`. Copy
   its signing secret into `EPD_WEBHOOK_SECRET`.
3. Do a full test with sandbox keys and EPD's test cards (`4111 1111 1111 1111` goes through, `4000 0000 0000 0002` is
   declined), then switch all three variables to live ones (the live webhook has its own secret).

The deploy logs say `sign-in: clerk` and `billing: Easy Pay Direct, test mode` (or `live mode`), and
`billing: EPD_SECRET_KEY is not set…` while EPD is missing. `/admin` → Overview shows a checklist of what's connected,
including whether the plan exists.

**Testing without EPD:** EPD's hosts aren't reachable from dev sessions. Point the site at a fake with `EPD_API_BASE` (instead
of `https://api.epd.com`) and `EPD_JS_URL` (instead of EPD's card field script), and use test keys
(`epd_test_sk_…`/`epd_test_pk_…`). `BILLING_SWEEP_DELAY_MS` and `BILLING_SWEEP_EVERY_MS` make the hourly check run sooner.

**Clerk's domain:** a production Clerk key only works on its instance's domain and that domain's subdomains. Make the
instance's primary domain the root domain (e.g. `entersky.org`), so both `front.entersky.org` and `app.entersky.org` work, and
list both under Clerk → Domains → Allowed subdomains if that's turned on. **Changing the domain in Clerk changes the
publishable key**: copy the new one from Clerk → API keys into both services. If sign-in can't work, `/sign-in` and `/admin`
say why (wrong domain for the key, or Clerk unreachable, e.g. DNS records not verified yet; on Cloudflare they must be
"DNS only"), and the deploy log names the Clerk server the key points at.

**One account across the site and the demo:** Clerk keeps people signed in across subdomains of one domain (e.g.
`togethermore.ai` and `app.togethermore.ai`). On two different domains, they sign in once on each (same account, same user
id), unless you set up Clerk's satellite domains.

### `/admin`

For people whose verified email is in `ADMIN_EMAILS`:

- **Overview**: waitlist size, founding members, how many are waiting for beta access, payment problems, monthly revenue once
  free months end, open checkouts, and a setup checklist (EPD connected, keys match, card field key, webhook secret, sandbox or
  live, and whether EPD has the monthly plan).
- **Pricing & page**: first month, locked monthly price, regular price, free months, paid months at the locked price, the
  founding offer open or closed, founding spots, when the live count shows, signups from before the database, the demo's
  address. It previews the exact wording customers will see. The page picks up changes within a minute.
- **Waitlist** and **Founding members**: the latest entries, with CSV downloads. Founding members show their next payment,
  card and phone, a **Give access** button (founding members get into the beta first) and **Cancel**. When a payment failed
  (or monthly billing couldn't start, e.g. no plan in EPD) the row says why and has **Retry payment**.

## Analytics

The page fires these events:

| Event | When |
| --- | --- |
| `waitlist_open` | The waitlist form opens |
| `waitlist_step2` | Someone finishes step 1 (who it's for) and moves to step 2 |
| `waitlist_submit` | A signup succeeds |
| `waitlist_error` | The API rejects a signup |
| `beta_offer`, `beta_checkout`, `beta_paid`, `beta_declined`, `beta_skip` | The beta offer is shown, someone clicks pay, the payment goes through, the card is declined, or someone stays on the waitlist |
| `share_native`, `share_copy`, `share_whatsapp`, `share_sms`, `share_email` | Someone shares the site |

`waitlist_*` events carry a `source` property naming the button that opened the form (`hero`, `nav`, `founding`, `final` or
`sticky`), so you can see which buttons convert. Every button has a `data-cta` attribute for this. `waitlist_step2` and
`waitlist_submit` also carry `help` (`a-little`, `some` or `a-lot`).
Events go to `gtag`, `plausible` or `dataLayer`, whichever is on the page. Add your analytics snippet to `<head>` and the events
start flowing. The privacy policy says the site uses no advertising or tracking cookies, so pick a cookieless tool (such as
Plausible) or update the policy first.
