# CashClique

Static HTML/JS web app (deployed to GitHub Pages from `main`) plus a
Firebase project (`cashclique-31718`) for Auth, Firestore and Storage.
Cloud Functions code lives in `functions/` but this deployment does not
use it — the web app never calls it.

## Saving photos/videos from the app

Media can only be saved to a device through the on-page **Save** buttons
(browser right-click/drag downloads are disabled site-wide by
`js/media-guard.js` and `js/video-guard.js`).

- **Videos** download as the original file. They are fetched directly
  from Storage; if that fetch is blocked, the Save button opens the
  original in a new tab and says so (Firebase Storage ignores the
  attachment-disposition override on its download URLs, so no
  functions-free trick can force a straight download without CORS).
- **Photos** are re-encoded as watermarked JPEGs (`js/media-save.js`).
  Watermarking requires reading the photo bytes in the browser, which
  the browser only allows when the Storage bucket sends CORS headers.
  Photos display fine in `<img>` tags without CORS, but watermarked
  saves then fail; in that case Save falls back to opening the original
  photo in a new tab, where the browser can save it normally.

### One-time setup: Storage CORS (required for photo saves)

With the Google Cloud CLI signed in as a project owner, run once:

```sh
npm run storage:cors
# equivalent to:
# gcloud storage buckets update gs://cashclique-31718.firebasestorage.app --cors-file=storage.cors.json
```

If this was never run, photo saves show a CORS error instead of
downloading (see `storage.cors.json`). No redeploy is needed — the
setting applies to the bucket directly.

## Development

```sh
npm test          # unit + page tests
npm run check     # syntax-check HTML inline scripts and JS sources
```
