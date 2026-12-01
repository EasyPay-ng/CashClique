/*
 * Shared account-moderation state helpers.
 *
 * Account access is stored on users/{uid}. Older records have no explicit
 * status and are treated as active so this can be rolled out without locking
 * existing members out.
 */

export const ACCOUNT_STATUSES = Object.freeze([
    "active",
    "suspended",
    "banned",
    "deactivated"
]);

export function normalizeAccountStatus(userData = {}) {
    if (userData && userData.banned === true) return "banned";
    if (userData && userData.suspended === true) return "suspended";
    if (userData && userData.deactivated === true) return "deactivated";

    const raw = String((userData && userData.accountStatus) || "active").toLowerCase().trim();
    return ACCOUNT_STATUSES.includes(raw) ? raw : "active";
}

export function isAccountRestricted(userData = {}) {
    return normalizeAccountStatus(userData) !== "active";
}

export function accountStatusUrl(statusOrData) {
    const status = typeof statusOrData === "string"
        ? normalizeAccountStatus({ accountStatus: statusOrData })
        : normalizeAccountStatus(statusOrData || {});
    return `account-status.html?status=${encodeURIComponent(status)}`;
}
