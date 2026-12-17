# TogetherMore: project guide for Claude

Read this first in every new chat. It explains what the product is, where everything lives, and how it ships.

## What TogetherMore is

TogetherMore (https://togethermore.ai) helps families stay connected with a loved one living with **dementia**. A family
member records a short video of themselves and shares their stories. TogetherMore then creates an **AI version** of them
that the loved one can video-call any time, day or night. It has their face, their cloned voice and their way of talking.
It is warm and patient, and never corrects or quizzes.

Current goal: sign up the **first 1,000 families** (the "Founding 1,000" waitlist).

## The two apps in this repo

| Folder | What it is | Stack | Railway service |
| --- | --- | --- | --- |
| `/` (repo root, files in `public/`) | **Marketing + waitlist site**: the sales pitch for the Founding 1,000, the paid beta (Easy Pay Direct), accounts (Clerk) and `/admin` | Static landing page served by an Express server (`start.mjs` + `server/`); account pages bundled from `client/` by esbuild | Root Directory `/` |
| `app/` | **Clone demo**: record a video, then have a live video call with the AI version | Node 20+, Express 5, ES modules; browser bundle built with esbuild | Root Directory `/app` |

Both deploy from the **`main`** branch of GitHub `ntyson/togethermore`, as two services in the Railway project
**"TogetherMore"** (environment `production`). **Every push to `main` redeploys both.** Railway is connected through its GitHub
integration. There is no Railway CLI or token in our dev sessions, so deploys only happen by pushing to `main`.

- Demo URL: https://app-production-cdb495f1.up.railway.app.
- **Sign-in (Clerk):** once `CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY` are set, people sign in at `/sign-in`. Each
  user sees and calls only their own AI versions (at most `MAX_AI_VERSIONS_PER_USER`, default 3). People whose
  **verified** email is in `ADMIN_EMAILS` (comma-separated) are admins: they get `/admin` and can open any AI version.
  Without Clerk keys the demo falls back to the old shared browser password (`DEMO_PASSWORD`). With neither, there's no
  sign-in at all; that's for local development only.
- Site: the Railway service for the repo root. Check its custom domain in Railway → Settings → Networking.

## Folder map

```
/                         marketing site (see README.md)
├── package.json          dependencies (express, serve-handler, pg, @clerk/*, esbuild); `npm run build` bundles client/
├── start.mjs             site server (Express): /api/waitlist, /api/site, /api/beta/*, /api/epd/webhook, /api/admin/*, then public/
├── railway.json          build (npm run build) + start command + health check "/"
├── server/
│   ├── db.mjs            Postgres pool (same DATABASE_URL as the demo); site tables `waitlist`, `beta_members`, plus `settings` key 'site'
│   ├── waitlist.mjs      checks signups, saves them to `waitlist`, forwards to the old waitlist API; live signup count
│   ├── settings.mjs      admin-editable prices and page settings
│   ├── terms.mjs         the price in plain words ("Founding member price: $499 a month for your first 12 months…"), also bundled into /admin's preview
│   ├── epd.mjs           Easy Pay Direct API client (keys, idempotency keys, webhook signatures)
│   ├── billing.mjs       founding members: card checkout, hourly billing check (starts EPD subscriptions after the free months), webhook, linking to a Clerk user, update card, cancel
│   ├── auth.mjs          Clerk on the server (same app as the demo), ADMIN_EMAILS
│   └── admin.mjs         /api/admin: settings, summary, waitlist and members (JSON or CSV)
├── client/               browser code for /welcome, /admin, /sign-in (bundled into public/build/, not in git)
├── public/
│   ├── index.html        landing page: hero (tagline + live signup count), the problem (sourced figures), the answer,
│   │                     how it works, trust, Founding 1,000 (beta price when open), FAQ, CTA; the form ends with the beta offer
│   ├── welcome.html, admin.html, auth.html   account pages (/welcome after paying, /admin, /sign-in and /sign-up)
│   ├── terms.html, privacy.html   legal text (copied word for word from the original site; don't rewrite)
│   ├── css/styles.css
│   ├── js/config.js      ← editable settings: waitlist endpoint, founding counter (spotsClaimed), share text
│   ├── js/main.js        nav, reveals, live count + beta prices from /api/site, modal helper, share links, analytics events
│   ├── js/waitlist.js    two-step waitlist form (who it's for, then you) → POST /api/waitlist, then the beta offer: card form → POST /api/beta/checkout
│   ├── js/card.js        EPD's secure card field (EPD Elements iframe); the card never reaches our server, only a one-time token
│   └── images/, videos/, serve.json (page addresses, no directory listings, headers)
└── app/                  clone demo (see app/README.md for full detail)
    ├── server.js         Express: API, video upload, face sessions, streaming turns (NDJSON)
    ├── railway.json      build bundle → start; health check /healthz
    ├── lib/
    │   ├── auth.js       Clerk sign-in, ADMIN_EMAILS, who may see which AI version (falls back to DEMO_PASSWORD)
    │   ├── faces.js      two-stage face pipeline (Anam quick face + Tavus HD face), picks the best ready face
    │   ├── tavus.js      Tavus Phoenix-4.5 face, echo PAL, conversations, EchoStream (server → Tavus audio)
    │   ├── anam.js       Anam Cara-4 avatar + audio-passthrough session tokens
    │   ├── simli.js      legacy face provider (only if Anam and Tavus are both unset)
    │   ├── elevenlabs.js voice clone, streaming TTS (PCM 16 kHz), speech-to-text
    │   ├── persona.js    Claude system prompt for the AI version (dementia-appropriate rules live here)
    │   ├── people.js     profiles: "self" (the family member) and "lovedOne"; Life Story entries, topics
    │   ├── memory.js     Claude jobs that grow a Life Story: training interviewer, learn-from-call, summary
    │   ├── sentences.js  sentence splitter for low-latency speech
    │   ├── db.js         Postgres (DATABASE_URL): schema, JSON-document tables, row-locked patch(); file fallback for local dev
    │   ├── import-files.js  one-time import of the old DATA_DIR files into Postgres at startup
    │   ├── store.js      AI versions, photos, training videos (chunked in Postgres, with Range support)
    │   ├── usage.js      spend meter: every paid call logged (usage_events table), rates, live provider balances
    │   └── calllog.js    per-call logs (calls + call_events tables): browser and server steps of every call, kept 30 days
    ├── client/           browser sources, bundled by esbuild into public/build/
    │   ├── auth.js       loads Clerk, adds the session token to /api calls, account menu; every page calls startAuth()
    │   ├── home.js       home dashboard (/): next step, setup checklist, loved ones with Call buttons and last call note,
    │   │                 AI versions with each part's state, recent calls, Life Stories. One request (/api/dashboard),
    │   │                 started by the HTML itself; last view drawn instantly from localStorage (keyed by Clerk's __client_uat)
    │   ├── admin.js      admin dashboard: users (block, delete), all AI versions and assets, owners, retries, Spending and Calls tabs
    │   ├── calllog.js    one call's log, /admin/calls/:callId (timeline, copy as text, download JSON)
    │   └── talk.js       call page (renderers: tavus / anam / simli / voice)
    └── public/           home (index.html), sign-in (auth.html), admin.html, create wizard (create.html/js),
                          call page (talk.html), profile (person.html/js), training session (train.html/js),
                          shared/recorder.js, shared/video.js
```

## How the demo works (short version)

0. **Profiles** (`lib/people.js`, stored in the `people` table). Two kinds, both with a growing **Life Story**
   (entries by topic, plus a Claude-written summary):
   - **Loved one** (`kind: "lovedOne"`): the person with dementia an AI version is for (Mom, Dad, a husband…). Made
     first, with a short form at `/people/new`. Subscriptions will attach here (`plan`, "founding" for now).
   - **You** (`kind: "self"`): one per user. Your personality and memories. Every AI version you make speaks from it,
     so it carries across all of them.
   - An AI version has `selfId` and `lovedOneIds` (it can be for several loved ones; the call page asks who's calling,
     `/talk/:id?for=<lovedOneId>`).
   - **Training sessions** (`/people/:id/train`): Claude interviews you (about yourself, or about your loved one), files
     each answer as entries, and asks the next question aimed at empty topics. Typed or spoken answers.
   - **Calls teach too, both ways:** after every call the server rebuilds the transcript from its own call log and one
     Claude pass (`learnFromCall` in `lib/memory.js`) files (a) what the loved one shared into *their* Life Story,
     (b) what came up about you (what they said about you, memories involving you) into *your* Life Story, which every
     AI version of you shares, and (c) a short **call note** on your profile (`callNotes`). The last 6 notes with that
     loved one go into the next call's prompt, so it picks up where the last one left off. Entries are marked "from a
     call" (may be inaccurate; the prompt says so). Triggered by the call page's `call.end` log event, plus a 5-minute
     sweep for calls that went quiet (tab closed); a call that carries on later is learned again, never twice for the
     same turns. Profile pages show the notes under "Recent calls". (Before this, the browser sent the transcript with
     `sendBeacon`, which can't carry the Clerk token, so calls likely weren't being filed in production.)
   - AI versions made before profiles existed were converted at startup (`migrateToProfiles` in `server.js`).
1. **Capture** (`/create`): consent → **one video** (read a script for 30–75 s, then sit still for 30 s; recorded in the browser
   or uploaded from a phone) → stories and speaking style. Recording follows Tavus' Phoenix-4.5 video rules: the script and
   the still-part cue sit in a **teleprompter pinned to the top of the screen** (right under the webcam, so the face isn't
   trained looking down), the self-view dims during the still part, live checks show resolution, real frame rate (Tavus needs
   25+ fps; webcams slow down in dim rooms) and light on the face (dark or backlit), and it records at 12 Mbps.
2. **Clone**, all from that one video:
   - **Voice:** ElevenLabs Instant Voice Clone. Ready in seconds.
   - **Quick face:** Anam Cara-4 from a still frame. About a minute, no watermark.
   - **HD face:** Tavus Phoenix-4.5 from the video. A watermarked preview in minutes, full HD after a few hours of training.
     Needs a video of **1080p or higher**. Before Tavus gets it, `lib/trainvideo.js` (ffmpeg from `ffmpeg-static`) trims it to
     **the last 30 s of talking + the 30 s still part** (split known for recordings, found by silence detection for uploads) and
     re-encodes it to constant 30 fps H.264 MP4, SDR (iPhone HDR is tone-mapped, `.mov` converted), short side ≤ 1080. About
     30–60 s; if it fails the original goes. The result is in the clone's `video.prepared`.
     Tavus downloads it from `/media/<random>.mp4`. Training videos are **kept 7 days** (for HD retries or reuse), then
     deleted by an hourly sweep (`sweepOldVideos` in `lib/faces.js`).
3. **Talk** (`/talk/:id`): the browser detects speech → server transcribes it (ElevenLabs Scribe) → Claude replies
   (`claude-opus-5-5`, streamed) → each sentence is spoken in the cloned voice → the best ready face lip-syncs it:
   HD Tavus > Anam > Tavus preview > Simli > voice only. Tavus and Anam are **renderers only**: Claude and ElevenLabs always
   supply the words and the voice.

## Railway variables (names only; values live in Railway, never in the repo or chat)

| Service | Variables |
| --- | --- |
| Demo (`/app`) | `ANTHROPIC_API_KEY`, `ELEVENLABS_API_KEY`, `ANAM_API_KEY`, `TAVUS_API_KEY`, `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, `ADMIN_EMAILS`, `DATABASE_URL=${{Postgres.DATABASE_URL}}` (optional: `DATA_DIR=/data`, `MAX_AI_VERSIONS_PER_USER`, `DEMO_PASSWORD` (used only without Clerk), `SIMLI_API_KEY`, `PUBLIC_URL`, `CLAUDE_MODEL`, `CLAUDE_FAST` (`off` to stop Claude fast mode), `ANAM_AVATAR_MODEL`, `ANTHROPIC_ADMIN_KEY` (an Admin API key, only so /admin → Spending can show the real Anthropic bill)) |
| Site (`/`) | `DATABASE_URL=${{Postgres.DATABASE_URL}}` (the same database as the demo), `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, `ADMIN_EMAILS` (same values as the demo), `EPD_SECRET_KEY`, `EPD_PUBLISHABLE_KEY`, `EPD_WEBHOOK_SECRET` (optional: `APP_URL`, `WAITLIST_FORWARD_URL`, `off` to stop forwarding to the old waitlist API; test-only: `EPD_API_BASE`, `EPD_JS_URL`, `BILLING_SWEEP_DELAY_MS`, `BILLING_SWEEP_EVERY_MS`) |

**Data lives in Postgres** (one Postgres service in the Railway project, shared: the site writes the `waitlist` and
`beta_members` tables and `settings` key `site`, the demo the tables below; both get `DATABASE_URL` as a reference variable). Tables: `clones`, `people` (JSON documents in a `data` column, plus `owner_id` etc. for queries), `photos`,
`videos` + `video_chunks` (training videos, kept 7 days), `usage_events`, `settings` (spend rates, import marker).
On first start with Postgres, the old files in `DATA_DIR` were imported once (`lib/import-files.js`) and left on the
volume as a backup. Uploads still land briefly in `DATA_DIR/uploads` before being copied into Postgres, so the volume
is optional now. Without `DATABASE_URL` (local dev) the app falls back to JSON files in `DATA_DIR`. Run one instance
per deploy anyway: live call metering and a few small locks are in memory. Both services are started directly with `node`
(site: `start.mjs`, demo: `server.js`), not `npm start`, and exit with code 0 on `SIGTERM`. Railway sends that
when it stops the old container on each deploy. Through npm, that showed up as a "Deployment crashed" every time.

## External services

| Service | Used for | Docs |
| --- | --- | --- |
| Anthropic Claude | The AI version's conversation | Anthropic SDK `@anthropic-ai/sdk`. Use the `claude-api` skill before changing Claude calls |
| ElevenLabs | Voice clone, TTS, STT | https://elevenlabs.io/docs |
| Anam | Quick face (audio passthrough) | https://anam.ai/docs (index: `/docs/llms.txt`) |
| Tavus | HD face (echo mode) | https://docs.tavus.io (index: `/llms.txt`, API: `/openapi.yaml`) |
| Simli | Legacy face | https://docs.simli.com |
| Postgres (Railway) | Site sign-ups (`waitlist`) and paid beta members (`beta_members`) | See README.md → Waitlist database |
| Easy Pay Direct (EPD Commerce API) | Paid beta: card field (EPD Elements), first month as an order, then a monthly subscription (started by our hourly check when the free months end) on a regular-price plan with a coupon for the locked months | https://docs.epd.com (pages as `<path>.md`). README.md → Paid beta, accounts and admin. `api.epd.com` and `js.epd.com` aren't on the dev network allowlist (docs.epd.com is): test with a fake (`EPD_API_BASE`, `EPD_JS_URL`). Stripe was removed in Dec 2026, before anyone paid through it |
| Clerk | Sign-in on both the site and the demo (one Clerk app, so one user id across both) | https://clerk.com/docs |
| Old waitlist API | Every sign-up is also forwarded to it, server-side | `POST https://api.iankoncevich.com/api/waitlist/submit-lead.php` (see README.md) |

## Working rules

- **Never** put API keys in code, commits or chat. They're Railway variables only.
- Develop on a `claude/...` branch. **Standing instruction from the user: once a fix or feature is done and tested, merge it into `main` and push without asking** (this deploys to production).
  Still never push secrets, and say in the reply what went live.
- Don't create pull requests unless asked.
- The demo has **no automated test suite**. We test with the real server pointed at local mock APIs via
  `ELEVENLABS_BASE_URL`, `ANTHROPIC_BASE_URL`, `TAVUS_BASE_URL` and `ANAM_BASE_URL`, plus headless Chromium
  (`--use-fake-device-for-media-stream`) for the wizard and call page. The real keys aren't available in dev sessions.
- After changing anything in `app/client/`, run `npm run build` in `app/`. Railway runs it in the build step.
- Every API route checks sign-in on the server (`lib/auth.js`). `/api/clones/:id/*` routes go through `app.param("id")`,
  which returns 404 unless the user owns the AI version or is an admin. New routes must keep using `:id` (or check
  `canAccess` themselves). `/healthz`, `/media/*` (Tavus' download) and `/api/auth/config` are the only public paths.
- To test Clerk mode without real keys, set `CLERK_JWT_KEY` (a test RSA public key) and `CLERK_API_URL` (a fake users
  API). Then mint RS256 session tokens whose header includes `cat: "cl_B7d4PD111AAA"`. The Clerk UI itself can't load in
  dev sessions, because Clerk's hosts aren't on the network allowlist.
- Keep `public/terms.html` and `public/privacy.html` text as-is unless the user supplies new legal text.
- **Public wording (marketing site and anything families see): never mention dementia, memory loss or any health condition,
  and make no medical or health claims** (no tracking, cognitive trends, care teams or "slows decline"). This is so TogetherMore
  isn't treated as a medical device. Position it as **companionship that never replaces family**, and keep the page simple.
  The core message (user, Dec 2026): it **comforts and engages your loved one so their mind stays active**, and keeps you
  **connected in real time**. Say it in that everyday, general-wellness language. Don't publish "therapeutic", "treatment",
  "monitoring" or anything tied to a condition until the user has legal sign-off (they described it as a therapeutic tool).
  Social proof must be real: the live signup count, sourced statistics, real quotes. Never invent testimonials or numbers.
  **We do take a card** (the founding member's first month): never write "no credit card" or "free to join" on the page. Every
  button leads with "Become a founding member" and the regular price struck through; "or join the waitlist" is the quiet
  second option. The strikethrough needs $999 to be a real price they charge.
  The hook (user, Dec 17): **founding members get into the beta first** (we're letting families in over the next 30 days)
  and get **3 months free**; their membership starts the day they pay.
  The form asks "How much help do they need day to day?" (stored as `help`). Only the server-side forward to the old waitlist
  API turns that into its required `dementia` field (see README.md); keep that word out of the browser code.
- Product decisions on record: if the loved one sincerely asks, the AI version says it's an AI. It gives no medical advice.
  It never corrects or quizzes the loved one. All of this is in `app/lib/persona.js`.

## Status / open items (update this as things change)

- The marketing site is live on Railway from `main`.
- **Paid beta, site accounts and site `/admin`** run on **Easy Pay Direct** (user, Dec 17: "completely remove stripe"). Built
  and tested with fakes (fake EPD API and card field, fake Clerk tokens, local Postgres, headless Chromium), not yet with real
  EPD or Clerk. Prices live in `/admin` (defaults: $999/mo regular, $499 first month, $499/mo for 12 paid months; `lockMonths`
  0 = for life). The user said both "locked in for life" and "$499 lasts one year", then confirmed one year, so 12 is the
  default. **Wording (user, Dec 17): make it clear the founding price is $499 a month for the first 12 months**: every price
  line says "$499/mo for your first 12 months + 3 months free", and the terms start "Founding member price: …". Price changes
  apply to new members only. The page leads with the **founding-member offer** whenever the beta is open in /admin and
  founding spots are left (`/api/site` `foundingOpen`); without EPD keys it says we'll email a payment link instead of showing
  the card form (`betaOpen` = payable). Checkout closes when `foundingSpots` people have paid. **At sign-up they pay the
  first month** (an EPD order; EPD requires a mobile phone per customer, so the form asks for one), and **the membership
  starts right away** (user, Dec 17): 3 free months after the paid month, so the next payment is 4 months after paying. EPD
  has **no free trials**, so `billing.mjs` → `runSweep` (hourly) creates each member's EPD subscription when the free months
  end, on a portal-made plan at the regular price with an amount-off coupon (`TMLOCK-<off>-<cycles>`) for the remaining
  locked months. **That plan must exist in EPD (Subscription Templates); /admin → Overview warns if it doesn't.** A declined
  first monthly payment → `past_due`, retried after 1, 3, 7 days; a card update on /welcome retries at once. EPD has no
  customer portal and can only cancel immediately, so /welcome has our own Update card / Cancel and the member keeps access
  until their paid time ends. Beta access is separate: admins click **Give access** in /admin → Founding members
  (`access_at`); the welcome page then links to the demo. Needs the site variables above, an EPD webhook to
  `/api/epd/webhook` and the plan (README.md). The demo doesn't read `beta_members` yet (link by `user_id` = the Clerk user
  id = `owner_id`).
- **Clerk is live on the site** at front.entersky.org (Railway service "front"; the demo is app.entersky.org). The Clerk
  production instance's primary domain is `entersky.org`, with `app.` and `front.` as allowed subdomains. A production
  publishable key decodes to its Clerk server (`pk_live_` + base64 of `clerk.<domain>$`); `server/auth.mjs` checks it
  against the page's host and `/sign-in` explains a mismatch. The site's key was updated on Dec 16 and points at
  `clerk.entersky.org` (check the demo service has the same new key). Sign-in itself hasn't been confirmed working yet.
- Gradient text (`background-clip: text`) only paints inside its box: italic accents need the padding + negative margin in
  `h1 em, h2 em`, or their tails and slant get clipped.
- **Signups are saved to Postgres once the site service has `DATABASE_URL`.** That needs a PostgreSQL database added in the
  Railway project (README.md → Waitlist database). Until then, signups only go to the old waitlist API, as before.
- `public/terms.html` and `public/privacy.html` still mention dementia. Waiting on new legal text from the user.
- The old demo video (`hero-demo.mp4`) was removed from the site: its burned-in captions made medical claims. It's in git history.
- The demo is live on Railway. Voice and Claude are confirmed working there.
- **Clerk sign-in and the admin dashboard are built and tested with fakes, not yet with a real Clerk app.** The first
  real run should check: sign-up/sign-in on /sign-in, an admin email gets /admin, a normal user sees only their own
  AI versions, and the account menu shows. AI versions made before sign-in have no owner: assign them in /admin.
- **Profiles and Life Stories** are built and tested with mocks (fake Claude answers), not yet with real Claude. The
  first real run should check that the training interviewer asks good, varied questions and files clean entries,
  and that a call adds sensible "from a call" entries. Admins can open any profile by URL but the admin dashboard
  doesn't list profiles yet. Billing per loved one isn't built (only `plan.status`).
- **Spending** (/admin → Spending): the app meters every paid call itself (Claude tokens per model, ElevenLabs characters,
  transcription seconds and voice clones, Anam/Tavus/Simli face minutes from the call page's heartbeat, avatar and face
  trainings) and prices it with rates an admin can edit (stored in the `settings` table; defaults are guesses
  until set to the real plan rates). It also shows live balances: ElevenLabs credits (the key needs the user-read
  permission), Anam minutes from its sessions API, and the real Anthropic bill if `ANTHROPIC_ADMIN_KEY` is set. Tavus
  has no billing API. Metered numbers are estimates; invoices are the real bill.
- **Debugging a call: start with its call log** (/admin → Calls → Open log, or "Copy as text" to paste into chat). Every call
  records, in order: mic opened (device, settings), mic level every 5 s vs the speech threshold, voice detection (speech
  started, sent, or ignored as too short), the face session and SDK events (Anam/Tavus/Simli connect, close, errors),
  each turn on the browser and the server (what speech-to-text heard, Claude's reply, timings per step, errors and
  timeouts), mute/interrupt, page hidden, page errors and the end. Logs hold transcripts but never audio; kept 30 days.
  Turns time out after 45 s on the server and 60 s of silence in the browser, so nothing hangs silently.
- **Voice detection** (`app/client/vad.js`, `SileroDetector`): the **Silero VAD** neural model (v5, via onnxruntime-web
  in WebAssembly) scores every 32 ms of mic audio for speech (0–1). Speech ≥ 0.5, silence < 0.35; a turn ends after
  **0.7 s** of silence; 0.4 s pre-roll; ≥ 160 ms of speech counts (so "yes" does), clicks, hum and steady noise don't.
  Model files are copied to `public/build/vad/` by `npm run build` (`scripts/copy-vad.mjs`) and served gzipped (~6 MB,
  cached a day); the call page starts downloading them on page load. If they can't load, it falls back to the old
  loudness detector (`VoiceDetector` in `public/shared/recorder.js`) and logs `vad.fallback`. **"Kept talking":**
  while the reply is being prepared the detector keeps listening; if they carry on after a pause, that reply is dropped
  (`turn.continued`) and everything they said goes as one turn. `mic.levels` events show the model's max speech score.
- **Lag:** Claude runs in **fast mode** (Opus 5.5, `speed: "fast"`, ~2.5x output speed at 2x the Claude price; set
  `CLAUDE_FAST=off` to turn it off). If the account can't use it, the turn retries at normal speed and fast mode rests
  15 min (`turn.fastModeOff`). The conversation so far is prompt-cached (top-level `cache_control`). The mic re-opens
  0.35 s (voice only), 0.9 s (Anam) or 1.2 s (Tavus) after the reply finishes. The call log page shows
  "Avg wait for a reply" (end of speech detected → first reply audio).
- **Self-test:** open `/api/clones/<id>/selftest` on the demo. It runs voice → speech-to-text → Claude on their own and
  prints which step fails and why. The call page also shows the reason in small print when a turn isn't understood.
- **HD face failed** (e.g. Tavus billing)? The call page shows **Retry HD face**. It reuses the kept training video, or asks
  for it again if it was already deleted. Videos are kept for 7 days.
- The call page has a **Quick / HD** toggle on the video that switches faces live.
- **The Anam and Tavus face integrations have not yet been run against the real APIs.** They were built from the docs and
  tested with mocks. The first real run should check:
  - an Anam avatar gets created and the call shows it lip-syncing
  - the Tavus training video downloads, the preview arrives, and echo audio plays in the call
  - the HD face is used automatically after training finishes
