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
| `public/index.html` | The landing page: hero, how it works, "never a replacement for family", what it brings, Founding 1,000, FAQ (with FAQPage structured data), final call to action |
| `public/terms.html`, `public/privacy.html` | Legal pages (text copied word for word from the current site) |
| `public/css/styles.css` | All styles |
| `public/js/config.js` | **Settings you can edit**: waitlist API, founding counter, share text and email subject |
| `public/js/main.js` | Nav, scroll reveals, founding counter, modal helper, share links (WhatsApp, text, email, copy), analytics hook |
| `public/js/waitlist.js` | Two-step waitlist form: who it's for, then you (validation + submit) |
| `public/images/`, `public/videos/` | Brand assets (videos re-encoded to MP4 for faster loading) |
| `public/serve.json` | Serves `index.html` at `/`, turns off directory listings, caching and security headers |
| `package.json`, `railway.json` | Server and Railway deploy config |

## Waitlist backend

The form has two steps (who it's for, then you) but sends **one** request at the end, with the same JSON the current site
sends to
`https://api.iankoncevich.com/api/waitlist/submit-lead.php`:

```json
{ "name": "", "email": "", "careName": "", "careAge": "82", "dementia": "early|middle|severe", "website": "", "openedAt": 0 }
```

The site never mentions dementia (see "Wording rules" below), but the API still requires the `dementia` field. The form asks
**"How much help do they need day to day?"** and sends the answer in that field: *A little* → `early`, *Some* → `middle`,
*A lot* → `severe` (`HELP_TO_API` in `public/js/waitlist.js`). When the API is changed to take a neutral field name, update
that mapping. A server error for `dementia` is shown on the "help" question.

`website` is a honeypot field and `openedAt` is the time the form was opened. The page expects `{ "success": true }`, or
`{ "success": false, "error": "…", "fields": { "email": "…" } }`.
If the site is served from a domain other than togethermore.ai, make sure the API allows that origin (CORS).

## Wording rules

- **Never mention dementia, memory loss or any health condition, and make no medical or health claims** (no "tracking",
  "cognitive", "care team", "slows decline"). TogetherMore is sold as companionship so it isn't treated as a medical device.
- **Never position it as a replacement for family.** It's extra company between calls and visits.
- Keep it simple: one idea per section, short sentences.

`public/terms.html` and `public/privacy.html` still mention dementia. They're legal text, so they change only when new text comes
from whoever writes your legal pages.

## Founding 1,000 counter

The "X of 1,000 spots claimed" progress bar is **hidden by default**. To show it, set `spotsClaimed` in `public/js/config.js` to the
real number of signups. You could also have the backend expose a count endpoint and set it from there.

## Analytics

The page fires these events:

| Event | When |
| --- | --- |
| `waitlist_open` | The waitlist form opens |
| `waitlist_step2` | Someone finishes step 1 (who it's for) and moves to step 2 |
| `waitlist_submit` | A signup succeeds |
| `waitlist_error` | The API rejects a signup |
| `share_native`, `share_copy`, `share_whatsapp`, `share_sms`, `share_email` | Someone shares the site |

`waitlist_*` events carry a `source` property naming the button that opened the form (`hero`, `nav`, `founding`, `final` or
`sticky`), so you can see which buttons convert. Every button has a `data-cta` attribute for this. `waitlist_step2` and
`waitlist_submit` also carry `help` (`a-little`, `some` or `a-lot`).
Events go to `gtag`, `plausible` or `dataLayer`, whichever is on the page. Add your analytics snippet to `<head>` and the events
start flowing. The privacy policy says the site uses no advertising or tracking cookies, so pick a cookieless tool (such as
Plausible) or update the policy first.
