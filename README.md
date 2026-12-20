# TogetherMore website

> **New here (or a new Claude chat)?** Start with [`CLAUDE.md`](CLAUDE.md). It covers what TogetherMore is, both apps in this
> repo (this marketing site and the clone demo in [`app/`](app/README.md)), the folder layout, and how Railway deploys them.

The marketing and waitlist site for [togethermore.ai](https://togethermore.ai).

**`public/` is a copy of the original site at www.togethermore.ai**, taken on Dec 19, 2026 and kept exactly as it was there
(text, design, code, images and videos). The only change: Cloudflare had hidden the contact email addresses behind its
"email protection" script, which only works on Cloudflare, so they're plain `mailto:` links again. The founding-member
landing page this repo had before (with the founding member beta offer and the "Request more info" live chat) is in git
history (last in commit `15d2c71`). `/terms` and `/privacy` also work, as on togethermore.ai.

The page is plain static HTML/CSS/JS with no build step. A small Express server (`start.mjs`) serves it.

## Run locally

```bash
npm install
npm start
```

Then open http://localhost:3000. The scroll animations need GSAP, which the page loads from `cdn.jsdelivr.net`.

## Deploy on Railway

`railway.json` starts `node start.mjs` on Railway's `$PORT`, with a health check on `/` and restart on failure. There's no
build step.

1. In Railway, click **New Project → Deploy from GitHub repo** and pick `ntyson/togethermore`.
2. In the service's **Settings → Source**, set the branch to deploy from (`main`).
3. In **Settings → Networking**, click **Generate Domain** to get a `*.up.railway.app` URL, or add `togethermore.ai` as a
   custom domain and create the DNS record Railway shows you.

From then on, every push to that branch redeploys.

## Files

| Path | What it is |
| --- | --- |
| `public/index.html` | The landing page: hero ("Be there for them / Even when you can't") with a demo video and three stats, features, how onboarding works, footer; a demo video popup and the waitlist popup |
| `public/terms.html`, `public/privacy.html` | Legal pages |
| `public/scss/main.css` | All styles (compiled CSS; the folder name comes from the original site) |
| `public/js/main.js` | Hero video (preview loop, full-screen play), the features list, the demo popup |
| `public/js/animations.js` | Scroll and load animations with GSAP + ScrollTrigger (loaded from `cdn.jsdelivr.net`) |
| `public/waitlist/waitlist.js` | The waitlist popup: checks the form and sends it to the old waitlist API |
| `public/images/`, `public/videos/` | Images, the demo video (`hero-demo.mp4`, 16.6 MB) and two GIF loops |
| `public/site.webmanifest` | App name and icons |
| `public/serve.json` | Ours, not from the original: no directory listings, caching and security headers |
| `start.mjs` | The server: static files from `public/`, plus `/api/waitlist`, `/api/waitlist/count` and `/api/chat...` (not used by this page, see below) and the `/admin` chat inbox |
| `server/db.mjs`, `server/waitlist.mjs` | Postgres and the waitlist endpoint behind `/api/waitlist` |
| `server/chat.mjs`, `server/chat-ai.mjs`, `server/admin.html` | The live chat from the earlier page: visitor API, AI assistant, and the `/admin` inbox |
| `package.json`, `railway.json` | Dependencies (express, pg, serve-handler, @anthropic-ai/sdk) and Railway deploy config |

## The waitlist form

The popup asks for your name and email, the care receiver's name and age, and their dementia level (early, middle or
severe). The browser sends it **straight to the old waitlist API**, as the original site always did:

```
POST https://api.iankoncevich.com/api/waitlist/submit-lead.php
{ "name": "", "email": "", "careName": "", "careAge": "84", "dementia": "early|middle|severe", "website": "", "openedAt": 0 }
```

(`website` is a hidden honeypot for bots.) The address is the form's `data-waitlist-endpoint` attribute in `index.html`.
After a signup, the browser remembers the email and shows "You already submitted this form" the next time the form opens.

So **signups go only to the old waitlist API**, not to our Postgres database. The site's own `POST /api/waitlist` (saves to
the `waitlist` table, then forwards to the same old API) and `GET /api/waitlist/count` are still in `start.mjs`, unused, so
the form can be pointed at our database later. They expect a `help` field instead of `dementia`; see `server/waitlist.mjs`.
Signups from Dec 16–19, made through the earlier founding-member page, are in the `waitlist` table (`SELECT * FROM waitlist
ORDER BY created_at DESC;` in Railway's Postgres data view).

The site's Railway variables are `DATABASE_URL` (`${{Postgres.DATABASE_URL}}`), `ANTHROPIC_API_KEY` and `ADMIN_PASSWORD`
(the chat, below; optional `CHAT_MODEL`, `WAITLIST_FORWARD_URL`). Nothing on the page itself needs them now. Leftover
`CLERK_*`, `ADMIN_EMAILS`, `APP_URL` and `EPD_*` variables on the site service from the old paid beta aren't used and can be
deleted.

## The live chat (not on this page)

The earlier page had "Request more info" buttons that opened a live chat: Claude answered first (`server/chat-ai.mjs`,
from facts written into that file), and the team could take over. This page has no chat buttons, but the server side still
runs:

- **The inbox is `/admin`** (any username, the password in `ADMIN_PASSWORD`; without that variable it's closed). It still
  lists the chats from before: open one to read it, reply (that takes the chat over), hand back to AI, or mark it handled.
- Every chat is saved in `chats` (name, email, topic, button, UTM tags, mode, `needs_human`) and `chat_messages` (every
  message, with role `visitor`, `ai`, `agent` or `system`).
- To put the chat back on a page, its browser code (`public/js/chat.js`, plus the markup and styles in `index.html` and
  `css/styles.css`) is in commit `15d2c71`. Update the facts in `server/chat-ai.mjs` to match whatever page it's on.

```sql
-- chats waiting for a person
SELECT id, created_at, name, email, topic FROM chats WHERE needs_human ORDER BY updated_at DESC;
-- one whole conversation
SELECT created_at, role, body FROM chat_messages WHERE chat_id = 123 ORDER BY id;
```

## Wording

The page and its legal pages are the original text, including mentions of dementia and health claims ("captures cognitive
trends, and shares them with your care team", "100% of patients have rapid decline without engagement", "track memory, and
support cognitive health"). The user chose to restore it as is on Dec 19, after being told this wording can make TogetherMore
look like a medical device. Don't reword it unless asked. (An earlier copy of the demo video was taken off our previous page
because its burned-in captions made health claims.)

## Analytics

The page has no analytics of its own. On www.togethermore.ai, Cloudflare added its own Web Analytics script at the edge;
that only happens on a domain proxied through Cloudflare.
