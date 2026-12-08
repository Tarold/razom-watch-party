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
const { t, MIN_EPISODE_S } = RazomShared;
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
let driftTimer = null;
let nudging = false;
let lastCorrectionSeekAt = 0;
/** The room's playback speed; drift nudges are relative to it. */
let baseRate = 1;
/** The last rate we set ourselves: a ratechange to anything else is the user's choice. */
let lastSetRate = null;

chrome.storage.local.get(
  ['clock', 'settings', 'isOwner', 'ownerId', 'hosts', 'myUserId', 'roomId'],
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
    cacheLoaded = true;
    if (fresh('roomId')) setInRoom(res.roomId, 500);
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
  driftTimer = setInterval(correctDrift, DRIFT_CHECK_MS);
}

function stopDriftCorrection() {
  if (driftTimer) clearInterval(driftTimer);
  driftTimer = null;
  stopNudge(activeVideo);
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

// --- Detaching ---
function detachListeners() {
  stopDriftCorrection();
  roomState = null;
  // Tell the service worker (it clears syncedTabId), only if we had a video: no spam.
  if (activeVideo) {
    showToast(t('toastDetached'));
    activeVideo = null;
    safeSendMessage({ action: 'video-detached-manual' });
  }
  isInitializing = false;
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

// --- Which video is this ---
let attachedKey = null; // identity of the video we synced; an ad in the same player differs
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
  if (!activeVideo) return;
  stopDriftCorrection();
  activeVideo = null;
  roomState = null;
  attachedKey = null;
  suspended = false;
  isInitializing = false;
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

  // The service worker checks that we are in a room and registers this frame.
  safeSendMessage({
    action: 'video-attached-request',
    info: describeVideo(video),
    status: currentStatus(video),
    explicit,
  });

  // Local events are not sent until the first server state is applied.
  isInitializing = true;

  const eventHandler = (event) => {
    // Our own (remote) change, no server state yet, or not the active video (after detach).
    if (isRemote() || isInitializing || warming || event.target !== activeVideo) return;
    if (suspended || !onAttachedVideo()) return;
    // A player cancelling our start (and failing its own) must not pause everyone.
    if (event.type === 'pause' && !playedSinceStart && Date.now() < startingUntil) return;

    // Without democracy only the owner and hosts control playback (same rule as the server).
    if (
      !isOwner &&
      !RazomShared.canControlPlayback({ settings: roomSettings, ownerId, hosts, userId: myUserId })
    ) {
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

    setTimeout(() => {
      if (isRemote() || isInitializing || !activeVideo) return;
      if (suspended || !onAttachedVideo()) return;

      if (warming) return;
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
      safeSendMessage({ action: 'update-status', status: status });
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
      eventHandler({ type: 'ratechange', target: video });
    });
  }
  startDriftCorrection();
}

// --- Sync Logic ---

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
  if (Math.abs(video.currentTime - second) > PAUSED_SEEK_THRESHOLD_S) video.currentTime = second;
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
          video.currentTime = roomState.second;
        }
        setTimeout(() => {
          warming = false;
        }, 500);
      });
  }, 2000);
}

function applyRemoteStatus(serverState) {
  if (!activeVideo || suspended) return;
  cancelScheduledStart();
  // An ad or another episode is playing in our player: wait for our video to come back.
  if (!onAttachedVideo()) {
    roomState = serverState;
    return;
  }

  // The first server state applied: local events count from now on.
  if (isInitializing) {
    console.log('Initial sync complete ✅');
    isInitializing = false;
    showToast(t('toastSynced'));
    safeSendMessage({ action: 'request-server-state' });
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
  if (delta > threshold) {
    activeVideo.currentTime = target;
  }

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

  if (msg.action === 'detach-video') {
    detachListeners();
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
      if (msg.initiatorId !== userId || msg.initiatorId === 'server') {
        applyRemoteStatus(msg.status);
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
  }
});

})();
