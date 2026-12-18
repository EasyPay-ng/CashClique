/*
 * Shared helpers for the admin panel's account-moderation actions.
 *
 * Suspending, banning, deactivating and restoring (unbanning) a member all go
 * through a server-side moderation service, because only the Firebase Admin
 * SDK can disable or re-enable a Firebase Authentication account. A browser
 * write to the user document would leave a banned member locked out even
 * after the panel says the account was restored.
 *
 * The panel can reach that service in more than one way:
 *   1. the `moderateAccount` Cloud Function, which ships with this project's
 *      own Functions deployment, and
 *   2. the optional Render moderation API for projects that host it instead.
 *
 * Requests are sent to the first transport that answers. When a transport is
 * simply not deployed or unreachable the next one is tried, and when none of
 * them work every failure is reported so the panel can explain what to fix.
 */

export const MODERATION_STATUSES = Object.freeze([
    "active",
    "suspended",
    "banned",
    "deactivated"
]);

/*
 * Error codes that mean "this transport cannot answer right now" rather than
 * "this request was rejected". A rejected request (a bad payload, a missing
 * permission) would be rejected the same way by every transport, so the
 * runner stops instead of retrying it elsewhere.
 */
const UNAVAILABLE_CODE_FRAGMENTS = Object.freeze([
    "not-found",
    "unavailable",
    "deadline-exceeded",
    "internal",
    "network",
    "offline"
]);

export function isModerationStatus(status) {
    return MODERATION_STATUSES.includes(String(status || "").trim().toLowerCase());
}

/**
 * Build the transports the admin panel sends a moderation request through.
 *
 * The hosted moderation API is the primary service, because that is where
 * this project hosts moderation. The `moderateAccount` Cloud Function is kept
 * as a fallback for deployments that run the project's own Functions.
 */
export function createModerationTransports({ apiUrl, getIdToken, callable } = {}) {
    const transports = [];

    if (apiUrl) {
        transports.push({
            name: "moderation API",
            run: async (payload) => {
                if (apiUrl.includes("YOUR-RENDER-SERVICE")) {
                    const error = new Error("The moderation API URL has not been configured yet.");
                    error.serviceUnavailable = true;
                    throw error;
                }
                let idToken;
                try {
                    // An expired administrator session is not a service problem,
                    // so it is reported as-is instead of trying another transport.
                    idToken = await getIdToken();
                } catch (cause) {
                    throw cause;
                }
                let response;
                try {
                    response = await fetch(apiUrl, {
                        method: "POST",
                        headers: {
                            "Authorization": `Bearer ${idToken}`,
                            "Content-Type": "application/json"
                        },
                        body: JSON.stringify(payload)
                    });
                } catch (cause) {
                    // The service is unreachable: another transport may still work.
                    const error = new Error(`The moderation API could not be reached (${(cause && cause.message) || "network error"}).`);
                    error.serviceUnavailable = true;
                    throw error;
                }
                const result = await response.json().catch(() => ({}));
                if (!response.ok || result.ok !== true) {
                    const error = new Error(result.error || `Moderation request failed (HTTP ${response.status}).`);
                    error.status = response.status;
                    error.serviceUnavailable = response.status >= 500;
                    throw error;
                }
                return result;
            }
        });
    }

    if (typeof callable === "function") {
        transports.push({
            name: "moderation function",
            run: async (payload) => {
                const result = await callable(payload);
                const data = result && result.data;
                if (!data || data.ok !== true) throw new Error("The moderation function did not confirm the change.");
                return data;
            }
        });
    }

    return transports;
}

/**
 * Validate and normalise a moderation request before it leaves the browser.
 */
export function buildModerationPayload(userId, status, reason) {
    const cleanUserId = String(userId || "").trim();
    const cleanStatus = String(status || "").trim().toLowerCase();
    const cleanReason = String(reason || "").trim().slice(0, 500);

    if (!cleanUserId) {
        throw new Error("A member must be selected before the account status can be changed.");
    }
    if (!isModerationStatus(cleanStatus)) {
        throw new Error("Choose a valid account status before continuing.");
    }
    if (cleanStatus !== "active" && cleanReason.length < 3) {
        throw new Error("Provide a reason of at least 3 characters for this action.");
    }
    return { userId: cleanUserId, status: cleanStatus, reason: cleanReason };
}

/**
 * Is this failure "the service is not there" instead of "the request was
 * refused"? Transports may answer that question themselves.
 */
export function isServiceUnavailable(error) {
    if (!error) return false;
    if (typeof error.serviceUnavailable === "boolean") return error.serviceUnavailable;
    const code = String(error.code || "").toLowerCase();
    const status = Number(error.status || 0);
    if (status === 404 || status === 502 || status === 503 || status === 504) return true;
    return UNAVAILABLE_CODE_FRAGMENTS.some(fragment => code.includes(fragment));
}

/**
 * Send a moderation request through the given transports, in order.
 *
 * Each transport is `{ name, run(payload) }` and must resolve to the service
 * response (`{ ok: true, ... }`). The first confirmed change wins.
 */
export async function runModerationTransports(transports, payload) {
    const failures = [];
    const list = (transports || []).filter(transport => transport && typeof transport.run === "function");

    for (const transport of list) {
        try {
            const result = await transport.run(payload);
            if (result && result.ok === true) {
                return { result, transport: transport.name };
            }
            failures.push({
                name: transport.name,
                error: new Error("The moderation service did not confirm the change.")
            });
        } catch (error) {
            failures.push({ name: transport.name, error });
            if (!isServiceUnavailable(error)) break;
        }
    }

    const error = new Error(describeModerationFailure(failures));
    error.failures = failures;
    throw error;
}

/**
 * A short, readable summary of every transport that failed.
 */
export function describeModerationFailure(failures) {
    const list = (failures || []).filter(Boolean);
    if (!list.length) return "The account moderation service could not complete the request.";
    return list
        .map(item => `${item.name}: ${(item.error && item.error.message) || "unknown error"}`)
        .join(" — ");
}

/**
 * Turn a failed moderation request into advice the admin can act on.
 */
export function moderationFailureMessage(error) {
    const failures = (error && Array.isArray(error.failures) && error.failures.length)
        ? error.failures
        : [{ name: "moderation service", error }];
    const hasMessage = needle => failures.some(item =>
        String((item.error && item.error.message) || "").toLowerCase().includes(needle));
    const hasCode = needle => failures.some(item =>
        String((item.error && item.error.code) || "").toLowerCase().includes(needle));
    const hasStatus = value => failures.some(item =>
        Number((item.error && item.error.status) || 0) === value);

    if (hasMessage("origin not allowed")) {
        return "The moderation service rejected this site's origin. Add this site's origin to ALLOWED_ORIGIN on the moderation service (scheme and host only, no path).";
    }
    if (hasMessage("may not administer firebase authentication")) {
        return "The moderation service cannot administer Firebase Authentication. Give its service account the Firebase Authentication Admin role.";
    }
    if (hasMessage("not connected to firebase")) {
        return "The moderation service is not connected to Firebase. Check FIREBASE_SERVICE_ACCOUNT_JSON on the service.";
    }
    if (hasMessage("could not be reached")) {
        return "The moderation service could not be reached. Check that it is deployed and awake, then try again.";
    }
    if (hasCode("permission-denied") || hasStatus(403)) {
        return "Your administrator account is not authorized to perform this action.";
    }
    if (hasCode("id-token-expired") || hasCode("invalid-id-token") || hasCode("revoked-id-token") || hasStatus(401)) {
        return "Your administrator session expired. Please sign in again.";
    }
    if (hasCode("not-found") || hasCode("unavailable") || hasCode("deadline-exceeded")) {
        return "The account moderation service is not available. Check that the moderation service is deployed and reachable (open its /health endpoint), then try again.";
    }
    return `The account moderation service could not complete the request. ${describeModerationFailure(failures)}`;
}
