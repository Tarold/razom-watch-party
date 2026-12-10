// Service worker state shared by the sw/*.js files: constants, the socket and clock
// globals, the room's playback state and this browser's user id. Loaded first, after
// config.js and lib/shared.js (importScripts: one global scope for all files).

const {
  t,
  sameVideo,
  MIN_EPISODE_S,
  shouldResume,
  joinErrorOutcome,
  canControlPlayback,
  reconcileOfflineAction,
  roomUnchangedSince,
  createAckTracker,
  isWebUrl,
  safeVideo,
  sameSite,
  videoLabel,
} = RazomShared;

/** Ping interval: keeps clock sync fresh and keeps a free Render instance awake. */
const PING_INTERVAL_MS = 20000;
const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 15000];
/** While in a room, wakes the worker every minute to reconnect if the socket is down. */
const RECONNECT_ALARM = 'reconnect';
const CLOCK_SAMPLES = 8;

let socket = null;
let keepAliveInterval;
let pingInterval = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
/** Offset to the server clock (serverTime ≈ Date.now() + clockOffset), from ping/pong. */
let clockOffset = 0;
let clockSamples = [];
/**
 * Last known room playback state ({ state, videoUrl, version }), timestamps on the server
 * clock; `version`: the server's playback version (null from older servers).
 */
let roomState = null;
/** Rejoined after a reconnect: the next room state sent to the video is marked as such. */
let resyncPending = false;
/**
 * Our last play/pause/seek while the room could not hear it (socket down or not re-joined):
 * { state, queuedAt (Date.now()), serverAt (server clock then), base (the last room state we
 * had seen: { state, videoUrl, video }) }, or null. Decided on at the first room state after
 * the rejoin (see sw/socket.js). Kept in chrome.storage.session: it survives a service-worker
 * restart (whose resume rejoins within minutes) but not a browser restart, after which the
 * video it was about is gone anyway.
 */
let offlineAction = null;
/**
 * The first room state after a rejoin came in: the queued offline action is due to be decided
 * on, against the newest room state we have once the storage read in the sync-video handler
 * is done (another sync-video may arrive meanwhile: it then decides instead).
 */
let offlineDecisionDue = false;
/** sync-video messages handled so far: tells a sync-video's async part whether it is the newest. */
let syncVideosHandled = 0;
/**
 * After sending a queued offline action ({ base, until, updateId }), until its
 * video-update-ack: a server-sent room state is one the server sent before it got our action
 * (one socket keeps the order), e.g. our own get-state reply already on its way, so it is
 * stale. Its own ack (not an earlier update's) ends this, and so does a new socket; a refused
 * action's snap-back comes after its ack and is applied. Older servers send no ack and no
 * version: then only a state still matching `base` within `until` is stale.
 */
let supersededRoomState = null;
/**
 * Our video-updates waiting for their acks, matched by the `updateId` the server echoes (see
 * createAckTracker in lib/shared.js); one that is not acked within ACK_TIMEOUT_MS is reported
 * by warnAckMissing (sw/socket.js). Reset by every connect().
 */
let ackTracker = null;
/**
 * This socket's server acks every video-update by id and checks `ifUnchanged` (it said so in
 * `joined`): only then is a missing ack news. Older servers do neither. Reset by connect().
 */
let serverAcks = false;
/** A fresh (not resume) join is under way: our player's actions now are about the old room. */
let freshJoinPending = false;
/** When the popup's create or join began (0: none): its retries stop FRESH_JOIN_GIVE_UP_MS later. */
let freshJoinStartedAt = 0;
/**
 * The newest room playback version received: the `baseVersion` of a video-update whose player
 * did not say which state it had applied.
 */
let seenVersion = null;
/**
 * The server refused our offline action because the room moved on: the room's state, which
 * follows the refusal, is applied with "The room moved on to …".
 */
let offlineActionRefused = false;
/** Bumped by every connect(), so a superseded connect never opens its socket. */
let connectGeneration = 0;
/** The generation of a connect() still waiting for its socket (none open yet): 0 if none. */
let connectStarting = 0;
/** This connect has not been joined yet: a server error now means the (re)join failed. */
let joinPending = false;
/** 'create-room' or 'join-room': only a joiner is taken to the room's video. */
let lastConnectAction = null;
/**
 * The room password typed in the popup, for the next create or join only: kept in memory
 * until the server answers, never in storage. Later joins send the access token instead.
 */
let joinPassword = null;
/** In a room with the socket down: the badge shows "!" (it wins over the ▶ offer). */
let connectionLost = false;
/** Other members whose player is buffering ({ userId, displayName }), from member-buffering. */
let bufferingMembers = [];
/** A room video is offered (setOffer): the badge shows ▶. */
let offerShown = false;

const BADGE_LOST_COLOR = '#e8a33d';
const BADGE_OFFER_COLOR = '#1e8e3e';

function updateBadge() {
  const text = connectionLost ? '!' : offerShown ? '▶' : '';
  chrome.action.setBadgeText({ text });
  if (text) {
    chrome.action.setBadgeBackgroundColor({
      color: connectionLost ? BADGE_LOST_COLOR : BADGE_OFFER_COLOR,
    });
  }
}

function setConnectionLost(lost) {
  connectionLost = lost; // always redrawn: a restarted worker may have left a "!" behind
  updateBadge();
}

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

/**
 * Queues our play/pause/seek `status` while the room cannot hear it (keeps only the last).
 * `baseVersion`: the room version our player had applied when it acted, if it said.
 */
function queueOfflineAction(status, baseVersion) {
  offlineAction = {
    state: status,
    queuedAt: Date.now(),
    serverAt: serverNow(),
    base: roomState
      ? {
          state: roomState.state,
          videoUrl: roomState.videoUrl || null,
          video: roomVideo || null,
          // What our player was at; else the room state's; else (our own last change is
          // unconfirmed) the newest we received: the server tells our changes from others'.
          version: baseVersion || roomState.version || seenVersion || null,
        }
      : null,
  };
  chrome.storage.session.set({ offlineAction });
}

/** The queued offline action, if any, now taken out of the queue. */
function takeOfflineAction() {
  const action = offlineAction;
  clearOfflineAction();
  return action;
}

function clearOfflineAction() {
  supersededRoomState = null;
  if (!offlineAction) return;
  offlineAction = null;
  chrome.storage.session.remove('offlineAction');
}

/**
 * A playback change of ours, sent to the room. Its version is unknown (null) until the server
 * confirms it with a video-update-ack: it may never have arrived (a half-open socket) or been
 * refused, so nothing is predicted.
 */
function setOwnRoomState(state, videoUrl) {
  setRoomState({ state, videoUrl, version: null });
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
