/*
 * Site-wide browser-download guard. Loaded in <head> on every page next to
 * js/theme.js, so the protection does not depend on each page remembering to
 * import the ES module in js/video-guard.js.
 *
 * It installs two delegated document listeners:
 *   - contextmenu: right-clicking any <img>/<video> (including native video
 *     controls) opens no "Save image/video as..." menu;
 *   - dragstart: media cannot be dragged out of the page into a new tab,
 *     the desktop or another app.
 * Because the listeners are delegated, media rendered later from markup
 * strings is covered automatically. Images already in the document are also
 * marked draggable=false.
 *
 * Saving media to the device stays available through the on-page Save
 * buttons (js/media-save.js, which watermarks photos). An element or
 * ancestor carrying `data-cc-allow-direct-download` opts out.
 *
 * This mirrors the delegated half of js/video-guard.js (the two share
 * document flags, so whichever installs first wins and the other no-ops).
 * It cannot be an ES module: <head> scripts that must run on every page,
 * including pages with no module script, follow the classic theme.js
 * pattern. The long-press callout is handled in assets/theme.css.
 *
 * Deliberately dependency-free and defensive: a missing/broken DOM node
 * must never break the page.
 */
(() => {
    const DOCUMENT_FLAG = "__ccMediaContextMenuGuard";
    const LEGACY_DOCUMENT_FLAG = "__ccVideoContextMenuGuard";
    const ALLOW_ATTRIBUTE = "data-cc-allow-direct-download";

    function allowsDirectDownload(node) {
        if (!node) return false;
        try {
            if (typeof node.closest === "function" && node.closest("[" + ALLOW_ATTRIBUTE + "]")) return true;
            if (typeof node.getAttribute === "function" && node.getAttribute(ALLOW_ATTRIBUTE) !== null) return true;
        } catch (_) {
            // Keep the menu rather than break the page.
        }
        return false;
    }

    function isMediaNode(node) {
        if (!node) return false;
        try {
            if (typeof node.closest === "function" && node.closest("img, video")) return true;
        } catch (_) {
            // Fall through to the tag-name check.
        }
        const tagName = String(node.tagName || "").toLowerCase();
        return tagName === "img" || tagName === "video";
    }

    function blockMediaEvent(event) {
        const node = event && event.target;
        if (!node || !isMediaNode(node) || allowsDirectDownload(node)) return;
        if (typeof event.preventDefault === "function") event.preventDefault();
    }

    function hardenExistingImages(doc) {
        let images = [];
        try {
            images = typeof doc.querySelectorAll === "function" ? doc.querySelectorAll("img") : [];
        } catch (_) {
            return;
        }
        for (const image of images) {
            if (!image || allowsDirectDownload(image)) continue;
            try { image.draggable = false; } catch (_) { /* read-only attribute */ }
            try {
                if (typeof image.setAttribute === "function") image.setAttribute("draggable", "false");
            } catch (_) { /* ignore */ }
        }
    }

    function install(doc) {
        const target = doc || (typeof document !== "undefined" ? document : null);
        if (!target || typeof target.addEventListener !== "function") return false;
        if (target[DOCUMENT_FLAG] || target[LEGACY_DOCUMENT_FLAG]) return false;
        target[DOCUMENT_FLAG] = true;
        target[LEGACY_DOCUMENT_FLAG] = true;
        target.addEventListener("contextmenu", blockMediaEvent);
        target.addEventListener("dragstart", blockMediaEvent);
        hardenExistingImages(target);
        return true;
    }

    if (typeof document === "undefined") return;
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", () => install(document), { once: true });
    } else {
        install(document);
    }
})();
