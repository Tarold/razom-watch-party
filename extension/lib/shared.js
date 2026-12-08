/**
 * Pure helpers shared by the service worker (importScripts), the content script (listed before
 * content.js in manifest.json) and the Node tests (require). No chrome.* APIs except in t().
 * sameVideo must match server/src/domain/room.ts.
 */
(function (root) {
  /** Shorter videos (ads, trailers) never count as a new episode on their own. */
  const MIN_EPISODE_S = 180;

  /** Query parameters that change without changing the video (position, tracking, playlist). */
  const VOLATILE_PARAMS =
    /^(t|start|time_continue|si|feature|pp|ab_channel|index|list|fbclid|gclid|utm_.*)$/;

  /** Text in the browser's language (_locales/uk or en). */
  function t(key, ...subs) {
    try {
      return chrome.i18n.getMessage(key, subs) || key;
    } catch (err) {
      return key; // the extension was reloaded under this page
    }
  }

  /**
   * A page URL that still tells videos apart (YouTube's ?v=) but ignores position/tracking.
   * Null if `url` cannot be parsed.
   */
  function pageKey(url, base) {
    try {
      const u = new URL(url, base);
      for (const key of [...u.searchParams.keys()]) {
        if (VOLATILE_PARAMS.test(key)) u.searchParams.delete(key);
      }
      return u.origin + u.pathname + u.search;
    } catch (err) {
      return null;
    }
  }

  /** Origin + path, or null for blob:/data: and unparsable URLs. */
  function stripUrl(url, base) {
    if (!url || url.startsWith('blob:') || url.startsWith('data:')) return null;
    try {
      const u = new URL(url, base);
      return u.origin + u.pathname;
    } catch (err) {
      return null;
    }
  }

  /** Session tokens in media paths (e.g. /hls/AamXi3eRkuBdhA79BA==/) differ between viewers. */
  function isTokenSegment(segment) {
    if (segment.length < 12 || /[_.\-]/.test(segment)) return false;
    return (
      segment.endsWith('=') ||
      (/[a-z]/.test(segment) && /[A-Z]/.test(segment) && /\d/.test(segment))
    );
  }

  /** A media URL without query and per-viewer token segments: the same for every viewer. */
  function mediaUrlKey(url, base) {
    const stripped = stripUrl(url, base);
    if (!stripped) return null;
    const u = new URL(stripped);
    const path = u.pathname
      .split('/')
      .filter((segment) => !isTokenSegment(segment))
      .join('/');
    return u.origin + path;
  }

  /** Same rule as the server (server/src/domain/room.ts). */
  function sameVideo(a, b) {
    if (!a || !b) return false;
    // One player page per episode: different players are different videos.
    if (a.frameUrl && b.frameUrl && a.frameUrl !== b.frameUrl) return false;
    if (a.mediaKey && b.mediaKey) return a.mediaKey === b.mediaKey;
    if (a.frameUrl && b.frameUrl) return true;
    return a.pageUrl === b.pageUrl;
  }

  /** Who may play/pause/seek for the room: same rule as the server, plus the owner. */
  function canControlPlayback({ settings, ownerId, hosts, userId }) {
    const democracy = settings ? settings.democracy !== false : true;
    return Boolean(democracy || (userId && (ownerId === userId || (hosts || []).includes(userId))));
  }

  const shared = {
    MIN_EPISODE_S,
    VOLATILE_PARAMS,
    t,
    pageKey,
    stripUrl,
    isTokenSegment,
    mediaUrlKey,
    sameVideo,
    canControlPlayback,
  };
  root.RazomShared = shared;
  if (typeof module !== 'undefined' && module.exports) module.exports = shared;
})(typeof globalThis !== 'undefined' ? globalThis : self);
