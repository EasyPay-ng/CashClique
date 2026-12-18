import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
    MODERATION_STATUSES,
    buildModerationPayload,
    createModerationTransports,
    isModerationStatus,
    isServiceUnavailable,
    moderationFailureMessage,
    runModerationTransports
} from "../js/moderation-actions.js";

const read = file => readFileSync(resolve(file), "utf8");

test("a moderation request carries a member, a valid status and a reason", () => {
    assert.deepEqual(MODERATION_STATUSES, ["active", "suspended", "banned", "deactivated"]);
    assert.ok(isModerationStatus("BANNED"));
    assert.ok(!isModerationStatus("deleted"));

    const payload = buildModerationPayload(" uid-1 ", " Banned ", "  spam  ");
    assert.deepEqual(payload, { userId: "uid-1", status: "banned", reason: "spam" });

    // Restoring access does not need a reason, every other action does.
    assert.deepEqual(buildModerationPayload("uid-1", "active", ""), {
        userId: "uid-1",
        status: "active",
        reason: ""
    });
    assert.throws(() => buildModerationPayload("", "active", ""), /member must be selected/i);
    assert.throws(() => buildModerationPayload("uid-1", "deleted", "spam"), /valid account status/i);
    assert.throws(() => buildModerationPayload("uid-1", "banned", "no"), /at least 3 characters/i);
    assert.equal(buildModerationPayload("uid-1", "banned", "x".repeat(900)).reason.length, 500);
});

test("a moderation request is sent to the first service that answers", async () => {
    const calls = [];
    const { result, transport } = await runModerationTransports([
        {
            name: "moderation API",
            run: async payload => {
                calls.push(["api", payload]);
                return { ok: true, status: payload.status };
            }
        },
        {
            name: "moderation function",
            run: async payload => {
                calls.push(["function", payload]);
                return { ok: true, status: payload.status };
            }
        }
    ], { userId: "uid-1", status: "active", reason: "" });

    assert.equal(transport, "moderation API");
    assert.equal(result.ok, true);
    assert.deepEqual(calls.map(call => call[0]), ["api"]);
});

test("a moderation service that is not deployed falls through to the next one", async () => {
    const attempted = [];
    const { transport } = await runModerationTransports([
        {
            name: "moderation API",
            run: async () => {
                attempted.push("api");
                const error = new Error("The moderation API could not be reached (network error).");
                error.serviceUnavailable = true;
                throw error;
            }
        },
        {
            name: "moderation function",
            run: async () => {
                attempted.push("function");
                return { ok: true, status: "active" };
            }
        }
    ], { userId: "uid-1", status: "active", reason: "" });

    assert.deepEqual(attempted, ["api", "function"]);
    assert.equal(transport, "moderation function");
});

test("a refused moderation request is not retried and reports why it failed", async () => {
    const attempted = [];
    await assert.rejects(runModerationTransports([
        {
            name: "moderation function",
            run: async () => {
                attempted.push("function");
                const error = new Error("Administrator access is required.");
                error.code = "functions/permission-denied";
                throw error;
            }
        },
        {
            name: "moderation API",
            run: async () => {
                attempted.push("api");
                return { ok: true };
            }
        }
    ], { userId: "uid-1", status: "banned", reason: "spam" }), error => {
        assert.deepEqual(attempted, ["function"]);
        assert.match(error.message, /Administrator access is required/);
        assert.equal(error.failures.length, 1);
        return true;
    });
});

test("every moderation failure is reported when no service answers", async () => {
    await assert.rejects(runModerationTransports([
        {
            name: "moderation function",
            run: async () => {
                const error = new Error("The function could not be found.");
                error.code = "functions/not-found";
                throw error;
            }
        },
        {
            name: "moderation API",
            run: async () => {
                const error = new Error("Origin not allowed");
                error.status = 403;
                throw error;
            }
        }
    ], { userId: "uid-1", status: "active", reason: "" }), error => {
        assert.equal(error.failures.length, 2);
        assert.match(error.message, /moderation function/);
        assert.match(error.message, /moderation API/);
        return true;
    });
});

test("a service that is missing is told apart from a refused request", () => {
    assert.ok(isServiceUnavailable({ code: "functions/not-found" }));
    assert.ok(isServiceUnavailable({ code: "functions/unavailable" }));
    assert.ok(isServiceUnavailable({ status: 503 }));
    assert.ok(!isServiceUnavailable({ code: "functions/permission-denied" }));
    assert.ok(!isServiceUnavailable({ code: "functions/failed-precondition" }));
    assert.ok(!isServiceUnavailable({ serviceUnavailable: false, status: 500 }));
});

test("a failed moderation request explains what the admin can do", () => {
    const notFound = new Error("The function could not be found.");
    notFound.code = "functions/not-found";
    assert.match(moderationFailureMessage({ failures: [{ name: "moderation function", error: notFound }] }), /not available/i);

    const forbidden = new Error("Administrator access is required.");
    forbidden.status = 403;
    assert.match(moderationFailureMessage({ failures: [{ name: "moderation API", error: forbidden }] }), /not authorized/i);

    const expired = new Error("Your admin session expired.");
    expired.status = 401;
    assert.match(moderationFailureMessage({ failures: [{ name: "moderation API", error: expired }] }), /sign in again/i);

    const origin = new Error("Origin not allowed: https://cashclique.name.ng.");
    origin.status = 403;
    assert.match(moderationFailureMessage({ failures: [{ name: "moderation API", error: origin }] }), /ALLOWED_ORIGIN/);

    const noRole = new Error("This service may not administer Firebase Authentication.");
    assert.match(moderationFailureMessage({ failures: [{ name: "moderation API", error: noRole }] }), /Firebase Authentication Admin role/i);

    const noFirebase = new Error("This service is not connected to Firebase.");
    assert.match(moderationFailureMessage({ failures: [{ name: "moderation API", error: noFirebase }] }), /FIREBASE_SERVICE_ACCOUNT_JSON/i);

    const unreachable = new Error("The moderation API could not be reached (network error).");
    assert.match(moderationFailureMessage({ failures: [{ name: "moderation API", error: unreachable }] }), /could not be reached/i);
});

test("the hosted moderation API is tried before the Cloud Function", async () => {
    const calls = [];
    const transports = createModerationTransports({
        apiUrl: "https://moderation.example.com/moderate",
        getIdToken: async () => "token",
        callable: async () => {
            calls.push("function");
            return { data: { ok: true } };
        }
    });

    assert.deepEqual(transports.map(transport => transport.name), ["moderation API", "moderation function"]);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
        calls.push("api");
        return { ok: true, status: 200, json: async () => ({ ok: true, status: "active" }) };
    };
    try {
        const { transport, result } = await runModerationTransports(transports, { userId: "uid-1", status: "active", reason: "" });
        assert.equal(transport, "moderation API");
        assert.equal(result.ok, true);
        assert.deepEqual(calls, ["api"]);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("an unreachable moderation API falls through to the next transport", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error("Failed to fetch"); };
    try {
        const transports = createModerationTransports({
            apiUrl: "https://moderation.example.com/moderate",
            getIdToken: async () => "token",
            callable: async () => ({ data: { ok: true, status: "active" } })
        });
        const { transport } = await runModerationTransports(transports, { userId: "uid-1", status: "active", reason: "" });
        assert.equal(transport, "moderation function");
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("the admin panel can restore a banned member through a server-side service", () => {
    const admin = read("admin.html");
    const functions = read("functions/index.js");
    const api = read("moderation-api/server.js");

    // The panel talks to the Cloud Function first and keeps the hosted API as
    // a fallback, so a service that is not deployed cannot strand an account.
    assert.match(admin, /httpsCallable\(cloudFunctions, "moderateAccount"\)/);
    assert.match(admin, /runModerationTransports\(moderationTransports, payload\)/);
    assert.match(admin, /buildModerationPayload\(userId, status, reason\)/);
    assert.match(admin, /applyLocalAccountStatus\(userId, payload\.status, payload\.reason\)/);
    assert.match(admin, /getIdToken\(true\)/);
    assert.match(admin, /import\("\.\/js\/moderation-actions\.js"\)/);

    // Restoring re-enables the authentication account instead of only
    // clearing the stored status.
    assert.match(functions, /updateUser\(userId, \{ disabled: authDisabled \}\)/);
    assert.match(functions, /status === "banned" \|\| status === "deactivated"/);
    assert.match(api, /updateUser\(userId, \{ disabled: shouldDisable \}\)/);
    assert.match(api, /status === "banned" \|\| status === "deactivated"/);

    // A member whose authentication record is gone can still be restored.
    assert.match(functions, /auth\/user-not-found/);
    assert.match(api, /auth\/user-not-found/);

    // A restored member is told their access is back.
    assert.match(functions, /Your account access was restored/);
    assert.match(api, /Your account access was restored/);
});

test("a moderation change that cannot be saved leaves the account the way it was", () => {
    const functions = read("functions/index.js");
    const api = read("moderation-api/server.js");

    assert.match(functions, /await admin\.auth\(\)\.updateUser\(userId, \{ disabled: previousDisabled \}\)/);
    assert.match(functions, /could not save the account status/);
    assert.match(api, /await auth\.updateUser\(userId, \{ disabled: authUser\.disabled \}\)/);
});
