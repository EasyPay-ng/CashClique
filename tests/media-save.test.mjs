/*
 * Behaviour tests for the Save-to-device flow (js/media-save.js and friends).
 *
 * They run against the browser stub in ./dom-stub.mjs and pin down the rules
 * the save flow has to respect:
 *   - photos are re-encoded as a new watermarked JPEG from an origin-clean
 *     blob: URL,
 *   - videos preserve the original bytes without a watermark,
 *   - bytes are fetched directly from the media URL (no proxy function is
 *     deployed; videos additionally have a direct-attachment fallback),
 *   - nothing opens a tab or navigates
 *     to the media URL.
 */

import test from "node:test";
import assert from "node:assert";

import { fakeErrorResponse, fakeResponse, installDom } from "./dom-stub.mjs";
import {
    MediaSaveError,
    createWatermarkedJpeg,
    createVideoDownload,
    directAttachmentUrl,
    downloadBlob,
    openOriginalInNewTab,
    downloadOriginalViaAttachment,
    extensionForContentType,
    fetchMediaBlob,
    isIosLikeBrowser,
    isStorageDownloadUrl,
    mediaFilename
} from "../js/media-save.js";
import { SITE_LOGO_URL, getWatermarkMark, resetWatermarkMark } from "../js/watermark.js";

const STORAGE_URL =
    "https://firebasestorage.googleapis.com/v0/b/cashclique-31718.firebasestorage.app" +
    "/o/posts%2Fclip.mp4?alt=media&token=1f9c5f2a-9d3b-4c7e-8a21-6b7d0e5f4a91";
const PHOTO_URL =
    "https://firebasestorage.googleapis.com/v0/b/cashclique-31718.firebasestorage.app" +
    "/o/posts%2Fphoto.jpg?alt=media&token=1f9c5f2a-9d3b-4c7e-8a21-6b7d0e5f4a91";
const DATA_URL = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA";

const VIDEO_BYTES = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
const PHOTO_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

async function waitFor(predicate, timeoutMs = 3000) {
    const started = Date.now();
    while (!predicate()) {
        if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out");
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return true;
}

/** Every test gets a fresh browser stub and a fresh watermark cache. */
function withDom(options, fn) {
    return async (t) => {
        const dom = installDom(options);
        resetWatermarkMark();
        t.after(() => {
            resetWatermarkMark();
            dom.restore();
        });
        await fn(t, dom);
    };
}

function isFakeImage(dom, source) {
    return source instanceof dom.helpers.FakeImage;
}

function isMark(dom, source) {
    return source instanceof dom.helpers.FakeCanvas;
}

// ---------------------------------------------------------------------------
// Photos
// ---------------------------------------------------------------------------

test("photo: a data URL is re-encoded as a new watermarked JPEG", withDom({ remoteLogo: true }, async (t, dom) => {
    const result = await createWatermarkedJpeg({ id: "p1", src: DATA_URL });

    assert.ok(result.blob instanceof Blob, "a new Blob must come back");
    assert.strictEqual(result.blob.type, "image/jpeg");
    assert.strictEqual(result.filename, "cashclique_p1.jpg");
    assert.strictEqual(dom.calls.fetch.length, 0, "data URLs need no network");

    assert.strictEqual(dom.calls.toBlob.length, 1, "exactly one JPEG encode");
    assert.strictEqual(dom.calls.toBlob[0].type, "image/jpeg");
    assert.strictEqual(dom.calls.toBlob[0].quality, 0.94);
    assert.strictEqual(dom.calls.toBlob[0].width, 512);

    // The photo itself plus the corner mark (and the visible centre mark).
    assert.ok(dom.calls.drawImage.some((source) => isFakeImage(dom, source)), "photo drawn to canvas");
    assert.ok(dom.calls.drawImage.filter((source) => isMark(dom, source)).length >= 2,
        "logo mark drawn as ghost + corner");

    assert.strictEqual(dom.calls.downloads.length, 0, "the page decides when to download");
    assert.strictEqual(dom.calls.windowOpen.length, 0);
    assert.strictEqual(result.watermarkSource, "cloudinary");
}));

test("photo: a remote URL is downloaded to a Blob and drawn from an origin-clean object URL",
    withDom({ remoteLogo: false }, async (t, dom) => {
        dom.fetchHandler = async (url) => {
            if (url === PHOTO_URL) return fakeResponse(PHOTO_BYTES, { contentType: "image/jpeg" });
            return fakeErrorResponse(404, "unexpected");
        };

        const result = await createWatermarkedJpeg({ id: "p2", src: PHOTO_URL });

        assert.strictEqual(dom.calls.fetch[0], PHOTO_URL, "direct URL is tried first");
        assert.strictEqual(dom.calls.objectUrls.length, 1, "bytes are turned into an object URL");
        assert.ok(dom.calls.imageSrcs.some((src) => src.indexOf("blob:") === 0),
            "the <img> is loaded from the object URL, never the cross-origin URL");
        assert.strictEqual(result.blob.type, "image/jpeg");
        assert.notStrictEqual(result.blob, dom.calls.objectUrls[0], "the saved Blob is the re-encoded JPEG");
        assert.ok(dom.calls.revokedUrls.length >= 1, "object URL is released");
        assert.strictEqual(dom.calls.toBlob.length, 1);
        assert.strictEqual(result.watermarkSource, "local", "local fallback mark used when the CDN is blocked");
    }));

test("photo: a CORS-blocked direct fetch fails loudly — no proxy, no unwatermarked save",
    withDom({ remoteLogo: true }, async (t, dom) => {
        dom.fetchHandler = async () => { throw new TypeError("Failed to fetch"); };

        await assert.rejects(
            createWatermarkedJpeg({ id: "p3", src: PHOTO_URL }),
            (error) => error instanceof MediaSaveError && error.kind === "network" && /CORS/.test(error.userMessage)
        );

        assert.strictEqual(dom.calls.fetch.length, 2, "direct attempt plus one network-level retry (no functions deployed)");
        assert.strictEqual(dom.calls.fetch[0], PHOTO_URL);
        assert.strictEqual(dom.calls.fetch[1], PHOTO_URL);
        assert.strictEqual(dom.calls.windowOpen.length, 0);
        assert.strictEqual(dom.calls.downloads.length, 0, "the original photo is never downloaded unwatermarked");
        assert.strictEqual(dom.calls.toBlob.length, 0, "nothing is encoded without the photo bytes");
    }));

test("photo: a tainted canvas fails loudly instead of saving an unwatermarked copy",
    withDom({ remoteLogo: true, canvasTainted: true }, async (t, dom) => {
        await assert.rejects(
            createWatermarkedJpeg({ id: "p4", src: DATA_URL }),
            (error) => error instanceof MediaSaveError && error.kind === "tainted"
        );
        assert.strictEqual(dom.calls.toBlob.length, 0, "nothing is encoded without the watermark");
        assert.strictEqual(dom.calls.downloads.length, 0);
        assert.strictEqual(dom.calls.windowOpen.length, 0);
    }));

test("photo: very large photos are capped instead of failing the encode", withDom({ remoteLogo: true, imageWidth: 8000, imageHeight: 6000 }, async (t, dom) => {
    const result = await createWatermarkedJpeg({ id: "big", src: DATA_URL });

    assert.ok(result.blob instanceof Blob, "the watermarked JPEG is still produced");
    assert.ok(result.width <= 4096 && result.height <= 4096,
        `output is capped for mobile canvas limits, got ${result.width}x${result.height}`);
    // 8000x6000 is 48MP: the 12MP area cap binds first (scale 0.5).
    assert.strictEqual(result.width, 4000);
    assert.strictEqual(result.height, 3000, "aspect ratio is preserved");
    assert.strictEqual(dom.calls.toBlob[0].width, 4000, "the canvas itself stayed within limits");
}));

test("photo: a failed JPEG encode raises an error with a message for the user",
    withDom({ remoteLogo: true, toBlobResult: "null" }, async (t, dom) => {
        await assert.rejects(
            createWatermarkedJpeg({ id: "p5", src: DATA_URL }),
            (error) => error instanceof MediaSaveError && error.kind === "render" && !!error.userMessage
        );
        assert.strictEqual(dom.calls.downloads.length, 0);
    }));

test("photo: nothing to save is reported, not downloaded", withDom({}, async (t, dom) => {
    await assert.rejects(
        createWatermarkedJpeg({ id: "p6", src: "" }),
        (error) => error instanceof MediaSaveError && error.kind === "empty"
    );
    assert.strictEqual(dom.calls.downloads.length, 0);
}));

// ---------------------------------------------------------------------------
// Watermark asset resolution
// ---------------------------------------------------------------------------

test("watermark: prefers the Cloudinary favicon and knocks out its white background",
    withDom({ remoteLogo: true }, async (t, dom) => {
        const mark = await getWatermarkMark();
        assert.strictEqual(mark.source, "cloudinary");
        assert.ok(mark.canvas && mark.canvas.width > 0);
        assert.ok(dom.calls.imageSrcs.some((src) => src.indexOf(SITE_LOGO_URL) === 0),
            "the favicon URL is requested");
        assert.ok(dom.calls.putImageData.length >= 1, "white background is removed");
        const pixels = dom.calls.putImageData[0].data;
        assert.strictEqual(pixels[7], 0, "white pixels become transparent");
        assert.strictEqual(pixels[3], 255, "brand pixels stay opaque");
    }));

test("watermark: uses the bundled local asset when the CDN blocks CORS",
    withDom({ remoteLogo: false, localLogo: true }, async (t, dom) => {
        const mark = await getWatermarkMark();
        assert.strictEqual(mark.source, "local");
        assert.ok(dom.calls.imageSrcs.some((src) => src.indexOf("assets/cashclique-watermark.svg") !== -1),
            "the local fallback asset is requested");
    }));

test("watermark: draws the mark itself when no asset can be loaded",
    withDom({ remoteLogo: false, localLogo: false }, async (t, dom) => {
        const mark = await getWatermarkMark();
        assert.strictEqual(mark.source, "drawn");
        assert.ok(mark.canvas && mark.canvas.width === 256, "a drawn badge is still a watermark");
    }));

test("watermark: the mark is cached across saves", withDom({ remoteLogo: true }, async (t, dom) => {
    const first = await getWatermarkMark();
    const second = await getWatermarkMark();
    assert.strictEqual(first, second);
    assert.strictEqual(dom.calls.imageSrcs.filter((src) => src.indexOf(SITE_LOGO_URL) === 0).length, 1);
}));

// ---------------------------------------------------------------------------
// Fetch chain (direct only: no proxy function is deployed)
// ---------------------------------------------------------------------------

test("fetchMediaBlob: a network-level failure is retried once, then errors", withDom({}, async (t, dom) => {
    dom.fetchHandler = async () => {
        throw new TypeError("Failed to fetch");
    };

    await assert.rejects(
        fetchMediaBlob(STORAGE_URL, { filename: "cashclique_v1.mp4" }),
        (error) => error instanceof MediaSaveError && error.kind === "network" && !!error.userMessage
    );

    assert.strictEqual(dom.calls.fetch.length, 2, "the direct attempt plus exactly one retry");
    assert.strictEqual(dom.calls.fetch[0], STORAGE_URL);
    assert.strictEqual(dom.calls.fetch[1], STORAGE_URL);
    assert.strictEqual(dom.calls.windowOpen.length, 0, "no tab is opened");
    assert.strictEqual(dom.calls.downloads.length, 0, "nothing is downloaded");
}));

test("fetchMediaBlob: a non-Storage URL is fetched directly like any other", withDom({}, async (t, dom) => {
    dom.fetchHandler = async () => fakeErrorResponse(500, "boom");

    await assert.rejects(
        fetchMediaBlob("https://cdn.example.com/clip.mp4"),
        (error) => error.kind === "network"
    );
    assert.strictEqual(dom.calls.fetch.length, 1);
    assert.strictEqual(isStorageDownloadUrl("https://cdn.example.com/clip.mp4"), false);
    assert.strictEqual(isStorageDownloadUrl(STORAGE_URL), true);
}));

test("fetchMediaBlob: the direct result reports its content type", withDom({}, async (t, dom) => {
    dom.fetchHandler = async () => fakeResponse(VIDEO_BYTES, { contentType: "video/mp4" });

    const result = await fetchMediaBlob(STORAGE_URL);
    assert.strictEqual(result.viaProxy, false, "no proxy is involved any more");
    assert.strictEqual(result.contentType, "video/mp4");
    assert.strictEqual(result.blob.size, VIDEO_BYTES.length);
    assert.strictEqual(dom.calls.fetch.length, 1);
}));

test("fetchMediaBlob: a flaky first attempt succeeds on the retry", withDom({}, async (t, dom) => {
    let calls = 0;
    dom.fetchHandler = async () => {
        calls += 1;
        if (calls === 1) throw new TypeError("Failed to fetch");
        return fakeResponse(PHOTO_BYTES, { contentType: "image/jpeg" });
    };

    const result = await fetchMediaBlob(PHOTO_URL);
    assert.strictEqual(result.blob.size, PHOTO_BYTES.length);
    assert.strictEqual(dom.calls.fetch.length, 2, "failed once, recovered on the retry");
}));

test("fetchMediaBlob: an HTTP error is definitive and not retried", withDom({}, async (t, dom) => {
    dom.fetchHandler = async () => fakeErrorResponse(404, "not found");

    await assert.rejects(fetchMediaBlob(PHOTO_URL), (error) => error.kind === "network");
    assert.strictEqual(dom.calls.fetch.length, 1, "a 404 will not fix itself");
}));

test("fetchMediaBlob: cancellation stops the chain", withDom({}, async (t, dom) => {
    await assert.rejects(
        fetchMediaBlob(STORAGE_URL, { isCancelled: () => true }),
        (error) => error.kind === "cancelled"
    );
    assert.strictEqual(dom.calls.fetch.length, 0);
}));

test("fetchMediaBlob: cancelling mid-download aborts the request", withDom({}, async (t, dom) => {
    let cancelled = false;
    dom.fetchHandler = (url, config) => new Promise((resolve, reject) => {
        const signal = config && config.signal;
        if (!signal) return;
        signal.addEventListener("abort", () => {
            const error = new Error("The operation was aborted");
            error.name = "AbortError";
            reject(error);
        });
    });

    const pending = fetchMediaBlob(STORAGE_URL, { isCancelled: () => cancelled });
    await waitFor(() => dom.calls.fetch.length === 1);
    cancelled = true;

    await assert.rejects(
        pending,
        (error) => error instanceof MediaSaveError && error.kind === "cancelled"
    );
    assert.strictEqual(dom.calls.fetch.length, 1, "no further attempt after a cancel");
}));

test("downloadBlob: only ever uses a blob: URL and a safe filename", withDom({}, async (t, dom) => {
    const blob = new Blob([PHOTO_BYTES], { type: "image/jpeg" });
    await downloadBlob(blob, 'cashclique_1"weird".jpg');

    assert.strictEqual(dom.calls.downloads.length, 1);
    assert.ok(dom.calls.downloads[0].href.indexOf("blob:") === 0, "anchor points at a blob: URL");
    assert.strictEqual(dom.calls.downloads[0].download, "cashclique_1_weird_.jpg");
    assert.strictEqual(dom.calls.windowOpen.length, 0);

    assert.throws(() => downloadBlob(new Blob([]), "empty.jpg"), (error) => error.kind === "empty");
    assert.strictEqual(dom.calls.downloads.length, 1, "an empty Blob downloads nothing");
}));

test("downloadBlob: untyped blobs still download under a named file", withDom({}, async (t, dom) => {
    const blob = new Blob([VIDEO_BYTES]);
    await downloadBlob(blob, "cashclique_clip.mp4");
    assert.strictEqual(dom.calls.downloads.length, 1);
    assert.ok(dom.calls.downloads[0].href.indexOf("blob:") === 0);
    assert.strictEqual(dom.calls.downloads[0].download, "cashclique_clip.mp4");
}));

const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const ANDROID_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";

function stubNavigator(t, value) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", { configurable: true, value });
    t.after(() => {
        if (previous) Object.defineProperty(globalThis, "navigator", previous);
        else delete globalThis.navigator;
    });
}

test("downloadBlob: isIosLikeBrowser identifies the browsers where blob anchors do not save", () => {
    assert.equal(isIosLikeBrowser({ userAgent: IPHONE_UA }), true);
    assert.equal(isIosLikeBrowser({ userAgent: IPHONE_UA.replace("iPhone", "iPad") }), true);
    // iPadOS 13+ desktop-mode Safari (touch Macs do not exist).
    assert.equal(isIosLikeBrowser({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", maxTouchPoints: 5 }), true);
    assert.equal(isIosLikeBrowser({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", maxTouchPoints: 0 }), false);
    assert.equal(isIosLikeBrowser({ userAgent: ANDROID_UA }), false);
    assert.equal(isIosLikeBrowser({}), false);
    assert.equal(isIosLikeBrowser(null), isIosLikeBrowser());
});

test("downloadBlob: Android/desktop saves download directly, no share sheet", withDom({}, async (t, dom) => {
    let shareCalls = 0;
    stubNavigator(t, {
        userAgent: ANDROID_UA,
        canShare: () => true,
        share: async () => { shareCalls += 1; }
    });

    const filename = await downloadBlob(new Blob([VIDEO_BYTES], { type: "video/mp4" }), "android-clip.mp4");

    assert.equal(filename, "android-clip.mp4");
    assert.equal(dom.calls.downloads.length, 1, "the file downloads instead of opening a share sheet");
    assert.ok(dom.calls.downloads[0].href.startsWith("blob:"));
    assert.equal(shareCalls, 0, "the share sheet is not opened when a download works");
}));

test("downloadBlob: a blocked anchor download falls back to the share sheet", withDom({}, async (t, dom) => {
    let sharedFile = null;
    stubNavigator(t, {
        userAgent: ANDROID_UA,
        canShare: () => true,
        share: async (payload) => { sharedFile = payload.files[0]; }
    });
    const click = dom.helpers.FakeAnchor.prototype.click;
    dom.helpers.FakeAnchor.prototype.click = () => { throw new Error("anchor downloads blocked"); };
    t.after(() => { dom.helpers.FakeAnchor.prototype.click = click; });

    const filename = await downloadBlob(new Blob([PHOTO_BYTES], { type: "image/jpeg" }), "webview-photo.jpg");

    assert.equal(filename, "webview-photo.jpg");
    assert.ok(sharedFile, "the share sheet saves the file when the anchor is blocked");
    assert.equal(sharedFile.name, "webview-photo.jpg");
    assert.equal(dom.calls.downloads.length, 0, "the blocked anchor recorded no download");
}));

test("downloadBlob: a denied mobile share falls back to a blob download", withDom({}, async (t, dom) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const denied = new Error("Share needs a fresh user gesture");
    denied.name = "NotAllowedError";
    Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
            userAgent: IPHONE_UA,
            canShare: () => true,
            share: () => Promise.reject(denied)
        }
    });
    t.after(() => Object.defineProperty(globalThis, "navigator", previous));

    const filename = await downloadBlob(new Blob([PHOTO_BYTES], { type: "image/jpeg" }), "mobile-photo.jpg");

    assert.equal(filename, "mobile-photo.jpg");
    assert.equal(dom.calls.downloads.length, 1, "a rejected share does not silently stop the save");
    assert.ok(dom.calls.downloads[0].href.startsWith("blob:"));
}));

test("downloadBlob: cancelling the share sheet does not trigger a second download", withDom({}, async (t, dom) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const cancelled = new Error("Share dismissed");
    cancelled.name = "AbortError";
    Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
            userAgent: IPHONE_UA,
            canShare: () => true,
            share: () => Promise.reject(cancelled)
        }
    });
    t.after(() => Object.defineProperty(globalThis, "navigator", previous));

    await assert.rejects(
        downloadBlob(new Blob([PHOTO_BYTES], { type: "image/jpeg" }), "cancelled.jpg"),
        error => error.kind === "cancelled"
    );
    assert.equal(dom.calls.downloads.length, 0);
}));

test("downloadBlob: waits for a successful file share", withDom({}, async (t, dom) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    let sharedFile = null;
    Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
            userAgent: IPHONE_UA,
            canShare: () => true,
            share: async payload => { sharedFile = payload.files[0]; }
        }
    });
    t.after(() => Object.defineProperty(globalThis, "navigator", previous));

    const filename = await downloadBlob(new Blob([VIDEO_BYTES], { type: "video/mp4" }), "mobile-video.mp4");

    assert.equal(filename, "mobile-video.mp4");
    assert.equal(sharedFile.name, "mobile-video.mp4");
    assert.equal(dom.calls.downloads.length, 0, "a successful share does not also trigger an anchor download");
}));

test("helpers: filenames and extensions", () => {
    assert.strictEqual(mediaFilename("abc123", "jpg"), "cashclique_abc123.jpg");
    assert.strictEqual(mediaFilename("../../x", "webm"), "cashclique_x.webm");
    assert.strictEqual(extensionForContentType("video/mp4", "webm"), "mp4");
    assert.strictEqual(extensionForContentType("video/webm;codecs=vp9", "mp4"), "webm");
    assert.strictEqual(extensionForContentType("", "mov"), "mov");
});

// ---------------------------------------------------------------------------
// Videos
// ---------------------------------------------------------------------------

test("video: works without MediaRecorder and preserves original video bytes", withDom({ recorderSupported: false }, async (t, dom) => {
    dom.fetchHandler = async () => fakeResponse(VIDEO_BYTES, { contentType: "video/mp4" });
    const stages = [];
    const result = await createVideoDownload({ id: "v1", src: STORAGE_URL, onStage: s => stages.push(s) });
    assert.deepStrictEqual(new Uint8Array(await result.blob.arrayBuffer()), VIDEO_BYTES);
    assert.strictEqual(result.filename, "cashclique_v1.mp4");
    assert.strictEqual(result.mimeType, "video/mp4");
    assert.deepStrictEqual(stages, ["download"]);
    assert.strictEqual(dom.calls.recorderStarts.length, 0);
    assert.strictEqual(dom.calls.drawImage.length, 0);
    assert.strictEqual(dom.calls.imageSrcs.length, 0, "no watermark fetched");
    assert.strictEqual(dom.calls.videoSrcs.length, 0, "no playback");
    assert.strictEqual(dom.calls.downloads.length, 0, "caller initiates download");
}));

for (const [mime, extension] of [["video/mp4", "mp4"], ["video/webm;codecs=vp9", "webm"], ["video/quicktime", "mov"]]) {
    test(`video: returns supplied ${extension} Blob untouched`, withDom({}, async () => {
        const blob = new Blob([VIDEO_BYTES], { type: mime });
        const result = await createVideoDownload({ id: "clip", blob });
        assert.strictEqual(result.blob, blob, "identical Blob retains audio and quality");
        assert.strictEqual(result.filename, `cashclique_clip.${extension}`);
    }));
}

test("video: uses encoded source extension when MIME type is generic", withDom({}, async (t, dom) => {
    dom.fetchHandler = async () => fakeResponse(VIDEO_BYTES, { contentType: "application/octet-stream" });
    const result = await createVideoDownload({ id: "clip", src: STORAGE_URL.replace("clip.mp4", "clip.webm") });
    assert.strictEqual(result.filename, "cashclique_clip.webm");
}));

test("video: the direct fetch preserves original bytes", withDom({}, async (t, dom) => {
    dom.fetchHandler = async () => fakeResponse(VIDEO_BYTES, { contentType: "video/mp4" });
    const result = await createVideoDownload({ id: "direct", src: STORAGE_URL });
    assert.strictEqual(result.viaProxy, false);
    assert.strictEqual(dom.calls.fetch.length, 1, "exactly one direct fetch");
    assert.deepStrictEqual(new Uint8Array(await result.blob.arrayBuffer()), VIDEO_BYTES);
    await downloadBlob(result.blob, result.filename);
    assert.strictEqual(dom.calls.downloads.length, 1);
    assert.ok(dom.calls.downloads[0].href.startsWith("blob:"));
}));

test("video: missing or empty sources fail without download", withDom({}, async (t, dom) => {
    for (const options of [{}, { blob: new Blob([]) }]) {
        await assert.rejects(createVideoDownload(options), e => e.kind === "empty");
    }
    assert.strictEqual(dom.calls.downloads.length, 0);
}));

test("directAttachmentUrl: forces an attachment download on Storage URLs only", withDom({}, async (t, dom) => {
    const url = directAttachmentUrl(STORAGE_URL, "cashclique_v1.mp4");
    const parsed = new URL(url);
    assert.strictEqual(parsed.searchParams.get("token"), "1f9c5f2a-9d3b-4c7e-8a21-6b7d0e5f4a91", "the download token survives");
    assert.match(parsed.searchParams.get("response-content-disposition"), /^attachment; filename="cashclique_v1\.mp4"$/,
        "the browser is told to save, not play, the file");
    assert.strictEqual(parsed.searchParams.get("response-content-type"), "video/mp4");
    assert.ok(url.indexOf("/o/posts%2Fclip.mp4") !== -1, "the object path is unchanged");

    assert.strictEqual(directAttachmentUrl("https://cdn.example.com/clip.mp4", "clip.mp4"), "",
        "non-Storage URLs get no attachment rewrite");
    assert.strictEqual(directAttachmentUrl("", "clip.mp4"), "");
    assert.strictEqual(dom.calls.windowOpen.length, 0);
}));

test("openOriginalInNewTab: opens the original from Storage without functions or CORS", withDom({}, async (t, dom) => {
    const filename = openOriginalInNewTab(STORAGE_URL, "v9", "video");

    assert.strictEqual(filename, "cashclique_v9.mp4");
    assert.strictEqual(dom.calls.downloads.length, 1, "one anchor click opens the original");
    const [download] = dom.calls.downloads;
    assert.ok(download.href.indexOf("response-content-disposition=attachment") !== -1,
        "the attachment URL is used where the browser honours it");
    assert.ok(download.href.indexOf("1f9c5f2a") !== -1, "the tokenized URL is used as-is otherwise");
    assert.ok(download.href.indexOf("cashclique_v9.mp4") !== -1, "the file keeps its CashClique name");
    assert.strictEqual(download.download, "cashclique_v9.mp4");
    assert.strictEqual(dom.lastAppended.target, "_blank",
        "the original opens in a new tab so the app page stays put");
    assert.strictEqual(dom.calls.fetch.length, 0, "no fetch is needed for the fallback");
    assert.strictEqual(dom.calls.windowOpen.length, 0, "no window.open — a plain anchor click");
}));

test("openOriginalInNewTab: extension follows the source URL and kind; non-Storage sources are refused", withDom({}, async (t, dom) => {
    assert.strictEqual(openOriginalInNewTab(STORAGE_URL.replace("clip.mp4", "clip.webm"), "v10", "video"), "cashclique_v10.webm");
    assert.ok(dom.calls.downloads[0].href.indexOf("cashclique_v10.webm") !== -1, "the URL carries the .webm name");
    assert.strictEqual(
        openOriginalInNewTab(PHOTO_URL.replace("photo.jpg", "photo.png"), "p9", "photo"),
        "cashclique_p9.png", "photos keep their real extension");
    assert.strictEqual(dom.calls.downloads.length, 2, "one tab per accepted source");

    assert.strictEqual(openOriginalInNewTab("https://cdn.example.com/clip.mp4", "v11", "video"), null,
        "only Storage URLs are opened directly");
    assert.strictEqual(openOriginalInNewTab("data:image/jpeg;base64,/9j/AAAA", "p10", "photo"), null,
        "data-URL photos have no Storage original to open");
    assert.strictEqual(openOriginalInNewTab("", "v12", "video"), null);
    assert.strictEqual(dom.calls.downloads.length, 2, "refused sources open nothing");
}));

test("openOriginalInNewTab: a blocked click reports failure instead of a phantom save", withDom({}, async (t, dom) => {
    const click = dom.helpers.FakeAnchor.prototype.click;
    dom.helpers.FakeAnchor.prototype.click = () => { throw new Error("popup blocked"); };
    t.after(() => { dom.helpers.FakeAnchor.prototype.click = click; });

    assert.strictEqual(openOriginalInNewTab(STORAGE_URL, "v13", "video"), null,
        "the Save button can show its error toast");
    assert.strictEqual(dom.calls.downloads.length, 0);
}));

test("downloadOriginalViaAttachment: flips the file to attachment mode, then downloads it invisibly", withDom({}, async (t, dom) => {
    const flips = [];
    const filename = await downloadOriginalViaAttachment(STORAGE_URL, "v21", "video", async (src, name) => {
        flips.push([src, name]);
        return true;
    });

    assert.strictEqual(filename, "cashclique_v21.mp4");
    assert.deepStrictEqual(flips, [[STORAGE_URL, "cashclique_v21.mp4"]],
        "the flipper is asked to switch that exact file to attachment mode");
    const frame = dom.lastAppended;
    assert.ok(frame, "a hidden frame was appended to trigger the download");
    assert.strictEqual(frame.style.display, "none", "the download frame is invisible");
    assert.ok(frame.src.indexOf("response-content-disposition=attachment") !== -1,
        "the frame loads the attachment URL");
    assert.ok(frame.src.indexOf("1f9c5f2a") !== -1, "the tokenized URL is used as-is otherwise");
    assert.ok(frame.src.indexOf("cashclique_v21.mp4") !== -1, "the saved file keeps its CashClique name");
    assert.strictEqual(dom.calls.downloads.length, 0, "no tab/anchor navigation happens");
    assert.strictEqual(dom.calls.fetch.length, 0, "no fetch is needed for the fallback");
}));

test("downloadOriginalViaAttachment: photos keep their real extension; the flipper sees the photo URL", withDom({}, async (t, dom) => {
    const flips = [];
    const filename = await downloadOriginalViaAttachment(PHOTO_URL.replace("photo.jpg", "photo.png"), "p21", "photo", async (src, name) => {
        flips.push([src, name]);
        return true;
    });

    assert.strictEqual(filename, "cashclique_p21.png");
    assert.deepStrictEqual(flips, [[PHOTO_URL.replace("photo.jpg", "photo.png"), "cashclique_p21.png"]]);
}));

test("downloadOriginalViaAttachment: a refused flip falls through without a phantom download", withDom({}, async (t, dom) => {
    const filename = await downloadOriginalViaAttachment(STORAGE_URL, "v22", "video", async () => false);

    assert.strictEqual(filename, null, "the caller can use the new-tab fallback");
    assert.ok(!dom.lastAppended, "no iframe was loaded");
    assert.strictEqual(dom.calls.downloads.length, 0);
}));

test("downloadOriginalViaAttachment: a throwing flipper also falls through safely", withDom({}, async (t, dom) => {
    const filename = await downloadOriginalViaAttachment(STORAGE_URL, "v23", "video", async () => {
        throw new Error("storage/unauthorized");
    });

    assert.strictEqual(filename, null);
    assert.ok(!dom.lastAppended, "no iframe was loaded");
}));

test("downloadOriginalViaAttachment: without a flipper it refuses instead of faking a download", withDom({}, async (t, dom) => {
    const filename = await downloadOriginalViaAttachment(STORAGE_URL, "v24", "video");

    assert.strictEqual(filename, null,
        "an unflipped Storage URL just renders inline, so failure is reported honestly");
    assert.ok(!dom.lastAppended, "no iframe was loaded");
}));

test("downloadOriginalViaAttachment: non-Storage sources never reach the flipper", withDom({}, async (t, dom) => {
    let called = false;
    const filename = await downloadOriginalViaAttachment("https://cdn.example.com/clip.mp4", "v25", "video", async () => {
        called = true;
        return true;
    });

    assert.strictEqual(filename, null);
    assert.strictEqual(called, false, "only Storage objects can be flipped");
    assert.ok(!dom.lastAppended, "no iframe was loaded");
}));

test("video: unreachable media raises an error without navigation", withDom({}, async (t, dom) => {
    dom.fetchHandler = async () => { throw new TypeError("Failed to fetch"); };
    await assert.rejects(createVideoDownload({ src: STORAGE_URL }), e => e.kind === "network");
    assert.strictEqual(dom.calls.fetch.length, 2, "direct attempt plus one retry; the button layer owns any fallback");
    assert.strictEqual(dom.calls.windowOpen.length, 0);
    assert.strictEqual(dom.calls.navigations.length, 0);
    assert.strictEqual(dom.calls.downloads.length, 0);
}));

test("video: cancelling before a save avoids fetching", withDom({}, async (t, dom) => {
    await assert.rejects(createVideoDownload({ src: STORAGE_URL, isCancelled: () => true }), e => e.kind === "cancelled");
    assert.strictEqual(dom.calls.fetch.length, 0);
}));

test("video: cancellation during fetch prevents download", withDom({}, async (t, dom) => {
    let cancelled = false;
    dom.fetchHandler = async () => {
        cancelled = true;
        return fakeResponse(VIDEO_BYTES, { contentType: "video/mp4" });
    };
    await assert.rejects(createVideoDownload({ src: STORAGE_URL, isCancelled: () => cancelled }), e => e.kind === "cancelled");
    assert.strictEqual(dom.calls.downloads.length, 0);
}));

test("photo watermark: stronger opacity and size, with a contrast shadow", async () => {
    const { drawCenterGhost, drawCornerMark } = await import("../js/watermark.js");
    const draws = [];
    const context = {
        save() {}, restore() {},
        drawImage(mark, x, y, width, height) {
            draws.push({ alpha: this.globalAlpha, shadow: this.shadowColor, x, y, width, height });
        }
    };
    const mark = { width: 256, height: 256 };
    drawCenterGhost(context, 1000, 1000, mark);
    drawCornerMark(context, 1000, 1000, mark);
    assert.equal(draws[0].alpha, 0.32, "centre mark is over three times its old 9% opacity");
    assert.equal(draws[1].alpha, 1, "corner logo is fully opaque");
    assert.equal(draws[1].width, 220, "corner mark is larger than the previous 18%");
    assert.ok(draws.every(draw => draw.shadow.startsWith("rgba(0,0,0,")), "shadows separate the logo from photo content");
});
