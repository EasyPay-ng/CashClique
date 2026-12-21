/*
 * Direct-download guards for <img>/<video>, plus the Save button inside the
 * image zoom modals.
 *
 * Two requirements are pinned here:
 *   1. a viewer must not be able to pull media through the browser's own
 *      affordances — the native controls' Download item (controlslist
 *      "nodownload"), the right-click "Save image/video as..." menus, and
 *      dragging media out of the page are removed on every surface,
 *   2. images and videos are still downloadable to the device through an
 *      explicit Save button — one on the post, and one inside the fullscreen
 *      photo view where the post's action row is hidden behind the modal.
 *
 * The guard ships twice by design: js/video-guard.js hardens the elements
 * the feed creates, and js/media-guard.js (loaded in <head> on every page,
 * like js/theme.js) installs the same delegated guard site-wide. Both are
 * exercised with fakes here; the pages are checked statically.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import vm from "node:vm";

import {
    preventDirectVideoDownload,
    preventDirectImageDownload,
    preventDirectMediaDownload,
    installMediaContextMenuGuard,
    installVideoContextMenuGuard
} from "../js/video-guard.js";
import {
    autoplayVideoHTML,
    playVideoInShell,
    primeAutoplayVideo
} from "../js/feed-media.js";

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");

/** Video double: records attributes, style props and listeners. */
function fakeVideo() {
    const listeners = {};
    const styleProps = {};
    return {
        attributes: {},
        styleProps,
        listeners,
        setAttribute(key, value) { this.attributes[key] = value; },
        // Closure, not `this`: setProperty is invoked on the style object.
        style: { setProperty(key, value) { styleProps[key] = value; } },
        addEventListener(type, handler) { (listeners[type] ||= []).push(handler); }
    };
}

function fireContextmenu(handler, target) {
    let prevented = false;
    handler({ target, preventDefault() { prevented = true; } });
    return prevented;
}

// ---------------------------------------------------------------------------
// js/video-guard.js unit behaviour
// ---------------------------------------------------------------------------

test("video guard: the element itself loses both download affordances", () => {
    const video = fakeVideo();

    const returned = preventDirectVideoDownload(video);

    assert.equal(returned, video, "the guard returns the element for chaining");
    assert.equal(video.attributes.controlslist, "nodownload",
        "the native controls offer no Download item");
    assert.equal(video.attributes.disablepictureinpicture, "",
        "picture-in-picture offers no download affordance either");
    assert.equal(video.styleProps["-webkit-touch-callout"], "none",
        "iOS long-press offers no Save to Photos");

    assert.equal(video.listeners.contextmenu.length, 1, "one contextmenu listener");
    assert.equal(fireContextmenu(video.listeners.contextmenu[0], video), true,
        "right-click 'Save video as...' is swallowed");
    assert.equal(fireContextmenu(video.listeners.dragstart[0], video), true,
        "dragging the video out of the page is swallowed");

    // Idempotent: a second pass must not stack listeners.
    preventDirectVideoDownload(video);
    assert.equal(video.listeners.contextmenu.length, 1, "still one listener");
    assert.equal(video.listeners.dragstart.length, 1, "still one dragstart listener");
});

test("video guard: a partial or missing element never breaks the page", () => {
    assert.equal(preventDirectVideoDownload(null), null);
    assert.equal(preventDirectVideoDownload(undefined), undefined);

    // No style, no addEventListener — only setAttribute: must not throw.
    const bare = { attributes: {}, setAttribute(key, value) { this.attributes[key] = value; } };
    assert.doesNotThrow(() => preventDirectVideoDownload(bare));
    assert.equal(bare.attributes.controlslist, "nodownload");

    // Nothing at all: must not throw.
    assert.doesNotThrow(() => preventDirectVideoDownload({}));

    // An event without preventDefault must not throw either.
    const video = fakeVideo();
    preventDirectVideoDownload(video);
    assert.doesNotThrow(() => video.listeners.contextmenu[0]({}));
});

test("video guard: one delegated document listener blocks only videos", () => {
    const listeners = {};
    const doc = {
        addEventListener(type, handler) { (listeners[type] ||= []).push(handler); }
    };

    assert.equal(installVideoContextMenuGuard(doc), true, "first install reports success");
    assert.equal(installVideoContextMenuGuard(doc), false, "second install is a no-op");
    assert.equal((listeners.contextmenu || []).length, 1, "exactly one delegated listener");

    const handler = listeners.contextmenu[0];
    const videoNode = { tagName: "VIDEO", closest: () => null };

    assert.equal(fireContextmenu(handler, videoNode), true,
        "right-click on a video is blocked");
    assert.equal(fireContextmenu(handler, { tagName: "DIV", closest: (sel) => sel === "img, video" ? videoNode : null }), true,
        "clicks that land inside a video (native controls) are blocked too");
    assert.equal(fireContextmenu(handler, { tagName: "A", closest: () => null }), false,
        "ordinary elements keep their context menu");
    assert.equal(fireContextmenu(handler, null), false,
        "an event without a target changes nothing");

    // Node has no global document: a null doc degrades to "not installed".
    assert.equal(installVideoContextMenuGuard(null), false);
});

// ---------------------------------------------------------------------------
// Image guard (js/video-guard.js): photos get the same treatment as videos
// ---------------------------------------------------------------------------

/** Image double: same shape as fakeVideo, plus a tagName and draggable. */
function fakeImage() {
    const listeners = {};
    const styleProps = {};
    return {
        tagName: "IMG",
        draggable: true,
        attributes: {},
        styleProps,
        listeners,
        setAttribute(key, value) { this.attributes[key] = value; },
        getAttribute() { return null; },
        style: { setProperty(key, value) { styleProps[key] = value; } },
        addEventListener(type, handler) { (listeners[type] ||= []).push(handler); },
        closest() { return null; }
    };
}

test("image guard: the element itself loses both browser save affordances", () => {
    const image = fakeImage();

    const returned = preventDirectImageDownload(image);

    assert.equal(returned, image, "the guard returns the element for chaining");
    assert.equal(image.draggable, false, "the image cannot be dragged out of the page");
    assert.equal(image.attributes.draggable, "false", "the attribute matches for older engines");
    assert.equal(image.styleProps["-webkit-touch-callout"], "none",
        "iOS long-press offers no Save to Photos");
    assert.equal(image.styleProps["-webkit-user-drag"], "none",
        "WebKit native image dragging is off");

    assert.equal(image.listeners.contextmenu.length, 1, "one contextmenu listener");
    assert.equal(fireContextmenu(image.listeners.contextmenu[0], image), true,
        "right-click 'Save image as...' is swallowed");
    assert.equal(fireContextmenu(image.listeners.dragstart[0], image), true,
        "dragging the image to a new tab/desktop is swallowed");

    // Idempotent: a second pass must not stack listeners.
    preventDirectImageDownload(image);
    assert.equal(image.listeners.contextmenu.length, 1, "still one listener");
    assert.equal(image.listeners.dragstart.length, 1, "still one dragstart listener");
});

test("image guard: a partial or missing element never breaks the page", () => {
    assert.equal(preventDirectImageDownload(null), null);
    assert.equal(preventDirectImageDownload(undefined), undefined);
    assert.doesNotThrow(() => preventDirectImageDownload({}));

    // No style, no addEventListener — only setAttribute: must not throw.
    const bare = { attributes: {}, setAttribute(key, value) { this.attributes[key] = value; } };
    assert.doesNotThrow(() => preventDirectImageDownload(bare));
    assert.equal(bare.attributes.draggable, "false");
});

test("media guard: preventDirectMediaDownload dispatches on the element kind", () => {
    const image = fakeImage();
    preventDirectMediaDownload(image);
    assert.equal(image.attributes.draggable, "false", "an <img> gets the image treatment");
    assert.equal(image.attributes.controlslist, undefined, "an <img> is not given video attributes");

    const video = fakeVideo();
    preventDirectMediaDownload(video);
    assert.equal(video.attributes.controlslist, "nodownload", "a video gets the video treatment");

    assert.equal(preventDirectMediaDownload(null), null);
});

test("media guard: the delegated installer blocks images and drags, and honours opt-outs", () => {
    const listeners = {};
    const doc = {
        addEventListener(type, handler) { (listeners[type] ||= []).push(handler); }
    };

    assert.equal(installMediaContextMenuGuard(doc), true, "first install reports success");
    assert.equal(installMediaContextMenuGuard(doc), false, "second install is a no-op");
    assert.equal(installVideoContextMenuGuard(doc), false, "the legacy alias shares the same installation");
    assert.equal((listeners.contextmenu || []).length, 1, "exactly one delegated contextmenu listener");
    assert.equal((listeners.dragstart || []).length, 1, "exactly one delegated dragstart listener");

    const onContextmenu = listeners.contextmenu[0];
    const onDragstart = listeners.dragstart[0];
    const imageNode = { tagName: "IMG", closest: (sel) => sel === "img, video" ? imageNode : null };
    const videoNode = { tagName: "VIDEO", closest: () => null };
    const optedOut = {
        tagName: "IMG",
        closest: (sel) => sel === "[data-cc-allow-direct-download]" ? optedOut : null
    };

    assert.equal(fireContextmenu(onContextmenu, imageNode), true,
        "right-click 'Save image as...' is blocked");
    assert.equal(fireContextmenu(onContextmenu, videoNode), true,
        "right-click 'Save video as...' is blocked");
    assert.equal(fireContextmenu(onDragstart, imageNode), true,
        "dragging an image out of the page is blocked");
    assert.equal(fireContextmenu(onDragstart, videoNode), true,
        "dragging a video out of the page is blocked");
    assert.equal(fireContextmenu(onContextmenu, { tagName: "P", closest: () => null }), false,
        "ordinary elements keep their context menu");
    assert.equal(fireContextmenu(onDragstart, { tagName: "DIV", closest: () => null }), false,
        "ordinary elements can still be dragged");
    assert.equal(fireContextmenu(onContextmenu, optedOut), false,
        "data-cc-allow-direct-download elements keep the browser menu");
    assert.equal(fireContextmenu(onContextmenu, null), false,
        "an event without a target changes nothing");

    // Node has no global document: a null doc degrades to "not installed".
    assert.equal(installMediaContextMenuGuard(null), false);
});

test("media guard: the site-wide script installs the same delegated guard", () => {
    const script = readFileSync(new URL("../js/media-guard.js", import.meta.url), "utf8");
    const listeners = {};
    const hardened = [];
    const doc = {
        readyState: "loading",
        addEventListener(type, handler) { (listeners[type] ||= []).push(handler); },
        querySelectorAll(selector) {
            assert.equal(selector, "img");
            return hardened;
        }
    };
    const existing = fakeImage();
    hardened.push(existing);

    vm.runInNewContext(script, { document: doc });

    assert.equal((listeners.DOMContentLoaded || []).length, 1,
        "the head script waits for the DOM before installing");
    listeners.DOMContentLoaded[0]();

    assert.equal((listeners.contextmenu || []).length, 1, "one delegated contextmenu listener");
    assert.equal((listeners.dragstart || []).length, 1, "one delegated dragstart listener");
    assert.equal(existing.draggable, false, "images already on the page are marked non-draggable");
    assert.equal(existing.attributes.draggable, "false");

    const onContextmenu = listeners.contextmenu[0];
    const imageNode = { tagName: "IMG", closest: (sel) => sel === "img, video" ? imageNode : null };
    assert.equal(fireContextmenu(onContextmenu, imageNode), true,
        "right-click 'Save image as...' is blocked site-wide");
    assert.equal(fireContextmenu(onContextmenu, { tagName: "A", closest: () => null }), false,
        "ordinary elements keep their context menu");

    // Running the script again (or the module installer) must not double up:
    // both share the document flags.
    assert.equal(installMediaContextMenuGuard(doc), false,
        "the module installer sees the site-wide installation");
});

// ---------------------------------------------------------------------------
// Feed players are hardened where they are created (js/feed-media.js)
// ---------------------------------------------------------------------------

function fakeFeedShell(dataset = {}) {
    return {
        dataset: Object.assign({}, dataset),
        innerHTML: "<span>shell</span>",
        children: [],
        removedAttributes: [],
        classList: {
            values: new Set(),
            add(name) { this.values.add(name); },
            contains(name) { return this.values.has(name); }
        },
        removeAttribute(name) { this.removedAttributes.push(name); },
        appendChild(child) { this.children.push(child); }
    };
}

function fakeFeedDocument() {
    return {
        created: [],
        createElement(tag) {
            const listeners = {};
            const styleProps = {};
            const element = {
                tag,
                attributes: {},
                styleProps,
                listeners,
                playCalls: 0,
                setAttribute(key, value) { this.attributes[key] = value; },
                // Closure, not `this`: setProperty runs on the style object.
                style: { setProperty(key, value) { styleProps[key] = value; } },
                addEventListener(type, handler) { (listeners[type] ||= []).push(handler); },
                play() { this.playCalls += 1; return { catch() {} }; }
            };
            this.created.push(element);
            return element;
        }
    };
}

const VIDEO_URL =
    "https://firebasestorage.googleapis.com/v0/b/cashclique-31718.firebasestorage.app" +
    "/o/videos%2Fu1%2Fclip.mp4?alt=media&token=1f9c5f2a";

test("feed media: a player created on tap is hardened with it", () => {
    const documentRef = fakeFeedDocument();
    const shell = fakeFeedShell({ videoSrc: VIDEO_URL, poster: "" });

    const video = playVideoInShell(shell, { document: documentRef });

    assert.equal(video.attributes.controlslist, "nodownload",
        "the created player has no native Download item");
    assert.equal(video.listeners.contextmenu.length, 1,
        "the created player swallows the context menu");
    assert.equal(video.controls, true, "playback controls themselves stay");
});

test("feed media: autoplaying ad clips are hardened too", () => {
    const documentRef = fakeFeedDocument();
    const video = documentRef.createElement("video");

    primeAutoplayVideo(video);

    assert.equal(video.attributes.controlslist, "nodownload");
    assert.equal(video.listeners.contextmenu.length, 1);

    const markup = autoplayVideoHTML({ videoUrl: VIDEO_URL, poster: "" });
    assert.match(markup, /controlslist="nodownload"/,
        "the ad markup itself carries the attribute before JS runs");
    assert.match(markup, /disablepictureinpicture/,
        "the ad markup also disables picture-in-picture");
    assert.match(markup, /ad-autoplay/, "the ad marker tests already rely on is kept");
});

test("feed media: lazy photo markup is not draggable out of the page", async () => {
    const { lazyImageFrameHTML } = await import("../js/feed-media.js");
    const markup = lazyImageFrameHTML(VIDEO_URL);
    assert.match(markup, /draggable="false"/,
        "feed photos cannot be dragged to a new tab or the desktop");
    assert.match(markup, /data-src=/, "the data-saver hold-back is kept");
});

// ---------------------------------------------------------------------------
// Page call sites
// ---------------------------------------------------------------------------

test("pages: every playback surface installs the guard", () => {
    const dashboard = read("dashboard.html");
    const postView = read("post-view.html");
    const dashboardxx = read("dashboardxx.html");

    for (const [name, source] of [["dashboard", dashboard], ["post view", postView], ["dashboardxx", dashboardxx]]) {
        assert.match(source, /from "\.\/js\/video-guard\.js"/,
            `${name} imports the shared guard module`);
        assert.match(source, /installMediaContextMenuGuard\(document\)/,
            `${name} installs the delegated media guard`);
    }

    // Pages that build the element by hand harden that exact element.
    assert.match(postView, /preventDirectImageDownload\(img\)/,
        "post view hardens the photo it creates");
    assert.match(postView, /preventDirectVideoDownload\(video\)/,
        "post view hardens the player it creates");
    const hardened = postView.indexOf("preventDirectVideoDownload(video)");
    const appended = postView.indexOf("mediaContainer.appendChild(video)");
    assert.ok(hardened !== -1 && appended !== -1 && hardened < appended,
        "post view hardens the player before it enters the DOM");

    assert.match(dashboardxx, /if \(isVideo && media\) preventDirectVideoDownload\(media\)/,
        "dashboardxx hardens video items when their events are attached");
    assert.match(dashboardxx, /if \(!isVideo && media\) preventDirectImageDownload\(media\)/,
        "dashboardxx hardens photo items when their events are attached");

    // The feed surfaces go through js/feed-media.js, which hardens on create.
    assert.match(dashboard, /from "\.\/js\/feed-media\.js"/,
        "dashboard plays video through the shared feed helper");
});

test("pages: static video previews opt out of the native Download item", () => {
    assert.match(read("post.html"),
        /<video id="video-preview" controls controlslist="nodownload">/,
        "the upload preview has no Download item");

    assert.match(read("create-opportunities.html"),
        /<video id="ad-video-preview-el" controls muted playsinline controlslist="nodownload">/,
        "the ad upload preview has no Download item");

    const adminOpps = read("admin-opportunities.html");
    const hardened = (adminOpps.match(/controlslist="nodownload"/g) || []).length;
    assert.ok(hardened >= 2, `both admin campaign videos are hardened, found ${hardened}`);
});

test("pages: every page loads the site-wide media guard in <head>", () => {
    const root = new URL("../", import.meta.url);
    for (const name of readdirSync(root).filter((entry) => entry.endsWith(".html"))) {
        const html = readFileSync(new URL(name, root), "utf8");
        const guardIndex = html.indexOf('<script src="js/media-guard.js"></script>');
        assert.ok(guardIndex > 0, `${name}: loads js/media-guard.js`);
        assert.ok(guardIndex < html.indexOf("</head>"), `${name}: guard loads early, before the body renders`);
        assert.ok(guardIndex > html.indexOf('<script src="js/theme.js">'),
            `${name}: guard follows the theme bootstrap`);
    }
});

test("pages: no surface opens the raw media URL in a new tab", () => {
    const adminOpps = read("admin-opportunities.html");
    assert.doesNotMatch(adminOpps, /window\.open\('\$\{c\.flyer\}'/,
        "admin flyers open the in-page review, not the raw flyer URL");
    assert.match(adminOpps, /onclick="handleAction\('review','\$\{c\.id\}'\)"/,
        "tapping an admin flyer thumb opens the review view");
});

// ---------------------------------------------------------------------------
// Save buttons: on the post, and inside the fullscreen photo view
// ---------------------------------------------------------------------------

test("pages: the post itself keeps a Save-to-device action", () => {
    const dashboard = read("dashboard.html");
    const postView = read("post-view.html");
    const dashboardxx = read("dashboardxx.html");

    assert.match(dashboard, /class="action-item save-media"/,
        "dashboard feed rows offer Save");
    assert.match(postView, /id="save-action"/,
        "the post detail view offers Save");
    assert.match(dashboardxx, /data-download=/,
        "dashboardxx action rail offers Save");
});

test("pages: the fullscreen photo view carries its own Save button", () => {
    for (const page of ["dashboard.html", "post-view.html"]) {
        const source = read(page);

        assert.match(source, /id="modal-download"/,
            `${page}: the zoom modal has a download button`);
        assert.match(source, /onclick="event\.stopPropagation\(\); downloadModalImage\(\)"/,
            `${page}: clicking Save does not close the modal`);
        assert.match(source, /window\.downloadModalImage = async function/,
            `${page}: the button has a handler`);

        // The handler reuses the shared watermarked flow — same calls the
        // SAVE-TO-DEVICE section uses, with cancellation support.
        const start = source.indexOf("window.downloadModalImage");
        assert.ok(start !== -1, `${page}: handler found`);
        const handler = source.slice(start, start + 1600);
        assert.match(handler, /createWatermarkedJpeg/,
            `${page}: the modal save watermarks the photo`);
        assert.match(handler, /downloadBlob\(saved\.blob, saved\.filename\)/,
            `${page}: only the prepared blob is downloaded`);
        assert.match(handler, /isCancelled: \(\) => dlState\.cancel/,
            `${page}: the modal save is cancellable`);
    }
});

test("pages: the save progress overlay renders above the open photo modal", () => {
    for (const page of ["dashboard.html", "post-view.html"]) {
        const source = read(page);
        const overlay = source.match(/\.sv-overlay\{[^}]*z-index:(\d+)/);
        const modal = source.match(/\.media-modal\{[^}]*z-index:(\d+)/);
        assert.ok(overlay && modal, `${page}: both z-indexes declared`);
        assert.ok(Number(overlay[1]) > Number(modal[1]),
            `${page}: sv-overlay (${overlay[1]}) must stack above media-modal (${modal[1]})`);
    }
});

test("my-content: grid taps open post view with the parameter it reads", () => {
    const myContent = read("my-content.html");
    const postView = read("post-view.html");

    assert.match(postView, /urlParams\.get\('postId'\)/,
        "post view reads the postId parameter");
    assert.match(myContent, /post-view\.html\?postId=/,
        "my-content links with postId");
    assert.doesNotMatch(myContent, /post-view\.html\?id=/,
        "the old id= link is gone");
});
