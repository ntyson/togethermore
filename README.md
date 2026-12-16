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

The repo is ready for Railway with no extra settings. `npm start` serves `public/` on Railway's `$PORT`, and `railway.json`
sets the start command, a health check on `/` and restart on failure.

1. In Railway, click **New Project → Deploy from GitHub repo** and pick `ntyson/togethermore`.
2. In the service's **Settings → Source**, set the branch to deploy from (e.g. `main` once this is merged).
3. In **Settings → Networking**, click **Generate Domain** to get a `*.up.railway.app` URL, or add `togethermore.ai` as a
   custom domain and create the DNS record Railway shows you.

From then on, every push to that branch redeploys.

## Files

| Path | What it is |
| --- | --- |
| `public/index.html` | The landing page: hero, problem, how it works, benefits, demo, Founding 1,000 offer, trust, FAQ, final CTA |
| `public/terms.html`, `public/privacy.html` | Legal pages (text copied word for word from the current site) |
| `public/css/styles.css` | All styles |
| `public/js/config.js` | **Settings you can edit**: waitlist API, founding counter, share text |
| `public/js/main.js` | Nav, scroll reveals, demo video modal, share/copy link, analytics hook |
| `public/js/waitlist.js` | Waitlist form (validation + submit) |
| `public/images/`, `public/videos/` | Brand assets (videos re-encoded to MP4 for faster loading) |
| `public/serve.json` | Caching and security headers |
| `package.json`, `railway.json` | Server and Railway deploy config |

## Waitlist backend

The form posts the same JSON the current site sends to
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

`public/js/main.js` fires `demo_open`, `waitlist_open`, `waitlist_submit`, `waitlist_error`, `share_native` and `share_copy`. They go to
`gtag`, `plausible` or `dataLayer`, whichever is on the page. Add your analytics snippet to `<head>` and the events start flowing.
