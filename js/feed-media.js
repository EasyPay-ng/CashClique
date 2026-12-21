/*
 * Feed media helpers (data saver).
 *
 * The feed must never pull media the viewer has not asked for:
 *   - a photo keeps its URL in data-src until it scrolls close to the screen,
 *   - a video is only a poster shell; the <video> element (and therefore the
 *     download) does not exist until the viewer taps play.
 *
 * Every player this module creates is also hardened against the browser's
 * own download affordances (no Download control, no right-click
 * "Save video as"): downloads go through the Save button instead.
 *
 * Kept dependency-free and DOM-light so it can be unit tested in Node.
 */

import { preventDirectVideoDownload } from "./video-guard.js";

const ABSOLUTE_URL = /^(data:|https?:|blob:)/i;

/** Escape a value that is written into an HTML attribute. */
export function escapeAttribute(value) {
    return String(value === null || value === undefined ? "" : value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

/**
 * Resolve a post's photo source. New posts store an uploaded `imageUrl`;
 * older ones embedded a base64 payload (or a bare base64 string).
 */
export function postImageSrc(data) {
    const raw = data && (data.imageUrl || data.imageBase64 || data.image || data.thumbnailUrl || data.thumbnailBase64);
    if (!raw) return "";
    const value = String(raw).trim();
    if (!value) return "";
    if (ABSOLUTE_URL.test(value)) return value;
    return `data:image/jpeg;base64,${value}`;
}

/** "video" | "image" | "text" for a post document. */
export function postMediaKind(data) {
    if (data && data.videoUrl && String(data.videoUrl).trim()) return "video";
    if (postImageSrc(data)) return "image";
    return "text";
}

/**
 * Markup for a video post. The URL sits in a data attribute: no <video>, no
 * src, no preload and no poster fetch happen until playVideoInShell() runs.
 */
export function videoShellHTML(options = {}) {
    const {
        videoUrl = "",
        poster = "",
        postId = "",
        label = "Tap to play video",
        hint = "Loads only when you tap"
    } = options;
    if (!videoUrl) return "";
    const posterAttr = poster ? ` data-poster="${escapeAttribute(poster)}"` : "";
    const postIdAttr = postId ? ` data-video-post-id="${escapeAttribute(postId)}"` : "";
    return `
            <div class="video-shell" data-video-src="${escapeAttribute(videoUrl)}"${posterAttr}${postIdAttr}
                 role="button" tabindex="0" aria-label="Play video">
                <span class="vs-play"><i class="fas fa-play"></i></span>
                <span class="vs-label">${escapeAttribute(label)}</span>
                <span class="vs-hint"><i class="fas fa-bolt"></i> ${escapeAttribute(hint)}</span>
            </div>`;
}

/** Markup for a photo: the real URL is held back in data-src. */
export function lazyImageFrameHTML(src, ratio) {
    if (!src) return "";
    const ratioAttr = ratio ? ` style="aspect-ratio:${escapeAttribute(ratio)};"` : "";
    return `
            <div class="media-frame loading" data-lazy-media="1"${ratioAttr}>
                <img draggable="false" data-src="${escapeAttribute(src)}" alt="" loading="lazy" decoding="async">
            </div>`;
}

/**
 * Markup for a sponsored video ad. Unlike a feed post, the clip is meant to
 * play on its own (muted, looping, playsinline) so the viewer does not have
 * to tap. Browsers only honour autoplay when the video is muted.
 */
export function autoplayVideoHTML(options = {}) {
    const { videoUrl = "", poster = "" } = options;
    if (!videoUrl) return "";
    const posterAttr = poster ? ` poster="${escapeAttribute(poster)}"` : "";
    return `
            <div class="video-shell playing ad-video" data-ad-video="1">
                <video class="post-video ad-autoplay" controlslist="nodownload" disablepictureinpicture${posterAttr}
                    autoplay muted loop playsinline webkit-playsinline controls
                    src="${escapeAttribute(videoUrl)}"></video>
            </div>`;
}

/** Make sure a dynamically inserted ad clip is muted and actually starts. */
export function primeAutoplayVideo(video) {
    if (!video) return null;
    // Ads are rendered from markup strings, so harden them here too.
    preventDirectVideoDownload(video);
    video.muted = true;
    video.defaultMuted = true;
    video.loop = true;
    video.playsInline = true;
    video.autoplay = true;
    if (typeof video.setAttribute === "function") {
        video.setAttribute("muted", "");
        video.setAttribute("playsinline", "");
        video.setAttribute("webkit-playsinline", "");
        video.setAttribute("autoplay", "");
        video.setAttribute("loop", "");
    }
    const started = typeof video.play === "function" ? video.play() : null;
    if (started && typeof started.catch === "function") started.catch(() => {});
    return video;
}

/**
 * Swap a shell for a real, playing <video>. Only ever called from a click,
 * keypress or another explicit user action.
 */
export function playVideoInShell(shell, options = {}) {
    const documentRef = options.document || (typeof document !== "undefined" ? document : null);
    if (!shell || !documentRef) return null;
    const src = options.src || (shell.dataset && shell.dataset.videoSrc) || "";
    if (!src || (shell.classList && shell.classList.contains("playing"))) return null;

    const video = documentRef.createElement("video");
    video.className = "post-video";
    video.controls = true;
    video.playsInline = true;
    video.preload = "metadata";
    if (typeof video.setAttribute === "function") {
        video.setAttribute("playsinline", "");
        video.setAttribute("webkit-playsinline", "");
    }
    // No native Download control and no right-click "Save video as":
    // the Save button is the supported way to keep the file.
    preventDirectVideoDownload(video);
    if (shell.dataset && shell.dataset.poster) video.poster = shell.dataset.poster;
    video.src = src;

    if (shell.classList) shell.classList.add("playing");
    if (typeof shell.removeAttribute === "function") {
        shell.removeAttribute("role");
        shell.removeAttribute("tabindex");
    }
    shell.innerHTML = "";
    shell.appendChild(video);

    const started = typeof video.play === "function" ? video.play() : null;
    if (started && typeof started.catch === "function") started.catch(() => {});
    return video;
}
