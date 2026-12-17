# TogetherMore website

> **New here (or a new Claude chat)?** Start with [`CLAUDE.md`](CLAUDE.md). It covers what TogetherMore is, both apps in this
> repo (this marketing site and the clone demo in [`app/`](app/README.md)), the folder layout, and how Railway deploys them.

The marketing and waitlist site for [togethermore.ai](https://togethermore.ai). It's built to bring in the **founding 1,000 families**.

The landing page is plain static HTML/CSS/JS in `public/`. A small Express server (`start.mjs`) serves it and adds:

- **The waitlist**: signups are saved to Postgres.
- **The paid beta**: after joining the waitlist, people can pay their first month with **Stripe** and lock in the beta price.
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
set up). Without `STRIPE_SECRET_KEY`, the page still leads with the founding-member offer, but there's no pay button yet: the
form says we'll email a payment link.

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
| `public/welcome.html` | `/welcome`: after paying. Confirms the membership, creates or signs in to the account, links the payment to it |
| `public/admin.html` | `/admin`: the admin dashboard (admins only) |
| `public/auth.html` | `/sign-in` and `/sign-up` (Clerk) |
| `public/terms.html`, `public/privacy.html` | Legal pages (text copied word for word from the current site) |
| `public/css/styles.css` | All styles |
| `public/js/config.js` | **Settings you can edit**: where the form posts, founding counter, share text and email subject |
| `public/js/main.js` | Nav, scroll reveals, live counts, founding mode and prices from `/api/site`, modal helper, share links (WhatsApp, text, email, copy), analytics hook |
| `public/js/waitlist.js` | The form (who it's for, then you), then the founding-member payment (pay now, or stay on the waitlist) |
| `public/images/`, `public/videos/` | Brand assets (videos re-encoded to MP4 for faster loading) |
| `public/serve.json` | Page addresses (`/`, `/welcome`, `/admin`, `/sign-in`, `/sign-up`), no directory listings, caching and security headers |
| `public/build/` | Built by `npm run build` from `client/` (not in git) |
| `client/` | Browser code for the account pages: `account.js` (Clerk + API helper), `welcome.js`, `admin.js`, `auth-page.js` |
| `start.mjs` | The server: routes for the waitlist, `/api/site`, the beta, Stripe's webhook and `/api/admin`, then static files from `public/` |
| `server/db.mjs` | Postgres connection (shared with the demo) and the site's tables |
| `server/waitlist.mjs` | Checks each signup and saves it to Postgres; also passes it on to the old waitlist API |
| `server/settings.mjs` | Prices and page settings (edited in `/admin`, stored in the `settings` table) and the price wording |
| `server/billing.mjs` | Stripe: beta checkout, the webhook, linking a payment to a Clerk account, the billing portal |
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
with it: "Become a founding member", the regular price struck through next to the founding price ("~~$999/mo~~ $499/mo + 3
months free"), and a quieter "or join the waitlist" link. The nav button says "Get early access". The form asks who it's for and who you are (saved to the waitlist), then goes straight to paying the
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

1. **At sign-up they pay the first month** (a one-time Stripe payment; the card is saved).
2. **Their membership starts right away.** Their monthly subscription starts as soon as the payment goes through (from the
   welcome page or Stripe's webhook, whichever comes first): the paid first month, then **3 free months**, so the **next
   payment is 4 months after they paid**. Then $499 a month for 11 more months (12 paid months at the locked price in all),
   then the regular price. Nobody has to click anything.
3. **Beta access is separate.** In `/admin` → Founding members, click **Give access** when you let someone in (and email
   them). Their welcome page then shows the link to set up their companion. Until then it says founding members get in first,
   over the next 30 days.

- Default prices (all editable in `/admin`): **$999 a month** regular, **$499** first month, **3 free months**, **$499 a
  month for 12 paid months** (counting the first). The page and Stripe say exactly that: "$499 today covers your first month,
  and founding members get 3 months free on top. Your membership starts today. Your next payment is in 4 months: $499 a month
  for 11 months, then $999 a month. Cancel any time."
- *Free months* set to **0** means the next payment is a month after paying. *Paid months at the locked price* set to **0**
  means locked for as long as they stay a member.
- The subscription's trial covers the paid month and the free months. The lock is a discount (a Stripe coupon) for the trial
  plus the locked months, so the price goes up by itself when the lock ends.
- If the subscription can't be started (e.g. Stripe declines), the member shows as *paid, subscription not started*, Stripe's
  webhook keeps retrying, and `/admin` → Founding members has a **Start subscription** button. The next payment is still
  counted from when they paid.
- **Price changes only apply to new members.** Everyone keeps the terms they paid for (stored on their row).
- Members cancel any time from **Manage billing or cancel** on `/welcome` (Stripe's customer portal). To refund someone,
  refund the payment **and** cancel their subscription in the Stripe dashboard.
- The page shows the founding offer while the beta is open in `/admin` and founding spots are left. Until Stripe is set up
  there's no pay button: the form says "Your place is saved. We'll email you a secure link to pay your first month", and the
  waitlist `source` tells you who came from a founding button. With the beta closed or full, the page offers the waitlist only.

### What happens after paying

Stripe sends them to `/welcome`, which confirms the payment with Stripe (starting their subscription) and then asks them to
**create their account** (Clerk, email prefilled). The payment is linked to that account. A payment is also linked
automatically when someone signs in later with the same **verified** email. The page shows when their membership started,
the date of their next payment, when the lock ends, and the billing page. Until you give them access it says founding
members get in first and we'll email them (send that email yourself for now); after that it links to the demo app to set up
their companion. The matching waitlist row is marked `beta` at payment.

Paid members are in the **`beta_members` table**: email, `user_id` (their Clerk user id, the same id the demo uses as
`owner_id`), Stripe ids, `status` (`pending` for a checkout not yet paid; `awaiting_activation` for a moment after paying,
until the subscription starts; then Stripe's subscription status: `trialing` during the paid and free months, `active`,
`past_due`, `canceled`…; or `refunded`), the prices and `free_months` they locked in, `paid_at`, `activated_at` (subscription
started), `first_bill_at` (next payment after the free months), `access_at` (beta access given), `lock_ends_at` and
`current_period_end`. The demo can look up a user's plan by `user_id` (not built yet; it doesn't check access either).

### Set it up on Railway (once)

On the **site** service, add these variables:

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}`, the same database as the demo |
| `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` | The same values as the demo, so it's the same accounts |
| `ADMIN_EMAILS` | The same as the demo: comma-separated emails that can open `/admin` (the email must be verified in Clerk) |
| `STRIPE_SECRET_KEY` | Stripe → Developers → API keys. Start with a test key (`sk_test_…`) |
| `STRIPE_WEBHOOK_SECRET` | From the webhook below (`whsec_…`) |
| `PUBLIC_SITE_URL` (optional) | e.g. `https://togethermore.ai`, used for Stripe's return links. Default: the address the visitor used |
| `APP_URL` (optional) | Default for the demo's address. It can also be changed in `/admin` |

In Stripe:

1. **Developers → Webhooks → Add endpoint**: `https://<site address>/api/stripe/webhook`, with the events
   `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `customer.subscription.created`,
   `customer.subscription.updated`, `customer.subscription.deleted` and `charge.refunded`. Copy its signing secret into `STRIPE_WEBHOOK_SECRET`.
2. **Settings → Billing → Customer portal**: turn it on and allow customers to cancel and update their payment method.
3. Do a full test with test keys and Stripe's test card `4242 4242 4242 4242`, then switch both keys to live ones.

The deploy logs say `sign-in: clerk`, and `billing: STRIPE_SECRET_KEY is not set…` while Stripe is missing. `/admin` →
Overview shows a checklist of what's connected.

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

- **Overview**: waitlist size, founding members, how many are waiting for beta access, monthly revenue once free months end,
  open checkouts, and a setup checklist.
- **Pricing & page**: first month, locked monthly price, regular price, free months, paid months at the locked price, the
  founding offer open or closed, founding spots, when the live count shows, signups from before the database, the demo's
  address. It previews the exact wording customers will see. The page picks up changes within a minute.
- **Waitlist** and **Founding members**: the latest entries, with CSV downloads. Founding members show their next payment and
  a **Give access** button (founding members get into the beta first). A **Start subscription** button appears only if a
  subscription didn't start by itself after paying.

## Analytics

The page fires these events:

| Event | When |
| --- | --- |
| `waitlist_open` | The waitlist form opens |
| `waitlist_step2` | Someone finishes step 1 (who it's for) and moves to step 2 |
| `waitlist_submit` | A signup succeeds |
| `waitlist_error` | The API rejects a signup |
| `beta_offer`, `beta_checkout`, `beta_skip` | The beta offer is shown, someone heads to checkout, or someone stays on the waitlist |
| `share_native`, `share_copy`, `share_whatsapp`, `share_sms`, `share_email` | Someone shares the site |

`waitlist_*` events carry a `source` property naming the button that opened the form (`hero`, `nav`, `founding`, `final` or
`sticky`), so you can see which buttons convert. Every button has a `data-cta` attribute for this. `waitlist_step2` and
`waitlist_submit` also carry `help` (`a-little`, `some` or `a-lot`).
Events go to `gtag`, `plausible` or `dataLayer`, whichever is on the page. Add your analytics snippet to `<head>` and the events
start flowing. The privacy policy says the site uses no advertising or tracking cookies, so pick a cookieless tool (such as
Plausible) or update the policy first.
