# CashClique moderation API

This Cloudflare Worker replaces the Firebase callable `moderateAccount` endpoint. It verifies the Firebase ID token, enforces the admin email allowlist on the server, and uses a Google service account to update Firebase Authentication and Firestore.

## Deploy

1. Open https://dash.cloudflare.com/ → **Workers & Pages** → **Create Worker**.
2. Name it `cashclique-moderation`.
3. Upload/connect the files in this folder. Set the Worker root directory to `cloudflare-moderation` if connecting the repository.
4. Under Worker **Settings → Variables and Secrets**, add a secret named `FIREBASE_SERVICE_ACCOUNT_JSON` containing the full JSON key for a service account in the `cashclique-31718` Google Cloud project.
5. Grant that service account permission to update Firebase Authentication users and read/write Firestore (Firebase Authentication Admin and Cloud Datastore User roles, or equivalent least-privilege roles).
6. Keep the non-secret settings in `wrangler.toml`. Change `ALLOWED_ORIGIN` if the deployed CashClique site uses another origin.
7. Deploy, copy the Worker URL, then set `MODERATION_API_URL` in `admin.html` to that URL plus `/moderate`.

**Never commit the service-account JSON or private key.** Store it only as a Cloudflare Worker secret.

## Test

Use a test account to test suspend, restore, ban and unban. Confirm the Firebase Auth disabled state, `users/{uid}.accountStatus`, and `accountModerationLog`. View failures in the Worker Logs in Cloudflare.

This Worker does not change Firestore security rules for report viewing/resolution. Those permissions remain controlled by the project's existing Firestore rules.
