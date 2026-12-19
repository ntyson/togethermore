# TogetherMore: project guide for Claude

Read this first in every new chat. It explains what the product is, where everything lives, and how it ships.

## What TogetherMore is

TogetherMore (https://togethermore.ai) helps families stay connected with a loved one living with **dementia**. A family
member records a short video of themselves and shares their stories. TogetherMore then creates an **AI version** of them
that the loved one can video-call any time, day or night. It has their face, their cloned voice and their way of talking.
It is warm and patient, and never corrects or quizzes.

Current goal: sign up the **first 1,000 families** (the "Founding 1,000" waitlist).

## What's in this repo

This repo is the **marketing + waitlist site** only. **Since Dec 19, 2026 the page (`public/`) is the page served at
https://togethermore.ai/ (the root site, no www), with its files at root paths** (user: "Don't use /landing use what's on the
root website"; on togethermore.ai the files sit under `/landing/`). That page is the founding-member page this repo made on
Dec 17 ($499/mo for your first 12 months + 3 months free). Earlier the same day `public/` was briefly the original
www.togethermore.ai site (commit 5588a65), and before that the $599 founding member beta page with the "Request more info"
live chat (commit 15d2c71). Static HTML/CSS/JS (no build step) served by a small Express server (`start.mjs` + `server/`)
that saves signups to Postgres.

The **clone demo** (record a video, then video-call the AI version; app.entersky.org) **moved to its own repo,
`ntyson/togethermoreapp`, on Dec 18, 2026** (user). Its code, docs and project notes live there now. Until the move it was the
`app/` folder here: its history and the old full CLAUDE.md are in this repo's git history (last in commit 8c47f7b).

The site deploys from the **`main`** branch of GitHub `ntyson/togethermore` to the Railway project **"TogetherMore"**
(environment `production`, service "front", Root Directory `/`). **Every push to `main` redeploys it.** Railway is connected
through its GitHub integration. There is no Railway CLI or token in our dev sessions, so deploys only happen by pushing to `main`.

- The site is the Railway service for the repo root ("front", at front.entersky.org). Check its custom domain in Railway →
  Settings → Networking. The site has **no payments or sign-in**; its only admin page is the password-protected chat inbox at
  `/admin` (added Dec 19, 2026; the current page has no chat buttons, but the inbox still shows earlier chats). Payments, Clerk and the old admin were removed Dec 17, 2026 (user: "strip the EPD, any
  clerk, etc. This should just be a static landing page"). The old Easy Pay Direct checkout, Clerk accounts, `/welcome` and
  `/admin` are in git history (last in commit 61022ac).

## Folder map

```
/                         marketing site (see README.md)
├── package.json          dependencies (express, serve-handler, pg, @anthropic-ai/sdk); no build step
├── start.mjs             site server (Express): /api/waitlist, /api/waitlist/count, /api/chat..., the /admin chat inbox,
│                         then static files from public/. The page uses the two waitlist routes; the chat routes are unused
├── railway.json          start command + health check "/"
├── server/
│   ├── db.mjs            Postgres pool (same DATABASE_URL as the demo); the site's tables: `waitlist`, `chats`, `chat_messages`
│   ├── waitlist.mjs      checks signups, saves them to `waitlist`, forwards to the old waitlist API; live signup count
│   ├── chat.mjs          "Request more info" live chat: visitor API, /admin API (ADMIN_PASSWORD), saves every message
│   ├── chat-ai.mjs       the chat's AI assistant: its facts (written for the $599 page) and wording rules, and the Claude call
│   └── admin.html        the chat inbox page (served only behind the password)
├── public/               ← the togethermore.ai root page (files moved from /landing/ to the root)
│   ├── index.html        landing page: hero (tagline + live signup count), the problem (sourced figures), the answer,
│   │                     how it works, trust, Founding 1,000, FAQ, CTA. Prices are written into this file
│   ├── terms.html, privacy.html   legal text (don't rewrite); served at /terms and /privacy too
│   ├── css/styles.css
│   ├── js/config.js      ← editable settings: waitlist endpoint, founding counter, when the live count shows
│   │                     (showCountFrom, countBaseline), share text
│   ├── js/main.js        nav, reveals, live count from /api/waitlist/count, modal helper, share links, analytics events
│   ├── js/waitlist.js    two-step form (who it's for, then you) → POST /api/waitlist; founding or waitlist wording by button
│   ├── images/, videos/, site.webmanifest
│   └── serve.json        page addresses (/, /terms, /privacy), no directory listings, headers
```

## Railway variables (names only; values live in Railway, never in the repo or chat)

| Service | Variables |
| --- | --- |
| Site (`/`) | `DATABASE_URL=${{Postgres.DATABASE_URL}}` (the same database as the demo), `ANTHROPIC_API_KEY` (the chat's AI assistant, unused by the page), `ADMIN_PASSWORD` (the `/admin` chat inbox) (optional: `CHAT_MODEL`, `WAITLIST_FORWARD_URL`, `off` to stop forwarding to the old waitlist API). Leftover `CLERK_*`, `ADMIN_EMAILS`, `APP_URL` and `EPD_*` variables on the site service are unused and can be deleted |

**Data lives in Postgres** (one Postgres service in the Railway project, shared with the demo: the site writes only the
`waitlist`, `chats` and `chat_messages` tables (and a `questions` table from Dec 19 may exist, unused); the old paid beta's `beta_members` table and `settings` key `site` are left in place, unused; all other
tables belong to the demo, don't touch them from here). The site is started directly with `node start.mjs`, not `npm start`,
and exits with code 0 on `SIGTERM`. Railway sends that when it stops the old container on each deploy. Through npm, that
showed up as a "Deployment crashed" every time.

## External services

| Service | Used for | Docs |
| --- | --- | --- |
| Postgres (Railway) | Site sign-ups (`waitlist`) and the "Request more info" chats from the $599 page (`chats`, `chat_messages`) | README.md → Waitlist database |
| Claude API (Anthropic) | The chat's AI assistant (`server/chat-ai.mjs`); unused while the page has no chat | `ANTHROPIC_API_KEY`; see README.md → Live chat |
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
  "monitoring" or anything tied to a condition until the user has legal sign-off. Social proof must be real: the live signup
  count, sourced statistics, real quotes. Never invent testimonials or numbers. **Founding members pay** (their first month;
  for now by a payment link we email, the page says so): never write "no credit card" or "free to join". Every button leads
  with the founding-member offer and the regular price struck through; the strikethrough needs the regular price to be a
  real price they charge. (The current page follows these rules. The original www.togethermore.ai site didn't; the user had
  it up briefly on Dec 19.)
  The form asks "How much help do they need day to day?" (stored as `help`). Only the server-side forward to the old waitlist
  API turns that into its required `dementia` field (see README.md); keep that word out of the browser code.

## Status / open items (update this as things change)

- The marketing site is live on Railway from `main`.
- **The page is the togethermore.ai root page** (Dec 19, 2026), i.e. the Dec 17 founding-member page. **Prices are plain text
  in `public/index.html`** (README.md → Prices): ~~$1,999/mo~~ **$499/mo for your first 12 months + 3 months free**, "You save
  $23,997 over your first 15 months", and the terms "Founding member price: $499 a month for your first 12 months, plus 3
  months free. Then it's $1,999 a month. You pay your first month ($499) when you join, and your membership starts that day.
  Your 3 free months come next, so your next payment is 4 months later. Cancel any time." The waitlist form saves to Postgres
  through `/api/waitlist` and forwards to the old waitlist API; the live count shows from 200 signups (`showCountFrom` in
  `public/js/config.js`). Founding-member buttons (`source` hero, nav, founding, final, sticky) end with "We'll email you a
  secure link to pay your first month": **the user sends those links**; waitlist links have `source` ending `-waitlist`.
- **The page's offer is older than the user's latest decision.** On Dec 19 (another session) the user set one offer, the
  "founding member beta": 90 days of free access, pay one month ($599) immediately, added on after the free days, $599 a month
  for 12 months, then $1,999; no free waitlist option. That page is commit 15d2c71. The root site still shows $499 + 3 months
  free, and the user asked for the root site's page. Open question: regular price $999 (first said) or $1,999 (what /admin had)?
- **The live chat is off the page** (it was on the $599 page). Its server side still runs: `/api/chat...` unused, `/admin`
  (behind `ADMIN_PASSWORD`) still shows earlier chats. If it comes back, update the facts in `server/chat-ai.mjs` to match
  the page's offer first.
- **Domains:** togethermore.ai (no www, the "root website") is a separate app (nginx, Next.js-style 404s) serving our Dec 17
  landing page with its files under `/landing/` (as of Dec 19); `public/` copies it. www.togethermore.ai is behind Cloudflare
  and serves the original site (copied in commit 5588a65). Neither is this repo's Railway service ("front",
  front.entersky.org), and nothing here changes what those domains show.
- Gradient text (`background-clip: text`) only paints inside its box: italic accents need the padding + negative margin in
  `h1 em, h2 em`, or their tails and slant get clipped.
- `public/terms.html` and `public/privacy.html` still mention dementia. Waiting on new legal text from the user.
- The old demo video (`hero-demo.mp4`) isn't on this page: its burned-in captions made medical claims. It's in git history.
