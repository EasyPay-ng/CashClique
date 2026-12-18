const express = require("express");
const admin = require("firebase-admin");

const app = express();
app.use(express.json({ limit: "32kb" }));

const PORT = process.env.PORT || 10000;
const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || "cashclique-31718";
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN;
const ADMIN_EMAILS = new Set(
  (process.env.ADMIN_EMAILS || "beniwealth70@gmail.com,baasituoppor01@gmail.com")
    .split(",").map(v => v.trim().toLowerCase()).filter(Boolean)
);

function getServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is not configured");
  const parsed = JSON.parse(raw);
  if (parsed.private_key) parsed.private_key = parsed.private_key.replace(/\\n/g, "\n");
  return parsed;
}

if (!admin.apps.length) {
  const credential = admin.credential.cert(getServiceAccount());
  admin.initializeApp({ credential, projectId: PROJECT_ID });
}

const db = admin.firestore();
const validStatuses = new Set(["active", "suspended", "banned", "deactivated"]);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGIN && origin === ALLOWED_ORIGIN) {
    res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  if (origin && ALLOWED_ORIGIN && origin !== ALLOWED_ORIGIN) {
    return res.status(403).json({ error: "Origin not allowed" });
  }
  next();
});

app.get("/health", (_req, res) => res.json({ ok: true, service: "cashclique-moderation" }));

app.post("/moderate", async (req, res) => {
  try {
    const header = req.get("authorization") || "";
    const match = header.match(/^Bearer\s+(.+)$/i);
    if (!match) return res.status(401).json({ error: "A Firebase ID token is required." });

    const decoded = await admin.auth().verifyIdToken(match[1], true);
    const adminEmail = String(decoded.email || "").toLowerCase();
    if (!decoded.email_verified || !ADMIN_EMAILS.has(adminEmail)) {
      return res.status(403).json({ error: "Administrator access is required." });
    }

    const userId = String(req.body?.userId || "").trim();
    const status = String(req.body?.status || "").trim().toLowerCase();
    const reason = String(req.body?.reason || "").trim().slice(0, 500);
    if (!userId || !validStatuses.has(status)) {
      return res.status(400).json({ error: "A valid userId and account status are required." });
    }
    if (status !== "active" && reason.length < 3) {
      return res.status(400).json({ error: "Provide a reason of at least 3 characters." });
    }
    if (userId === decoded.uid) {
      return res.status(400).json({ error: "Administrators cannot moderate their own account." });
    }

    const auth = admin.auth();
    const shouldDisable = status === "banned" || status === "deactivated";
    const now = admin.firestore.FieldValue.serverTimestamp();
    const statusReason = reason || "Access restored by administrator";

    // Read the account first: the previous state is needed to put a disabled
    // account back the way it was when the profile cannot be saved.
    let authUser = null;
    try {
      authUser = await auth.getUser(userId);
    } catch (error) {
      // An orphaned Firestore profile may no longer have an Auth record. The
      // app-level status can still be restored, so do not fail the request.
      if (!error || error.code !== "auth/user-not-found") throw error;
    }

    // Update Auth first, then persist the profile and audit log. If Firestore
    // fails, attempt to restore the previous Auth disabled state. Setting
    // `disabled: false` re-enables a banned account, which is what restoring
    // access depends on.
    if (authUser) {
      await auth.updateUser(userId, { disabled: shouldDisable });
      if (shouldDisable) await auth.revokeRefreshTokens(userId);
    }

    try {
      const batch = db.batch();
      batch.set(db.collection("users").doc(userId), {
        accountStatus: status,
        accountStatusReason: statusReason,
        accountStatusUpdatedAt: now,
        accountStatusUpdatedBy: decoded.uid,
        suspended: status === "suspended",
        banned: status === "banned",
        deactivated: status === "deactivated"
      }, { merge: true });
      batch.set(db.collection("accountModerationLog").doc(), {
        userId, status, reason: statusReason, adminId: decoded.uid,
        adminEmail, createdAt: now
      });
      await batch.commit();
    } catch (writeError) {
      if (authUser) {
        try { await auth.updateUser(userId, { disabled: authUser.disabled }); } catch (_) {}
      }
      throw writeError;
    }

    if (status === "active") {
      // Let the member know their access is back. Their sessions were revoked
      // when the account was restricted, so they have to sign in again.
      try {
        await db.collection("users").doc(userId).collection("notifications").add({
          type: "account_status",
          title: "Your account access was restored",
          message: "An administrator restored access to your CashClique account. Please sign in again to continue.",
          read: false,
          timestamp: admin.firestore.FieldValue.serverTimestamp()
        });
      } catch (notifyError) {
        console.warn("Could not notify the restored member:", notifyError.code || notifyError.message || notifyError);
      }
    }

    return res.json({ ok: true, userId, status, authDisabled: shouldDisable });
  } catch (error) {
    console.error("Moderation request failed:", error.code || "", error.message || error);
    if (error.code === "auth/id-token-expired" || error.code === "auth/invalid-id-token" ||
        error.code === "auth/argument-error" || error.code === "auth/revoked-id-token") {
      return res.status(401).json({ error: "Your admin session expired. Sign in again." });
    }
    if (error.code === "auth/user-not-found") {
      return res.status(404).json({ error: "The target account was not found in Firebase Authentication." });
    }
    return res.status(500).json({ error: "The moderation service could not complete the request." });
  }
});

app.listen(PORT, "0.0.0.0", () => console.log(`CashClique moderation API listening on ${PORT}`));
