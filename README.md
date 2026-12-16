# TogetherMore website

> **New here (or a new Claude chat)?** Start with [`CLAUDE.md`](CLAUDE.md). It covers what TogetherMore is, both apps in this
> repo (this marketing site and the clone demo in [`app/`](app/README.md)), the folder layout, and how Railway deploys them.

The marketing and waitlist site for [togethermore.ai](https://togethermore.ai). It's built to bring in the **founding 1,000 families**.

Plain static HTML/CSS/JS in `public/`, served by [`serve`](https://www.npmjs.com/package/serve). There's no build step.

## Run locally

```bash
npm install
npm start
```

Then open http://localhost:3000.

## Deploy on Railway

The repo is ready for Railway with no extra settings. `node start.mjs` serves `public/` on Railway's `$PORT`, and `railway.json`
sets the start command, a health check on `/` and restart on failure.

1. In Railway, click **New Project → Deploy from GitHub repo** and pick `ntyson/togethermore`.
2. In the service's **Settings → Source**, set the branch to deploy from (e.g. `main` once this is merged).
3. In **Settings → Networking**, click **Generate Domain** to get a `*.up.railway.app` URL, or add `togethermore.ai` as a
   custom domain and create the DNS record Railway shows you.

From then on, every push to that branch redeploys.

## Files

| Path | What it is |
| --- | --- |
| `public/index.html` | The landing page: hero, problem (with sourced stats), why a familiar face works + conversation demo, how it works, a day with TogetherMore, benefits, comparison table, demo, trust, Founding 1,000 offer + care partners, FAQ (with FAQPage structured data), final CTA |
| `public/terms.html`, `public/privacy.html` | Legal pages (text copied word for word from the current site) |
| `public/css/styles.css` | All styles |
| `public/js/config.js` | **Settings you can edit**: waitlist API, founding counter, share text and email subject |
| `public/js/main.js` | Nav, scroll reveals, conversation demo animation, demo video modal, share links (WhatsApp, text, email, copy), analytics hook |
| `public/js/waitlist.js` | Two-step waitlist form: their loved one first, then you (validation + submit) |
| `public/images/`, `public/videos/` | Brand assets (videos re-encoded to MP4 for faster loading) |
| `public/serve.json` | Serves `index.html` at `/`, turns off directory listings, caching and security headers |
| `package.json`, `railway.json` | Server and Railway deploy config |

## Waitlist backend

The form has two steps (their loved one, then you) but sends **one** request at the end, with the same JSON the current site
sends to
`https://api.iankoncevich.com/api/waitlist/submit-lead.php`:

```json
{ "name": "", "email": "", "careName": "", "careAge": "82", "dementia": "early|middle|severe", "website": "", "openedAt": 0 }
```

`website` is a honeypot field and `openedAt` is the time the form was opened. The page expects `{ "success": true }`, or
`{ "success": false, "error": "…", "fields": { "email": "…" } }`.
If the site is served from a domain other than togethermore.ai, make sure the API allows that origin (CORS).

## Founding 1,000 counter

The "X of 1,000 spots claimed" progress bar is **hidden by default**. To show it, set `spotsClaimed` in `public/js/config.js` to the
real number of signups. You could also have the backend expose a count endpoint and set it from there.

## Analytics

The page fires these events:

| Event | When |
| --- | --- |
| `demo_open` | The demo video opens |
| `waitlist_open` | The waitlist form opens |
| `waitlist_step2` | Someone finishes step 1 (their loved one) and moves to step 2 |
| `waitlist_submit` | A signup succeeds |
| `waitlist_error` | The API rejects a signup |
| `share_native`, `share_copy`, `share_whatsapp`, `share_sms`, `share_email` | Someone shares the site |
| `partner_click` | Someone clicks "Become a care partner" |

`demo_open`, `waitlist_*` carry a `source` property naming the button that started it (`hero`, `nav`, `compare`, `founding`,
`final`, `sticky`, `demo-modal`, ...), so you can see which calls to action convert. Every CTA has a `data-cta` attribute for this.
Events go to `gtag`, `plausible` or `dataLayer`, whichever is on the page. Add your analytics snippet to `<head>` and the events
start flowing. The privacy policy says the site uses no advertising or tracking cookies, so pick a cookieless tool (such as
Plausible) or update the policy first.
