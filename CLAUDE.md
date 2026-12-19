# TogetherMore: project guide for Claude

Read this first in every new chat. It explains what the product is, where everything lives, and how it ships.

## What TogetherMore is

TogetherMore (https://togethermore.ai) helps families stay connected with a loved one living with **dementia**. A family
member records a short video of themselves and shares their stories. TogetherMore then creates an **AI version** of them
that the loved one can video-call any time, day or night. It has their face, their cloned voice and their way of talking.
It is warm and patient, and never corrects or quizzes.

Current goal: sign up the **first 1,000 families** (the "Founding 1,000" waitlist).

## What's in this repo

This repo is the **marketing + waitlist site** only: a static landing page selling the Founding 1,000, with a waitlist form.
Static HTML/CSS/JS (no build step) served by a small Express server (`start.mjs` + `server/`) that saves signups to Postgres.

The **clone demo** (record a video, then video-call the AI version; app.entersky.org) **moved to its own repo,
`ntyson/togethermoreapp`, on Dec 18, 2026** (user). Its code, docs and project notes live there now. Until the move it was the
`app/` folder here: its history and the old full CLAUDE.md are in this repo's git history (last in commit 8c47f7b).

The site deploys from the **`main`** branch of GitHub `ntyson/togethermore` to the Railway project **"TogetherMore"**
(environment `production`, service "front", Root Directory `/`). **Every push to `main` redeploys it.** Railway is connected
through its GitHub integration. There is no Railway CLI or token in our dev sessions, so deploys only happen by pushing to `main`.

- The site is the Railway service for the repo root ("front", at front.entersky.org). Check its custom domain in Railway →
  Settings → Networking. The site has **no payments, sign-in or admin** (removed Dec 17, 2026, user: "strip the EPD, any
  clerk, etc. This should just be a static landing page"). The old Easy Pay Direct checkout, Clerk accounts, `/welcome` and
  `/admin` are in git history (last in commit 61022ac).

## Folder map

```
/                         marketing site (see README.md)
├── package.json          dependencies (express, serve-handler, pg); no build step
├── start.mjs             site server (Express): POST /api/waitlist, GET /api/waitlist/count, then static files from public/
├── railway.json          start command + health check "/"
├── server/
│   ├── db.mjs            Postgres pool (same DATABASE_URL as the demo); the site's only table is `waitlist`
│   └── waitlist.mjs      checks signups, saves them to `waitlist`, forwards to the old waitlist API; live signup count
├── public/
│   ├── index.html        landing page: hero (tagline + live signup count), the problem (sourced figures), the answer,
│   │                     how it works, trust, Founding 1,000, FAQ, CTA. Prices are written into this file
│   ├── terms.html, privacy.html   legal text (copied word for word from the original site; don't rewrite)
│   ├── css/styles.css
│   ├── js/config.js      ← editable settings: waitlist endpoint, founding counter, when the live count shows
│   │                     (showCountFrom, countBaseline), share text
│   ├── js/main.js        nav, reveals, live count from /api/waitlist/count, modal helper, share links, analytics events
│   ├── js/waitlist.js    two-step form (who it's for, then you) → POST /api/waitlist; founding or waitlist wording by button
│   └── images/, videos/, serve.json (no directory listings, headers)
```

## Railway variables (names only; values live in Railway, never in the repo or chat)

| Service | Variables |
| --- | --- |
| Site (`/`) | `DATABASE_URL=${{Postgres.DATABASE_URL}}` (the same database as the demo) (optional: `WAITLIST_FORWARD_URL`, `off` to stop forwarding to the old waitlist API). Leftover `CLERK_*`, `ADMIN_EMAILS`, `APP_URL` and `EPD_*` variables on the site service are unused and can be deleted |

**Data lives in Postgres** (one Postgres service in the Railway project, shared with the demo: the site writes only the
`waitlist` table; the old paid beta's `beta_members` table and `settings` key `site` are left in place, unused; all other
tables belong to the demo, don't touch them from here). The site is started directly with `node start.mjs`, not `npm start`,
and exits with code 0 on `SIGTERM`. Railway sends that when it stops the old container on each deploy. Through npm, that
showed up as a "Deployment crashed" every time.

## External services

| Service | Used for | Docs |
| --- | --- | --- |
| Postgres (Railway) | Site sign-ups (`waitlist`) | See README.md → Waitlist database |
| Old waitlist API | Every sign-up is also forwarded to it, server-side | `POST https://api.iankoncevich.com/api/waitlist/submit-lead.php` (see README.md) |

## Working rules

- **Never** put API keys in code, commits or chat. They're Railway variables only.
- Develop on a `claude/...` branch. **Standing instruction from the user: once a fix or feature is done and tested, merge it into `main` and push without asking** (this deploys to production).
  Still never push secrets, and say in the reply what went live.
- Don't create pull requests unless asked.
- Keep `public/terms.html` and `public/privacy.html` text as-is unless the user supplies new legal text.
- **Public wording (marketing site and anything families see): never mention dementia, memory loss or any health condition,
  and make no medical or health claims** (no tracking, cognitive trends, care teams or "slows decline"). This is so TogetherMore
  isn't treated as a medical device. Position it as **companionship that never replaces family**, and keep the page simple.
  The core message (user, Dec 2026): it **comforts and engages your loved one so their mind stays active**, and keeps you
  **connected in real time**. Say it in that everyday, general-wellness language. Don't publish "therapeutic", "treatment",
  "monitoring" or anything tied to a condition until the user has legal sign-off (they described it as a therapeutic tool).
  Social proof must be real: the live signup count, sourced statistics, real quotes. Never invent testimonials or numbers.
  **Founding members pay** (their first month; for now by a payment link we email, the page says so): never write "no credit
  card" or "free to join" on the page. Every button leads with "Become a founding member" and the regular price struck
  through; a "Join the beta" ghost button (user, Dec 19: "replace waitlist with beta buttons") is the second option. It still
  opens the same form with `data-intent="waitlist"`, and its `source` still ends `-waitlist`. The strikethrough needs the regular price to be a real price
  they charge.
  The hook (user, Dec 17): **founding members get into the beta first** (we're letting families in over the next 30 days)
  and get **3 months free**; their membership starts the day they pay.
  The form asks "How much help do they need day to day?" (stored as `help`). Only the server-side forward to the old waitlist
  API turns that into its required `dementia` field (see README.md); keep that word out of the browser code.

## Status / open items (update this as things change)

- The marketing site is live on Railway from `main`.
- **The site is a static landing page** (user, Dec 17: "strip the EPD, any clerk, etc. This should just be a static landing
  page"). Kept: the waitlist form saving to Postgres and forwarding to the old waitlist API, and the live signup count
  (`GET /api/waitlist/count`), so leads aren't lost and the `dementia` field stays server-side. **Prices are plain text in
  `public/index.html`** (README.md → Prices), using the last /admin values: ~~$1,999/mo~~ **$599/mo for your first 12
  months + 3 months free**, "You save $22,797 over your first 15 months", and the terms "Founding member price: $599 a month
  for your first 12 months, plus 3 months free. Then it's $1,999 a month. You pay your first month ($599) when you join, and
  your membership starts that day. Your 3 free months come next, so your next payment is 4 months later. Cancel any time."
  The live count shows from 200 signups (`showCountFrom` in `public/js/config.js`). Founding-member buttons (`source` hero,
  nav, founding, final, sticky) end with "We'll email you a secure link to pay your first month": **the user sends those
  links**; waitlist links have `source` ending `-waitlist`. Open questions for the user: is the regular price $999 (what they
  first said) or $1,999 (what /admin had)? Does "first 12 months" mean 12 paid months (15 calendar months with the free
  ones, the current wording) or 12 calendar months?
- Gradient text (`background-clip: text`) only paints inside its box: italic accents need the padding + negative margin in
  `h1 em, h2 em`, or their tails and slant get clipped.
- **Signups are saved to Postgres when the site service has `DATABASE_URL`** (README.md → Waitlist database). Without it,
  signups only go to the old waitlist API. `/api/waitlist/count` returns a number (not `null`) when the database is connected.
- `public/terms.html` and `public/privacy.html` still mention dementia. Waiting on new legal text from the user.
- The old demo video (`hero-demo.mp4`) was removed from the site: its burned-in captions made medical claims. It's in git history.
