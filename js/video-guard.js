/*
 * Blocks the browser's own "save this media" affordances.
 *
 * CashClique media may only leave the site through the Save buttons
 * (js/media-save.js, which watermarks photos). The browser offers several
 * unsupervised ways around that, and this module removes the ordinary ones:
 *   - the native video controls' Download item (Chromium), removed with the
 *     `controlslist="nodownload"` attribute, plus its WebKit CSS equivalent;
 *   - the right-click "Save video/image as..." menus, suppressed with a
 *     contextmenu listener on the element and, as a backstop, one delegated
 *     listener per document so media created later (or rendered from markup
 *     strings) is covered too;
 *   - dragging an image/video out of the page (to the desktop, a new tab or
 *     another app), suppressed with `draggable=false` and a delegated
 *     dragstart listener;
 *   - the iOS long-press callout ("Save to Photos"), suppressed with
 *     `-webkit-touch-callout: none` (assets/theme.css does the same for any
 *     element this module never touches).
 *
 * One document-level installer (installMediaContextMenuGuard) covers the
 * whole page, including feed media rendered from markup strings. The
 * lightweight js/media-guard.js script installs the same delegated guard on
 * every page from <head>; the two share their document flags so the module
 * installer becomes a no-op wherever the site-wide script already ran.
 *
 * An element (or ancestor) carrying `data-cc-allow-direct-download` opts out
 * — reserved for future surfaces that genuinely need the browser menu.
 *
 * This is UI hardening, not a security boundary: the Storage URLs are still
 * delivered to the browser in order to display the media. It removes the
 * browser's download affordances so saving goes through the provided
 * buttons, which is the behaviour this module exists to enforce.
 *
 * Kept dependency-free and DOM-light so it can be unit tested in Node.
 */

const VIDEO_ELEMENT_FLAG = "__ccNoDownloadGuard";
const IMAGE_ELEMENT_FLAG = "__ccNoImageDownloadGuard";
const DOCUMENT_FLAG = "__ccMediaContextMenuGuard";
const LEGACY_DOCUMENT_FLAG = "__ccVideoContextMenuGuard";
const ALLOW_ATTRIBUTE = "data-cc-allow-direct-download";

function allowsDirectDownload(node) {
    if (!node) return false;
    try {
        if (typeof node.closest === "function" && node.closest(`[${ALLOW_ATTRIBUTE}]`)) return true;
        if (typeof node.getAttribute === "function" && node.getAttribute(ALLOW_ATTRIBUTE) !== null) return true;
    } catch (_) {
        // A hostile/broken node keeps its context menu rather than breaking.
    }
    return false;
}

function mediaAncestor(node) {
    if (!node) return null;
    try {
        if (typeof node.closest === "function") {
            const found = node.closest("img, video");
            if (found) return found;
        }
    } catch (_) {
        // Fall through to the tag-name check below.
    }
    const tagName = String(node.tagName || "").toLowerCase();
    return tagName === "img" || tagName === "video" ? node : null;
}

function blockMediaEvent(event) {
    const node = event && event.target;
    if (!node || !mediaAncestor(node) || allowsDirectDownload(node)) return;
    if (typeof event.preventDefault === "function") event.preventDefault();
}

/**
 * Harden one <video>: no Download item in the native controls, no PiP
 * download affordance, no right-click save menu, no iOS long-press callout.
 * Idempotent, never throws, and returns the element for chaining.
 */
export function preventDirectVideoDownload(video) {
    if (!video || allowsDirectDownload(video)) return video;
    try {
        if (typeof video.setAttribute === "function") {
            // controlsList itself is a read-only DOMTokenList: set the attribute.
            video.setAttribute("controlslist", "nodownload");
            video.setAttribute("disablepictureinpicture", "");
        }
        try { video.disablePictureInPicture = true; } catch (_) { /* read-only in some embeds */ }
        if (video.style && typeof video.style.setProperty === "function") {
            // iOS otherwise offers "Save to Photos" on a long press.
            video.style.setProperty("-webkit-touch-callout", "none");
        }
        if (typeof video.addEventListener === "function" && !video[VIDEO_ELEMENT_FLAG]) {
            video[VIDEO_ELEMENT_FLAG] = true;
            video.addEventListener("contextmenu", (event) => {
                if (event && typeof event.preventDefault === "function") event.preventDefault();
            });
            video.addEventListener("dragstart", (event) => {
                if (event && typeof event.preventDefault === "function") event.preventDefault();
            });
        }
    } catch (_) {
        // Never let the guard break playback.
    }
    return video;
}

/**
 * Harden one <img>: not draggable out of the page, no right-click
 * "Save image as...", no iOS long-press callout. Downloads go through the
 * Save buttons (which watermark the photo). Idempotent, never throws, and
 * returns the element for chaining.
 */
export function preventDirectImageDownload(image) {
    if (!image || allowsDirectDownload(image)) return image;
    try {
        try { image.draggable = false; } catch (_) { /* read-only attribute */ }
        if (typeof image.setAttribute === "function") {
            image.setAttribute("draggable", "false");
        }
        if (image.style && typeof image.style.setProperty === "function") {
            // iOS long-press callout + WebKit native image dragging.
            image.style.setProperty("-webkit-touch-callout", "none");
            image.style.setProperty("-webkit-user-drag", "none");
        }
        if (typeof image.addEventListener === "function" && !image[IMAGE_ELEMENT_FLAG]) {
            image[IMAGE_ELEMENT_FLAG] = true;
            image.addEventListener("contextmenu", (event) => {
                if (event && typeof event.preventDefault === "function") event.preventDefault();
            });
            image.addEventListener("dragstart", (event) => {
                if (event && typeof event.preventDefault === "function") event.preventDefault();
            });
        }
    } catch (_) {
        // Never let the guard break rendering.
    }
    return image;
}

/**
 * Harden whichever media element this is: images get the image treatment,
 * everything else is treated as a video (the historical default for the
 * tag-less doubles the feed helpers and tests create).
 */
export function preventDirectMediaDownload(element) {
    if (!element) return element;
    const tagName = String(element.tagName || element.tag || "").toLowerCase();
    return tagName === "img"
        ? preventDirectImageDownload(element)
        : preventDirectVideoDownload(element);
}

/**
 * One document-level guard: right-clicking (or dragging) any <img>/<video>
 * — including clicks on native controls, whose events retarget to the
 * element — opens no menu and starts no drag. Media rendered later from
 * markup strings is covered because the listeners are delegated.
 * Idempotent — returns false when already installed on this document
 * (including by js/media-guard.js, which shares these flags).
 */
export function installMediaContextMenuGuard(doc) {
    const target = doc || (typeof document !== "undefined" ? document : null);
    if (!target || typeof target.addEventListener !== "function") return false;
    if (target[DOCUMENT_FLAG] || target[LEGACY_DOCUMENT_FLAG]) return false;
    target[DOCUMENT_FLAG] = true;
    target[LEGACY_DOCUMENT_FLAG] = true;
    target.addEventListener("contextmenu", blockMediaEvent);
    target.addEventListener("dragstart", blockMediaEvent);
    return true;
}

/**
 * Backwards-compatible name: previously this installed a video-only guard,
 * now it installs the full media guard above. Existing call sites keep
 * working and gain image protection.
 */
export function installVideoContextMenuGuard(doc) {
    return installMediaContextMenuGuard(doc);
}
