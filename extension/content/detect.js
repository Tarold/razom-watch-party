/**
 * Finding videos in this frame and telling them apart: no sync state, only the DOM and this
 * frame's URL. Listed in manifest.json after lib/shared.js, before content.js; safe to evaluate
 * again (re-injection only redefines the functions).
 */
(() => {
  const ns = (globalThis.RazomContent = globalThis.RazomContent || {});

  // Players often cover the <video> with controls, overlays or put it in a shadow root, so the
  // right-click target is rarely the video itself.
  function isVideo(el) {
    return el && el.tagName === 'VIDEO';
  }

  function videoArea(video) {
    const rect = video.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return 0;
    const style = getComputedStyle(video);
    if (style.display === 'none' || style.visibility === 'hidden') return 0;
    return rect.width * rect.height;
  }

  function allVideos(root = document, out = []) {
    root.querySelectorAll('video').forEach((v) => out.push(v));
    root.querySelectorAll('*').forEach((el) => {
      if (el.shadowRoot) allVideos(el.shadowRoot, out);
    });
    return out;
  }

  /** The largest visible video in this frame, or null. */
  function biggestVideo() {
    let best = null;
    let bestArea = 0;
    for (const video of allVideos()) {
      const area = videoArea(video);
      if (area > bestArea) {
        best = video;
        bestArea = area;
      }
    }
    return best;
  }

  function videoAtPoint(x, y) {
    for (const el of document.elementsFromPoint(x, y)) {
      if (isVideo(el)) return el;
      if (el.shadowRoot && el.shadowRoot.elementsFromPoint) {
        const inner = el.shadowRoot.elementsFromPoint(x, y).find(isVideo);
        if (inner) return inner;
      }
    }
    return null;
  }

  // --- Which video is this ---

  /** Origin + path of `url` resolved against this frame, or null (blob:, data:, unparsable). */
  function stripUrl(url) {
    return RazomShared.stripUrl(url, location.href);
  }

  function mediaKeyOf(video) {
    const source = video.querySelector && video.querySelector('source[src]');
    return RazomShared.mediaUrlKey(
      video.currentSrc || video.src || (source && source.src),
      location.href,
    );
  }

  /**
   * YouTube keeps playing in its miniplayer (the "i" key) while the page URL moves to the home
   * page, search or a channel: those URLs name no video, so the last watch page still does.
   */
  const YT_HOST = /(^|\.)youtube\.com$/;
  let lastVideoPage = null;

  function namesVideo(url) {
    try {
      const u = new URL(url, location.href);
      if (!YT_HOST.test(u.hostname)) return true;
      return (
        (u.pathname === '/watch' && u.searchParams.has('v')) ||
        /^\/(shorts|live|embed)\/[^/]+/.test(u.pathname)
      );
    } catch (err) {
      return true;
    }
  }

  /** The page that identifies the video playing here (see namesVideo). */
  function currentPage() {
    if (namesVideo(location.href) || !lastVideoPage) {
      lastVideoPage = RazomShared.pageKey(location.href, location.href);
    }
    return lastVideoPage;
  }

  /** What identifies this video across browsers (the service worker adds page URL and title). */
  function describeVideo(video) {
    return {
      frameUrl: window === window.top ? null : stripUrl(location.href),
      pageUrl: window === window.top ? currentPage() : null,
      mediaKey: mediaKeyOf(video),
      duration: Number.isFinite(video.duration) ? video.duration : null,
    };
  }

  function keyOf(video) {
    return mediaKeyOf(video) || currentPage();
  }

  ns.detect = {
    isVideo,
    videoArea,
    allVideos,
    biggestVideo,
    videoAtPoint,
    stripUrl,
    mediaKeyOf,
    namesVideo,
    currentPage,
    describeVideo,
    keyOf,
  };
})();
