// Service worker state shared by the sw/*.js files: constants, the socket and clock
// globals, the room's playback state and this browser's user id. Loaded first, after
// config.js and lib/shared.js (importScripts: one global scope for all files).

const { t, sameVideo, MIN_EPISODE_S } = RazomShared;

/** Ping interval: keeps clock sync fresh and keeps a free Render instance awake. */
const PING_INTERVAL_MS = 20000;
const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 15000];
/** After a Chrome restart, rejoin the old room only if we were in it this recently. */
const RESUME_WINDOW_MS = 10 * 60 * 1000;
const CLOCK_SAMPLES = 8;

let socket = null;
let keepAliveInterval;
let pingInterval = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
/** Offset to the server clock (serverTime ≈ Date.now() + clockOffset), from ping/pong. */
let clockOffset = 0;
let clockSamples = [];
/** Last known room playback state ({ state, videoUrl }), timestamps on the server clock. */
let roomState = null;
/** Bumped by every connect(), so a superseded connect never opens its socket. */
let connectGeneration = 0;
/** 'create-room' or 'join-room': only a joiner is taken to the room's video. */
let lastConnectAction = null;

function serverNow() {
  return Date.now() + clockOffset;
}

/** Where a state is now: a playing video has moved on since it was stamped. */
function extrapolate(state) {
  if (!state || state.playerStatus !== 'PLAYING') return state;
  const elapsed = Math.max(0, serverNow() - state.timestamp) / 1000;
  const rate = state.rate || 1;
  return { ...state, second: state.second + elapsed * rate, timestamp: serverNow() };
}

function setRoomState(next) {
  roomState = next;
  chrome.storage.local.set({ roomState: next });
}

/** Our first-time id lookup in flight: concurrent first calls must get the same id. */
let userIdPromise = null;

/** This browser's user id; made once and kept in storage (older short ids stay as they are). */
function getUserId() {
  if (!userIdPromise) {
    userIdPromise = (async () => {
      const { myUserId } = await chrome.storage.local.get('myUserId');
      if (myUserId) return myUserId;
      const id = 'user_' + crypto.randomUUID();
      await chrome.storage.local.set({ myUserId: id });
      return id;
    })().finally(() => {
      userIdPromise = null; // stored by now: later calls read it from storage
    });
  }
  return userIdPromise;
}
