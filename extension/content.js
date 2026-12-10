// Guard: the service worker may inject this file again into a tab that already has it.
(() => {
// After the extension is reloaded, a copy left on the page is orphaned (no chrome.runtime):
// then a fresh one must take over.
if (window.__razomAlive && window.__razomAlive()) return;
// lib/shared.js is listed (and injected) before this file; without it nothing here works.
if (typeof RazomShared === 'undefined') return;
// content/*.js are listed (and injected) before this file too: overlays, video detection, steering.
const RC = typeof RazomContent === 'undefined' ? null : RazomContent;
if (!RC || !RC.overlays || !RC.detect || !RC.steer) return;
const {
  t,
  MIN_EPISODE_S,
  connectionOverlayState,
  resyncJumpLabel,
  formatPosition,
  FAILED_SHOWN_MS,
  memberNotice,
  seekIsEcho,
} = RazomShared;
const overlays = RC.overlays;
const { showToast } = overlays;
const {
  isVideo,
  videoArea,
  allVideos,
  biggestVideo,
  videoAtPoint,
  mediaKeyOf,
  describeVideo,
  keyOf,
} = RC.detect;
const { ensureFrame } = RC.steer;
window.__razomAlive = () => Boolean(chrome.runtime && chrome.runtime.id);

let activeVideo = null;
let isInitializing = false;
let lastRightClickedVideo = null;

// --- Room membership and rights (cached from chrome.storage.local, kept current below) ---
let roomSettings = null;
let isOwner = false;
let ownerId = null;
let hosts = [];
let myUserId; // raw stored value: undefined until the service worker creates it
let cacheLoaded = false; // until then apply-status reads myUserId from storage itself
const changedBeforeLoad = new Set(); // keys onChanged already set: newer than the first read
let inRoom = false; // video detection runs only while we are in a room

// --- Our own changes to the player are not user actions ---
// Until this time (Date.now()), player events are ours (a remote state being applied).
let remoteUntil = 0;
// Remote actions still waiting on an async player call (see holdRemote).
let remoteHolds = 0;

/** Treats player events in the next `ms` as ours; never shortens a window already set. */
function markRemote(ms = 500) {
  remoteUntil = Math.max(remoteUntil, Date.now() + ms);
}

/**
 * Treats player events as ours until the returned release() is called, then 500 ms more.
 * Released by itself after `maxMs` so a call that never settles cannot mute the user forever.
 */
function holdRemote(maxMs = 10000) {
  remoteHolds++;
  let held = true;
  const release = (extend = true) => {
    if (!held) return;
    held = false;
    clearTimeout(timer);
    remoteHolds--;
    if (extend) markRemote();
  };
  const timer = setTimeout(() => release(false), maxMs);
  return release;
}

function isRemote() {
  return remoteHolds > 0 || Date.now() < remoteUntil;
}

/** Where our own last seek (a remote state being applied) sent the video. */
let remoteSeekTarget = null;

/**
 * True if a player event is the echo of our own change, not the user's. Inside a remote window
 * every play, pause and speed change counts as ours, but a seek only if it ended where we sent
 * the video (or where the room is): a seek anywhere else is the user's, even then.
 */
function isOwnEvent(type, video) {
  if (!isRemote()) return false;
  if (type !== 'seeked') return true;
  const room = roomState ? expectedPosition(roomState) : null;
  return seekIsEcho(video.currentTime, [remoteSeekTarget, room], ECHO_TOLERANCE_S);
}

// --- Playback clock ---
// Room state timestamps are on the server clock; the service worker measures our offset to it.
const DRIFT_CHECK_MS = 1000;
const SEEK_THRESHOLD_S = 1.0; // drift above this: jump
const NUDGE_THRESHOLD_S = 0.1; // drift above this: speed up / slow down slightly
const SETTLED_THRESHOLD_S = 0.04; // back to normal speed below this
// Speed change proportional to drift (closes it in ~4 s), at most ±10%; the browser keeps
// the pitch, so this is barely noticeable.
const NUDGE_TIME_CONSTANT_S = 4;
const MAX_NUDGE = 0.1;
const SEEK_COOLDOWN_MS = 5000; // let a slow connection buffer before jumping again
const APPLY_SEEK_THRESHOLD_S = 0.4; // while playing; smaller drift is nudged away
const PAUSED_SEEK_THRESHOLD_S = 0.05; // a jump while paused is invisible, so be exact
const ECHO_TOLERANCE_S = 1.0;

let clockOffset = 0;
/** Last known room state { playerStatus, second, timestamp } on the server clock. */
let roomState = null;
/**
 * The room version of the last room state applied here (null if unknown): sent with our
 * play/pause/seek so the server can tell whether someone's change crossed it.
 */
let appliedVersion = null;
/**
 * Our re-request of the room's state after its first one (see applyRemoteStatus): its reply
 * shows the room as it was then, so it must not undo what the user did meanwhile.
 * { version, until, userActed }, or null.
 */
let rerequest = null;
const REREQUEST_GUARD_MS = 5000;
let driftTimer = null;
let nudging = false;
let lastCorrectionSeekAt = 0;
/** The room's playback speed; drift nudges are relative to it. */
let baseRate = 1;
/** The last rate we set ourselves: a ratechange to anything else is the user's choice. */
let lastSetRate = null;

chrome.storage.local.get(
  [
    'clock',
    'settings',
    'isOwner',
    'ownerId',
    'hosts',
    'myUserId',
    'roomId',
    'connected',
    'reconnecting',
    'reconnectAt',
    'connectionFailed',
    'waiting',
    'buffering',
    'prefs',
    'pointsSupported',
  ],
  (res) => {
    const fresh = (key) => !changedBeforeLoad.has(key);
    if (fresh('clock') && res.clock && typeof res.clock.offset === 'number') {
      clockOffset = res.clock.offset;
    }
    if (fresh('settings')) roomSettings = res.settings || { democracy: true };
    if (fresh('isOwner')) isOwner = res.isOwner || false;
    if (fresh('ownerId')) ownerId = res.ownerId || null;
    if (fresh('hosts')) hosts = Array.isArray(res.hosts) ? res.hosts : [];
    if (fresh('myUserId')) myUserId = res.myUserId;
    for (const key of ['connected', 'reconnecting', 'reconnectAt']) {
      if (fresh(key)) connStatus[key] = res[key];
    }
    if (fresh('connectionFailed')) setConnectionFailed(res.connectionFailed);
    if (fresh('waiting')) waitingUsers = res.waiting || null;
    if (fresh('buffering')) bufferingUsers = res.buffering || null;
    if (fresh('prefs')) pingButton = RazomShared.pingButtonPref(res.prefs);
    if (fresh('pointsSupported')) pointsSupported = Boolean(res.pointsSupported);
    cacheLoaded = true;
    if (fresh('roomId')) setInRoom(res.roomId, 500);
    updateConnectionOverlay();
  },
);

function serverNow() {
  return Date.now() + clockOffset;
}

function isPlayingStatus(state) {
  return state.playerStatus === 'PLAYING';
}

/** Where the room is right now, in seconds of video. */
function expectedPosition(state) {
  if (!isPlayingStatus(state)) return state.second;
  const rate = state.rate || 1;
  return state.second + (Math.max(0, serverNow() - state.timestamp) / 1000) * rate;
}

/** True if a local player event just reflects the room's state, so it is not news. */
function matchesRoom(status) {
  if (!roomState) return false;
  return (
    isPlayingStatus(status) === isPlayingStatus(roomState) &&
    Math.abs((status.rate || 1) - (roomState.rate || 1)) < 0.01 &&
    Math.abs(status.second - expectedPosition(roomState)) < ECHO_TOLERANCE_S
  );
}

function seekAsRemote(video, second) {
  markRemote();
  remoteSeekTo(video, second);
}

/** Moves the video to the room's position (an echo-to-be: see isOwnEvent). */
function remoteSeekTo(video, second) {
  remoteSeekTarget = second;
  video.currentTime = second;
}

function setRate(video, rate) {
  lastSetRate = rate;
  if (Math.abs(video.playbackRate - rate) > 0.001) video.playbackRate = rate;
}

/** `factor` around the room speed, e.g. 1.05 = 5% faster than the room. */
function setNudge(video, factor) {
  setRate(video, Math.round(baseRate * factor * 1000) / 1000);
  nudging = factor !== 1;
}

function stopNudge(video) {
  if (nudging && video) setRate(video, baseRate);
  nudging = false;
}

/**
 * Keeps a playing video on the room's timeline: small drift (buffering hiccups, the delay
 * of the last message) is absorbed by playing slightly faster or slower; large drift is a jump.
 */
function correctDrift() {
  const video = activeVideo;
  if (!video || !roomState || isInitializing || isRemote()) return;
  if (suspended || !onAttachedVideo() || startTimer) {
    stopNudge(video);
    return;
  }
  if (
    !isPlayingStatus(roomState) ||
    video.paused ||
    video.seeking ||
    video.readyState < 3 // HAVE_FUTURE_DATA: still buffering
  ) {
    stopNudge(video);
    return;
  }
  const expected = expectedPosition(roomState);
  if (Number.isFinite(video.duration) && expected > video.duration - 1) {
    stopNudge(video);
    return;
  }
  const drift = expected - video.currentTime; // positive: we are behind
  const size = Math.abs(drift);
  if (size > SEEK_THRESHOLD_S) {
    if (Date.now() - lastCorrectionSeekAt < SEEK_COOLDOWN_MS) return;
    lastCorrectionSeekAt = Date.now();
    stopNudge(video);
    seekAsRemote(video, expected);
  } else if (size > NUDGE_THRESHOLD_S) {
    const nudge = Math.max(
      -MAX_NUDGE,
      Math.min(MAX_NUDGE, drift / NUDGE_TIME_CONSTANT_S),
    );
    setNudge(video, Math.round((1 + nudge) * 100) / 100);
  } else if (size < SETTLED_THRESHOLD_S) {
    stopNudge(video);
  }
}

function startDriftCorrection() {
  stopDriftCorrection();
  driftTimer = setInterval(() => {
    correctDrift();
    checkBuffering();
  }, DRIFT_CHECK_MS);
}

/** Also ends a reported stall: the video it was about stops being synced (or is replaced). */
function stopDriftCorrection() {
  if (driftTimer) clearInterval(driftTimer);
  driftTimer = null;
  stopNudge(activeVideo);
  bufferingReporter.recovered();
}

// --- Buffering: a stall over 1.5 s is told to the room (the others see "Olya is buffering…") ---
/**
 * Whether our video's stall matters to the room: the synced video, joined, while the room
 * plays (not before a common start, not while it is paused) and the video wants to play but
 * has no data. Stalls after seeks count too (ours or the user's): the room is waiting either way.
 */
function stallCounts() {
  const video = activeVideo;
  return (
    Boolean(video) &&
    inRoom &&
    !suspended &&
    !isInitializing &&
    onAttachedVideo() &&
    !startTimer &&
    Boolean(roomState) &&
    isPlayingStatus(roomState) &&
    roomState.timestamp <= serverNow() &&
    !video.paused &&
    video.readyState < 3 // HAVE_FUTURE_DATA
  );
}

const bufferingReporter = RazomShared.createBufferingReporter({
  report: (value) => safeSendMessage({ action: 'buffering', buffering: value }),
  stillStalled: stallCounts,
});

/**
 * Once a second: a reported stall is over when the video has data again, even without a
 * playing / canplay event (the room paused for us meanwhile), or when it is not ours any more.
 */
function checkBuffering() {
  if (!bufferingReporter.reported) return;
  const video = activeVideo;
  if (!video || !inRoom || suspended || !onAttachedVideo() || video.readyState >= 3) {
    bufferingReporter.recovered();
  }
}

// --- Helpers ---
function safeSendMessage(message) {
  if (!chrome.runtime?.id) {
    return;
  }
  try {
    chrome.runtime.sendMessage(message).catch((err) => {
      if (err.message.includes('Extension context invalidated')) return;
      console.error('Razom send error:', err);
    });
  } catch (e) {
    console.log('Context lost.');
  }
}

// Toasts, banner, join overlay, unmute prompt and countdown: content/overlays.js.

// --- Connection state over the synced video (the service worker keeps it in storage) ---
const BACK_SHOWN_MS = 2000;
/** { connected, reconnecting, reconnectAt } as last stored by the service worker. */
const connStatus = { connected: false, reconnecting: false, reconnectAt: null };
let connView = 'hidden'; // 'hidden' | 'down' | 'back' | 'failed': see connectionOverlayState
let backTimer = null;
/** The service worker gave up reconnecting: { code, message, at }, or null. */
let connFailed = null;
let failedTimer = null;
/**
 * The video we were synced to when it was detached: giving up also leaves the room, which
 * detaches the video, and "Can't reconnect" is still shown over it for a while.
 */
let detachedVideo = null;
let detachedAt = 0;

function setConnectionFailed(failed) {
  connFailed = failed && typeof failed.at === 'number' ? failed : null;
  clearTimeout(failedTimer);
  failedTimer = null;
  if (!connFailed) return;
  // Hidden again once FAILED_SHOWN_MS has passed (connectionOverlayState checks the time).
  const left = connFailed.at + FAILED_SHOWN_MS - Date.now();
  if (left > 0) {
    failedTimer = setTimeout(() => {
      failedTimer = null;
      updateConnectionOverlay();
    }, left + 50);
  }
}

// --- "Waiting for Olya…": the room paused for a dropped member (the service worker stores who) ---
/** The server's `waiting` users ({ userId, displayName }), or null. */
let waitingUsers = null;

/** Other members whose player is buffering ({ userId, displayName }), or null. */
let bufferingUsers = null;

/** "Waiting for Olya…" and / or "Petro is buffering…" over our synced video, or nothing. */
function updateWaitingNotice() {
  const notice = inRoom
    ? memberNotice(waitingUsers, bufferingUsers, myUserId, {
        waiting: t('waitingSomeone'),
        buffering: t('memberSomeone'),
      })
    : null;
  if (!notice || !activeVideo) {
    overlays.hideWaiting();
    return;
  }
  const parts = [];
  if (notice.waiting) parts.push(t('waitingFor', notice.waiting));
  if (notice.buffering) {
    parts.push(t(notice.bufferingMany ? 'bufferingMany' : 'bufferingOne', notice.buffering));
  }
  overlays.showWaiting(activeVideo, parts.join(' · '));
}

/**
 * Shows "Connection lost" / "Back together" / "Can't reconnect" over our synced video, or hides
 * it; the waiting notice follows the same video, so it is updated here too.
 */
function updateConnectionOverlay() {
  updateWaitingNotice();
  const next = connectionOverlayState(connView, {
    inRoom,
    ...connStatus,
    failedAt: connFailed ? connFailed.at : null,
    now: Date.now(),
  });
  if (next !== 'back' && backTimer) {
    clearTimeout(backTimer);
    backTimer = null;
  }
  if (next === 'back' && connView !== 'back') {
    backTimer = setTimeout(() => {
      backTimer = null;
      connView = 'hidden';
      overlays.hideConnection();
    }, BACK_SHOWN_MS);
  }
  connView = next;
  // Only a video detached by that very give-up (not one the user unsynced long before).
  const detachedByFailure =
    next === 'failed' &&
    detachedVideo &&
    detachedVideo.isConnected &&
    Math.abs(detachedAt - connFailed.at) < 5000;
  const video = activeVideo || (detachedByFailure ? detachedVideo : null);
  if (next === 'hidden' || !video) {
    overlays.hideConnection();
  } else if (next === 'failed') {
    overlays.showConnection(video, next, null, RazomShared.errorText(connFailed));
  } else {
    overlays.showConnection(video, next, connStatus.reconnectAt);
  }
}

// Back online: the service worker may not get (or may have slept through) its own event.
// One message per tab is enough: the top frame sends it, and only while we are in a room.
if (window === window.top) {
  window.addEventListener('online', () => {
    if (inRoom) safeSendMessage({ action: 'network-online' });
  });
}

// --- Back / forward cache ---
// Chrome keeps a page we navigate away from frozen, with this script and its state, and shows
// it again on Back / Forward (pageshow.persisted): no load, no media events, so nothing would
// re-sync it. Leaving lets the video go quietly (the service worker still counts the tab as
// synced: a reloaded page re-attaches the same way); coming back reports it again, and the
// service worker re-attaches it and sends the room's current state, unless syncing moved to
// another tab meanwhile.
window.addEventListener('pagehide', (event) => {
  if (!event.persisted || !activeVideo) return;
  cancelScheduledStart();
  clearTimeout(playWatch);
  playWatch = null;
  releaseVideo();
});
window.addEventListener('pageshow', (event) => {
  if (!event.persisted || !inRoom) return;
  reportedKeys.clear();
  reportBiggestVideo();
});

// --- Detaching ---
function detachListeners() {
  stopDriftCorrection();
  roomState = null;
  // Tell the service worker (it clears syncedTabId), only if we had a video: no spam.
  if (activeVideo) {
    showToast(t('toastDetached'));
    detachedVideo = activeVideo;
    detachedAt = Date.now();
    activeVideo = null;
    safeSendMessage({ action: 'video-detached-manual' });
  }
  isInitializing = false;
  updateConnectionOverlay();
}

// --- Video Selection & Listeners ---
// Finding videos (isVideo, biggestVideo, videoAtPoint...): content/detect.js.

// Lets the service worker compare frames and pick the one with the main video.
window.__razomMeasure = () => {
  const video = biggestVideo();
  return video ? videoArea(video) : 0;
};

document.addEventListener(
  'contextmenu',
  (event) => {
    lastRightClickedVideo =
      event.composedPath().find(isVideo) ||
      videoAtPoint(event.clientX, event.clientY) ||
      biggestVideo();
  },
  true,
);

// --- Pings: right or middle click on the synced video shows our cursor there to everyone ---
let pingButton = RazomShared.DEFAULT_PING_BUTTON; // 'right' | 'middle' | 'off' (popup settings)
let pointsSupported = false; // the server passes pings on (older ones do not)
let lastPingAt = 0;
let swallowMiddleUp = false;

/** Where on our synced video's picture a click at (clientX, clientY) is, if we can ping now. */
function pingPoint(event) {
  const video = activeVideo;
  if (!inRoom || !video || !video.isConnected || suspended || !onAttachedVideo()) return null;
  if (!connStatus.connected || !pointsSupported) return null;
  return RazomShared.pointOnPicture(overlays.pictureRect(video), event.clientX, event.clientY);
}

/** Shows our ping at once and sends it to the room (not more often than PING_MIN_INTERVAL_MS). */
function sendPing(point) {
  const now = Date.now();
  if (now - lastPingAt < RazomShared.PING_MIN_INTERVAL_MS) return;
  lastPingAt = now;
  overlays.showPing(activeVideo, point.x, point.y, {
    colour: RazomShared.pingColour(myUserId),
  });
  safeSendMessage({ action: 'point', x: point.x, y: point.y });
}

/** A ping click is ours alone: the page's own menu and handlers never see it. */
function swallow(event) {
  event.preventDefault();
  event.stopImmediatePropagation();
}

// Right click: instead of the context menu (Shift + right click still opens it). Registered on
// window in the capture phase, so it runs before the player's own menu (YouTube...).
window.addEventListener(
  'contextmenu',
  (event) => {
    if (pingButton !== 'right' || event.shiftKey) return;
    const point = pingPoint(event);
    if (!point) return;
    swallow(event);
    sendPing(point);
  },
  true,
);

// Middle click (the wheel): instead of autoscroll or opening a link.
window.addEventListener(
  'mousedown',
  (event) => {
    if (event.button !== 1 || pingButton !== 'middle') return;
    const point = pingPoint(event);
    if (!point) return;
    swallow(event);
    swallowMiddleUp = true;
    sendPing(point);
  },
  true,
);
for (const type of ['mouseup', 'auxclick']) {
  window.addEventListener(
    type,
    (event) => {
      if (event.button !== 1 || !swallowMiddleUp) return;
      swallow(event);
      if (type === 'auxclick') swallowMiddleUp = false;
    },
    true,
  );
}

// --- Which video is this ---
let attachedKey = null; // identity of the video we synced; an ad in the same player differs
// A seek the user made while we waited for the room's first state (isInitializing), on a video
// they synced themselves: their position, kept over that state (see applyRemoteStatus).
let userSeeksBeforeState = false;
let initSeek = null;
let suspended = false; // the service worker says our video is not the room's
const reportedKeys = new Set();
const listenedVideos = new WeakSet();

// What identifies a video (mediaKeyOf, describeVideo, keyOf...): content/detect.js.

/** True while the active player shows the video we synced (not an ad or the next episode). */
function onAttachedVideo() {
  return Boolean(activeVideo) && keyOf(activeVideo) === attachedKey;
}

function currentStatus(video) {
  return {
    playerStatus: video.paused ? 'PAUSE' : 'PLAYING',
    second: video.currentTime,
    timestamp: serverNow(),
    rate: baseRate,
  };
}

/** Tells the service worker about a video here, once per video. */
function reportVideo(video) {
  if (!video || video === activeVideo) return;
  const key = keyOf(video);
  const info = describeVideo(video);
  const tag = `${key}|${info.duration && info.duration >= MIN_EPISODE_S ? 'long' : 'short'}`;
  if (reportedKeys.has(tag)) return;
  reportedKeys.add(tag);
  safeSendMessage({ action: 'video-present', info });
}

function reportBiggestVideo() {
  const video = biggestVideo();
  if (video) reportVideo(video);
}

/**
 * Media events don't bubble, but a capturing listener on the document sees them all: a new
 * source in a player (next episode, an ad) shows up here as loadstart / loadedmetadata.
 */
function onMediaEvent(event) {
  const video = event.target;
  if (!isVideo(video)) return;
  if (video !== activeVideo) {
    if (inRoom) reportVideo(video);
    return;
  }
  const key = keyOf(video);
  if (key === attachedKey) {
    // Our video is back (after an ad): catch up with the room.
    if (event.type === 'loadedmetadata' && !suspended) {
      safeSendMessage({ action: 'request-server-state' });
    }
    return;
  }
  if (event.type !== 'loadedmetadata') return;
  // Ads in the same player are short: a new media file must be full-length to count. A new
  // page URL (YouTube's next video, SPA navigation) is a new video whatever its length.
  if (mediaKeyOf(video) && !(video.duration >= MIN_EPISODE_S)) return;
  announceChange(video, key);
}

function announceChange(video, key) {
  attachedKey = key;
  isInitializing = true;
  userSeeksBeforeState = false; // the player's own switch: its seeks are not the user's
  initSeek = null;
  safeSendMessage({
    action: 'video-changed',
    info: describeVideo(video),
    status: currentStatus(video),
  });
}

// Single-page sites change the URL without reloading the player: check once a second.
setInterval(() => {
  const video = activeVideo;
  if (!video || mediaKeyOf(video) || video.readyState < 1) return;
  const key = keyOf(video);
  if (key !== attachedKey) announceChange(video, key);
}, 1000);
document.addEventListener('loadstart', onMediaEvent, true);
document.addEventListener('loadedmetadata', onMediaEvent, true);

// Videos inserted later (players built by scripts) are reported too, but only while we are in
// a room: outside one, nothing here walks the page or wakes the service worker.
let reportTimer = null;
const reportObserver = new MutationObserver(() => {
  if (reportTimer) return;
  reportTimer = setTimeout(() => {
    reportTimer = null;
    if (inRoom) reportBiggestVideo();
  }, 1000);
});

/** Starts or stops video detection; `firstReportMs` delays the first report (page load). */
function setInRoom(roomId, firstReportMs = 0) {
  const now = Boolean(roomId);
  if (now === inRoom) return;
  inRoom = now;
  if (inRoom) {
    reportedKeys.clear();
    reportObserver.observe(document.documentElement, { childList: true, subtree: true });
    if (firstReportMs > 0) {
      setTimeout(() => {
        if (inRoom) reportBiggestVideo();
      }, firstReportMs);
    } else {
      reportBiggestVideo();
    }
  } else {
    reportObserver.disconnect();
    clearTimeout(reportTimer);
    reportTimer = null;
    bufferingReporter.recovered();
  }
}

// Steering the page's player iframe to the room's episode (ensureFrame): content/steer.js.

function showBanner(text, buttons) {
  overlays.showBanner(text, buttons, (choice) => {
    safeSendMessage({ action: 'banner-choice', choice });
  });
}

/** One click starts the blocked video at the room's position and joins (content/overlays.js). */
function showJoinOverlay(video) {
  overlays.showJoinOverlay(() => {
    if (!roomState) return;
    seekAsRemote(video, expectedPosition(roomState));
    if (isPlayingStatus(roomState)) video.play().catch(() => {});
  });
}

/** Stops syncing quietly: another frame or tab is taking over. */
function releaseVideo() {
  overlays.hideAckWarning(); // syncing moved on: the warning is about the old video
  if (!activeVideo) return;
  stopDriftCorrection();
  activeVideo = null;
  roomState = null;
  attachedKey = null;
  suspended = false;
  isInitializing = false;
  updateConnectionOverlay();
}

/** A member who may not control playback changed it locally: ask for the room's state. */
let lastSnapBackAt = 0;
function snapBackToRoom() {
  if (Date.now() - lastSnapBackAt < 1000) return;
  lastSnapBackAt = Date.now();
  showToast(t('toastPlaybackHostOnly'));
  safeSendMessage({ action: 'request-server-state' });
}

function attachListeners(video, explicit = true) {
  if (!video) return;

  // Another video on the page was active: stop correcting it.
  if (activeVideo && activeVideo !== video) {
    stopDriftCorrection();
  }

  activeVideo = video;
  attachedKey = keyOf(video);
  suspended = false;

  showToast(t('toastVideoFound'));
  updateConnectionOverlay();

  // The service worker checks that we are in a room and registers this frame.
  safeSendMessage({
    action: 'video-attached-request',
    info: describeVideo(video),
    status: currentStatus(video),
    explicit,
  });

  // Local events are not sent until the first server state is applied.
  isInitializing = true;
  userSeeksBeforeState = explicit;
  initSeek = null;
  rerequest = null;

  const eventHandler = (event) => {
    // Not the active video (after detach), or our own muted warm-up.
    if (warming || event.target !== activeVideo) return;
    if (isInitializing) {
      // No server state yet: only a seek is kept, and applied over the first state.
      if (
        event.type === 'seeked' &&
        userSeeksBeforeState &&
        !suspended &&
        onAttachedVideo() &&
        !isOwnEvent(event.type, activeVideo)
      ) {
        initSeek = activeVideo.currentTime;
      }
      return;
    }
    // Our own (remote) change.
    if (isOwnEvent(event.type, activeVideo)) return;
    if (suspended || !onAttachedVideo()) return;
    // A player cancelling our start (and failing its own) must not pause everyone.
    if (event.type === 'pause' && !playedSinceStart && Date.now() < startingUntil) return;

    // Without democracy only the owner and hosts control playback (same rule as the server).
    if (!mayControlPlayback()) {
      // Our player moved anyway: put it back where the room is.
      snapBackToRoom();
      return;
    }

    // A real pause: the retry that makes a remote play stick must not undo it in the
    // 100 ms before the room hears about the pause.
    if (event.type === 'pause') {
      clearTimeout(playWatch);
      playWatch = null;
    }

    // Pressing play while the room is already playing (e.g. autoplay was blocked) means
    // "catch up", not "everyone jump to where I am".
    if (event.type === 'play' && roomState && isPlayingStatus(roomState)) {
      if (startTimer) {
        // The common start is still ahead: wait for it with everyone.
        scheduleStart(activeVideo, roomState.second, roomState.timestamp);
        return;
      }
      const expected = expectedPosition(roomState);
      if (Math.abs(activeVideo.currentTime - expected) > SEEK_THRESHOLD_S) {
        seekAsRemote(activeVideo, expected);
      }
      return;
    }

    // The re-requested state, if still on its way, is older than this.
    if (rerequest) rerequest.userActed = true;

    setTimeout(() => {
      if (isInitializing || !activeVideo || isOwnEvent(event.type, activeVideo)) return;
      if (suspended || !onAttachedVideo()) return;

      if (warming) return;
      sendLocalStatus();
    }, 100);
  };

  // One set of listeners per video element.
  if (!listenedVideos.has(video)) {
    listenedVideos.add(video);
    video.addEventListener('play', eventHandler);
    video.addEventListener('pause', eventHandler);
    video.addEventListener('seeked', eventHandler);
    video.addEventListener('playing', () => {
      if (video === activeVideo) playedSinceStart = true;
    });
    // Buffering, debounced (see bufferingReporter): reported only if it lasts.
    video.addEventListener('waiting', () => {
      if (video === activeVideo && stallCounts()) bufferingReporter.stalled();
    });
    for (const type of ['playing', 'canplay']) {
      video.addEventListener(type, () => {
        if (video === activeVideo) bufferingReporter.recovered();
      });
    }
    // A seek while playing may resume without any 'playing' event: steady progress also
    // proves the video really plays, so the user's next pause is a real one.
    let lastProgressTime = null;
    video.addEventListener('timeupdate', () => {
      if (video !== activeVideo) return;
      const t = video.currentTime;
      if (!video.paused && !video.seeking && lastProgressTime !== null && t > lastProgressTime && t - lastProgressTime < 1) {
        playedSinceStart = true;
      }
      lastProgressTime = t;
    });
    video.addEventListener('ratechange', () => {
      if (video !== activeVideo) return;
      if (lastSetRate !== null && Math.abs(video.playbackRate - lastSetRate) < 0.001) return;
      // Not our nudge: the user picked a speed in the player.
      baseRate = video.playbackRate;
      nudging = false;
      lastSetRate = baseRate;
      sendUserRate(video);
    });
  }
  startDriftCorrection();
}

/**
 * The user picked another speed (baseRate already holds it). Unlike play/pause/seek it is
 * sent even inside the window after a remote change (isRemote): we never change the speed
 * there except through setRate, which the ratechange listener already filters out, so this is
 * not an echo. Only the speed is news: the room's play state and position are kept (a player
 * still paused for a common start, or caught mid-way through a remote play, is not a pause).
 */
let rateTimer = null;
function sendUserRate(video) {
  clearTimeout(rateTimer);
  rateTimer = setTimeout(() => {
    rateTimer = null;
    if (isInitializing || warming || video !== activeVideo) return;
    if (suspended || !onAttachedVideo()) return;
    if (!mayControlPlayback()) {
      snapBackToRoom();
      return;
    }
    if (roomState && Math.abs((roomState.rate || 1) - baseRate) < 0.001) return;
    let status;
    if (!roomState) {
      status = currentStatus(video);
    } else if (isPlayingStatus(roomState) && roomState.timestamp > serverNow()) {
      // A common start is still ahead: it stays where and when it is.
      const { playerStatus, second, timestamp } = roomState;
      status = { playerStatus, second, timestamp, rate: baseRate };
    } else {
      status = {
        playerStatus: roomState.playerStatus,
        second: expectedPosition(roomState),
        timestamp: serverNow(),
        rate: baseRate,
      };
    }
    // The re-requested state, if still on its way, is older than this (see isStaleRerequestReply).
    if (rerequest) rerequest.userActed = true;
    roomState = status;
    safeSendMessage({ action: 'update-status', status, baseVersion: appliedVersion });
  }, 100);
}

// --- Sync Logic ---

/** Whether we may play / pause / seek for the room (the same rule as the server's). */
function mayControlPlayback() {
  return (
    isOwner ||
    RazomShared.canControlPlayback({ settings: roomSettings, ownerId, hosts, userId: myUserId })
  );
}

/** Tells the room where the user put our player (play, pause, seek, speed). */
function sendLocalStatus() {
  const status = currentStatus(activeVideo);
  // Our own drift corrections and remote changes that already match the room are not news.
  if (matchesRoom(status)) return;
  cancelScheduledStart();
  const delay = startDelayMs();
  if (isPlayingStatus(status) && delay > 0) {
    // Everyone, us included, starts at the same moment, once the stream had time to load.
    status.timestamp = serverNow() + delay;
    scheduleStart(activeVideo, status.second, status.timestamp);
  }
  roomState = status;
  safeSendMessage({ action: 'update-status', status: status, baseVersion: appliedVersion });
}

// --- Starting together ---
let startTimer = null;
let warming = false; // our own muted play/pause to make a lazy player load: never news

function startDelayMs() {
  const ms = roomSettings && roomSettings.startDelayMs;
  return Number.isFinite(ms) ? Math.max(0, Math.min(5000, ms)) : 0;
}

function cancelScheduledStart() {
  if (startTimer) clearTimeout(startTimer);
  startTimer = null;
  hideCountdown();
}

// --- Countdown over the video while a common start is ahead (content/overlays.js) ---
function hideCountdown() {
  overlays.hideCountdown();
}

function showCountdown(video, at) {
  overlays.showCountdown(video, at, serverNow, () => video === activeVideo && !suspended);
}

function playAsRemote(video) {
  markRemote();
  startPlayback(video);
}

// --- Making sure a remote "play" really plays ---
// Players like Playerjs (ashdi.vip on uakino) cancel a play() they did not start (AbortError)
// and start on their own a moment later; in a tab nobody clicked yet, the browser then blocks
// that start for its sound. So: check, retry, and if sound is what blocks it, play muted.
let playWatch = null;
let startingUntil = 0; // pauses before the video first plays are the player's, not the user's
let playedSinceStart = false;

function startPlayback(video) {
  startingUntil = Date.now() + 10000;
  // Already playing: no 'playing' event will come, and the user's next pause is a real one.
  playedSinceStart = !video.paused && video.readyState >= 3;
  video.play().catch((err) => {
    if (err && err.name === 'NotAllowedError') startMuted(video);
  });
  watchPlayback(video, 0);
}

function shouldBePlaying(video) {
  return (
    video === activeVideo &&
    !suspended &&
    Boolean(roomState) &&
    isPlayingStatus(roomState) &&
    roomState.timestamp <= serverNow()
  );
}

function watchPlayback(video, attempt) {
  clearTimeout(playWatch);
  playWatch = setTimeout(() => {
    playWatch = null;
    if (!shouldBePlaying(video) || !video.paused) return;
    if (attempt >= 2) {
      startMuted(video);
      return;
    }
    markRemote();
    video.play().catch((err) => {
      if (err && err.name === 'NotAllowedError') startMuted(video);
    });
    watchPlayback(video, attempt + 1);
  }, attempt === 0 ? 3500 : 2000);
}

/** Muted playback is always allowed: start so, and let one click bring the sound back. */
function startMuted(video) {
  clearTimeout(playWatch);
  if (!shouldBePlaying(video) || (!video.paused && !video.muted)) return;
  if (!video.paused) {
    showUnmutePrompt(video);
    return;
  }
  const release = holdRemote(); // until play() settles, then 500 ms more
  video.muted = true;
  video
    .play()
    .then(() => {
      showUnmutePrompt(video);
      // Some players pause it once more: then only a click can start it.
      setTimeout(() => {
        if (shouldBePlaying(video) && video.paused) showJoinOverlay(video);
      }, 2500);
    })
    .catch(() => showJoinOverlay(video))
    .finally(() => release());
}

function showUnmutePrompt(video) {
  overlays.showUnmutePrompt(video, () => shouldBePlaying(video));
}

/** Holds the video at `second` and starts it at `at` (server clock), like everyone else. */
function scheduleStart(video, second, at) {
  cancelScheduledStart();
  markRemote();
  if (Math.abs(video.currentTime - second) > PAUSED_SEEK_THRESHOLD_S) remoteSeekTo(video, second);
  video.pause();
  warmUp(video);
  showCountdown(video, at);
  startTimer = setTimeout(() => {
    startTimer = null;
    hideCountdown();
    if (video !== activeVideo || suspended) return;
    playAsRemote(video);
  }, Math.max(0, at - serverNow()));
}

/**
 * Makes a paused player fetch its stream before anyone presses play: players with
 * preload="none" otherwise start loading only then, seconds behind the others.
 */
function warmUp(video) {
  if (video.readyState >= 3) return;
  video.preload = 'auto';
  const src = video.currentSrc || video.src || '';
  // load() would tear down a MediaSource (blob:) player such as YouTube's: leave those alone.
  if (video.readyState === 0 && src && !src.startsWith('blob:')) {
    video.load();
    // load() resets the speed to defaultPlaybackRate: put the room's back, so the ratechange
    // is not taken for the user's (it is not dropped as remote any more, see sendUserRate).
    setRate(video, baseRate);
  }
  setTimeout(() => {
    if (video !== activeVideo || video.readyState > 0 || !video.paused) return;
    // Players that create the source on the first play: a silent play/pause makes them load.
    const muted = video.muted;
    warming = true;
    video.muted = true;
    video
      .play()
      .then(() => video.pause())
      .catch(() => {})
      .finally(() => {
        video.muted = muted;
        if (roomState && !isPlayingStatus(roomState)) {
          remoteSeekTo(video, roomState.second);
        }
        setTimeout(() => {
          warming = false;
        }, 500);
      });
  }, 2000);
}

/**
 * `afterReconnect`: the first room state since our socket came back (see sw/socket.js).
 * `movedOn`: and the room moved on while we were away, so our play/pause/seek made offline was
 * dropped: "The room moved on to 1:23:10, synced" is shown instead of "Synced (±N s)".
 */
function applyRemoteStatus(serverState, afterReconnect = false, movedOn = false) {
  if (!activeVideo || suspended) return;
  cancelScheduledStart();
  // An ad or another episode is playing in our player: wait for our video to come back.
  if (!onAttachedVideo()) {
    roomState = serverState;
    return;
  }

  // The first server state applied: local events count from now on.
  const firstState = isInitializing;
  // The user seeked while this state was on its way (or is seeking right now: its 'seeked' is
  // still to come): their position stands and is sent to the room below (a paused room only:
  // joining a playing one is catching up with it).
  const keepUserSeek =
    firstState &&
    (initSeek !== null || (userSeeksBeforeState && activeVideo.seeking)) &&
    !isPlayingStatus(serverState) &&
    mayControlPlayback() &&
    Math.abs(activeVideo.currentTime - serverState.second) >= ECHO_TOLERANCE_S;
  initSeek = null;
  if (isInitializing) {
    console.log('Initial sync complete ✅');
    isInitializing = false;
    showToast(t('toastSynced'));
    // Asked again in case this one is outdated; not when we send ours: its reply, sent
    // before the server got ours, would put the user's seek back.
    if (!keepUserSeek) {
      rerequest = { version: appliedVersion, until: Date.now() + REREQUEST_GUARD_MS, userActed: false };
      safeSendMessage({ action: 'request-server-state' });
    }
  }

  markRemote();
  roomState = serverState;
  baseRate = serverState.rate || 1;
  nudging = false;
  setRate(activeVideo, baseRate);

  // The state was stamped when it was sent: a playing video has moved on since then.
  const target = expectedPosition(serverState);
  const delta = Math.abs(activeVideo.currentTime - target);
  const threshold = isPlayingStatus(serverState)
    ? APPLY_SEEK_THRESHOLD_S
    : PAUSED_SEEK_THRESHOLD_S;
  // Back after a reconnect: say how far our video had wandered off, if it was a real jump.
  const showMovedOn = afterReconnect && movedOn && !firstState;
  const jump = afterReconnect && !movedOn && !firstState
    ? resyncJumpLabel(target - activeVideo.currentTime, SEEK_THRESHOLD_S)
    : null;
  if (delta > threshold && !keepUserSeek) {
    remoteSeekTo(activeVideo, target);
  }
  if (jump) showToast(t('toastResynced', jump));
  if (showMovedOn) showToast(t('toastRoomMovedOn', formatPosition(target)));

  if (serverState.playerStatus === 'PLAYING' && serverState.timestamp > serverNow() + 30) {
    // A start scheduled for everyone (the room's start delay): wait for it.
    scheduleStart(activeVideo, serverState.second, serverState.timestamp);
    return;
  }

  if (serverState.playerStatus === 'PLAYING') {
    startPlayback(activeVideo);
  } else {
    activeVideo.pause();
    warmUp(activeVideo);
  }
  markRemote(); // the 500 ms window counts from the end of the changes above
  if (keepUserSeek) sendLocalStatus();
}

/**
 * True for the reply to our re-request (the room unchanged since its first state: the same
 * version) when the user changed our player meanwhile: applying it would undo that change.
 * The first server state of that version ends the guard either way.
 */
function isStaleRerequestReply(version) {
  const r = rerequest;
  if (!r) return false;
  if (Date.now() > r.until) {
    rerequest = null;
    return false;
  }
  const same = Boolean(version && r.version) &&
    version.epoch === r.version.epoch &&
    version.seq === r.version.seq;
  if (!same) return false;
  rerequest = null;
  return r.userActed;
}

// --- Message Listener ---
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === 'activate-sync') {
    // 'context': the video under the right-click; 'auto': the largest one in this frame.
    const candidate =
      msg.mode === 'context' && lastRightClickedVideo?.isConnected
        ? lastRightClickedVideo
        : biggestVideo();
    let chosen = candidate;
    if (msg.mode === 'key' && msg.mediaKey) {
      chosen = allVideos().find((v) => mediaKeyOf(v) === msg.mediaKey) || candidate;
    }
    if (chosen) attachListeners(chosen, msg.explicit !== false);
    sendResponse({ found: Boolean(chosen) });
    return;
  }

  if (msg.action === 'release-video') {
    releaseVideo();
  }

  if (msg.action === 'set-suspended') {
    suspended = Boolean(msg.value);
    if (suspended) stopNudge(activeVideo);
    else safeSendMessage({ action: 'request-server-state' });
  }

  if (msg.action === 'ping-frame') {
    sendResponse({ active: Boolean(activeVideo) && activeVideo.isConnected });
    return;
  }

  if (msg.action === 'ensure-frame' && window === window.top) {
    ensureFrame(msg.frameUrl);
    sendResponse({ ok: true });
    return;
  }

  if (msg.action === 'report-videos') {
    reportedKeys.clear();
    reportBiggestVideo();
  }

  if (msg.action === 'banner' && window === window.top) {
    showBanner(msg.text, msg.buttons || []);
  }

  if (msg.action === 'toast') {
    showToast(msg.text);
  }

  // Another member pinged a spot of the video (fractions of the picture).
  if (msg.action === 'show-point' && activeVideo && !suspended && onAttachedVideo()) {
    overlays.showPing(activeVideo, msg.x, msg.y, {
      name: msg.name || null,
      colour: RazomShared.pingColour(msg.userId),
    });
  }

  // Our last play/pause/seek got no ack: a warning with "Sync", over the synced video (sent to
  // its frame), following it into fullscreen.
  if (msg.action === 'ack-warning' && activeVideo) {
    overlays.showAckWarning(activeVideo, msg.text, msg.buttons || [], (choice) => {
      safeSendMessage({ action: 'banner-choice', choice });
    });
  }

  if (msg.action === 'hide-ack-warning') {
    overlays.hideAckWarning();
  }

  if (msg.action === 'detach-video') {
    detachListeners();
    overlays.hideAckWarning(); // about a room this video no longer follows
  }

  // The service worker found no room for our video-attached-request.
  if (msg.action === 'sync-failed-no-room') {
    if (activeVideo) {
      detachListeners();
      showToast(t('toastNoRoom'));
    }
  }

  if (msg.action === 'apply-status') {
    // Our own changes come back from the server: skip them, except the server's own states.
    const apply = (userId) => {
      if (msg.initiatorId === 'server' && isStaleRerequestReply(msg.version)) return;
      if (msg.initiatorId !== userId || msg.initiatorId === 'server') {
        appliedVersion = msg.version || null;
        applyRemoteStatus(msg.status, Boolean(msg.afterReconnect), Boolean(msg.movedOn));
      }
    };
    if (cacheLoaded) {
      apply(myUserId);
    } else {
      chrome.storage.local.get('myUserId', (res) => apply(res.myUserId));
    }
  }
});

// Keeps the cached room settings, rights and membership current.
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local') {
    if (!cacheLoaded) Object.keys(changes).forEach((key) => changedBeforeLoad.add(key));
    if (changes.settings) {
      roomSettings = changes.settings.newValue || { democracy: true };
    }
    if (changes.isOwner) {
      isOwner = changes.isOwner.newValue || false;
    }
    if (changes.ownerId) {
      ownerId = changes.ownerId.newValue || null;
    }
    if (changes.hosts) {
      hosts = Array.isArray(changes.hosts.newValue) ? changes.hosts.newValue : [];
    }
    if (changes.myUserId) {
      myUserId = changes.myUserId.newValue;
    }
    if (changes.clock && changes.clock.newValue) {
      clockOffset = changes.clock.newValue.offset || 0;
    }
    if (changes.roomId) {
      setInRoom(changes.roomId.newValue);
    }
    let connChanged = Boolean(changes.roomId);
    for (const key of ['connected', 'reconnecting', 'reconnectAt']) {
      if (changes[key]) {
        connStatus[key] = changes[key].newValue;
        connChanged = true;
      }
    }
    if (changes.connectionFailed) {
      setConnectionFailed(changes.connectionFailed.newValue);
      connChanged = true;
    }
    if (changes.waiting) {
      waitingUsers = changes.waiting.newValue || null;
      connChanged = true;
    }
    if (changes.buffering) {
      bufferingUsers = changes.buffering.newValue || null;
      connChanged = true;
    }
    if (changes.prefs) pingButton = RazomShared.pingButtonPref(changes.prefs.newValue);
    if (changes.pointsSupported) pointsSupported = Boolean(changes.pointsSupported.newValue);
    if (connChanged) updateConnectionOverlay();
  }
});

})();
