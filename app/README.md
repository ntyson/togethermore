# TogetherMore clone demo (`app/`)

Record one short video of someone, then have a live video conversation with their AI version.

1. **Consent and capture** (`/create`): the person confirms consent and records **one video** in the browser, or uploads one
   recorded on a phone. They read a short script aloud for 30–90 seconds, then sit still for 30 seconds, as Tavus requires.
   Then they add how they talk and the stories they share with their loved one.
2. **Clone.** That one recording produces everything:

   | What | From | Service | Ready in |
   | --- | --- | --- | --- |
   | Voice | Audio of the talking part (WAV) | ElevenLabs Instant Voice Clone | seconds |
   | **Quick face** | A still frame from the "sit still" part (square, 1152 px) | **Anam** Cara-4 avatar | about a minute, no watermark |
   | **HD face** | The video itself (must be 1080p or higher) | **Tavus** Phoenix-4.5 | preview in minutes (watermarked), full HD after a few hours of training |

3. **Talk** (`/talk/:id`): a hands-free video call. The browser detects when the loved one stops speaking and sends that turn.
   - The server transcribes it with ElevenLabs Scribe.
   - Claude (`claude-opus-5-5`) replies in the person's style, using their stories.
   - Each sentence is spoken in the cloned voice (ElevenLabs Flash, 16 kHz PCM) as soon as Claude finishes it.
   - **The best face that's ready lip-syncs that audio.** The order is: HD Tavus face, then Anam quick face, then the
     watermarked Tavus preview, then Simli (legacy), then voice only with the photo.
   - The call page has a **"Face for this call"** picker, so you can compare faces side by side. It also shows the progress
     of each face and switches to the HD face automatically on the next call once it's ready.

The voice and the conversation are identical whichever face is on screen. Tavus and Anam are used **only as renderers**: Tavus
runs an `echo`-mode PAL, and Anam runs an audio-passthrough session. Neither uses its own LLM, voice or speech recognition.

The persona prompt (`lib/persona.js`) is tuned for talking with someone living with dementia. It keeps replies short and warm,
never corrects or quizzes, redirects gently, gives no medical advice, and points to real help in an emergency. If the loved one
sincerely asks whether they're talking to a computer, it answers honestly and kindly. Change that in `lib/persona.js` if your
product decision differs.

## How each face gets its audio

- **Tavus (HD):** the browser joins the Tavus conversation's Daily room with no camera or mic, and only shows the face. The
  **server** streams the speech audio into the conversation with `POST /v2/conversations/{id}/send-app-message`
  (`conversation.echo`, `modality: "audio"`, base64 PCM 16 kHz, about 1 s per message, `done: true` on the last one).
  Stop talking sends `conversation.interrupt`. See `lib/tavus.js` (`EchoStream`).
- **Anam (quick):** the server makes a short-lived session token (`enableAudioPassthrough: true`). The browser SDK
  (`@anam-ai/js-sdk`) receives the PCM chunks via `createAgentAudioInputStream().sendAudioChunk()`, and `endSequence()` at the
  end of each reply.
- **Simli (legacy):** the browser feeds PCM to `simli-client`. It's only used for new AI versions when neither Anam nor Tavus is set.

Before that, `lib/trainvideo.js` cleans the video up with ffmpeg (`ffmpeg-static`): trimmed to the last 30 s of talking +
the 30 s still part (Tavus' recording structure), constant 30 fps H.264 + AAC MP4, HDR tone-mapped to SDR, short side capped
at 1080. If ffmpeg is missing or fails, the original video is sent as before.

Tavus has to **download** the training video, so the server serves it at `/media/<64 random hex chars>.mp4`. That path
is exempt from the demo password. Training videos are kept for **7 days** (so the HD face can be retried or the video
reused), then deleted by an hourly sweep. Deleting an AI version deletes its video at once.

## Run locally

```bash
cd app
cp .env.example .env   # fill in the keys
npm install
npm run build
node --env-file=.env server.js
```

Then open http://localhost:3001. Camera and microphone need `localhost` or HTTPS. Tavus can't download the training video
from `localhost`. Set `PUBLIC_URL` to a public tunnel URL if you want to test the HD face locally.

## Deploy on Railway (second service, same repo)

1. In the Railway project, click **+ New → GitHub Repo** and pick `ntyson/togethermore` again.
2. In the new service, go to **Settings → Source → Root Directory** and set it to `/app`. Railway then uses `app/railway.json`,
   which builds the browser bundle, starts the server and health-checks `/healthz`.
3. Under **Variables**, add `ANTHROPIC_API_KEY`, `ELEVENLABS_API_KEY`, `ANAM_API_KEY`, `TAVUS_API_KEY`,
   `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, `ADMIN_EMAILS` and `DATABASE_URL`. (See "Accounts and admins" below.)
4. **Add a Postgres database** to the project (New → Database → PostgreSQL) and give this service
   `DATABASE_URL=${{Postgres.DATABASE_URL}}`. Everything is stored there: AI versions, profiles, photos, training videos,
   the spend log and settings. Tables are created at startup. Without `DATABASE_URL` (local dev) data is kept as files
   in `DATA_DIR`; files from an older install are imported into Postgres once, on the first start with it.
5. Under **Settings → Networking**, click **Generate Domain**. The server builds the video link for Tavus from Railway's
   `RAILWAY_PUBLIC_DOMAIN`. Set `PUBLIC_URL` if you use a custom domain.

## Accounts and admins (Clerk)

- **Sign-in:** Clerk. Create an application at dashboard.clerk.com, then copy its **Publishable key** and **Secret key** into
  `CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY`. Pages are at `/sign-in` and `/sign-up`. The sign-in methods
  (email, Google and so on) and who may sign up (anyone, invite-only, waitlist) are set in the Clerk dashboard.
- **Admins:** `ADMIN_EMAILS` is a comma-separated list. Anyone whose **verified** email is on it is an admin. Admins get
  `/admin`: every user (block or unblock, delete, optionally with their AI versions), every AI version with its voice,
  faces, training video (watch or download), owner and consent, plus self-test, Retry HD and delete.
- **Users** see only their own AI versions, and can make up to `MAX_AI_VERSIONS_PER_USER` (default 3; admins have no limit).
- AI versions made before sign-in existed have **no owner**. Only admins see them until one is assigned in `/admin`.
- Without the Clerk keys the demo falls back to the shared `DEMO_PASSWORD` browser prompt (everyone is an admin).

## Profiles and Life Stories

Each user has their own profile ("You") and one profile per loved one. An AI version is made **for** one or more
loved ones (the create wizard asks you to add one first) and takes its personality from your profile, so it's the same
across all your AI versions. Both kinds of profile have a **Life Story** that keeps growing:

- **Training sessions** (`/people/<id>/train`): Claude asks one question at a time, aimed at topics with little in
  them (or a topic you pick), and files each answer as short entries. Answer by typing or speaking.
- **Calls:** when a call ends, what the loved one shared is filed in their Life Story as "from a call".
- **By hand:** add, edit and delete entries on the profile page.

Calls get both Life Stories in the prompt: the summary (rewritten after each training session) plus newer entries.

## Spending (admin)

`/admin` → **Spending** shows what each AI service is costing:

- **Metered usage.** The server records every paid call as it happens (`lib/usage.js`, one line per event in
  the `usage_events` table): Claude tokens per model, ElevenLabs speech characters, transcription seconds and voice
  clones, Anam / Tavus / Simli face minutes (the call page sends a heartbeat every minute and an end signal; a call
  whose heartbeat stops is closed after 3 minutes), Anam avatars and Tavus face trainings. Shown for today, 7 days and
  this month, as a 30-day chart, and by AI version and by user.
- **Rates.** Claude is priced at Anthropic's list prices per model. The other services depend on your plan, so their
  per-unit rates (and monthly plan fees) are editable on the page and stored in the `settings` table. The
  defaults are only starting points. Changing a rate re-prices the history.
- **Live account status.** ElevenLabs credits used and left, the reset date and the next invoice (the API key needs the
  user-read permission). Anam minutes and sessions this month, from its sessions API. The actual Anthropic bill for the
  month if `ANTHROPIC_ADMIN_KEY` (an Admin API key from the Claude Console) is set. It covers the whole organization and
  lags 4 to 24 hours. Tavus has no billing API, so the page links to its dashboard.

## Files

| Path | What it does |
| --- | --- |
| `lib/auth.js` | Clerk sign-in middleware, `ADMIN_EMAILS`, ownership checks (`canAccess`), `DEMO_PASSWORD` fallback |
| `client/auth.js` | Browser side of sign-in: loads Clerk, adds the session token to `/api` calls, account menu (bundled to `public/build/auth.js`) |
| `client/admin.js`, `public/admin.html` | Admin dashboard |
| `public/auth.html` | Sign-in and sign-up page |
| `server.js` | Express server: API routes, consent capture, video upload, face sessions, streaming conversation turns (NDJSON) |
| `lib/faces.js` | The two-stage face pipeline: starts the Anam and Tavus jobs, polls Tavus, picks the best face; deletes training videos after 7 days |
| `lib/anam.js` | Anam: create/delete avatar, audio-passthrough session token |
| `lib/tavus.js` | Tavus: create/poll/delete face, echo PAL, conversations, `EchoStream` (server → Tavus audio) |
| `lib/simli.js` | Legacy Simli face (only used when Anam and Tavus are both unset) |
| `lib/elevenlabs.js` | Voice clone, streaming TTS (PCM 16 kHz), speech-to-text, delete voice |
| `lib/persona.js` | System prompt for the AI version |
| `lib/sentences.js` | Splits Claude's stream into sentences for low-latency speech |
| `lib/db.js` | Postgres connection and schema; JSON-document tables with row-locked read-modify-write (file fallback without `DATABASE_URL`) |
| `lib/calllog.js` | Call logs: each call's timeline from the browser and the server (`calls`, `call_events`), kept 30 days; read at /admin → Calls |
| `lib/import-files.js` | One-time import of the old `DATA_DIR` files into Postgres |
| `lib/trainvideo.js` | Trims and re-encodes the training video into the shape Tavus trains best from |
| `lib/store.js` | AI versions, photos, and training videos (stored in 4 MB chunks, served with Range support) |
| `public/create.html`, `public/create.js` | Capture wizard (guided talk-then-still recording, or upload) |
| `public/shared/video.js` | Recording format choice, still-frame grab, audio extraction from an uploaded video |
| `public/shared/recorder.js` | Microphone capture, loudness-based voice detection (fallback), WAV encoding |
| `client/vad.js` | Silero VAD voice detection (neural, WebAssembly) used on calls; assets copied by `scripts/copy-vad.mjs` |
| `public/talk.html`, `client/talk.js` | Live call with one renderer per face (bundled by esbuild into `public/build/talk.js`) |

## API

| Route | Purpose |
| --- | --- |
| `GET /api/auth/config` | Public: sign-in mode and Clerk publishable key |
| `GET /api/me` | The signed-in user, `isAdmin`, and how many AI versions they have / may have |
| `GET /api/config` | Which keys are configured |
| `GET /api/clones`, `GET /api/clones/:id` | List your AI versions / fetch one you own (admins: any). Fetch also refreshes face status; the response has `faces` (progress) and `available` (faces usable now, best first) |
| `POST /api/clones` | Multipart: `video`, `photo` (still JPEG), `voice` (WAV), `videoWidth`, `videoHeight`, `consent=yes`, `consentName`, `name`, `relationship`, `lovedOneName`, `lovedOneRelationship`, `speakingStyle`, `stories`, `topics`, `avoid`. Returns after the voice clone. Faces build in the background. |
| `DELETE /api/clones/:id` | Deletes the AI version and its voice, Anam avatar, Tavus face and PAL (and Simli face) |
| `POST /api/clones/:id/session` | JSON `{ face?: "tavus" \| "anam" \| "simli" \| "voice" }`. Returns a Tavus room, an Anam token, a Simli token, or voice-only |
| `POST /api/clones/:id/session/end` | JSON `{ conversationId }`: ends a Tavus conversation |
| `POST /api/clones/:id/greet` | Opening line, streamed. JSON `{ tavusConversationId? }` |
| `GET /api/dashboard` | Everything the home dashboard shows, in one response: you, loved ones (with last call), AI versions (voice / quick face / HD face state, calls, video kept until), recent calls with notes, numbers. Re-checks faces still being made (at most 2 s) |
| `POST /api/clones/:id/turn` | Multipart `audio` (WAV) + `history` (JSON) + optional `tavusConversationId`. Streams NDJSON: `transcript`, `text`, `sentence`, `audio` (`pcm` base64, or just `bytes` when the audio went to Tavus), `done`, `error` |
| `GET /api/clones/:id/selftest` | Plain-text check of voice → speech-to-text → Claude for this AI version |
| `POST /api/clones/:id/faces/tavus/retry` | Retry a failed HD face (optional multipart `video` if the kept one is gone) |
| `GET /api/admin/overview` | Admin: users, all AI versions with their assets, totals |
| `GET /api/people` | Your own profile (made on first use) and your loved ones, each with Life Story size, topic coverage and linked AI versions |
| `POST /api/people` | New loved one. JSON `{ callName, relationship, name?, youAre?, setting?, loves?, avoid?, notes? }` |
| `GET / PATCH / DELETE /api/people/:pid` | One profile with its whole Life Story / edit its details / delete a loved one (unlinks it from AI versions) |
| `POST /api/people/:pid/story`, `PATCH / DELETE /api/people/:pid/story/:entryId` | Add, edit or delete a Life Story entry by hand |
| `POST /api/people/:pid/training` | One step of a training session. JSON `{ history, focus? }` → `{ reply, added, entries, coverage }` |
| `POST /api/people/:pid/training/finish` | Rewrites the profile's summary from all its entries |
| `POST /api/transcribe` | Multipart `audio` (+ `seconds`): a spoken training answer as text |
| `POST /api/clones/:id/links` | JSON `{ lovedOneIds }`: which loved ones an AI version is for |
| `POST /api/clones/:id/calls` | JSON `{ callId }`: learn from that call now (normally automatic: on the call page's `call.end` log event, and a 5-minute sweep). Files what the loved one shared into their Life Story, what came up about you into yours, and a call note |
| `GET /api/admin/spend` | Admin: metered spend per provider (today / 7 days / month, 30-day series, by AI version, by user) and live account status (ElevenLabs credits, Anam minutes, Anthropic bill with `ANTHROPIC_ADMIN_KEY`) |
| `PUT /api/admin/spend/rates` | Admin: JSON `{ provider: { rate: number } }` sets the per-unit rates used to price metered usage |
| `POST /api/clones/:id/session/ping`, `/session/end` | Call page heartbeat / end, JSON `{ meterId }`: meters face minutes for the Spending view |
| `GET /api/admin/clones/:id/video` | Admin: the training video |
| `POST /api/admin/clones/:id/owner` | Admin: JSON `{ userId }` (or `null`) sets the owner |
| `POST /api/admin/users/:userId/ban`, `/unban` | Admin: block / unblock a user (not admins or yourself) |
| `DELETE /api/admin/users/:userId?assets=delete` | Admin: delete a user, and with `assets=delete` their AI versions too |
| `GET /media/:file` | Training video for Tavus to download (no password, random name, 7 days) |

## Costs and limits to know

- Every turn bills ElevenLabs (transcription and speech) and Claude. A live face bills Tavus or Anam per minute.
- **Tavus:** custom faces need a paid plan. Video training needs **1080p or higher, 25+ fps, up to 750 MB, `.mp4` or `.webm`**.
  Most laptop webcams are 720p, so the wizard warns about that and suggests recording on a phone and uploading.
  A sub-1080p video still gets the quick face but skips the HD face. The preview carries a Tavus watermark until training finishes.
- **Anam:** creating an avatar is subject to daily creation limits and moderation. Sessions count against your plan's concurrency.
- ElevenLabs Instant Voice Cloning needs a paid ElevenLabs plan.
- Nothing here has been run against the real Tavus or Anam APIs yet. It was built from their docs and tested against local mocks.
  Expect to tune things on the first real run.
