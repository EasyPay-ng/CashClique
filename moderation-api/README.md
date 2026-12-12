# CashClique Moderation API (Render)

This service replaces the browser's Firebase callable moderation request with a trusted Node.js API hosted on Render. It uses Firebase Admin SDK and the existing Firebase project `cashclique-31718`.

## Render settings

- Runtime: Node
- Root Directory: `moderation-api`
- Build Command: `npm install`
- Start Command: `npm start`
- Health check path (optional): `/health`

## Environment variables

Set these in Render → service → Environment:

- `FIREBASE_PROJECT_ID` = `cashclique-31718`
- `ADMIN_EMAILS` = `beniwealth70@gmail.com,baasituoppor01@gmail.com`
- `ALLOWED_ORIGIN` = the exact origin of the live CashClique admin site, including scheme and host only (for example `https://example.com`; no trailing slash and no page path).
- `FIREBASE_SERVICE_ACCOUNT_JSON` = the complete service-account JSON as a secret environment variable. Do not commit it to GitHub or paste it into chat.

The service account must belong to the `cashclique-31718` Google Cloud project and have permission to manage Firebase Authentication users and read/write Firestore. Prefer the Firebase Authentication Admin role and Cloud Datastore User role, scoped to this project. Keep the key private and rotate it if it is ever exposed.

## Connect the admin page

After Render deploys, replace the placeholder in the repository's `admin.html`:

```js
const MODERATION_API_URL = "https://YOUR-RENDER-SERVICE.onrender.com/moderate";
```

Use the actual Render service hostname and keep the `/moderate` path. Commit that change and redeploy the static frontend.

## API

- `GET /health` — basic health check.
- `POST /moderate` — requires `Authorization: Bearer <Firebase ID token>` and JSON `{ "userId": "...", "status": "active|suspended|banned|deactivated", "reason": "..." }`.

Only the two configured administrator emails are authorized. The service rejects self-moderation and logs successful actions to `accountModerationLog`.
