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
| `/` (repo root, files in `public/`) | **Marketing + waitlist site**: the sales pitch for the Founding 1,000 | Static HTML/CSS/JS served by `serve`. No build step | Root Directory `/` |
| `app/` | **Clone demo**: record a video, then have a live video call with the AI version | Node 20+, Express 5, ES modules; browser bundle built with esbuild | Root Directory `/app` |

Both deploy from the **`main`** branch of GitHub `ntyson/togethermore`, as two services in the Railway project
**"TogetherMore"** (environment `production`). **Every push to `main` redeploys both.** Railway is connected through its GitHub
integration. There is no Railway CLI or token in our dev sessions, so deploys only happen by pushing to `main`.

- Demo URL: https://app-production-cdb495f1.up.railway.app. It's password-protected with browser basic auth; any username
  works, and the password is the `DEMO_PASSWORD` Railway variable.
- Site: the Railway service for the repo root. Check its custom domain in Railway → Settings → Networking.

## Folder map

```
/                         marketing site (see README.md)
├── package.json          "start": serve public on $PORT
├── railway.json          start command + health check "/"
├── public/
│   ├── index.html        landing page: hero, problem + sourced stats, why a familiar face (animated conversation), how it
│   │                     works, a day with TogetherMore, benefits, comparison, demo, trust, Founding 1,000 + care partners, FAQ, CTA
│   ├── terms.html, privacy.html   legal text (copied word for word from the original site; don't rewrite)
│   ├── css/styles.css
│   ├── js/config.js      ← editable settings: waitlist endpoint, founding counter (spotsClaimed), share text
│   ├── js/main.js        nav, reveals, conversation animation, demo modal, share links, analytics events (with CTA source)
│   ├── js/waitlist.js    two-step waitlist form (loved one, then you); one request, same payload
│   └── images/, videos/, serve.json (/ → index.html, no directory listings, headers)
└── app/                  clone demo (see app/README.md for full detail)
    ├── server.js         Express: API, video upload, face sessions, streaming turns (NDJSON)
    ├── railway.json      build bundle → start; health check /healthz
    ├── lib/
    │   ├── faces.js      two-stage face pipeline (Anam quick face + Tavus HD face), picks the best ready face
    │   ├── tavus.js      Tavus Phoenix-4.5 face, echo PAL, conversations, EchoStream (server → Tavus audio)
    │   ├── anam.js       Anam Cara-4 avatar + audio-passthrough session tokens
    │   ├── simli.js      legacy face provider (only if Anam and Tavus are both unset)
    │   ├── elevenlabs.js voice clone, streaming TTS (PCM 16 kHz), speech-to-text
    │   ├── persona.js    Claude system prompt for the AI version (dementia-appropriate rules live here)
    │   ├── sentences.js  sentence splitter for low-latency speech
    │   └── store.js      JSON-file storage in DATA_DIR (clones/, uploads/), locked patch()
    ├── client/talk.js    call page source (renderers: tavus / anam / simli / voice) → bundled to public/build/talk.js
    └── public/           create wizard (create.html/js), call page (talk.html), shared/recorder.js, shared/video.js
```

## How the demo works (short version)

1. **Capture** (`/create`): consent → **one video** (read a script for 30–90 s, then sit still for 30 s; recorded in the browser
   or uploaded from a phone) → stories and speaking style.
2. **Clone**, all from that one video:
   - **Voice:** ElevenLabs Instant Voice Clone. Ready in seconds.
   - **Quick face:** Anam Cara-4 from a still frame. About a minute, no watermark.
   - **HD face:** Tavus Phoenix-4.5 from the video. A watermarked preview in minutes, full HD after a few hours of training.
     Needs a video of **1080p or higher**. Tavus downloads it from `/media/<random>.mp4`. Training videos are **kept 7 days** (for HD retries or reuse), then
     deleted by an hourly sweep (`sweepOldVideos` in `lib/faces.js`).
3. **Talk** (`/talk/:id`): the browser detects speech → server transcribes it (ElevenLabs Scribe) → Claude replies
   (`claude-opus-5-5`, streamed) → each sentence is spoken in the cloned voice → the best ready face lip-syncs it:
   HD Tavus > Anam > Tavus preview > Simli > voice only. Tavus and Anam are **renderers only**: Claude and ElevenLabs always
   supply the words and the voice.

## Railway variables (names only; values live in Railway, never in the repo or chat)

| Service | Variables |
| --- | --- |
| Demo (`/app`) | `ANTHROPIC_API_KEY`, `ELEVENLABS_API_KEY`, `ANAM_API_KEY`, `TAVUS_API_KEY`, `DEMO_PASSWORD`, `DATA_DIR=/data` (optional: `SIMLI_API_KEY`, `PUBLIC_URL`, `CLAUDE_MODEL`, `ANAM_AVATAR_MODEL`) |
| Site (`/`) | none needed |

The demo service needs a **volume mounted at `/data`** so AI versions survive redeploys. Both services are started directly with `node`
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
| Waitlist API | Site sign-ups | `POST https://api.iankoncevich.com/api/waitlist/submit-lead.php` (see README.md) |

## Working rules

- **Never** put API keys in code, commits or chat. They're Railway variables only.
- Develop on a `claude/...` branch. **Standing instruction from the user: once a fix or feature is done and tested, merge it into `main` and push without asking** (this deploys to production).
  Still never push secrets, and say in the reply what went live.
- Don't create pull requests unless asked.
- The demo has **no automated test suite**. We test with the real server pointed at local mock APIs via
  `ELEVENLABS_BASE_URL`, `ANTHROPIC_BASE_URL`, `TAVUS_BASE_URL` and `ANAM_BASE_URL`, plus headless Chromium
  (`--use-fake-device-for-media-stream`) for the wizard and call page. The real keys aren't available in dev sessions.
- After changing `app/client/talk.js`, run `npm run build` in `app/` (Railway also runs it on deploy via `prestart`).
- Keep `public/terms.html` and `public/privacy.html` text as-is unless the user supplies new legal text.
- Product decisions on record: if the loved one sincerely asks, the AI version says it's an AI. It gives no medical advice.
  It never corrects or quizzes the loved one. All of this is in `app/lib/persona.js`.

## Status / open items (update this as things change)

- The marketing site is live on Railway from `main`.
- The demo is live on Railway. Voice and Claude are confirmed working there.
- **Debugging a call:** open `/api/clones/<id>/selftest` on the demo. It runs voice → speech-to-text → Claude on their own and
  prints which step fails and why. The call page also shows the reason in small print when a turn isn't understood.
- **HD face failed** (e.g. Tavus billing)? The call page shows **Retry HD face**. It reuses the kept training video, or asks
  for it again if it was already deleted. Videos are kept for 7 days.
- The call page has a **Quick / HD** toggle on the video that switches faces live.
- **The Anam and Tavus face integrations have not yet been run against the real APIs.** They were built from the docs and
  tested with mocks. The first real run should check:
  - an Anam avatar gets created and the call shows it lip-syncing
  - the Tavus training video downloads, the preview arrives, and echo audio plays in the call
  - the HD face is used automatically after training finishes
