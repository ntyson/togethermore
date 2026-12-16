# TogetherMore website

> **New here (or a new Claude chat)?** Start with [`CLAUDE.md`](CLAUDE.md). It covers what TogetherMore is, both apps in this
> repo (this marketing site and the clone demo in [`app/`](app/README.md)), the folder layout, and how Railway deploys them.

The marketing and waitlist site for [togethermore.ai](https://togethermore.ai). It's built to bring in the **founding 1,000 families**.

Plain static HTML/CSS/JS in `public/`, served by a small Node server (`start.mjs`) that also saves waitlist signups to
Postgres (`waitlist.mjs`). There's no build step.

## Run locally

```bash
npm install
npm start
```

Then open http://localhost:3000. To save signups locally, start it with `DATABASE_URL=postgresql://…` pointing at any
Postgres database; the `waitlist` table is created on first start.

## Deploy on Railway

`node start.mjs` serves `public/` on Railway's `$PORT`, and `railway.json` sets the start command, a health check on `/` and
restart on failure. Signups need a Postgres database: see [Waitlist database](#waitlist-database).

1. In Railway, click **New Project → Deploy from GitHub repo** and pick `ntyson/togethermore`.
2. In the service's **Settings → Source**, set the branch to deploy from (e.g. `main` once this is merged).
3. In **Settings → Networking**, click **Generate Domain** to get a `*.up.railway.app` URL, or add `togethermore.ai` as a
   custom domain and create the DNS record Railway shows you.

From then on, every push to that branch redeploys.

## Files

| Path | What it is |
| --- | --- |
| `public/index.html` | The landing page: hero ("Be there for them / Even when you can't" + live signup count), the problem (with sourced figures), the answer (comfort, a more active mind, real-time connection), how it works, trust, Founding 1,000, FAQ (with FAQPage structured data), final call to action |
| `public/terms.html`, `public/privacy.html` | Legal pages (text copied word for word from the current site) |
| `public/css/styles.css` | All styles |
| `public/js/config.js` | **Settings you can edit**: where the form posts, founding counter, share text and email subject |
| `public/js/main.js` | Nav, scroll reveals, founding counter, modal helper, share links (WhatsApp, text, email, copy), analytics hook |
| `public/js/waitlist.js` | Two-step waitlist form: who it's for, then you (validation + submit) |
| `public/images/`, `public/videos/` | Brand assets (videos re-encoded to MP4 for faster loading) |
| `public/serve.json` | Serves `index.html` at `/`, turns off directory listings, caching and security headers |
| `start.mjs` | The server: static files from `public/`, plus `POST /api/waitlist` and `GET /api/waitlist/count` |
| `waitlist.mjs` | Checks each signup and saves it to Postgres; also passes it on to the old waitlist API |
| `package.json`, `railway.json` | Dependencies and Railway deploy config |

## Waitlist database

The form has two steps (who it's for, then you) and sends **one** request at the end, to this site's own `POST /api/waitlist`:

```json
{ "name": "", "email": "", "careName": "", "careAge": "82", "help": "a-little|some|a-lot", "website": "", "openedAt": 0,
  "source": "hero", "attribution": { "utm_source": "", "utm_campaign": "", "referrer": "", "landingPage": "/?utm_source=…" } }
```

`waitlist.mjs` checks it with the same rules as the form, then saves it to the **`waitlist` table** in Postgres. The answer is
`{ "success": true }`, or `{ "success": false, "error": "…", "fields": { "email": "…" } }` (shown next to each field).

- **One row per email** (any letter case). If someone signs up again, their row is updated and `submissions` goes up by one.
  Where they first came from (`source`, `utm_*`, `referrer`, `landing_page`) is kept from their first signup.
- `help` is the answer to "How much help do they need day to day?": `a-little`, `some` or `a-lot`.
- `source` is the button that opened the form (`hero`, `nav`, `founding`, `final`, `sticky`). The `utm_*` columns come from the
  link they arrived on, so tag ad and email links like `https://togethermore.ai/?utm_source=facebook&utm_campaign=founding`.
- Spam protection: a hidden honeypot field (bots that fill it are told "success" and nothing is saved), and at most 10 signups
  per IP address every 10 minutes.
- Logs never include names or emails, only row numbers.

### Set it up on Railway (once)

1. In the **TogetherMore** project, click **Create → Database → PostgreSQL**.
2. Open the site service, go to **Variables**, and add `DATABASE_URL` with the value `${{Postgres.DATABASE_URL}}` (a reference
   to the new database; Railway suggests it when you start typing). Railway redeploys the site.
3. The site's deploy logs should say `waitlist: saving signups to Postgres`. The table is created automatically.

### See the signups

Open the Postgres service in Railway and look at the `waitlist` table in its data view, or run SQL there:

```sql
SELECT count(*) FROM waitlist;
SELECT created_at, name, email, care_name, care_age, help, source, utm_source FROM waitlist ORDER BY created_at DESC;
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

"Join N families already on the waitlist" (under the hero button) and the "N of 1,000 spots claimed" founding counter both show
the **real number of rows in the `waitlist` table**, from `GET /api/waitlist/count` (cached for a minute). Settings in
`public/js/config.js`:

| Setting | What it does |
| --- | --- |
| `showCountFrom` | Both stay hidden until the count reaches this (default 50), because a tiny number can put people off |
| `countBaseline` | Real signups collected before the database existed (e.g. on the old waitlist), added to the live count |
| `spotsClaimed` | `"auto"` uses the live count; a number shows that number; `null` hides the counter |

Without a database, the endpoint answers `{ "count": null }` and both stay hidden.

## Analytics

The page fires these events:

| Event | When |
| --- | --- |
| `waitlist_open` | The waitlist form opens |
| `waitlist_step2` | Someone finishes step 1 (who it's for) and moves to step 2 |
| `waitlist_submit` | A signup succeeds |
| `waitlist_error` | The API rejects a signup |
| `share_native`, `share_copy`, `share_whatsapp`, `share_sms`, `share_email` | Someone shares the site |

`waitlist_*` events carry a `source` property naming the button that opened the form (`hero`, `nav`, `founding`, `final` or
`sticky`), so you can see which buttons convert. Every button has a `data-cta` attribute for this. `waitlist_step2` and
`waitlist_submit` also carry `help` (`a-little`, `some` or `a-lot`).
Events go to `gtag`, `plausible` or `dataLayer`, whichever is on the page. Add your analytics snippet to `<head>` and the events
start flowing. The privacy policy says the site uses no advertising or tracking cookies, so pick a cookieless tool (such as
Plausible) or update the policy first.
