/*
 * Blocks the browser's own "save this video" affordances.
 *
 * Two things let a viewer grab a clip without the Save button:
 *   - the native controls' Download item (Chromium), removed with the
 *     `controlslist="nodownload"` attribute;
 *   - the right-click "Save video as..." menu, suppressed with a
 *     contextmenu listener on the element and, as a backstop, one
 *     delegated listener per document so videos created later (or
 *     rendered from markup strings) are covered too.
 *
 * This is UI hardening, not a security boundary: it removes the ordinary
 * browser affordances, while the supported path stays the Save button
 * (js/media-save.js). Images are untouched here — the Save button
 * watermarks them, and gating right-click on photos is not what this
 * module is for.
 *
 * Kept dependency-free and DOM-light so it can be unit tested in Node.
 */

const ELEMENT_FLAG = "__ccNoDownloadGuard";
const DOCUMENT_FLAG = "__ccVideoContextMenuGuard";

/**
 * Harden one <video>: no Download item in the native controls, no
 * right-click save menu, no iOS long-press callout. Idempotent, never
 * throws, and returns the element for chaining.
 */
export function preventDirectVideoDownload(video) {
    if (!video) return video;
    try {
        if (typeof video.setAttribute === "function") {
            // controlsList itself is a read-only DOMTokenList: set the attribute.
            video.setAttribute("controlslist", "nodownload");
        }
        if (video.style && typeof video.style.setProperty === "function") {
            // iOS otherwise offers "Save to Photos" on a long press.
            video.style.setProperty("-webkit-touch-callout", "none");
        }
        if (typeof video.addEventListener === "function" && !video[ELEMENT_FLAG]) {
            video[ELEMENT_FLAG] = true;
            video.addEventListener("contextmenu", (event) => {
                if (event && typeof event.preventDefault === "function") event.preventDefault();
            });
        }
    } catch (_) {
        // Never let the guard break playback.
    }
    return video;
}

/**
 * One document-level context-menu guard: right-clicking any <video>
 * (including clicks on native controls, whose events retarget to the
 * element) opens no menu. Idempotent — returns false when already
 * installed on this document.
 */
export function installVideoContextMenuGuard(doc) {
    const target = doc || (typeof document !== "undefined" ? document : null);
    if (!target || typeof target.addEventListener !== "function") return false;
    if (target[DOCUMENT_FLAG]) return false;
    target[DOCUMENT_FLAG] = true;
    target.addEventListener("contextmenu", (event) => {
        const node = event && event.target;
        if (!node) return;
        const tagName = String(node.tagName || "").toLowerCase();
        const insideVideo = typeof node.closest === "function" && node.closest("video");
        if (tagName === "video" || insideVideo) {
            if (typeof event.preventDefault === "function") event.preventDefault();
        }
    });
    return true;
}
