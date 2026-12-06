const TOKEN_URL = "https://oauth2.googleapis.com/token";
const LOOKUP_URL = "https://identitytoolkit.googleapis.com/v1/accounts:lookup";
const AUTH_UPDATE_URL = "https://identitytoolkit.googleapis.com/v1/projects/";
const FIRESTORE_URL = "https://firestore.googleapis.com/v1/projects/";

function jsonResponse(body, status, origin) {
  const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Vary": "Origin" };
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Methods"] = "POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type";
    headers["Access-Control-Max-Age"] = "86400";
  }
  return new Response(status === 204 ? null : JSON.stringify(body), { status, headers });
}

function base64url(value) {
  const bytes = value instanceof Uint8Array ? value : new TextEncoder().encode(value);
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function createGoogleAccessToken(serviceAccount) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64url(JSON.stringify({
    iss: serviceAccount.client_email,
    scope: "https://www.googleapis.com/auth/cloud-platform",
    aud: TOKEN_URL,
    iat: now,
    exp: now + 3600
  }));
  const pem = serviceAccount.private_key.replace(/-----[^-]+-----|\s/g, "");
  const keyBytes = Uint8Array.from(atob(pem), char => char.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "pkcs8", keyBytes, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(header + "." + claim)
  );
  const assertion = header + "." + claim + "." + base64url(new Uint8Array(signature));
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    throw new Error("Google service-account authentication failed (" + response.status + ").");
  }
  return data.access_token;
}

async function googleRequest(url, token, method, body) {
  const response = await fetch(url, {
    method,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error?.message || "Google API request failed.");
    error.status = response.status;
    throw error;
  }
  return data;
}

const stringField = value => ({ stringValue: String(value) });

export default {
  async fetch(request, env) {
    const allowedOrigin = String(env.ALLOWED_ORIGIN || "https://cashclique.name.ng").replace(/\/$/, "");
    const requestOrigin = request.headers.get("Origin") || "";

    if (requestOrigin !== allowedOrigin) {
      return jsonResponse({ error: "Origin not allowed." }, 403, null);
    }

    if (request.method === "OPTIONS") {
      if (new URL(request.url).pathname !== "/moderate") {
        return jsonResponse({ error: "Not found." }, 404, allowedOrigin);
      }
      return jsonResponse({}, 204, allowedOrigin);
    }

    if (request.method !== "POST" || new URL(request.url).pathname !== "/moderate") {
      return jsonResponse({ error: "Not found." }, 404, allowedOrigin);
    }

    if (!(request.headers.get("Content-Type") || "").toLowerCase().includes("application/json")) {
      return jsonResponse({ error: "Content-Type must be application/json." }, 415, allowedOrigin);
    }

    try {
      const contentLength = Number(request.headers.get("Content-Length") || 0);
      if (contentLength > 8192) return jsonResponse({ error: "Request is too large." }, 413, allowedOrigin);
      const rawBody = await request.text();
      if (new TextEncoder().encode(rawBody).byteLength > 8192) {
        return jsonResponse({ error: "Request is too large." }, 413, allowedOrigin);
      }

      const input = JSON.parse(rawBody);
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        return jsonResponse({ error: "Invalid moderation request." }, 400, allowedOrigin);
      }

      const authorization = request.headers.get("Authorization") || "";
      const idToken = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
      if (!idToken || idToken.length > 8192) {
        return jsonResponse({ error: "Your admin session is invalid. Sign in again." }, 401, allowedOrigin);
      }

      const userId = String(input.userId || "").trim();
      const status = String(input.status || "").trim().toLowerCase();
      const reason = String(input.reason || "").trim().slice(0, 500);
      if (!userId || userId.length > 128 || !["active", "suspended", "banned", "deactivated"].includes(status)) {
        return jsonResponse({ error: "Invalid moderation request." }, 400, allowedOrigin);
      }
      if (status !== "active" && reason.length < 3) {
        return jsonResponse({ error: "Enter a moderation reason of at least 3 characters." }, 400, allowedOrigin);
      }

      const apiKey = env.FIREBASE_WEB_API_KEY;
      const projectId = env.FIREBASE_PROJECT_ID || "cashclique-31718";
      if (!apiKey || !projectId || !env.FIREBASE_SERVICE_ACCOUNT_JSON) {
        throw new Error("Worker configuration is incomplete. Check its Firebase variables and secret.");
      }

      const verificationResponse = await fetch(
        LOOKUP_URL + "?key=" + encodeURIComponent(apiKey),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ idToken })
        }
      );
      const verification = await verificationResponse.json().catch(() => ({}));
      const admin = verification.users?.[0];
      if (!verificationResponse.ok || !admin || admin.disabled) {
        return jsonResponse({ error: "Your admin session is invalid or expired. Sign in again." }, 401, allowedOrigin);
      }

      const adminEmails = (env.ADMIN_EMAILS || "beniwealth70@gmail.com,baasituoppor01@gmail.com")
        .split(",").map(value => value.trim().toLowerCase()).filter(Boolean);
      const adminEmail = String(admin.email || "").trim().toLowerCase();
      if (!admin.localId || !adminEmails.includes(adminEmail)) {
        return jsonResponse({ error: "Administrator access required." }, 403, allowedOrigin);
      }
      if (admin.localId === userId) {
        return jsonResponse({ error: "You cannot moderate your own account." }, 400, allowedOrigin);
      }

      let serviceAccount;
      try {
        serviceAccount = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
      } catch {
        throw new Error("The Firebase service-account secret is not valid JSON.");
      }
      if (serviceAccount.project_id !== projectId || !serviceAccount.client_email || !serviceAccount.private_key) {
        throw new Error("The Firebase service-account secret does not match the configured project or is incomplete.");
      }

      const accessToken = await createGoogleAccessToken(serviceAccount);
      const authDisabled = status === "banned" || status === "deactivated";
      const authUpdateUrl = AUTH_UPDATE_URL + encodeURIComponent(projectId) +
        "/accounts:update?updateMask=" + (authDisabled ? "disabled,validSince" : "disabled");
      const authUpdate = { localId: userId, disabled: authDisabled };
      // Revoke existing refresh tokens when banning/deactivating, as the previous
      // Firebase callable did. Suspended users remain able to sign in and appeal.
      if (authDisabled) authUpdate.validSince = String(Math.floor(Date.now() / 1000));

      await googleRequest(authUpdateUrl, accessToken, "POST", authUpdate);

      const now = new Date().toISOString();
      const effectiveReason = reason || "Access restored by administrator";
      const fields = {
        accountStatus: stringField(status),
        accountStatusReason: stringField(effectiveReason),
        accountStatusUpdatedAt: { timestampValue: now },
        accountStatusUpdatedBy: stringField(admin.localId),
        suspended: { booleanValue: status === "suspended" },
        banned: { booleanValue: status === "banned" },
        deactivated: { booleanValue: status === "deactivated" }
      };

      const documentUrl = FIRESTORE_URL + encodeURIComponent(projectId) +
        "/databases/(default)/documents/users/" + encodeURIComponent(userId);
      const updateUrl = new URL(documentUrl);
      [
        "accountStatus", "accountStatusReason", "accountStatusUpdatedAt",
        "accountStatusUpdatedBy", "suspended", "banned", "deactivated"
      ].forEach(field => updateUrl.searchParams.append("updateMask.fieldPaths", field));

      await googleRequest(updateUrl.toString(), accessToken, "PATCH", { fields });
      await googleRequest(
        FIRESTORE_URL + encodeURIComponent(projectId) + "/databases/(default)/documents/accountModerationLog",
        accessToken,
        "POST",
        { fields: {
          userId: stringField(userId),
          status: stringField(status),
          reason: stringField(effectiveReason),
          adminId: stringField(admin.localId),
          adminEmail: stringField(adminEmail),
          createdAt: { timestampValue: now }
        }}
      );

      return jsonResponse({ ok: true, userId, status, authDisabled }, 200, allowedOrigin);
    } catch (error) {
      // Keep detailed diagnostics in Cloudflare logs; never expose Google responses
      // or service-account details to the browser.
      console.error("CashClique moderation failed:", {
        message: error?.message || "Unknown error",
        status: error?.status || null
      });
      return jsonResponse({
        error: "Moderation failed on the server. Check the Cloudflare Worker logs."
      }, 500, allowedOrigin);
    }
  }
};
