/**
 * What content.js draws over the page: toasts, the banner, the join overlay, the unmute prompt,
 * the start countdown, the connection state and the "Waiting for …" notice. Owns only its own DOM; whatever it needs from the sync state comes
 * in as arguments or callbacks. Listed in manifest.json after lib/shared.js, before content.js;
 * safe to evaluate again (re-injection only redefines the functions).
 */
(() => {
  const ns = (globalThis.RazomContent = globalThis.RazomContent || {});
  const t = (...args) => RazomShared.t(...args);

  // --- Look: palette "Кіно" (see popup.html) ---
  const UI = {
    bg: 'rgba(17,17,20,.88)',
    text: '#f4f1ec',
    accent: '#e63946',
    soft: '#ff8e8e',
    ok: '#3ddc84',
    warn: '#e8a33d',
    font: '12px Inter, "Segoe UI", Roboto, sans-serif',
  };

  /** Where our overlays go: in fullscreen only the fullscreen element is drawn. */
  function overlayHost() {
    return document.fullscreenElement || document.body || document.documentElement;
  }

  /** A small pill in the top right corner; the emoji in the text picks the colour of its dot. */
  function showToast(text) {
    const kinds = [
      [/✅/, UI.ok],
      [/⏳|⏸/, UI.warn],
      [/⚠️|❌|🚫/, UI.accent],
    ];
    const colour = (kinds.find(([re]) => re.test(text)) || [null, UI.soft])[1];
    const clean = text.replace(/\s*(✅|⏳|⏸|⚠️|❌|🚫|🔄|🎬)\s*/gu, ' ').trim();

    let stack = document.getElementById('razom-toasts');
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'razom-toasts';
      stack.style.cssText = `
      position: fixed; top: 12px; right: 12px; z-index: 2147483647; pointer-events: none;
      display: flex; flex-direction: column; align-items: flex-end; gap: 5px;`;
    }
    if (stack.parentNode !== overlayHost()) overlayHost().appendChild(stack);

    const pill = document.createElement('div');
    pill.className = 'toast-notification';
    pill.style.cssText = `
    display: flex; align-items: center; gap: 7px; padding: 5px 11px; border-radius: 14px;
    background: ${UI.bg}; color: ${UI.text}; font: ${UI.font}; max-width: 360px;
    box-shadow: 0 4px 14px rgba(0,0,0,.35); transition: opacity .3s;`;
    const dot = document.createElement('span');
    dot.style.cssText = `width: 7px; height: 7px; border-radius: 50%; flex: none; background: ${colour};`;
    const label = document.createElement('span');
    label.textContent = clean;
    pill.append(dot, label);
    stack.appendChild(pill);
    setTimeout(() => (pill.style.opacity = '0'), 2700);
    setTimeout(() => pill.remove(), 3000);
  }

  /** A bar at the top with buttons; `onChoice(choice)` runs after a click removed it. */
  function showBanner(text, buttons, onChoice) {
    document.getElementById('razom-banner')?.remove();
    const bar = document.createElement('div');
    bar.id = 'razom-banner';
    bar.style.cssText = `
    position: fixed; top: 12px; left: 50%; transform: translateX(-50%); z-index: 2147483647;
    display: flex; gap: 8px; align-items: center; max-width: 90vw; padding: 6px 6px 6px 12px;
    background: ${UI.bg}; color: ${UI.text}; border-radius: 8px; font: ${UI.font};
    box-shadow: 0 4px 16px rgba(0,0,0,.45);`;
    const label = document.createElement('span');
    label.textContent = text;
    label.style.cssText = 'overflow: hidden; text-overflow: ellipsis; white-space: nowrap;';
    bar.appendChild(label);
    for (const b of buttons) {
      const btn = document.createElement('button');
      btn.textContent = b.label;
      const primary = b.choice !== 'later';
      btn.style.cssText = `
      flex: none; border: 0; border-radius: 6px; padding: 5px 10px; cursor: pointer;
      font: 600 ${UI.font}; color: ${primary ? '#fff' : UI.text};
      background: ${primary ? UI.accent : '#26262c'};`;
      btn.addEventListener('click', () => {
        bar.remove();
        onChoice(b.choice);
      });
      bar.appendChild(btn);
    }
    overlayHost().appendChild(bar);
  }

  /**
   * Browsers block playback that no click started (a tab the extension opened, a player that
   * waits for a click on its preview). One click on this overlay removes it and calls `onJoin`,
   * which starts the video and joins the room.
   */
  function showJoinOverlay(onJoin) {
    if (document.getElementById('razom-join')) return;
    const overlay = document.createElement('div');
    overlay.id = 'razom-join';
    overlay.style.cssText = `
    position: fixed; inset: 0; z-index: 2147483647; background: rgba(0,0,0,.55);
    display: flex; align-items: center; justify-content: center; cursor: pointer;`;
    const button = document.createElement('div');
    button.textContent = t('joinOverlay');
    button.style.cssText = `
    background: ${UI.accent}; color: #fff; padding: 12px 22px; border-radius: 10px;
    font: 600 16px Inter, "Segoe UI", Roboto, sans-serif; box-shadow: 0 4px 20px rgba(0,0,0,.5);`;
    overlay.appendChild(button);
    overlay.addEventListener('click', () => {
      overlay.remove();
      onJoin();
    });
    overlayHost().appendChild(overlay);
  }

  /**
   * "Click for sound" over a video started muted. `shouldBePlaying()` says whether the room
   * still wants it playing (then the click also restarts a paused video).
   */
  function showUnmutePrompt(video, shouldBePlaying) {
    if (document.getElementById('razom-unmute')) return;
    const pill = document.createElement('div');
    pill.id = 'razom-unmute';
    pill.textContent = t('unmutePrompt');
    pill.style.cssText = `
    position: fixed; left: 50%; bottom: 64px; transform: translateX(-50%); z-index: 2147483647;
    padding: 8px 14px; border-radius: 16px; cursor: pointer; white-space: nowrap;
    background: ${UI.accent}; color: #fff; font: 600 13px Inter, "Segoe UI", Roboto, sans-serif;
    box-shadow: 0 4px 16px rgba(0,0,0,.45);`;
    const done = () => {
      pill.remove();
      video.removeEventListener('volumechange', onVolume);
    };
    const onVolume = () => {
      if (!video.muted) done(); // unmuted in the player itself
    };
    video.addEventListener('volumechange', onVolume);
    pill.addEventListener('click', (e) => {
      e.stopPropagation();
      video.muted = false; // a click in this frame: the browser allows sound now
      if (video.paused && shouldBePlaying()) video.play().catch(() => {});
      done();
    });
    overlayHost().appendChild(pill);
  }

  // --- Countdown over the video while a common start is ahead ---
  let countdown = null; // { el, raf }

  function hideCountdown() {
    if (!countdown) return;
    cancelAnimationFrame(countdown.raf);
    countdown.el.remove();
    countdown = null;
  }

  /**
   * Counts down to `at` (server clock) over `video`. `now()` is the server clock; the countdown
   * goes away once `stillWanted()` is false (another video, suspended).
   */
  function showCountdown(video, at, now, stillWanted) {
    hideCountdown();
    const total = Math.max(1, at - now());
    const el = document.createElement('div');
    el.id = 'razom-countdown';
    el.style.cssText = `
    position: fixed; z-index: 2147483647; pointer-events: none;
    display: flex; align-items: center; justify-content: center;`;
    const R = 27;
    const C = 2 * Math.PI * R;
    // Built node by node: pages like YouTube forbid innerHTML (Trusted Types).
    const NS = 'http://www.w3.org/2000/svg';
    const disc = document.createElement('div');
    disc.style.cssText = `position:relative;width:64px;height:64px;border-radius:50%;
    background:rgba(17,17,20,.75);box-shadow:0 4px 16px rgba(0,0,0,.4);`;
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('width', '64');
    svg.setAttribute('height', '64');
    svg.setAttribute('viewBox', '0 0 64 64');
    svg.style.cssText = 'position:absolute;inset:0;transform:rotate(-90deg)';
    const circle = (stroke) => {
      const c = document.createElementNS(NS, 'circle');
      for (const [k, v] of Object.entries({ cx: 32, cy: 32, r: R, fill: 'none', stroke, 'stroke-width': 4 })) {
        c.setAttribute(k, String(v));
      }
      svg.appendChild(c);
      return c;
    };
    circle('rgba(255,255,255,.18)');
    const ring = circle(UI.accent);
    ring.setAttribute('stroke-linecap', 'round');
    ring.setAttribute('stroke-dasharray', String(C));
    const num = document.createElement('div');
    num.style.cssText = `position:absolute;inset:0;display:flex;align-items:center;
    justify-content:center;color:${UI.text};font:800 26px Inter,"Segoe UI",Roboto,sans-serif;`;
    disc.append(svg, num);
    el.appendChild(disc);
    countdown = { el, raf: 0 };
    const tick = () => {
      if (!countdown || countdown.el !== el) return;
      const left = at - now();
      if (left <= 0 || !stillWanted()) {
        hideCountdown();
        return;
      }
      // In fullscreen only the fullscreen element is drawn: put the countdown inside it.
      const host = overlayHost();
      if (el.parentNode !== host) host.appendChild(el);
      const r = video.getBoundingClientRect();
      const visible = r.width > 40 && r.height > 40;
      el.style.left = `${visible ? r.left : 0}px`;
      el.style.top = `${visible ? r.top : 0}px`;
      el.style.width = `${visible ? r.width : window.innerWidth}px`;
      el.style.height = `${visible ? r.height : window.innerHeight}px`;
      num.textContent = String(Math.ceil(left / 1000));
      ring.style.strokeDashoffset = String(C * (1 - left / total));
      countdown.raf = requestAnimationFrame(tick);
    };
    tick();
  }

  // --- Connection state over the synced video: lost (with a countdown) or back ---
  let connection = null; // { el, title, detail, timer, video, view, reconnectAt }

  function hideConnection() {
    if (!connection) return;
    clearInterval(connection.timer);
    document.removeEventListener('fullscreenchange', placeConnection);
    connection.el.remove();
    connection = null;
  }

  /** Puts the overlay over the video, inside the fullscreen element when there is one. */
  function placeConnection() {
    if (!connection) return;
    const { el, video } = connection;
    if (!video.isConnected) {
      hideConnection();
      return;
    }
    const host = overlayHost();
    if (el.parentNode !== host) host.appendChild(el);
    const r = video.getBoundingClientRect();
    const visible = r.width > 40 && r.height > 40;
    el.style.left = `${visible ? r.left : 0}px`;
    el.style.top = `${visible ? r.top : 0}px`;
    el.style.width = `${visible ? r.width : window.innerWidth}px`;
    el.style.height = `${visible ? r.height : window.innerHeight}px`;
    if (connection.view === 'down') {
      const left = RazomShared.secondsUntil(connection.reconnectAt, Date.now());
      connection.detail.textContent =
        left === null ? '' : left > 0 ? t('connRetryIn', String(left)) : t('connRetryNow');
    }
  }

  /**
   * `view` 'down': "Connection lost" with a countdown to `reconnectAt` (Date.now() clock);
   * 'back': "Back together" (the caller hides it); 'failed': "Can't reconnect" with `reason`.
   * Stays until hideConnection().
   */
  function showConnection(video, view, reconnectAt, reason) {
    if (connection && connection.video !== video) hideConnection();
    if (!connection) {
      const el = document.createElement('div');
      el.id = 'razom-connection';
      el.style.cssText = `
      position: fixed; z-index: 2147483647; pointer-events: none;
      display: flex; align-items: center; justify-content: center;`;
      const box = document.createElement('div');
      box.style.cssText = `
      display: flex; flex-direction: column; align-items: center; gap: 4px;
      padding: 10px 18px; border-radius: 10px; background: ${UI.bg}; color: ${UI.text};
      font: 600 15px Inter, "Segoe UI", Roboto, sans-serif; text-align: center;
      box-shadow: 0 4px 20px rgba(0,0,0,.5);`;
      const title = document.createElement('div');
      const detail = document.createElement('div');
      detail.style.cssText = `font: ${UI.font}; opacity: .75;`;
      box.append(title, detail);
      el.appendChild(box);
      connection = { el, title, detail, video, timer: 0 };
      // Fullscreen shows only the fullscreen element: move into it (and back out) at once.
      document.addEventListener('fullscreenchange', placeConnection);
      // Follows the video and counts down; the timer stops in hideConnection().
      connection.timer = setInterval(placeConnection, 250);
    }
    connection.view = view;
    connection.reconnectAt = reconnectAt;
    const down = view === 'down';
    const failed = view === 'failed';
    connection.title.textContent = t(failed ? 'connFailed' : down ? 'connLost' : 'connBack');
    connection.title.style.color = down || failed ? UI.warn : UI.ok;
    connection.detail.style.display = down || failed ? '' : 'none';
    if (failed) connection.detail.textContent = reason || '';
    placeConnection();
  }

  // --- "Waiting for Olya…" over the synced video while the room waits for a dropped member ---
  let waiting = null; // { el, video, timer }

  function hideWaiting() {
    if (!waiting) return;
    clearInterval(waiting.timer);
    waiting.el.remove();
    waiting = null;
  }

  function placeWaiting() {
    if (!waiting) return;
    const { el, video } = waiting;
    if (!video.isConnected) {
      hideWaiting();
      return;
    }
    // In fullscreen only the fullscreen element is drawn: put the notice inside it.
    const host = overlayHost();
    if (el.parentNode !== host) host.appendChild(el);
    const r = video.getBoundingClientRect();
    const visible = r.width > 40 && r.height > 40;
    el.style.left = `${visible ? r.left + r.width / 2 : window.innerWidth / 2}px`;
    el.style.top = `${Math.max(12, visible ? r.top + 12 : 12)}px`;
  }

  /** A pill at the top of `video` with `text`; stays (and follows the video) until hideWaiting(). */
  function showWaiting(video, text) {
    if (waiting && waiting.video !== video) hideWaiting();
    if (!waiting) {
      const el = document.createElement('div');
      el.id = 'razom-waiting';
      el.style.cssText = `
      position: fixed; z-index: 2147483647; pointer-events: none; transform: translateX(-50%);
      display: flex; align-items: center; gap: 7px; padding: 6px 13px; border-radius: 14px;
      background: ${UI.bg}; color: ${UI.text}; font: 600 13px Inter, "Segoe UI", Roboto, sans-serif;
      white-space: nowrap; max-width: 90vw; overflow: hidden; text-overflow: ellipsis;
      box-shadow: 0 4px 16px rgba(0,0,0,.45);`;
      const dot = document.createElement('span');
      dot.style.cssText = `width: 7px; height: 7px; border-radius: 50%; flex: none; background: ${UI.warn};`;
      const label = document.createElement('span');
      el.append(dot, label);
      waiting = { el, label, video, timer: setInterval(placeWaiting, 250) };
    }
    waiting.label.textContent = text;
    placeWaiting();
  }

  // --- "The server didn't confirm…" with Sync, over the synced video (also in fullscreen) ---
  let ackWarning = null; // { el, video, timer }

  function hideAckWarning() {
    if (!ackWarning) return;
    clearInterval(ackWarning.timer);
    document.removeEventListener('fullscreenchange', placeAckWarning);
    ackWarning.el.remove();
    ackWarning = null;
  }

  function placeAckWarning() {
    if (!ackWarning) return;
    const { el, video } = ackWarning;
    if (!video.isConnected) {
      hideAckWarning();
      return;
    }
    // In fullscreen only the fullscreen element is drawn: put the warning inside it.
    const host = overlayHost();
    if (el.parentNode !== host) host.appendChild(el);
    const r = video.getBoundingClientRect();
    const visible = r.width > 40 && r.height > 40;
    el.style.left = `${visible ? r.left + r.width / 2 : window.innerWidth / 2}px`;
    el.style.top = `${Math.max(12, visible ? r.top + 12 : 12)}px`;
  }

  /**
   * A bar at the top of `video` with `text` and buttons; `onChoice(choice)` runs after a click
   * removed it. Follows the video, in and out of fullscreen, until a click or hideAckWarning().
   */
  function showAckWarning(video, text, buttons, onChoice) {
    hideAckWarning();
    const el = document.createElement('div');
    el.id = 'razom-ack-warning';
    el.style.cssText = `
    position: fixed; z-index: 2147483647; transform: translateX(-50%);
    display: flex; gap: 8px; align-items: center; max-width: min(90vw, 560px);
    padding: 6px 6px 6px 12px; background: ${UI.bg}; color: ${UI.text}; border-radius: 8px;
    font: ${UI.font}; box-shadow: 0 4px 16px rgba(0,0,0,.45);`;
    const dot = document.createElement('span');
    dot.style.cssText = `width: 7px; height: 7px; border-radius: 50%; flex: none; background: ${UI.warn};`;
    const label = document.createElement('span');
    label.textContent = text;
    // Wraps instead of cutting the text off on a narrow player.
    label.style.cssText = 'flex: 1 1 auto; line-height: 1.35;';
    el.append(dot, label);
    for (const b of buttons) {
      const btn = document.createElement('button');
      btn.textContent = b.label;
      const primary = b.choice !== 'later';
      btn.style.cssText = `
      flex: none; border: 0; border-radius: 6px; padding: 5px 10px; cursor: pointer;
      font: 600 ${UI.font}; color: ${primary ? '#fff' : UI.text};
      background: ${primary ? UI.accent : '#26262c'};`;
      btn.addEventListener('click', () => {
        hideAckWarning();
        onChoice(b.choice);
      });
      el.appendChild(btn);
    }
    ackWarning = { el, video, timer: setInterval(placeAckWarning, 250) };
    document.addEventListener('fullscreenchange', placeAckWarning);
    placeAckWarning();
  }

  ns.overlays = {
    UI,
    overlayHost,
    showToast,
    showBanner,
    showJoinOverlay,
    showUnmutePrompt,
    showCountdown,
    hideCountdown,
    showConnection,
    hideConnection,
    showWaiting,
    hideWaiting,
    showAckWarning,
    hideAckWarning,
  };
})();
