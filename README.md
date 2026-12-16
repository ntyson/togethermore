# TogetherMore website

The marketing and waitlist site for [togethermore.ai](https://togethermore.ai). It's built to bring in the **founding 1,000 families**.

Plain static HTML/CSS/JS. There's no build step, so you can drop the folder on any static host (Netlify, Vercel, Cloudflare Pages, S3, or the current server).

## Run locally

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000.

## Files

| Path | What it is |
| --- | --- |
| `index.html` | The landing page: hero, problem, how it works, benefits, demo, Founding 1,000 offer, trust, FAQ, final CTA |
| `terms.html`, `privacy.html` | Legal pages (text copied word for word from the current site) |
| `css/styles.css` | All styles |
| `js/config.js` | **Settings you can edit**: waitlist API, founding counter, share text |
| `js/main.js` | Nav, scroll reveals, demo video modal, share/copy link, analytics hook |
| `js/waitlist.js` | Waitlist form (validation + submit) |
| `images/`, `videos/` | Brand assets (videos re-encoded to MP4 for faster loading) |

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

The "X of 1,000 spots claimed" progress bar is **hidden by default**. To show it, set `spotsClaimed` in `js/config.js` to the
real number of signups. You could also have the backend expose a count endpoint and set it from there.

## Analytics

`js/main.js` fires `demo_open`, `waitlist_open`, `waitlist_submit`, `waitlist_error`, `share_native` and `share_copy`. They go to
`gtag`, `plausible` or `dataLayer`, whichever is on the page. Add your analytics snippet to `<head>` and the events start flowing.
