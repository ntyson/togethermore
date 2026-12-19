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
  Settings → Networking. The site has **no payments or sign-in**; its only admin page is the password-protected chat inbox at `/admin` (added
  Dec 19, 2026). Payments, Clerk and the old admin were removed Dec 17, 2026 (user: "strip the EPD, any
  clerk, etc. This should just be a static landing page"). The old Easy Pay Direct checkout, Clerk accounts, `/welcome` and
  `/admin` are in git history (last in commit 61022ac).

## Folder map

```
/                         marketing site (see README.md)
├── package.json          dependencies (express, serve-handler, pg, @anthropic-ai/sdk); no build step
├── start.mjs             site server (Express): /api/waitlist, /api/waitlist/count, /api/chat..., the /admin chat inbox,
│                         then static files from public/
├── railway.json          start command + health check "/"
├── server/
│   ├── db.mjs            Postgres pool (same DATABASE_URL as the demo); the site's tables: `waitlist`, `chats`, `chat_messages`
│   ├── waitlist.mjs      checks signups, saves them to `waitlist`, forwards to the old waitlist API; live signup count
│   ├── chat.mjs          "Request more info" live chat: visitor API, /admin API (ADMIN_PASSWORD), saves every message
│   ├── chat-ai.mjs       the AI assistant: its facts and wording rules (keep in step with index.html) and the Claude call
│   └── admin.html        the chat inbox page (served only behind the password)
├── public/
│   ├── index.html        landing page: hero (tagline + live signup count), the problem (sourced figures), the answer,
│   │                     how it works, trust, Founding 1,000, FAQ, CTA. Prices are written into this file
│   ├── terms.html, privacy.html   legal text (copied word for word from the original site; don't rewrite)
│   ├── css/styles.css
│   ├── js/config.js      ← editable settings: waitlist endpoint, founding counter, when the live count shows
│   │                     (showCountFrom, countBaseline), share text
│   ├── js/main.js        nav, reveals, live count from /api/waitlist/count, modal helper, share links, analytics events
│   ├── js/waitlist.js    two-step form (who it's for, then you) → POST /api/waitlist; founding or waitlist wording by button
│   ├── js/chat.js        "Request more info": start form (topic, question, name, email), then the chat window
│   └── images/, videos/, serve.json (no directory listings, headers)
```

## Railway variables (names only; values live in Railway, never in the repo or chat)

| Service | Variables |
| --- | --- |
| Site (`/`) | `DATABASE_URL=${{Postgres.DATABASE_URL}}` (the same database as the demo), `ANTHROPIC_API_KEY` (the chat's AI assistant), `ADMIN_PASSWORD` (the `/admin` chat inbox) (optional: `CHAT_MODEL`, `WAITLIST_FORWARD_URL`, `off` to stop forwarding to the old waitlist API). Leftover `CLERK_*`, `ADMIN_EMAILS`, `APP_URL` and `EPD_*` variables on the site service are unused and can be deleted |

**Data lives in Postgres** (one Postgres service in the Railway project, shared with the demo: the site writes only the
`waitlist`, `chats` and `chat_messages` tables (and a `questions` table from Dec 19 may exist, unused); the old paid beta's `beta_members` table and `settings` key `site` are left in place, unused; all other
tables belong to the demo, don't touch them from here). The site is started directly with `node start.mjs`, not `npm start`,
and exits with code 0 on `SIGTERM`. Railway sends that when it stops the old container on each deploy. Through npm, that
showed up as a "Deployment crashed" every time.

## External services

| Service | Used for | Docs |
| --- | --- | --- |
| Postgres (Railway) | Site sign-ups (`waitlist`) and "Request more info" chats (`chats`, `chat_messages`) | See README.md → Waitlist database |
| Claude API (Anthropic) | The chat's AI assistant (`server/chat-ai.mjs`) | `ANTHROPIC_API_KEY`; see README.md → Live chat |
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
  card" or "free to join" on the page. **One offer, the "founding member beta"** (user, Dec 19: the beta and founding membership "are the same. We should call it
  founding member beta"). Every button says "Join the founding member beta" ("Join the beta" in the nav and sticky bar) with
  the regular price struck through. There is no free waitlist option on the page any more. The strikethrough needs the
  regular price to be a real price they charge.
  The deal (user, Dec 19): **90 days of free access**; they **pay one month ($599) immediately, and it's added on to the end**
  of the free days; they're **locked into $599 a month for 12 months**, then $1,999. We're letting families in over the next
  30 days; their membership starts the day they join.
  The form asks "How much help do they need day to day?" (stored as `help`). Only the server-side forward to the old waitlist
  API turns that into its required `dementia` field (see README.md); keep that word out of the browser code.

## Status / open items (update this as things change)

- The marketing site is live on Railway from `main`.
- **The site is a static landing page** (user, Dec 17: "strip the EPD, any clerk, etc. This should just be a static landing
  page"). Kept: the waitlist form saving to Postgres and forwarding to the old waitlist API, and the live signup count
  (`GET /api/waitlist/count`), so leads aren't lost and the `dementia` field stays server-side. **Prices are plain text in
  `public/index.html`** (README.md → Prices), using the last /admin values: ~~$1,999/mo~~ **$599/mo for your first 12
  months + 90 days free**, "You save $22,797 over your first 15 months", and the terms "Founding member beta: 90 days of free access, then $599 a month for 12 months. After that it's $1,999 a month. You pay your first month ($599) when you join, and your membership starts that day. That month is added on after your 90 free days, so your next payment is 90 days plus one month after you join. Cancel any time."
  The live count shows from 200 signups (`showCountFrom` in `public/js/config.js`). Founding-member buttons (`source` hero,
  nav, founding, final, sticky) end with "We'll email you a secure link to pay your first month": **the user sends those
  links**. Older signups with `source` ending `-waitlist` came from the free waitlist links, now removed. Open question for
  the user: is the regular price $999 (what they first said) or $1,999 (what /admin had)? The 12 months at $599 are read as
  12 paid months, including the prepaid first month (15 months with the 90 free days).
- **"Request more info" opens a live chat** (user, Dec 19: "It should go to live chat and also save the chat dialogue";
  "AI first, you can take over"; name and email first). Buttons sit under the main button in the hero, the Founding 1,000
  card and the final section, and under the FAQ. The AI assistant (`server/chat-ai.mjs`) answers from facts written into
  that file: **update them whenever the offer or the page changes**, and keep them within the public wording rules. The
  team reads and takes over chats at `/admin` (README.md → Live chat). Every message is saved in `chats` / `chat_messages`.
  Nothing emails the team about new chats yet: they watch `/admin` (its tab title counts chats that need a person).
  Needs `ANTHROPIC_API_KEY` and `ADMIN_PASSWORD` on the site service; until the user adds them, chats are saved and only
  people can answer, and `/admin` is closed.
- Gradient text (`background-clip: text`) only paints inside its box: italic accents need the padding + negative margin in
  `h1 em, h2 em`, or their tails and slant get clipped.
- **Signups are saved to Postgres when the site service has `DATABASE_URL`** (README.md → Waitlist database). Without it,
  signups only go to the old waitlist API. `/api/waitlist/count` returns a number (not `null`) when the database is connected.
- `public/terms.html` and `public/privacy.html` still mention dementia. Waiting on new legal text from the user.
- The old demo video (`hero-demo.mp4`) was removed from the site: its burned-in captions made medical claims. It's in git history.
