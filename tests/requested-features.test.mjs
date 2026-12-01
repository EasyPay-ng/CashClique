import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { followerBoost, scorePost } from "../js/feed-ranking.js";
import { accountStatusUrl, normalizeAccountStatus } from "../js/account-status.js";

const read = file => readFileSync(resolve(file), "utf8");

test("comment owners can edit and delete their own comments on both comment surfaces", () => {
    const dashboard = read("dashboard.html");
    const postView = read("post-view.html");

    for (const [name, source] of [["dashboard", dashboard], ["post view", postView]]) {
        assert.match(source, /editedAt:\s*serverTimestamp\(\)/, `${name} records edits`);
        assert.match(source, /deleteDoc\(commentRef\)/, `${name} deletes the comment document`);
        assert.match(source, /userId\s*!==\s*currentUser\.uid/, `${name} verifies ownership before mutation`);
        assert.match(source, /only edit your own comments/i);
        assert.match(source, /only delete your own comments/i);
    }
});

test("follower count gives established creators a bounded feed lift", () => {
    assert.equal(followerBoost(0), 1);
    assert.ok(followerBoost(1000) > followerBoost(10));
    assert.ok(followerBoost(1_000_000_000) <= 1.5);

    const base = {
        id: "same-quality",
        userId: "creator",
        likes: 20,
        commentCount: 3,
        views: 100,
        timestamp: Date.now() - 60_000
    };
    const low = scorePost({ ...base, creatorFollowers: 5 }, { jitter: false });
    const high = scorePost({ ...base, creatorFollowers: 50_000 }, { jitter: false });
    assert.ok(high > low, "the otherwise-identical post from the larger creator ranks higher");

    const dashboard = read("dashboard.html");
    assert.match(dashboard, /Array\.isArray\(data\.followers\)/, "real user follower arrays are read");
    assert.match(dashboard, /creatorFollowers:/, "the count is attached to feed posts");
});

test("admin account moderation is server-backed and suspended users can appeal", () => {
    const admin = read("admin.html");
    const functions = read("functions/index.js");
    const statusPage = read("account-status.html");

    for (const status of ["suspended", "banned", "deactivated"]) {
        assert.ok(admin.includes(`'${status}'`) || admin.includes(`"${status}"`), `admin offers ${status}`);
    }
    assert.match(admin, /httpsCallable\(cloudFunctions, "moderateAccount"\)/);
    assert.match(admin, /loadAccountAppeals/);
    assert.match(admin, /resolveAccountAppeal/);
    assert.match(functions, /exports\.moderateAccount/);
    assert.match(functions, /admin\.auth\(\)\.updateUser/);
    assert.match(functions, /status === "banned" \|\| status === "deactivated"/);
    assert.match(statusPage, /collection\(db, "accountAppeals"\)/);
    assert.match(statusPage, /Appeal this suspension/);

    assert.equal(normalizeAccountStatus({}), "active");
    assert.equal(normalizeAccountStatus({ accountStatus: "suspended" }), "suspended");
    assert.equal(normalizeAccountStatus({ banned: true, accountStatus: "active" }), "banned");
    assert.equal(accountStatusUrl("suspended"), "account-status.html?status=suspended");
});

test("admin exposes creator totals and daily post-performance reward review", () => {
    const admin = read("admin.html");
    assert.match(admin, /id="tab-creators"/);
    assert.match(admin, /id="creators-table"/);
    assert.match(admin, /Creator Stats & Daily Post Performance/);
    assert.match(admin, /function creatorStats\(userId\)/);
    assert.match(admin, /stats\.daily/);
    assert.match(admin, /openCreatorPerformance/);
    assert.match(admin, /openPayoutModal\('\$\{post\.id\}'/);
});

test("the wallet shows the top earner and every authored post's amount", () => {
    const earnings = read("earnings.html");
    assert.match(earnings, /id="top-earning-card"/);
    assert.match(earnings, /Top earning post/i);
    assert.match(earnings, /earningDifference/);
    assert.match(earnings, /filter\(d => d\.data\(\)\.postType !== "repost"\)/);
    assert.doesNotMatch(earnings, /filter\([^\n]+earning[^\n]+>\s*0/, "zero-earning posts remain visible");
    assert.match(earnings, /Not rewarded yet/);
    assert.match(earnings, /earnings\.html\?tab=revenue/);
});
