# TogetherMore clone demo (`app/`)

Capture someone's face and voice, then have a live video conversation with their AI version.

1. **Consent and capture** (`/create`): the person confirms consent, takes a photo, reads a short script aloud for about a minute,
   and adds how they talk plus the stories they share with their loved one.
2. **Clone:**
   - **Voice:** ElevenLabs Instant Voice Clone (`POST /v1/voices/add`). Ready in seconds.
   - **Face:** Simli Trinity-2 face from the photo (`POST /faces/trinity`). **Simli takes about 4 hours** to build it. Until then,
     calls use a stand-in Simli face (chosen during setup) with the person's real cloned voice. The call page switches to
     their own face automatically once Simli reports it `completed`.
3. **Talk** (`/talk/:id`): hands-free video call. The browser detects when the loved one stops speaking and sends that turn.
   - The server transcribes it with ElevenLabs Scribe.
   - Claude (`claude-opus-5-5`) replies in the person's style, using their stories.
   - Each sentence is spoken with the cloned voice (ElevenLabs Flash, 16 kHz PCM) as soon as Claude finishes it.
   - The browser streams that audio into Simli, which lip-syncs the face in real time.

The persona prompt (`lib/persona.js`) is tuned for talking with someone living with dementia: short, warm replies; it never
corrects or quizzes, redirects gently, gives no medical advice, and points to real help in an emergency. If the loved one
sincerely asks whether they're talking to a computer, it answers honestly and kindly. Change that in `lib/persona.js` if
your product decision differs.

## Run locally

```bash
cd app
cp .env.example .env   # fill in the keys
npm install
npm run build
node --env-file=.env server.js
```

Then open http://localhost:3001. Camera and microphone need `localhost` or HTTPS.

## Deploy on Railway (second service, same repo)

1. In the Railway project, click **+ New → GitHub Repo** and pick `ntyson/togethermore` again.
2. In the new service, go to **Settings → Source → Root Directory** and set it to `/app`. Railway then uses `app/railway.json`,
   which builds the browser bundle, starts the server and health-checks `/healthz`.
3. Under **Variables**, add `ANTHROPIC_API_KEY`, `ELEVENLABS_API_KEY`, `SIMLI_API_KEY`, `DEMO_PASSWORD` and `DATA_DIR=/data`.
4. **Right-click the service → Attach volume**, mounted at `/data`, so AI versions survive redeploys.
5. Under **Settings → Networking**, click **Generate Domain**.

## Files

| Path | What it does |
| --- | --- |
| `server.js` | Express server: API routes, consent capture, streaming conversation turns (NDJSON) |
| `lib/elevenlabs.js` | Voice clone, streaming TTS (PCM 16 kHz), speech-to-text, delete voice |
| `lib/simli.js` | Face generation and status, session tokens, delete face, stand-in faces |
| `lib/persona.js` | System prompt for the AI version |
| `lib/sentences.js` | Splits Claude's stream into sentences for low-latency speech |
| `lib/store.js` | File storage under `DATA_DIR` (one JSON file and photo per AI version) |
| `public/create.html`, `public/create.js` | Capture wizard |
| `public/talk.html`, `client/talk.js` | Live call (bundled with `simli-client` into `public/build/`) |
| `public/shared/recorder.js` | Microphone capture, voice detection, WAV encoding |

## API

| Route | Purpose |
| --- | --- |
| `GET /api/config` | Which keys are configured, stand-in faces |
| `GET /api/clones`, `GET /api/clones/:id` | List / fetch AI versions (fetch also refreshes face build status) |
| `POST /api/clones` | Multipart: `photo`, `voice` (WAV), `consent=yes`, `consentName`, `name`, `relationship`, `lovedOneName`, `lovedOneRelationship`, `speakingStyle`, `stories`, `topics`, `avoid`, `standInFaceId` |
| `DELETE /api/clones/:id` | Deletes the AI version and its ElevenLabs voice and Simli face |
| `POST /api/clones/:id/session` | Simli session token (own face if ready, else stand-in), or `voice-only` |
| `POST /api/clones/:id/greet` | Opening line, streamed |
| `POST /api/clones/:id/turn` | Multipart `audio` (WAV) + `history` (JSON). Streams NDJSON: `transcript`, `text`, `sentence`, `audio` (base64 PCM16 16 kHz), `done`, `error` |

## Costs and limits to know

- Every turn bills ElevenLabs (transcription and speech) and Claude. A live face bills Simli per minute.
- Each custom Simli face uses one of your plan's Trinity-2 generations, and one account's generations start at least 10 minutes apart.
- ElevenLabs Instant Voice Cloning needs a paid ElevenLabs plan.
