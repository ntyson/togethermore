# TogetherMore website

> **New here (or a new Claude chat)?** Start with [`CLAUDE.md`](CLAUDE.md). It covers what TogetherMore is, the folder
> layout, and how Railway deploys the site. The clone demo now lives in its own repo, `ntyson/togethermoreapp`.

The marketing and waitlist site for [togethermore.ai](https://togethermore.ai). It's built to bring in the **founding 1,000 families**.

The landing page is plain static HTML/CSS/JS in `public/`, with no build step. A small Express server (`start.mjs`) serves
it and adds the two things a static page can't do on its own:

- `POST /api/waitlist`: signups are saved to Postgres and passed on to the old waitlist API.
- `GET /api/waitlist/count`: the live signup count ("Join N families", the founding counter).

There are no payments, accounts or admin pages on the site. (They were removed in Dec 2026: the site used to take the
founding member's first payment with Easy Pay Direct, with Clerk sign-in and a `/admin`. It's all in git history.) The clone demo
(its own repo now, `ntyson/togethermoreapp`) has its own Clerk sign-in.

## Run locally

```bash
npm install
npm start
```

Then open http://localhost:3000. To save signups locally, start it with `DATABASE_URL=postgresql://…` pointing at any
Postgres database; the table is created on first start. Without it the page still works, the count stays hidden and signups
only go to the old waitlist API (set `WAITLIST_FORWARD_URL=off` to stop that while testing).

## Deploy on Railway

`railway.json` starts `node start.mjs` on Railway's `$PORT`, with a health check on `/` and restart on failure. There's no
build step. Signups need a Postgres database: see [Waitlist database](#waitlist-database).

1. In Railway, click **New Project → Deploy from GitHub repo** and pick `ntyson/togethermore`.
2. In the service's **Settings → Source**, set the branch to deploy from (`main`).
3. In **Settings → Networking**, click **Generate Domain** to get a `*.up.railway.app` URL, or add `togethermore.ai` as a
   custom domain and create the DNS record Railway shows you.

From then on, every push to that branch redeploys.

The site's variables are `DATABASE_URL` (`${{Postgres.DATABASE_URL}}`, the same database as the demo), and for the
"Request more info" chat `ANTHROPIC_API_KEY` (the AI assistant) and `ADMIN_PASSWORD` (the chat inbox at `/admin`); see
[Live chat](#live-chat-request-more-info). Optional: `WAITLIST_FORWARD_URL`, `CHAT_MODEL`. Any `CLERK_*`, `ADMIN_EMAILS`, `APP_URL` or `EPD_*` variables left on the site service from the old
paid beta aren't used any more and can be deleted (the demo service still needs its own Clerk and admin variables).

## Files

| Path | What it is |
| --- | --- |
| `public/index.html` | The landing page: hero ("Be there for them / Even when you can't" + live signup count), the problem (with sourced figures), the answer (comfort, a more active mind, real-time connection), how it works, trust, Founding 1,000, FAQ (with FAQPage structured data), final call to action. Every button is the one offer, "Join the founding member beta" (regular price struck through, founding price); there's no free waitlist option. **Prices are written in this file** (see [Prices](#prices)) |
| `public/terms.html`, `public/privacy.html` | Legal pages (text copied word for word from the current site) |
| `public/css/styles.css` | All styles |
| `public/js/config.js` | **Settings you can edit**: where the form posts, the founding counter, when the live count shows, share text and email subject |
| `public/js/main.js` | Nav, scroll reveals, the live count from `/api/waitlist/count`, modal helper, share links (WhatsApp, text, email, copy), analytics hook |
| `public/js/waitlist.js` | The two-step form (who it's for, then you), with founding-member or waitlist wording depending on the button that opened it |
| `public/images/`, `public/videos/` | Brand assets (videos re-encoded to MP4 for faster loading) |
| `public/serve.json` | Page addresses, no directory listings, caching and security headers |
| `start.mjs` | The server: `/api/waitlist` and `/api/waitlist/count`, then static files from `public/` |
| `server/db.mjs` | Postgres connection (shared with the demo) and the `waitlist` table |
| `server/waitlist.mjs` | Checks each signup and saves it to Postgres; also passes it on to the old waitlist API; the signup count |
| `package.json`, `railway.json` | Dependencies (express, pg, serve-handler) and Railway deploy config |

## Waitlist database

The form has two steps (who it's for, then you) and sends **one** request at the end, to this site's own `POST /api/waitlist`:

```json
{ "name": "", "email": "", "careName": "", "careAge": "82", "help": "a-little|some|a-lot", "website": "", "openedAt": 0,
  "source": "hero", "attribution": { "utm_source": "", "utm_campaign": "", "referrer": "", "landingPage": "/?utm_source=…" } }
```

`server/waitlist.mjs` checks it with the same rules as the form, then saves it to the **`waitlist` table** in Postgres. The
answer is `{ "success": true, "id": "12" }`, or `{ "success": false, "error": "…", "fields": { "email": "…" } }` (shown next to each field).

- **One row per email** (any letter case). If someone signs up again, their row is updated and `submissions` goes up by one.
  Where they first came from (`source`, `utm_*`, `referrer`, `landing_page`) is kept from their first signup.
- `help` is the answer to "How much help do they need day to day?": `a-little`, `some` or `a-lot`.
- `source` is the button that opened the form. **Founding-member buttons**: `hero`, `nav`, `founding`, `final`, `sticky`
  (these people were told we'll email them a secure link to pay their first month). **Waitlist links** (removed Dec 19, 2026; only older
  rows have them): `hero-waitlist`, `founding-waitlist`, `final-waitlist`. The `utm_*` columns come from the link they arrived on, so tag ad and email links
  like `https://togethermore.ai/?utm_source=facebook&utm_campaign=founding`.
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
-- who came from a founding-member button (they're waiting for a payment link)
SELECT created_at, name, email, source FROM waitlist WHERE source NOT LIKE '%-waitlist' ORDER BY created_at;
SELECT coalesce(utm_source, 'direct') AS channel, count(*) FROM waitlist GROUP BY 1 ORDER BY 2 DESC;
```

### Live chat ("Request more info")

The "Request more info" buttons (hero, Founding 1,000 card, under the FAQ, final section) open a chat. The visitor picks
what it's about (`offer`, `pricing`, `product` or `other`), types their question, name and email, and the chat opens.

- **The AI assistant answers first** (`server/chat-ai.mjs`, Claude through the Anthropic SDK, model `claude-opus-5-5` at low
  effort unless `CHAT_MODEL` says otherwise). It answers only from the facts written into that file (the offer, pricing, how
  it works, the FAQ) and follows the public wording rules. **Update its facts when the page changes.** When it can't answer
  (or the visitor asks for a person), it says the team will follow up and the chat is flagged **Needs a person**.
- **The inbox is `/admin`** (any username, the password in `ADMIN_PASSWORD`; without that variable `/admin` is closed). It
  lists every chat, newest first, with filters for *Needs a person* and *Taken over*, and refreshes by itself; the tab title
  shows how many need you. Open a chat to read it. **Sending a reply takes the chat over**: the AI stops answering and the
  visitor sees "A person from the TogetherMore team joined the chat." **Hand back to AI** lets the AI answer again. **Mark
  handled** clears the flag. It works on a phone too.
- **Every chat is saved**: `chats` (name, email, topic, button, UTM tags, mode `ai`/`human`, `needs_human`) and
  `chat_messages` (every message, with role `visitor`, `ai`, `agent` for the team, or `system` for notices). Both tables are
  created automatically.
- Without `ANTHROPIC_API_KEY` the chat still works: the visitor is told the team will reply, and every chat is flagged for a
  person. Without a database it asks visitors to email hello@togethermore.ai.
- The visitor's browser keeps the chat, so they can close it, keep browsing (a "Your chat" button appears) or come back
  later and see replies. A link to `https://togethermore.ai/#chat` opens it.
- Limits: 2,000 characters a message and 40 visitor messages a chat (then the team takes it from there), plus per-address
  rate limits.

```sql
-- chats waiting for a person
SELECT id, created_at, name, email, topic FROM chats WHERE needs_human ORDER BY updated_at DESC;
-- one whole conversation
SELECT created_at, role, body FROM chat_messages WHERE chat_id = 123 ORDER BY id;
```

A `questions` table may also exist, from the short-lived question form of Dec 19, 2026. Nothing uses it now.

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

"Join N families already on the waitlist" (under the hero button) and the founding counter ("N of 1,000 spots claimed") show
the **real number of rows in the `waitlist` table**, from `GET /api/waitlist/count` (cached for a minute). Set these in
`public/js/config.js`:

| Setting | What it does |
| --- | --- |
| `showCountFrom` | Both stay hidden until the count reaches this (now 200), because a tiny number can put people off |
| `countBaseline` | Real signups collected before the database existed (e.g. on the old waitlist), added to the live count. Never a made-up number |
| `foundingSpots` | The size of the founding group (1,000). Also written in the page text ("Only 1,000 founding spots") |
| `spotsClaimed` | `"auto"` (the live count); a number shows that number, `null` hides the counter |

Without a database the count is `null` and both stay hidden.

## Prices

The founding offer is plain text in `public/index.html`. Today it says: ~~$1,999/mo~~ **$599/mo for your first 12 months + 90
days free**, "You save $22,797 over your first 15 months", and in full:

> Founding member beta: 90 days of free access, then $599 a month for 12 months. After that it's $1,999 a month. You pay your first month ($599) when you join, and your membership starts that day. That month is added on after your 90 free days, so your next payment is 90 days plus one month after you join. Cancel any time.

To change a price, search `index.html` for `$599`, `$1,999` and `22,797` (the hero, the sticky mobile button, the Founding
1,000 card, the offer in the form's thank-you screen and the FAQ). The strikethrough is only honest if
the regular price is a real price you charge.

There's no payment on the site. People who use a founding-member button are told "We'll email you a secure link to pay your
first month", so **send that link yourself** to the founding signups (see the SQL above). "Over the next 30 days" (when
families get into the beta) is also plain text in `index.html`: change it when the dates move.

## Analytics

The page fires these events:

| Event | When |
| --- | --- |
| `waitlist_open` | The waitlist form opens |
| `waitlist_step2` | Someone finishes step 1 (who it's for) and moves to step 2 |
| `waitlist_submit` | A signup succeeds |
| `waitlist_error` | The API rejects a signup |
| `share_native`, `share_copy`, `share_whatsapp`, `share_sms`, `share_email` | Someone shares the site |

`waitlist_*` events carry a `source` property naming the button that opened the form (the same values as the `source`
column), so you can see which buttons convert. Every button has a `data-cta` attribute for this. `waitlist_open` and
`waitlist_submit` also carry `intent` (`founding` or `waitlist`); `waitlist_step2` and `waitlist_submit` carry `help`
(`a-little`, `some` or `a-lot`).
Events go to `gtag`, `plausible` or `dataLayer`, whichever is on the page. Add your analytics snippet to `<head>` and the events
start flowing. The privacy policy says the site uses no advertising or tracking cookies, so pick a cookieless tool (such as
Plausible) or update the policy first.
