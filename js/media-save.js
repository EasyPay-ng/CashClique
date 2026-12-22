/*
 * Shared "Save to device" plumbing for CashClique.
 *
 * Rules this module enforces for every page that uses it:
 *   - Saved photos are re-encoded as a new JPEG with the CashClique mark
 *     burned in, from an origin-clean blob: URL, so canvas.toBlob() succeeds
 *     and the watermark cannot be stripped by CORS.
 *   - Saved videos keep their original bytes, format, quality and audio. No
 *     watermarking, playback, canvas or MediaRecorder support is required.
 *   - Bytes are fetched directly from the Storage URL. This app does not
 *     deploy Cloud Functions, so there is no downloadMedia proxy to fall
 *     back to: the bucket must send CORS headers for fetch() to read the
 *     bytes (storage.cors.json, applied once with `npm run storage:cors`).
 *     When reading the bytes is blocked anyway, the Save buttons fall back
 *     in two steps: downloadOriginalViaAttachment() flips the object's
 *     contentDisposition metadata to attachment (Storage serves token
 *     URLs inline and ignores the response-content-disposition override,
 *     but honours the object's own metadata) and loads it in a hidden
 *     iframe, which browsers then download straight away - no new tab.
 *     If the flip is refused, openOriginalInNewTab() opens the original
 *     in a new tab, with a toast saying so.
 */

import {
    APP_NAME,
    SITE_LOGO_URL,
    drawCenterGhost,
    drawCornerMark,
    getWatermarkMark,
    loadImageElement
} from "./watermark.js";

export {
    APP_NAME,
    SITE_LOGO_URL,
    getWatermarkMark
};

// Legacy downloadMedia proxy endpoint. This deployment does not use Cloud
// Functions, so the app never calls it; the constant and buildProxyUrl()
// remain only for tools/watermark-demo.html, which pings the proxy when
// testing the fetch chain.
export const MEDIA_PROXY_URL = "https://us-central1-cashclique-31718.cloudfunctions.net/downloadMedia";

export const PROJECT_STORAGE_BUCKET = "cashclique-31718.firebasestorage.app";

const FETCH_TIMEOUT_MS = 240000;
const STORAGE_HOSTS = ["firebasestorage.googleapis.com", "storage.googleapis.com"];

/** Error type carrying a message that is safe to show the user. */
export class MediaSaveError extends Error {
    constructor(kind, message, options = {}) {
        super(message);
        this.name = "MediaSaveError";
        this.kind = kind || "failed";
        this.userMessage = options.userMessage || friendlyMessage(this.kind, message);
        this.details = options.details || "";
        if (options.cause !== undefined) this.cause = options.cause;
        if (this.kind === "cancelled") this.cancelled = true;
    }
}

const USER_MESSAGES = {
    cancelled: "Save cancelled",
    unsupported: "This browser cannot save a watermarked copy. Please update your browser and try again.",
    network: "Could not download this media. Check your connection and try again.",
    render: "Could not add the CashClique watermark. Please try again.",
    empty: "This media file is empty.",
    tainted: "This media is blocked by cross-origin restrictions and cannot be watermarked."
};

function friendlyMessage(kind, fallback) {
    return USER_MESSAGES[kind] || fallback || "Could not save this media. Please try again.";
}

/** Normalise anything thrown along the way into a MediaSaveError. */
export function toMediaSaveError(error) {
    if (error instanceof MediaSaveError) return error;
    const kind = (error && error.kind) || (error && error.cancelled ? "cancelled" : "failed");
    if (kind === "cancelled") return new MediaSaveError("cancelled", "Save cancelled", { cause: error });
    const isSecurity = error && (error.name === "SecurityError" || /tainted|origin-clean|cross-origin/i.test(String(error && error.message)));
    const resolvedKind = isSecurity ? "tainted" : kind;
    return new MediaSaveError(resolvedKind, (error && error.message) || "Could not save this media", {
        userMessage: USER_MESSAGES[resolvedKind],
        cause: error
    });
}

function guessMimeFromName(filename) {
    const ext = String(filename || "").split(".").pop().toLowerCase();
    if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
    if (ext === "png") return "image/png";
    if (ext === "webp") return "image/webp";
    if (ext === "gif") return "image/gif";
    if (ext === "mp4" || ext === "m4v") return "video/mp4";
    if (ext === "webm") return "video/webm";
    if (ext === "mov") return "video/quicktime";
    if (ext === "mkv") return "video/x-matroska";
    return "";
}

function typedBlob(blob, filename) {
    if (!blob) return blob;
    if (blob.type) return blob;
    const type = guessMimeFromName(filename);
    return type ? new Blob([blob], { type }) : blob;
}

function asNamedFile(blob, filename) {
    const typed = typedBlob(blob, filename);
    if (typeof File !== "function") return typed;
    try {
        return new File([typed], filename, {
            type: typed.type || guessMimeFromName(filename) || "application/octet-stream"
        });
    } catch (error) {
        return typed;
    }
}

function canShareFile(file) {
    try {
        return typeof navigator !== "undefined"
            && typeof navigator.share === "function"
            && typeof navigator.canShare === "function"
            && navigator.canShare({ files: [file] });
    } catch (error) {
        return false;
    }
}

function triggerAnchorDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url; // blob: URL only - never the Firebase Storage URL
    anchor.download = filename;
    anchor.rel = "noopener";
    anchor.style.display = "none";
    if (typeof anchor.setAttribute === "function") {
        anchor.setAttribute("download", filename);
    }
    document.body.appendChild(anchor);
    try {
        if (typeof anchor.click === "function") anchor.click();
        else if (typeof document.createEvent === "function") {
            const event = document.createEvent("MouseEvents");
            event.initMouseEvent("click", true, true, window, 0, 0, 0, 0, 0, false, false, false, false, 0, null);
            anchor.dispatchEvent(event);
        }
    } finally {
        // Release the object URL even when the click itself failed, so a
        // blocked anchor never leaves the URL (or the anchor) dangling.
        setTimeout(() => {
            URL.revokeObjectURL(url);
            if (typeof anchor.remove === "function") anchor.remove();
        }, 60000);
    }
    return filename;
}

/**
 * True for iPhone/iPad browsers, where a blob: <a download> click does not
 * save a file (Safari opens a preview instead and ignores `download`).
 * iPadOS 13+ sends a desktop Mac user agent, but no Mac has a touchscreen,
 * so Macintosh + multi-touch support identifies it.
 */
export function isIosLikeBrowser(nav) {
    const candidate = nav || (typeof navigator !== "undefined" ? navigator : null);
    if (!candidate) return false;
    try {
        const ua = String(candidate.userAgent || "");
        if (/iPad|iPhone|iPod/i.test(ua)) return true;
        return /Macintosh/i.test(ua) && Number(candidate.maxTouchPoints || 0) > 1;
    } catch (error) {
        return false;
    }
}

/**
 * Save a Blob. Never used with a media URL.
 *
 * The Save button must download the file. On desktop browsers and Android
 * Chrome the classic blob: anchor download does exactly that — even after
 * the media has finished fetching — so it is used first; opening a share
 * sheet there made saves look broken ("I tapped Save and nothing
 * downloaded"). iOS Safari is the exception: it ignores `download` on
 * blob: URLs, so there the native file-share sheet is the save path.
 * If the share request is rejected because the original tap's activation
 * expired while the file was fetching (NotAllowedError), fall back to the
 * blob: anchor, which on iOS at least opens the file where it can be
 * saved from. An explicit AbortError is treated as the person's
 * cancellation, not as a request to start another save.
 *
 * @returns {string|Promise<string>} The filename, waiting for native sharing
 *          when the browser supports that API.
 */
export function downloadBlob(blob, filename) {
    if (!blob || !blob.size) {
        throw new MediaSaveError("empty", "There is nothing to download");
    }
    const safeName = sanitizeFilename(filename) || "cashclique-media";
    const file = asNamedFile(blob, safeName);
    if (typeof navigator !== "undefined" && typeof navigator.msSaveOrOpenBlob === "function") {
        navigator.msSaveOrOpenBlob(file, safeName);
        return safeName;
    }

    const shareFile = () => {
        const useDownloadFallback = (error) => {
            // AbortError means the person explicitly dismissed the share sheet;
            // do not unexpectedly start a second save action. NotAllowedError
            // is different: browsers commonly raise it after the file has
            // finished fetching and the original tap's activation has expired.
            if (error && error.name === "AbortError") {
                throw new MediaSaveError("cancelled", "Share cancelled", { cause: error });
            }
            console.warn("[CashClique] file share failed; falling back to a blob download:", error);
            return triggerAnchorDownload(file, safeName);
        };

        let shared;
        try {
            shared = navigator.share({ files: [file], title: APP_NAME, text: safeName });
        } catch (error) {
            return useDownloadFallback(error);
        }
        if (shared && typeof shared.then === "function") {
            return Promise.resolve(shared)
                .then(() => safeName)
                .catch(useDownloadFallback);
        }
        return safeName;
    };

    if (isIosLikeBrowser()) {
        return canShareFile(file) ? shareFile() : triggerAnchorDownload(file, safeName);
    }

    try {
        return triggerAnchorDownload(file, safeName);
    } catch (error) {
        // Some in-app webviews swallow anchor downloads entirely. The share
        // sheet is the last resort there; otherwise surface the failure.
        if (canShareFile(file)) return shareFile();
        throw error;
    }
}

export function sanitizeFilename(filename) {
    return String(filename || "")
        .replace(/[\\/:*?"<>|\r\n]+/g, "_")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 180);
}

export function mediaFilename(id, extension) {
    const safeId = String(id || "").replace(/[^A-Za-z0-9_-]+/g, "") || String(Date.now());
    const ext = String(extension || "jpg").replace(/[^A-Za-z0-9]+/g, "") || "jpg";
    return `cashclique_${safeId}.${ext}`;
}

/** True for Firebase Storage / Google Cloud Storage download URLs. */
export function isStorageDownloadUrl(href) {
    try {
        const url = new URL(href, window.location.href);
        if (url.protocol !== "https:" && url.protocol !== "http:") return false;
        const host = url.hostname.toLowerCase();
        if (host === PROJECT_STORAGE_BUCKET) return true;
        return STORAGE_HOSTS.indexOf(host) !== -1 ||
            host.endsWith(".firebasestorage.app") ||
            host.endsWith(".storage.googleapis.com") ||
            host.endsWith(".firebasestorage.googleapis.com");
    } catch (error) {
        return false;
    }
}

export function buildProxyUrl(href, filename) {
    const proxy = new URL(MEDIA_PROXY_URL);
    proxy.searchParams.set("url", String(href));
    const safeName = sanitizeFilename(filename);
    if (safeName) proxy.searchParams.set("filename", safeName);
    return proxy.toString();
}

/**
 * The Storage URL with download-forcing response overrides. Note:
 * Firebase Storage ignores these overrides on its tokenized download
 * URLs (verified) - they only help on hosts that honour them. For real
 * forced downloads of Storage files, downloadOriginalViaAttachment()
 * flips the object's contentDisposition metadata instead. Returns ""
 * for anything that is not a Storage download URL.
 */
export function directAttachmentUrl(href, filename) {
    if (!isStorageDownloadUrl(href)) return "";
    try {
        const base = typeof window !== "undefined" && window.location ? window.location.href : undefined;
        const url = new URL(href, base);
        const safeName = sanitizeFilename(filename) || "cashclique-video.mp4";
        url.searchParams.set("response-content-disposition", `attachment; filename="${safeName}"`);
        const type = guessMimeFromName(safeName);
        if (type) url.searchParams.set("response-content-type", type);
        return url.toString();
    } catch (error) {
        return "";
    }
}

/**
 * Last-resort save used by the Save buttons when reading the media bytes
 * failed (for example the bucket sends no CORS headers and this
 * deployment has no proxy function to read them through). Opens the
 * original file in a new tab, where the browser's own controls can save
 * or download it. The attachment-disposition URL is used where a browser
 * honours it (the file then downloads directly); Firebase Storage itself
 * serves it inline, in which case the tab simply shows/plays the file.
 * The Save buttons toast that honestly instead of claiming a save that
 * did not happen. Triggered only from the explicit Save button; returns
 * the filename, or null when the source is not a Storage URL or the
 * click itself failed.
 */
export function openOriginalInNewTab(src, id = "", kind = "video") {
    const extension = kind === "photo" ? imageExtensionFromUrl(src) : videoExtensionFromUrl(src);
    const filename = mediaFilename(id, extension);
    const url = directAttachmentUrl(src, filename);
    if (!url) return null;
    try {
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
        anchor.download = filename;
        document.body.appendChild(anchor);
        try {
            anchor.click();
        } finally {
            if (typeof anchor.remove === "function") anchor.remove();
        }
        return filename;
    } catch (error) {
        console.warn("[CashClique] opening the original media failed:", error);
        return null;
    }
}

/**
 * Straight-download fallback used by the Save buttons when reading the
 * media bytes failed (for example the bucket sends no CORS headers and
 * this deployment has no proxy function to read them through).
 *
 * Firebase Storage serves token download URLs inline and ignores the
 * response-content-disposition override, so an iframe or link alone just
 * renders the file invisibly or in a tab. But the object's own
 * contentDisposition metadata IS honoured: the page-supplied
 * `forceAttachmentDisposition(src, filename)` flips it to attachment
 * (needs write permission on the object), after which loading the URL
 * in a hidden iframe makes the browser download instead of display -
 * no new tab, no in-memory copy of a large video. Resolves with the
 * filename only once the flip succeeded and the download was triggered;
 * resolves null when the source is not a Storage URL, no flipper was
 * supplied, or the flip was refused (the caller then falls back to
 * openOriginalInNewTab). Triggered only from the explicit Save button.
 */
export async function downloadOriginalViaAttachment(src, id = "", kind = "video", forceAttachmentDisposition) {
    const extension = kind === "photo" ? imageExtensionFromUrl(src) : videoExtensionFromUrl(src);
    const filename = mediaFilename(id, extension);
    const url = directAttachmentUrl(src, filename);
    if (!url) return null;
    let frame = null;
    try {
        if (typeof forceAttachmentDisposition !== "function") return null;
        const flipped = await forceAttachmentDisposition(src, filename);
        if (!flipped) return null;
        frame = document.createElement("iframe");
        frame.style.display = "none";
        frame.style.width = "0";
        frame.style.height = "0";
        if (typeof frame.setAttribute === "function") frame.setAttribute("aria-hidden", "true");
        frame.src = url;
        document.body.appendChild(frame);
        // Give the browser time to start the download before removing the
        // frame; removing it immediately can cancel the save in some
        // browsers. The frame is invisible and inert meanwhile.
        setTimeout(() => {
            if (frame && typeof frame.remove === "function") frame.remove();
        }, 60000);
        return filename;
    } catch (error) {
        console.warn("[CashClique] attachment download fallback failed:", error);
        if (frame && typeof frame.remove === "function") {
            try { frame.remove(); } catch (_) { /* already gone */ }
        }
        return null;
    }
}

function imageExtensionFromUrl(src) {
    try {
        const path = decodeURIComponent(new URL(src).pathname);
        const match = path.match(/\.(jpe?g|png|webp|gif|avif|bmp)$/i);
        return match ? match[1].toLowerCase() : "jpg";
    } catch (_) {
        return "jpg";
    }
}

/**
 * Fetch media bytes directly from the media URL.
 * Resolves with `{ blob, contentType, viaProxy: false }` (the field is kept
 * for callers that used to distinguish proxy responses); rejects with
 * MediaSaveError when the fetch fails (the caller shows a toast and stays
 * on the page). No proxy attempt: this deployment has no Cloud Functions,
 * so calling downloadMedia would only add a failing request.
 */
export async function fetchMediaBlob(href, options = {}) {
    const { isCancelled = () => false, timeoutMs = FETCH_TIMEOUT_MS } = options;
    if (!href) throw new MediaSaveError("network", "No media URL to download");
    if (isCancelled()) throw new MediaSaveError("cancelled", "Save cancelled");

    // One retry for network-level failures (fetch() rejects with a
    // TypeError on a dropped connection or a CORS block): connections on
    // mobile networks blip often enough that an immediate second try
    // turns many would-be errors into successful saves. HTTP responses
    // (404, 500, …) are definitive answers and are not retried, and a
    // CORS block simply fails twice, fast.
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
        if (isCancelled()) throw new MediaSaveError("cancelled", "Save cancelled");
        try {
            const result = await fetchOnce(href, { timeoutMs, isCancelled });
            return {
                blob: result.blob,
                contentType: result.contentType,
                viaProxy: false
            };
        } catch (error) {
            if (error instanceof MediaSaveError && error.kind === "cancelled") throw error;
            lastError = error;
            const networkLevel = error && (error.name === "TypeError" || error instanceof TypeError);
            if (!networkLevel) break;
            if (attempt === 0) console.warn("[CashClique] media fetch failed, retrying once:", error);
        }
    }

    const reason = (lastError && lastError.message) || String(lastError || "unknown error");
    console.warn("[CashClique] media fetch failed:", lastError);
    throw new MediaSaveError("network", "Could not download the media file", {
        userMessage: USER_MESSAGES.network,
        details: "direct: " + reason
    });
}

async function fetchOnce(url, options) {
    const { timeoutMs, isCancelled } = options;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller && timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : null;
    // Cancelling the save must also stop an in-flight download.
    const cancelPoll = controller && typeof isCancelled === "function"
        ? setInterval(() => {
            if (isCancelled()) controller.abort();
        }, 250)
        : null;
    try {
        const response = await fetch(url, {
            signal: controller ? controller.signal : undefined,
            cache: "no-store",
            credentials: "omit",
            redirect: "follow"
        });
        if (!response.ok) {
            // Storage explains rejections in a small JSON body. Keep it in
            // the logged reason (never in the toast) so a failing save can be
            // diagnosed from the console.
            const reason = await readErrorReason(response);
            throw new Error("HTTP " + response.status + " " + (response.statusText || "") + (reason ? " - " + reason : ""));
        }
        const blob = await response.blob();
        if (!blob || !blob.size) throw new Error("empty response body");
        if (isCancelled && isCancelled()) throw new MediaSaveError("cancelled", "Save cancelled");
        return { blob, contentType: response.headers.get("content-type") || blob.type || "" };
    } catch (error) {
        if (error && error.name === "AbortError") {
            if (isCancelled && isCancelled()) throw new MediaSaveError("cancelled", "Save cancelled");
            throw new Error("timed out after " + Math.round((timeoutMs || 0) / 1000) + "s");
        }
        throw error;
    } finally {
        if (timer) clearTimeout(timer);
        if (cancelPoll) clearInterval(cancelPoll);
    }
}

/** Best-effort short error string from a failed media/proxy response. */
async function readErrorReason(response) {
    try {
        const type = String(response.headers.get("content-type") || "");
        if (type.indexOf("json") === -1 || typeof response.json !== "function") return "";
        const body = await response.json();
        const reason = body && (body.reason || body.error);
        return typeof reason === "string" ? reason.slice(0, 120) : "";
    } catch (error) {
        return "";
    }
}

export function extensionForContentType(contentType, fallback) {
    const type = String(contentType || "").toLowerCase();
    if (type.includes("webm")) return "webm";
    if (type.includes("ogg")) return "ogv";
    if (type.includes("quicktime")) return "mov";
    if (type.includes("matroska")) return "mkv";
    if (type.includes("mpeg")) return "mpg";
    if (type.includes("mp4") || type.includes("m4v")) return "mp4";
    if (type.includes("jpeg") || type.includes("jpg")) return "jpg";
    if (type.includes("png")) return "png";
    if (type.includes("webp")) return "webp";
    if (type.includes("gif")) return "gif";
    return fallback || "mp4";
}

function canvasToBlob(canvas, type, quality) {
    if (typeof canvas.toBlob === "function") {
        return new Promise((resolve, reject) => {
            try {
                canvas.toBlob((blob) => resolve(blob || null), type, quality);
            } catch (error) {
                reject(error);
            }
        });
    }
    // Very old browsers: rebuild the Blob from the data URL.
    return Promise.resolve().then(() => {
        const dataUrl = canvas.toDataURL(type, quality);
        const parts = String(dataUrl).split(",");
        const mime = (parts[0].match(/data:([^;]+)/) || [, type])[1];
        const binary = atob(parts[1] || "");
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return new Blob([bytes], { type: mime });
    });
}

function assertCanvasReadable(context, width, height) {
    try {
        context.getImageData(0, 0, Math.min(1, width), Math.min(1, height));
    } catch (error) {
        throw new MediaSaveError("tainted", "Canvas is not origin-clean", { cause: error });
    }
}

/**
 * Build a watermarked JPEG from a data URL, an http(s) URL, or a Blob.
 * Remote sources are downloaded to a Blob first and drawn from the object URL
 * so the canvas stays origin-clean and toBlob() cannot fail on CORS.
 */
export async function createWatermarkedJpeg(options = {}) {
    const {
        id = "",
        src = "",
        blob = null,
        filename = "",
        quality = 0.94,
        ghost = true,
        watermark = null,
        isCancelled = () => false
    } = options;

    const targetName = sanitizeFilename(filename) || mediaFilename(id, "jpg");
    if (!src && !blob) throw new MediaSaveError("empty", "Nothing to save");

    let objectUrl = "";
    try {
        let imageSource = "";
        if (blob) {
            objectUrl = URL.createObjectURL(blob);
            imageSource = objectUrl;
        } else if (/^data:/i.test(src)) {
            imageSource = src;
        } else {
            let fetched;
            try {
                fetched = await fetchMediaBlob(src, { filename: targetName, isCancelled });
            } catch (error) {
                // A network-kind failure on a Storage photo almost always
                // means the bucket sent no CORS headers (this deployment
                // has no proxy function): the browser happily displays the
                // photo in an <img> but blocks fetch() from reading it, so
                // there are no bytes to watermark. Say so plainly instead
                // of blaming the connection.
                if (error && error.kind === "network" && isStorageDownloadUrl(src)) {
                    throw new MediaSaveError("network", "Could not download the photo bytes", {
                        userMessage: "Couldn't download this photo for watermarking. If this keeps happening, the storage bucket's CORS settings need updating (see storage.cors.json).",
                        details: error.details || "",
                        cause: error
                    });
                }
                throw error;
            }
            objectUrl = URL.createObjectURL(fetched.blob);
            imageSource = objectUrl;
        }

        if (isCancelled()) throw new MediaSaveError("cancelled", "Save cancelled");

        const image = await loadImageElement(imageSource, { timeoutMs: 30000 });
        if (!image) throw new MediaSaveError("render", "Could not decode this photo");

        const sourceWidth = image.naturalWidth || image.width;
        const sourceHeight = image.naturalHeight || image.height;
        if (!sourceWidth || !sourceHeight) throw new MediaSaveError("render", "Could not read this photo's dimensions");

        // Phone cameras produce very large photos; some mobile browsers cap
        // canvas pixels well below a 48MP shot and canvas.toBlob() then
        // returns null (a watermark error for an otherwise fine photo).
        // Cap the saved copy at a generous social-media size instead of
        // failing: typical photos are far below these limits and are
        // saved at full size.
        const MAX_EDGE = 4096;
        const MAX_AREA = 12000000;
        const scale = Math.min(
            1,
            MAX_EDGE / Math.max(sourceWidth, sourceHeight),
            Math.sqrt(MAX_AREA / (sourceWidth * sourceHeight))
        );
        const width = Math.max(1, Math.round(sourceWidth * scale));
        const height = Math.max(1, Math.round(sourceHeight * scale));

        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d");
        if (!context) throw new MediaSaveError("unsupported", "Canvas is unavailable in this browser");

        context.drawImage(image, 0, 0, width, height);
        assertCanvasReadable(context, width, height);

        // `watermark` lets tests and tools inject a pre-rendered mark.
        const mark = watermark ? { canvas: watermark, source: "provided" } : await getWatermarkMark();
        const logo = mark && mark.canvas ? mark.canvas : null;
        if (ghost && logo) drawCenterGhost(context, width, height, logo);
        drawCornerMark(context, width, height, logo, { appName: APP_NAME });

        const output = await canvasToBlob(canvas, "image/jpeg", quality);
        if (!output || !output.size) {
            throw new MediaSaveError("render", "Could not create the watermarked photo");
        }
        return { blob: output, filename: targetName, width, height, watermarkSource: mark ? mark.source : "drawn" };
    } catch (error) {
        throw toMediaSaveError(error);
    } finally {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
    }
}

/**
 * Download the original video, without re-encoding or adding a watermark.
 * Keep the existing CORS proxy and cancellation behaviour on every page.
 */
export async function createVideoDownload(options = {}) {
    const { id = "", src = "", blob = null, isCancelled = () => false, onStage = () => {} } = options;
    if (!src && !blob) throw new MediaSaveError("empty", "Nothing to save");
    try {
        if (isCancelled()) throw new MediaSaveError("cancelled", "Save cancelled");
        onStage("download");
        const fetched = blob ? { blob, contentType: blob.type, viaProxy: false } :
            await fetchMediaBlob(src, { filename: mediaFilename(id, videoExtensionFromUrl(src)), isCancelled });
        if (isCancelled()) throw new MediaSaveError("cancelled", "Save cancelled");
        if (!fetched.blob || !fetched.blob.size) throw new MediaSaveError("empty", "This video is empty");
        const extension = extensionForContentType(fetched.contentType || fetched.blob.type, videoExtensionFromUrl(src));
        return {
            blob: fetched.blob,
            filename: mediaFilename(id, extension),
            extension,
            mimeType: fetched.contentType || fetched.blob.type,
            viaProxy: fetched.viaProxy
        };
    } catch (error) {
        throw toMediaSaveError(error);
    }
}

// Firebase Storage paths are percent-encoded. Use their extension only when
// Content-Type is missing/generic, never include URL queries in the filename.
function videoExtensionFromUrl(src) {
    try {
        const path = decodeURIComponent(new URL(src).pathname);
        const match = path.match(/\.(mp4|webm|mov|m4v|mkv|ogv|avi|mpg|mpeg)$/i);
        return match ? match[1].toLowerCase() : "mp4";
    } catch (_) {
        return "mp4";
    }
}
