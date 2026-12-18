# CashClique Moderation API (Render)

This service hosts the account moderation request. It uses Firebase Admin SDK and the existing Firebase project `cashclique-31718`.

The admin panel sends every moderation request here first, because a ban and an unban can only be carried out by a server that holds the Firebase Admin SDK: a banned member's Firebase Authentication account has to be re-enabled, and a browser write to the user document would leave the member locked out.

## Which service does the admin panel use?

1. **This Render API** — the service this project hosts moderation on.
2. **`moderateAccount` Cloud Function** (`functions/index.js`) — an automatic fallback for deployments that run the project's own Functions. It does not have to be deployed; when it is not there the panel simply carries on with this service.

If neither service answers, the panel says so instead of failing silently, so no member is left in a half-banned state.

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
- `ALLOWED_ORIGIN` = the exact origin the admin panel is served from: `https://cashclique.name.ng`. Scheme and host only — no path, no trailing slash. Several origins can be listed, separated by commas. A mismatch is the most common reason a ban or an unban is refused with "Origin not allowed"; the service replies with the origin it received so it can be copied straight into this field.
- `FIREBASE_SERVICE_ACCOUNT_JSON` = the complete service-account JSON as a secret environment variable. Do not commit it to GitHub or paste it into chat.

The service account must belong to the `cashclique-31718` Google Cloud project and needs:

- **Firebase Authentication Admin** (`roles/firebaseauth.admin`) — without it every ban and unban fails, because the service cannot disable or re-enable an account.
- **Cloud Datastore User** (`roles/datastore.user`) — for reading and writing the member profile and the moderation log.

Grant them with:

```bash
gcloud projects add-iam-policy-binding cashclique-31718 \
  --member="serviceAccount:<service-account-email>" \
  --role="roles/firebaseauth.admin"

gcloud projects add-iam-policy-binding cashclique-31718 \
  --member="serviceAccount:<service-account-email>" \
  --role="roles/datastore.user"
```

Keep the key private and rotate it if it is ever exposed.

## Check that it is working

Open the health endpoint in a browser:

```
https://<your-service>.onrender.com/health
```

It answers with the state of the service:

```json
{ "ok": true, "service": "cashclique-moderation", "firebase": "ready", "allowedOrigins": ["https://cashclique.name.ng"] }
```

- `firebase: "not configured"` means `FIREBASE_SERVICE_ACCOUNT_JSON` is missing or invalid on the service.
- A request from a browser that is not in `allowedOrigins` is refused with `Origin not allowed`, and the reply names the origin that was rejected.

The free Render plan sleeps the service after a period of inactivity, so the first request after a pause can take up to a minute while it wakes up.

## Connect the admin page

After Render deploys, the URL in `admin.html` has to match the service:

```js
const MODERATION_API_URL = "https://<your-service>.onrender.com/moderate";
```

Keep the `/moderate` path. Commit that change and redeploy the static frontend (the Pages workflow publishes on every push to `main`).

## API

- `GET /health` — reports whether the service is connected to Firebase and which origins it accepts.
- `POST /moderate` — requires `Authorization: Bearer <Firebase ID token>` and JSON `{ "userId": "...", "status": "active|suspended|banned|deactivated", "reason": "..." }`.

Only the two configured administrator emails are authorized. The service rejects self-moderation and logs successful actions to `accountModerationLog`.

`status: "active"` restores access: the Firebase Authentication account is re-enabled, the stored status flags are cleared and the member is notified that they can sign in again. A member whose authentication record no longer exists can still be restored at the app level.
