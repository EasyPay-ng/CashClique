# CashClique moderation API

This Cloudflare Worker replaces the Firebase callable `moderateAccount` endpoint for account bans, suspensions and restores.

## Behaviour

- **Suspend:** keeps the Firebase Authentication account enabled so the user can sign in to see the restriction and submit an appeal. The app must enforce the Firestore `accountStatus` restriction.
- **Ban/deactivate:** disables the Firebase Authentication account and updates the Firestore user status. Existing refresh tokens are revoked.
- **Restore/active:** re-enables the Firebase Authentication account and updates the Firestore status.

The Worker verifies the Firebase ID token, checks the server-side administrator email allowlist, enforces the exact CashClique website origin, and uses a Google service account to update Firebase Authentication and Firestore.

## Configure and deploy

1. Create a Worker named `cashclique-moderation` from this folder.
2. Set the non-secret variables in `wrangler.toml`.
3. Add `FIREBASE_SERVICE_ACCOUNT_JSON` as a **Worker secret** in Cloudflare. It must be a service-account JSON key for project `cashclique-31718`. Never commit the JSON or paste its private key into chat.
4. Grant the service account only the permissions required to update Firebase Authentication users and write the `users` and `accountModerationLog` Firestore documents. The exact IAM permissions should be verified against the APIs enabled in the project.
5. Deploy the Worker and copy its actual `workers.dev` URL.
6. Set `MODERATION_API_URL` in `admin.html` to the deployed URL plus `/moderate`.

## Test before production use

Use a separate test account to verify:
- suspend leaves Firebase Auth enabled and writes `accountStatus: "suspended"`;
- ban disables Firebase Auth, revokes refresh tokens and writes `accountStatus: "banned"`;
- restore re-enables Firebase Auth and writes `accountStatus: "active"`;
- each action creates an `accountModerationLog` entry.

Check Cloudflare Worker logs for server-side failures. Do not test destructive moderation against an administrator or a real user's account.

This Worker does not alter report moderation, Firestore security rules, or unrelated application features.
