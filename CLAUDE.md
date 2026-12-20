# TogetherMore: project guide for Claude

Read this first in every new chat. It explains what the product is, where everything lives, and how it ships.

## What TogetherMore is

TogetherMore (https://togethermore.ai) helps families stay connected with a loved one living with **dementia**. A family
member records a short video of themselves and shares their stories. TogetherMore then creates an **AI version** of them
that the loved one can video-call any time, day or night. It has their face, their cloned voice and their way of talking.
It is warm and patient, and never corrects or quizzes.

Current goal: sign up the **first 1,000 families** (the "Founding 1,000" waitlist).

## What's in this repo

This repo is the **marketing + waitlist site** only. **Since Dec 19, 2026 the page (`public/`) is a copy of the original site at
www.togethermore.ai, kept as is** (user: "Pull down the entire togethermore.ai website and replace ours with the current";
asked which site, they chose the old www site as is, after being told it brings back dementia and health wording and drops
the founding-member offer). The user confirmed it on Dec 20: after "Don't use /landing use what's on the root website" I
briefly put up the togethermore.ai root page (commit d427770, our Dec 17 founding-member page, which is what togethermore.ai
without www serves), and they said that wasn't it; asked again, they chose the old original (www). So **"the root website"
/ "togethermore.ai" means the original www site to the user.** Static HTML/CSS/JS (no build step) served by a small Express
server (`start.mjs` + `server/`). The founding-member landing page it replaced, with the "Request more info" live chat, is in
git history (last in commit 15d2c71).

The **clone demo** (record a video, then video-call the AI version; app.entersky.org) **moved to its own repo,
`ntyson/togethermoreapp`, on Dec 18, 2026** (user). Its code, docs and project notes live there now. Until the move it was the
`app/` folder here: its history and the old full CLAUDE.md are in this repo's git history (last in commit 8c47f7b).

The site deploys from the **`main`** branch of GitHub `ntyson/togethermore` to the Railway project **"TogetherMore"**
(environment `production`, service "front", Root Directory `/`). **Every push to `main` redeploys it.** Railway is connected
through its GitHub integration. There is no Railway CLI or token in our dev sessions, so deploys only happen by pushing to `main`.

- The site is the Railway service for the repo root ("front", at front.entersky.org). Check its custom domain in Railway →
  Settings → Networking. The site has **no payments or sign-in**; its only admin page is the password-protected chat inbox at
  `/admin` (added Dec 19, 2026; the current page has no chat, but the inbox still shows earlier chats). Payments, Clerk and the old admin were removed Dec 17, 2026 (user: "strip the EPD, any
  clerk, etc. This should just be a static landing page"). The old Easy Pay Direct checkout, Clerk accounts, `/welcome` and
  `/admin` are in git history (last in commit 61022ac).

## Folder map

```
/                         marketing site (see README.md)
├── package.json          dependencies (express, serve-handler, pg, @anthropic-ai/sdk); no build step
├── start.mjs             site server (Express): /api/waitlist, /api/waitlist/count, /api/chat..., the /admin chat inbox,
│                         then static files from public/. The current page uses none of the /api routes (kept for later)
├── railway.json          start command + health check "/"
├── server/
│   ├── db.mjs            Postgres pool (same DATABASE_URL as the demo); the site's tables: `waitlist`, `chats`, `chat_messages`
│   ├── waitlist.mjs      checks signups, saves them to `waitlist`, forwards to the old waitlist API; signup count
│   ├── chat.mjs          "Request more info" live chat: visitor API, /admin API (ADMIN_PASSWORD), saves every message
│   ├── chat-ai.mjs       the chat's AI assistant: its facts and wording rules and the Claude call
│   └── admin.html        the chat inbox page (served only behind the password)
├── public/               ← the original www.togethermore.ai site, as is (only the Cloudflare-hidden emails restored)
│   ├── index.html        hero (tagline, demo video, three stats), features, onboarding, footer; demo and waitlist popups
│   ├── terms.html, privacy.html   legal text (don't rewrite)
│   ├── scss/main.css     all styles (compiled CSS)
│   ├── js/main.js        hero video, features list, demo popup
│   ├── js/animations.js  GSAP + ScrollTrigger animations (GSAP loaded from cdn.jsdelivr.net)
│   ├── waitlist/waitlist.js   waitlist popup → POST straight from the browser to the old waitlist API (`dementia` field)
│   ├── images/, videos/ (hero-demo.mp4 16.6 MB, two GIF loops), site.webmanifest
│   └── serve.json        ours: no directory listings, caching and security headers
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
| Postgres (Railway) | Sign-ups (`waitlist`) and "Request more info" chats (`chats`, `chat_messages`) from the earlier page (Dec 16–19); the current page writes neither | README.md |
| Claude API (Anthropic) | The chat's AI assistant (`server/chat-ai.mjs`); unused while the page has no chat | `ANTHROPIC_API_KEY`; see README.md → Live chat |
| Old waitlist API | Where the page's waitlist form sends sign-ups, straight from the browser | `POST https://api.iankoncevich.com/api/waitlist/submit-lead.php` (see README.md) |

## Working rules

- **Never** put API keys in code, commits or chat. They're Railway variables only.
- Develop on a `claude/...` branch. **Standing instruction from the user: once a fix or feature is done and tested, merge it into `main` and push without asking** (this deploys to production).
  Still never push secrets, and say in the reply what went live.
- Don't create pull requests unless asked.
- Keep `public/terms.html` and `public/privacy.html` text as-is unless the user supplies new legal text.
- **The page's text is the original www.togethermore.ai text, as is** (user's choice, Dec 19, 2026, after being told it
  mentions dementia and makes health claims, e.g. "captures cognitive trends, and shares them with your care team", which can
  make TogetherMore look like a medical device). Don't reword it unless the user asks.
- **Wording rules for anything new we write for families** (user, Dec 2026, unless they say otherwise): never mention
  dementia, memory loss or any health condition, and make no medical or health claims (no tracking, cognitive trends, care
  teams or "slows decline"). Position it as **companionship that never replaces family**, and keep it simple. The core
  message: it **comforts and engages your loved one so their mind stays active**, and keeps you **connected in real time**.
  Don't publish "therapeutic", "treatment" or "monitoring" until the user has legal sign-off. Social proof must be real:
  live counts, sourced statistics, real quotes. Never invent testimonials or numbers. Founding members pay their first
  month: never write "no credit card" or "free to join".

## Status / open items (update this as things change)

- The marketing site is live on Railway from `main`.
- **The page is the original www.togethermore.ai site, as is** (Dec 19, 2026). Its waitlist form posts straight from the
  browser to the old waitlist API, so **new signups aren't saved to our Postgres**, and the page has no chat. The server's
  `/api/waitlist`, `/api/waitlist/count` and `/api/chat...` routes still run, unused; `/admin` still shows earlier chats.
  Offered to the user: point the form at our database, and/or put the chat button back on this page.
- **The founding member beta offer is off the page for now.** Last decided (user, Dec 19): one offer, the "founding member
  beta": 90 days of free access; pay one month ($599) immediately, added on after the free days; $599 a month for 12 months
  (read as 12 paid months, including the prepaid one), then $1,999. Open question: is the regular price $999 (what they first
  said) or $1,999 (what /admin had)? Signups from Dec 16–19 that used a founding-member button (`source` not ending
  `-waitlist`) were promised an emailed payment link: **the user sends those**. If the chat comes back, update the facts in
  `server/chat-ai.mjs` to match the page.
- **Domains:** togethermore.ai (no www) is a separate app (nginx, Next.js-style 404s) that serves our Dec 17 landing page
  with its files under `/landing/` (as of Dec 20); www.togethermore.ai is behind Cloudflare and serves the original site
  copied here (unchanged as of Dec 20; its host shows a "One moment, please..." bot check to scripts, so retry slowly when
  copying it). Neither is this repo's Railway service ("front", front.entersky.org), and nothing here changes what those
  domains show.
- Gradient text (`background-clip: text`) only paints inside its box: italic accents need the padding + negative margin in
  `h1 em, h2 em`, or their tails and slant get clipped.
- `public/terms.html` and `public/privacy.html` mention dementia. Waiting on new legal text from the user.
- The demo video (`hero-demo.mp4`) is back with the original page. An earlier copy was taken off the founding-member page
  because its burned-in captions made medical claims.
