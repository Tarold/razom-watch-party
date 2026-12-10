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

  // --- Pings: someone's cursor with radar rings at a spot of the picture, for 1.5 s ---

  /** Where `video`'s picture is drawn (client px), letterboxing left out. */
  function pictureRect(video) {
    const style = getComputedStyle(video);
    return RazomShared.videoPictureRect(
      video.getBoundingClientRect(),
      video.videoWidth,
      video.videoHeight,
      style.objectFit,
      style.objectPosition,
    );
  }

  const MAX_PINGS = 8;
  const pings = new Set();

  /**
   * A ping at fractions `x`, `y` of `video`'s picture: a cursor in `colour` with radar rings and,
   * if given, `name` beside it. Follows the video (also into and out of fullscreen) and goes
   * away after RazomShared.PING_SHOWN_MS.
   */
  function showPing(video, x, y, { name = null, colour = UI.accent } = {}) {
    const shownMs = RazomShared.PING_SHOWN_MS;
    if (pings.size >= MAX_PINGS) dropPing([...pings][0]);
    const el = document.createElement('div');
    el.className = 'razom-ping';
    el.style.cssText = `
    position: fixed; z-index: 2147483647; pointer-events: none; width: 0; height: 0;`;
    for (let i = 0; i < 3; i++) {
      const ring = document.createElement('div');
      ring.style.cssText = `
      position: absolute; left: -36px; top: -36px; width: 72px; height: 72px; box-sizing: border-box;
      border-radius: 50%; border: 2px solid ${colour}; opacity: 0;
      box-shadow: 0 0 10px ${colour};`;
      el.appendChild(ring);
      ring.animate(
        [
          { transform: 'scale(.12)', opacity: 0.95 },
          { transform: 'scale(1)', opacity: 0 },
        ],
        { duration: 900, delay: i * 280, easing: 'cubic-bezier(.2,.6,.35,1)', fill: 'both' },
      );
    }
    const dot = document.createElement('div');
    dot.style.cssText = `
    position: absolute; left: -4px; top: -4px; width: 8px; height: 8px; border-radius: 50%;
    background: ${colour}; box-shadow: 0 0 8px ${colour};`;
    el.appendChild(dot);
    // The cursor, its tip on the point. Built node by node: pages like YouTube forbid innerHTML.
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('width', '22');
    svg.setAttribute('height', '22');
    svg.setAttribute('viewBox', '0 0 22 22');
    svg.style.cssText = 'position:absolute;left:0;top:0;overflow:visible;filter:drop-shadow(0 2px 3px rgba(0,0,0,.55))';
    const arrow = document.createElementNS(NS, 'path');
    arrow.setAttribute('d', 'M1 1 L1 17 L5.5 12.8 L8.6 20 L11.6 18.7 L8.6 11.6 L14.5 11.6 Z');
    arrow.setAttribute('fill', colour);
    arrow.setAttribute('stroke', '#fff');
    arrow.setAttribute('stroke-width', '1.4');
    arrow.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(arrow);
    el.appendChild(svg);
    svg.animate([{ transform: 'scale(.4)' }, { transform: 'scale(1.15)' }, { transform: 'scale(1)' }], {
      duration: 260,
      easing: 'ease-out',
    });
    if (name) {
      const label = document.createElement('div');
      label.className = 'razom-ping-name';
      label.textContent = name;
      label.style.cssText = `
      position: absolute; left: 16px; top: 20px; padding: 2px 8px; border-radius: 9px;
      background: ${colour}; color: #111114; font: 700 12px Inter, "Segoe UI", Roboto, sans-serif;
      white-space: nowrap; max-width: 220px; overflow: hidden; text-overflow: ellipsis;
      box-shadow: 0 2px 8px rgba(0,0,0,.45);`;
      el.appendChild(label);
    }
    el.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: 350,
      delay: shownMs - 350,
      fill: 'forwards',
    });
    pings.add(el);
    const end = performance.now() + shownMs;
    const place = () => {
      if (!pings.has(el)) return; // gone already
      if (performance.now() >= end || !video.isConnected) {
        dropPing(el);
        return;
      }
      placeOnTop(el);
      const at = RazomShared.pictureToClient(pictureRect(video), x, y);
      el.style.left = `${at.left}px`;
      el.style.top = `${at.top}px`;
      requestAnimationFrame(place);
    };
    place();
    // rAF does not run in a hidden tab: the timer still takes the ping away.
    setTimeout(() => dropPing(el), shownMs + 100);
  }

  /**
   * In fullscreen only the fullscreen element is drawn, so the ping goes inside it; but nothing
   * inside a <video> is drawn, so when the video itself is fullscreen (native controls) the ping
   * becomes a popover: the browser's top layer, above the fullscreen video.
   */
  function placeOnTop(el) {
    const fs = document.fullscreenElement;
    const popover = fs instanceof HTMLVideoElement && typeof el.showPopover === 'function';
    const host = popover ? document.body || document.documentElement : overlayHost();
    if (el.parentNode !== host) host.appendChild(el);
    if (popover && !el.matches(':popover-open')) {
      el.popover = 'manual';
      // Undo the popover's own look (centred box with border and background).
      Object.assign(el.style, {
        inset: 'auto',
        margin: '0',
        padding: '0',
        border: '0',
        background: 'transparent',
        overflow: 'visible',
      });
      try {
        el.showPopover();
      } catch (err) {
        // Not connected yet, or the page forbids it: drawn as a plain element.
      }
    } else if (!popover && el.popover && el.matches(':popover-open')) {
      el.hidePopover(); // out of the video's fullscreen: a plain element again
    }
  }

  function dropPing(el) {
    el.remove();
    pings.delete(el);
  }

  ns.overlays = {
    pictureRect,
    showPing,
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
