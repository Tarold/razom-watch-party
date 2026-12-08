/**
 * Points the page's player iframe at the room's episode (series sites keep one page URL).
 * Listed in manifest.json after content/detect.js, before content.js. Safe to evaluate again:
 * the steering state lives on the namespace (so a copy evaluated later steers the same target
 * and the one pointerdown listener stops it), and that listener is registered once per world.
 */
(() => {
  const ns = (globalThis.RazomContent = globalThis.RazomContent || {});
  const state = (ns.steerState = ns.steerState || {
    target: null, // frame URL the page's player should show
    observer: null,
    timer: null,
  });
  const stripUrl = (url) => ns.detect.stripUrl(url);

  /** Points the player iframe at the target; true once it shows it. */
  function steerFrame() {
    if (!state.target) return true;
    let origin;
    try {
      origin = new URL(state.target).origin;
    } catch (err) {
      return true;
    }
    const frames = [...document.querySelectorAll('iframe')].filter((f) => {
      try {
        return Boolean(f.getAttribute('src')) && new URL(f.src, location.href).origin === origin;
      } catch (err) {
        return false;
      }
    });
    if (frames.length === 0) return false;
    if (frames.some((f) => stripUrl(f.src) === state.target)) return true;
    // Playlists on many sites are `<li data-file="//player/vod/123">`: clicking the episode keeps
    // the site's own state (highlight, autoplay-next order) right.
    const item = [...document.querySelectorAll('[data-file]')].find(
      (el) => stripUrl(el.getAttribute('data-file')) === state.target,
    );
    if (item) {
      item.click();
      if (frames.some((f) => stripUrl(f.src) === state.target)) return true;
    }
    const area = (f) => f.getBoundingClientRect().width * f.getBoundingClientRect().height;
    const biggest = frames.reduce((x, y) => (area(x) >= area(y) ? x : y));
    biggest.src = state.target;
    return true;
  }

  function stopSteering() {
    clearTimeout(state.timer);
    if (state.observer) state.observer.disconnect();
    state.observer = null;
    state.target = null;
  }

  /**
   * Steers to `frameUrl` (or stops on a falsy one). Players are often inserted or set to a
   * default episode after load: keep steering a while.
   */
  function ensureFrame(frameUrl) {
    if (!frameUrl) {
      stopSteering();
      return;
    }
    state.target = frameUrl;
    steerFrame();
    if (!state.observer) {
      state.observer = new MutationObserver(steerFrame);
      state.observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src'],
      });
    }
    clearTimeout(state.timer);
    state.timer = setTimeout(stopSteering, 30000);
  }

  ns.steer = { steerFrame, stopSteering, ensureFrame };

  // The user picking an episode in the playlist themselves wins over steering.
  if (!ns.steerListening) {
    ns.steerListening = true;
    document.addEventListener(
      'pointerdown',
      (e) => {
        if (e.isTrusted && e.target.closest && e.target.closest('[data-file]')) {
          ns.steer.stopSteering();
        }
      },
      true,
    );
  }
})();
