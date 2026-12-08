importScripts('config.js', 'lib/shared.js'); // SERVER_URL, RazomShared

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

// Keep-alive (MV3): an open room must not let Chrome stop the service worker.
function startKeepAlive() {
  if (keepAliveInterval) clearInterval(keepAliveInterval);
  keepAliveInterval = setInterval(
    () => chrome.runtime.getPlatformInfo(() => {}),
    20000,
  );
}
function stopKeepAlive() {
  clearInterval(keepAliveInterval);
}

/** Stops syncing the video in `tabId` (or, with no tab, only clears an unset frame's state). */
function detachVideo(tabId) {
  if (tabId) ungroupTab(tabId);
  clearSyncFrame({
    tabId: tabId || null,
    orUnset: true,
    resume: 'ifSuspended',
    storage: 'always',
  });
  if (tabId) {
    // The content script drops its frame outline and stops reporting (the tab may be gone).
    chrome.tabs.sendMessage(tabId, { action: 'detach-video' }).catch(() => {});
  }
}

/**
 * Our synced tab is gone or no longer ours: forget it in memory and in storage.
 * - tabId: act only if the synced frame is in this tab (undefined: whatever is synced);
 *   orUnset: ...or if nothing is synced in memory
 * - release / ungroup: tell the old tab to let go of its video / take it out of our group
 * - resume: 'ifSuspended' or 'always' un-suspends (no video means no "other video")
 * - save: persist localVideo/syncFrame
 * - storage: 'always' marks storage not attached even if the frame did not match
 */
function clearSyncFrame({
  tabId,
  orUnset = false,
  release = false,
  ungroup = false,
  resume = false,
  save = false,
  storage = 'ifMatched',
} = {}) {
  const matches =
    tabId === undefined || (syncFrame ? syncFrame.tabId === tabId : orUnset);
  if (matches) {
    if (syncFrame && release) {
      chrome.tabs.sendMessage(syncFrame.tabId, { action: 'release-video' }).catch(() => {});
    }
    if (syncFrame && ungroup) ungroupTab(syncFrame.tabId);
    syncFrame = null;
    localVideo = null;
    if (save) saveLocal();
    if (resume === 'always' || (resume === 'ifSuspended' && suspended)) setSuspended(false);
  }
  if (matches || storage === 'always') {
    chrome.storage.local.set({ videoAttached: false, syncedTabId: null });
  }
}

// --- WebSocket Management ---

function socketOpen() {
  return Boolean(socket) && socket.readyState === WebSocket.OPEN;
}

function send(message) {
  if (socketOpen()) {
    socket.send(JSON.stringify(message));
    return true;
  }
  return false;
}

/** Sends a room action as us; false if not connected. Same wire format as send(). */
async function sendRoom(action, payload) {
  const { roomId, myUserId } = await chrome.storage.local.get(['roomId', 'myUserId']);
  const message = { action, roomId, userId: myUserId };
  if (payload !== undefined) message.payload = payload;
  return send(message);
}

/** Closes the current socket without triggering a reconnect. */
function dropSocket() {
  if (!socket) return;
  socket.onclose = null;
  socket.onmessage = null;
  socket.close();
  socket = null;
  stopPing();
}

function startPing(userId) {
  stopPing();
  const ping = () => send({ action: 'ping', userId, clientTime: Date.now() });
  ping();
  pingInterval = setInterval(ping, PING_INTERVAL_MS);
}

function stopPing() {
  if (pingInterval) clearInterval(pingInterval);
  pingInterval = null;
}

/** NTP-style estimate; the sample with the lowest round trip is the most accurate. */
function handlePong(data) {
  const now = Date.now();
  const rtt = now - data.clientTime;
  if (rtt < 0 || rtt > 30000) return;
  clockSamples.push({ rtt, offset: data.serverTime + rtt / 2 - now });
  if (clockSamples.length > CLOCK_SAMPLES) clockSamples.shift();
  const best = clockSamples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
  clockOffset = best.offset;
  chrome.storage.local.set({
    clock: { offset: Math.round(best.offset), rtt: best.rtt },
    lastSeenAt: now,
  });
}

/** What the server needs to recreate our room if it restarted and lost it. */
function buildRestore(cb) {
  chrome.storage.local.get(
    ['roomName', 'ownerId', 'hosts', 'settings'],
    (res) => {
      const restore = {};
      if (res.roomName) restore.roomName = res.roomName;
      if (res.ownerId) restore.ownerId = res.ownerId;
      if (Array.isArray(res.hosts)) restore.hosts = res.hosts;
      if (res.settings) restore.settings = res.settings;
      if (roomState) {
        restore.videoUrl = roomState.videoUrl || null;
        if (roomVideo) restore.video = roomVideo;
        if (roomState.state) restore.playerState = extrapolate(roomState.state);
      }
      cb(restore);
    },
  );
}

/**
 * Opens a socket and sends create-room / join-room. `resume` means we are reconnecting to a
 * room we were already in: the server may have restarted, so we send what we know about it.
 */
function connect(roomId, actionType, resume = false) {
  lastConnectAction = actionType;
  dropSocket();
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (!resume) {
    reconnectAttempt = 0;
    clockSamples = [];
    setRoomState(null);
  }
  startKeepAlive();
  const generation = ++connectGeneration;

  getUserId().then((userId) => {
    if (generation !== connectGeneration) return;
    const ws = new WebSocket(SERVER_URL);
    socket = ws;

    ws.onopen = () => {
      console.log('WS Connected');
      reconnectAttempt = 0;
      chrome.storage.local.set({ reconnecting: false });
      startPing(userId);

      const msg = { action: actionType, userId: userId, roomId: roomId };

      if (actionType === 'create-room') {
        chrome.storage.local.get(['syncedTabId'], (res) => {
          if (res.syncedTabId) {
            // A tab is already synced: share its URL
            chrome.tabs.get(res.syncedTabId, (tab) => {
              if (tab) {
                msg.payload = { url: tab.url };
              }
              send(msg);
            });
          } else {
            chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
              if (tabs[0]) msg.payload = { url: tabs[0].url };
              send(msg);
            });
          }
        });
      } else if (resume) {
        buildRestore((restore) => send({ ...msg, restore }));
      } else {
        send(msg);
      }
    };

    ws.onmessage = (event) => {
      let data;
      try {
        data = JSON.parse(event.data);
      } catch (err) {
        console.log('Bad server message:', err.message);
        return;
      }
      handleServerMessage(data, resume, userId);
    };

    ws.onclose = () => {
      console.log('WS Closed');
      if (socket === ws) socket = null;
      stopPing();
      chrome.storage.local.set({ connected: false });
      scheduleReconnect();
    };
  });
}

/** Unexpected disconnect (server restart, network, sleeping Render instance): retry. */
function scheduleReconnect() {
  chrome.storage.local.get('roomId', (res) => {
    if (!res.roomId) {
      stopKeepAlive();
      return;
    }
    const base =
      RECONNECT_DELAYS_MS[
        Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)
      ];
    // ±20% jitter: after a server restart, the members do not all reconnect at once.
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    reconnectAttempt++;
    chrome.storage.local.set({ reconnecting: true });
    if (reconnectTimer) clearTimeout(reconnectTimer);
    const generation = connectGeneration;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (generation !== connectGeneration) return;
      chrome.storage.local.get('roomId', (now) => {
        if (now.roomId) connect(now.roomId, 'join-room', true);
      });
    }, delay);
  });
}

/** The service worker was restarted by Chrome: get back into our room if it is recent. */
function resumeIfNeeded() {
  chrome.storage.local.get(['roomId', 'lastSeenAt'], (res) => {
    if (!res.roomId || socket || connectGeneration > 0) return;
    if (Date.now() - (res.lastSeenAt || 0) < RESUME_WINDOW_MS) {
      connect(res.roomId, 'join-room', true);
    } else {
      chrome.storage.local.set({
        roomId: null,
        connected: false,
        reconnecting: false,
        videoAttached: false,
        syncedTabId: null,
      });
    }
  });
}

// --- Server Message Handler ---

function handleServerMessage(data, resume, userId) {
  switch (data.action) {
    case 'pong':
      handlePong(data);
      break;

    case 'joined': {
      const joined = {
        roomId: data.roomId,
        roomName: data.roomName,
        connected: true,
        reconnecting: false,
        isOwner: data.isOwner,
        settings: data.settings,
        lastSeenAt: Date.now(),
      };
      // A fresh join resets the video until the content script confirms it; a reconnect
      // keeps the synced tab, which is still attached.
      if (!resume) joined.videoAttached = false;
      chrome.storage.local.set(joined);
      if (data.video) setRoomVideo(data.video);
      if (!resume && lastConnectAction === 'join-room' && roomVideo) {
        onRoomVideoChanged({ joining: true });
      }

      requestServerState();
      break;
    }

    case 'sync-video':
      // Until a pong arrives, the message's own server time is the best clock estimate.
      if (clockSamples.length === 0 && typeof data.serverTime === 'number') {
        clockOffset = data.serverTime - Date.now();
        chrome.storage.local.set({ clock: { offset: clockOffset, rtt: null } });
      }
      setRoomState({ state: data.state, videoUrl: data.videoUrl });
      if (data.video && !sameVideo(data.video, roomVideo)) {
        setRoomVideo(data.video);
        onRoomVideoChanged({ joining: false });
      } else if (data.video) {
        setRoomVideo({ ...roomVideo, ...data.video });
        // The room now names the exact episode: ours may have matched only by page.
        if (syncFrame && localVideo && !sameVideo(localVideo, roomVideo)) {
          onRoomVideoChanged({ joining: false });
        }
      }
      // Our player shows another video: its position means nothing to the room.
      if (suspended) break;

      // Apply it in the synced tab.
      chrome.storage.local.get('syncedTabId', (res) => {
        const targetTabId = res.syncedTabId;
        if (targetTabId) {
          chrome.tabs
            .sendMessage(targetTabId, {
              action: 'apply-status',
              mediaKey: roomVideo ? roomVideo.mediaKey : null,
              status: data.state, // { playerStatus, second, timestamp (server clock) }
              initiatorId: data.initiatorId,
            })
            .catch((err) => {
              // No content script there right now (the tab is reloading, or closed). Storage
              // only: syncFrame stays, so a reloaded page's video-present re-attaches it;
              // a closed tab is cleared by tabs.onRemoved.
              if (err.message.includes('Could not establish connection')) {
                chrome.storage.local.set({ videoAttached: false, syncedTabId: null });
              }
            });
        }
      });
      break;

    case 'error':
      // Shown by the popup (a service worker has no alert()).
      chrome.storage.local.set({
        lastError: { message: data.message, code: data.code || null, at: Date.now() },
      });
      break;

    case 'room-meta-update':
      // Members, hosts, settings, owner. Ownership may have moved to us (or away from us).
      chrome.storage.local.set({
        settings: data.settings,
        hosts: data.hosts,
        users: data.users,
        ownerId: data.ownerId,
        isOwner: Boolean(userId) && data.ownerId === userId,
      });
      break;
  }
}

// --- Message Listeners (Content/Popup) ---

chrome.runtime.onMessage.addListener((req, sender) => {
  onRuntimeMessage(req, sender); // no response: the channel closes at once
});

async function onRuntimeMessage(req, sender) {
  await ready;
  // Popup actions (create / join / leave)
  if (req.action === 'create-room' || req.action === 'join-room')
    connect(req.roomId, req.action);

  if (req.action === 'leave-room') {
    const res = await chrome.storage.local.get('syncedTabId');
    connectGeneration++; // abandon any connect or reconnect in flight
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    dropSocket();
    stopKeepAlive();
    setRoomState(null);
    resetVideoState();
    ungroupAll();
    detachVideo(res.syncedTabId);
    chrome.storage.local.set({
      roomId: null,
      connected: false,
      reconnecting: false,
    });
  }
  if (req.action === 'request-server-state') {
    requestServerState();
  }
  if (req.action === 'unsync-video-manual') {
    const res = await chrome.storage.local.get('syncedTabId');
    detachVideo(res.syncedTabId);
  }

  if (req.action === 'video-detached-manual') {
    // A late echo from a tab we already moved away from must not unsync the new one.
    if (syncFrame && sender.tab && sender.tab.id !== syncFrame.tabId) return;
    clearSyncFrame({ resume: 'always' });
  }

  // The popup changed the room settings (the server checks that we own the room).
  if (req.action === 'update-settings') {
    sendRoom('update-settings', { settings: req.settings });
  }

  // The content script attached a video.
  if (req.action === 'video-attached-request') {
    const res = await chrome.storage.local.get('roomId');
    if (!res.roomId) {
      chrome.tabs
        .sendMessage(sender.tab.id, { action: 'sync-failed-no-room' })
        .catch(() => {});
      return;
    }
    onLocalVideo(sender, req.info, req.status, req.explicit !== false);
  }

  // The synced player switched to another video by itself (next episode, another one clicked).
  if (req.action === 'video-changed') {
    if (syncFrame && sender.tab && syncFrame.tabId === sender.tab.id) {
      onLocalVideo(sender, req.info, req.status, false);
    }
  }

  // Some frame shows a video: maybe the one the room is watching.
  if (req.action === 'video-present' && sender.tab) {
    onVideoPresent(sender, req.info);
  }

  if (req.action === 'banner-choice') {
    if (req.choice === 'here') openRoomVideo(roomVideo, true);
    if (req.choice === 'new') openRoomVideo(roomVideo, false);
  }

  if (req.action === 'open-room-video') {
    getPrefs().then((prefs) => openRoomVideo(roomVideo, prefs.replaceTab));
  }

  // Our player played / paused / seeked.
  if (req.action === 'update-status') {
    if (suspended) return;
    const res = await chrome.storage.local.get('roomId');
    if (res.roomId && socketOpen()) {
      setRoomState({
        state: req.status,
        videoUrl: roomState ? roomState.videoUrl : null,
      });
      if (localVideo) setRoomVideo(localVideo);
      sendRoom('video-update', { playerState: req.status });
    }
  }
}

async function requestServerState() {
  const res = await chrome.storage.local.get('roomId');
  if (res.roomId && socketOpen()) {
    console.log(`Sending GET-STATE request for Room ${res.roomId}`);
    sendRoom('get-state');
  }
}

// Init: Context Menu for Right Click
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'sync-video-action',
    title: t('menuSyncVideo'),
    contexts: ['all'],
  });
});

/**
 * Content scripts only load into pages opened after the extension was installed or reloaded;
 * inject into the tab's frames now (content.js ignores a second injection).
 */
async function ensureContentScript(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['lib/shared.js', 'content.js'],
    });
  } catch (err) {
    console.log('Cannot inject into this tab:', err.message);
  }
}

/** `frameId` null: every frame of the tab. */
function sendToFrame(tabId, frameId, message) {
  const options = frameId === null || frameId === undefined ? undefined : { frameId };
  return chrome.tabs.sendMessage(tabId, message, options).catch(() => undefined);
}

/** The frame showing the largest video, if any. */
async function frameWithBiggestVideo(tabId) {
  let results = [];
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => (window.__razomMeasure ? window.__razomMeasure() : 0),
    });
  } catch (err) {
    return null;
  }
  let best = null;
  for (const r of results) {
    if (typeof r.result === 'number' && r.result > 0 && (!best || r.result > best.result)) {
      best = r;
    }
  }
  return best ? best.frameId : null;
}

/**
 * Attaches sync to a video in the tab: the right-clicked one if `clickedFrameId` is given and
 * it has a video, otherwise the largest video across all frames. Returns true if one was found.
 */
async function syncVideoInTab(tabId, clickedFrameId) {
  const { roomId, syncedTabId } = await chrome.storage.local.get([
    'roomId',
    'syncedTabId',
  ]);
  if (!roomId) {
    sendToFrame(tabId, 0, {
      action: 'toast',
      text: t('toastNoRoom'),
    });
    return false;
  }
  await ensureContentScript(tabId);

  // Only one video in one frame of one tab follows the room.
  if (syncedTabId && syncedTabId !== tabId) detachVideo(syncedTabId);
  dropPendingOpen(tabId);

  let frameId = null;
  if (clickedFrameId !== undefined) {
    const measured = await frameWithBiggestVideo(tabId);
    // Prefer the frame that was clicked when it has a video at all.
    const clickedHasVideo = await chrome.scripting
      .executeScript({
        target: { tabId, frameIds: [clickedFrameId] },
        func: () => (window.__razomMeasure ? window.__razomMeasure() : 0),
      })
      .then((r) => r[0] && r[0].result > 0)
      .catch(() => false);
    frameId = clickedHasVideo ? clickedFrameId : measured;
  } else {
    frameId = await frameWithBiggestVideo(tabId);
  }

  if (frameId === null) {
    sendToFrame(tabId, 0, {
      action: 'toast',
      text: t('toastNoVideo'),
    });
    return false;
  }

  await chrome.tabs.sendMessage(tabId, { action: 'release-video' }).catch(() => {});
  const mode = frameId === clickedFrameId ? 'context' : 'auto';
  const res = await sendToFrame(tabId, frameId, {
    action: 'activate-sync',
    mode,
    explicit: true,
  });
  return Boolean(res && res.found);
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  await ready;
  if (info.menuItemId === 'sync-video-action' && tab) {
    syncVideoInTab(tab.id, info.frameId ?? 0);
  }
});

// Keyboard shortcut (Alt+Shift+S): for players that replace the right-click menu with their own.
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'sync-video') return;
  await ready;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab) syncVideoInTab(tab.id);
});

chrome.runtime.onMessage.addListener((req, sender, sendResponse) => {
  if (req.action === 'sync-tab-video') {
    ready
      .then(() => syncVideoInTab(req.tabId))
      .then((found) => sendResponse({ found }))
      .catch(() => sendResponse({ found: false }));
    return true; // async response
  }
});

// --- Room video: which episode, opening it, pausing sync on another one ---

const DEFAULT_PREFS = {
  autoOpenOnJoin: true,
  autoOpenOnChange: true,
  replaceTab: true,
};
/** Players that autoplay the next episode switch at about the same time: wait before opening. */
const SWITCH_GRACE_MS = 4000;
/** How long a tab we opened may take to show the room's video. */
const PENDING_OPEN_MS = 30000;

let roomVideo = null; // { pageUrl, frameUrl, mediaKey, title }: what the room watches
let localVideo = null; // what our synced frame shows
let syncFrame = null; // { tabId, frameId } of the synced video
let suspended = false; // our video is not the room's: nothing is sent or applied
let pendingOpen = null; // { tabId, until }: a tab we opened for the room's video
let autoOpenTimer = null;

/** A tab we were opening for the room gives way to another tab: it leaves the group. */
function dropPendingOpen(exceptTabId) {
  if (!pendingOpen || pendingOpen.tabId === exceptTabId) return;
  const { tabId } = pendingOpen;
  pendingOpen = null;
  if (!syncFrame || syncFrame.tabId !== tabId) ungroupTab(tabId);
}

function setRoomVideo(video) {
  roomVideo = video;
  chrome.storage.local.set({ roomVideo: video });
}

function saveLocal() {
  chrome.storage.local.set({ localVideo, syncFrame });
}

function setSuspended(value) {
  suspended = value;
  chrome.storage.local.set({ suspended: value });
  if (syncFrame) {
    sendToFrame(syncFrame.tabId, syncFrame.frameId, {
      action: 'set-suspended',
      value,
    });
  }
}

function resetVideoState() {
  cancelAutoOpen();
  roomVideo = null;
  localVideo = null;
  syncFrame = null;
  suspended = false;
  pendingOpen = null;
  setOffer(null);
  chrome.storage.local.set({
    roomVideo: null,
    localVideo: null,
    syncFrame: null,
    suspended: false,
  });
}

async function getPrefs() {
  const { prefs } = await chrome.storage.local.get('prefs');
  return { ...DEFAULT_PREFS, ...(prefs || {}) };
}

/** Whether we may move the room (play, pause, seek, switch video): same rule as the server. */
async function canControl() {
  const s = await chrome.storage.local.get([
    'settings',
    'isOwner',
    'ownerId',
    'hosts',
    'myUserId',
  ]);
  if (s.isOwner) return true;
  return RazomShared.canControlPlayback({
    settings: s.settings,
    ownerId: s.ownerId,
    hosts: s.hosts,
    userId: s.myUserId,
  });
}

/** Keeps ?v= and the like, drops position and tracking; an unparsable URL stays as it is. */
function pageKey(url) {
  return RazomShared.pageKey(url) || url;
}

/** The frame's description plus what only the tab knows: page URL and title. */
function withPage(info, sender) {
  return {
    // The top frame knows better than the tab URL (YouTube's miniplayer is on another page).
    pageUrl: (sender.frameId === 0 && info.pageUrl) || pageKey(sender.tab.url),
    frameUrl: sender.frameId === 0 ? null : info.frameUrl || null,
    mediaKey: info.mediaKey || null,
    title: (sender.tab.title || '').slice(0, 300) || null,
  };
}

function cancelAutoOpen() {
  if (autoOpenTimer) clearTimeout(autoOpenTimer);
  autoOpenTimer = null;
}

/** An offer the popup and the extension badge show when we don't open the video ourselves. */
function setOffer(video) {
  chrome.storage.local.set({ offerVideo: video });
  chrome.action.setBadgeText({ text: video ? '▶' : '' });
  if (video) chrome.action.setBadgeBackgroundColor({ color: '#1e8e3e' });
}

/**
 * Our player now shows `info`: attached by the user, found in a tab we opened, or switched
 * by the player itself. If it is the room's video, sync. Otherwise a member who may control
 * playback takes the room along; anyone else waits, suspended, for the room's video.
 */
async function onLocalVideo(sender, info, status, explicit) {
  const video = withPage(info || {}, sender);
  const tabId = sender.tab.id;
  if (syncFrame && syncFrame.tabId !== tabId) {
    chrome.tabs.sendMessage(syncFrame.tabId, { action: 'release-video' }).catch(() => {});
    ungroupTab(syncFrame.tabId);
  }
  dropPendingOpen(tabId);
  syncFrame = { tabId, frameId: sender.frameId };
  groupTab(tabId);
  localVideo = video;
  saveLocal();
  chrome.storage.local.set({ videoAttached: true, syncedTabId: tabId });

  if (roomVideo && sameVideo(video, roomVideo)) {
    if (pendingOpen && pendingOpen.tabId === tabId) {
      pendingOpen = null;
      sendToFrame(tabId, 0, { action: 'ensure-frame', frameUrl: null }); // found: stop steering
      renderGroups();
    }
    cancelAutoOpen();
    setOffer(null);
    if (suspended) setSuspended(false);
    // Tell the room exactly which episode this is: it may only know the page so far (a room
    // created from a series page), and joiners need the player frame to get there.
    const moreSpecific =
      (video.frameUrl && !roomVideo.frameUrl) || (video.mediaKey && !roomVideo.mediaKey);
    // A room nobody has played in yet takes our position instead of resetting us to 0.
    // Only when the user synced it themselves: an automatic attach (joining) never moves the room.
    const roomPlayer = roomState && roomState.state;
    const fresh =
      explicit &&
      Boolean(status) &&
      (roomPlayer
        ? roomPlayer.playerStatus === 'INIT'
        : lastConnectAction === 'create-room');
    if ((moreSpecific || fresh) && (await canControl())) {
      setRoomVideo({ ...roomVideo, ...video });
      const payload = { video: roomVideo };
      if (fresh) {
        payload.playerState = status;
        setRoomState({ state: status, videoUrl: roomVideo.pageUrl });
      }
      await sendRoom('video-update', payload);
    }
    requestServerState();
    return;
  }

  if ((explicit || !suspended) && (await canControl())) {
    // The room follows us to this video.
    cancelAutoOpen();
    setOffer(null);
    pendingOpen = null;
    setRoomVideo(video);
    if (suspended) setSuspended(false);
    const payload = { video, videoUrl: video.pageUrl };
    if (status) payload.playerState = status;
    await sendRoom('video-update', payload);
    if (status) setRoomState({ state: status, videoUrl: video.pageUrl });
    requestServerState();
    return;
  }

  setSuspended(true);
  sendToFrame(tabId, 0, {
    action: 'toast',
    text: explicit
      ? t('toastHostOnly')
      : t('toastOtherVideo'),
  });
}

/** The room moved to another video (or we just joined): follow it per the user's settings. */
function onRoomVideoChanged({ joining }) {
  if (syncFrame && localVideo && sameVideo(localVideo, roomVideo)) {
    if (suspended) setSuspended(false);
    return;
  }
  if (syncFrame) setSuspended(true);
  cancelAutoOpen();
  // Give our own player a moment: it may be switching to the same next episode.
  const delay = syncFrame && !joining ? SWITCH_GRACE_MS : 0;
  autoOpenTimer = setTimeout(async () => {
    autoOpenTimer = null;
    if (!roomVideo) return;
    if (syncFrame && localVideo && sameVideo(localVideo, roomVideo)) return;
    const prefs = await getPrefs();
    const auto = joining ? prefs.autoOpenOnJoin : prefs.autoOpenOnChange;
    if (auto) {
      openRoomVideo(roomVideo, prefs.replaceTab);
    } else {
      setOffer(roomVideo);
      if (syncFrame) {
        sendToFrame(syncFrame.tabId, 0, {
          action: 'banner',
          text: t('bannerRoomWatching', roomVideo.title || roomVideo.pageUrl),
          buttons: [
            { choice: 'here', label: t('btnOpenHere') },
            { choice: 'new', label: t('btnNewTab') },
            { choice: 'later', label: t('btnLater') },
          ],
        });
      }
    }
  }, delay);
}

function samePage(a, b) {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.origin === y.origin && x.pathname === y.pathname && x.search === y.search;
  } catch (err) {
    return false;
  }
}

/** Only an empty new tab may be taken over; a page the user is reading never is. */
function isReplaceable(tab) {
  return Boolean(tab && tab.url) && /^(chrome|edge|about):\/\/(newtab|new-tab-page)/.test(tab.url);
}

/** Where a new tab for the room goes: next to the synced tab, else in a window with our group. */
async function newTabPlace() {
  const synced = syncFrame && (await chrome.tabs.get(syncFrame.tabId).catch(() => null));
  if (synced) return { windowId: synced.windowId, index: synced.index + 1 };
  for (const [windowId, groupId] of Object.entries(syncGroups)) {
    const tabs = await chrome.tabs.query({ groupId }).catch(() => []);
    if (tabs.length) return { windowId: Number(windowId), index: tabs[tabs.length - 1].index + 1 };
  }
  return {};
}

/**
 * Opens the room's video: in the synced tab (or a blank / same-site active tab) when
 * `replace`, else in a new tab. Then the frames report their videos and the matching one is
 * attached (onVideoPresent); a player in an iframe is pointed at the room's episode.
 */
async function openRoomVideo(video, replace) {
  if (!video) return;
  setOffer(null);
  let tab = null;
  if (replace) {
    if (syncFrame) tab = await chrome.tabs.get(syncFrame.tabId).catch(() => null);
    if (!tab) {
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (isReplaceable(active)) tab = active;
    }
  }
  const place = tab ? {} : await newTabPlace();
  if (syncFrame && (!tab || tab.id !== syncFrame.tabId)) {
    clearSyncFrame({ release: true, ungroup: true, save: true });
  }
  if (suspended) setSuspended(false);

  let navigated = true;
  if (tab && samePage(tab.url, video.pageUrl)) {
    navigated = false; // same page, maybe another episode: switch the player in place
    await chrome.tabs.update(tab.id, { active: true });
  } else if (tab) {
    await chrome.tabs.update(tab.id, { url: video.pageUrl, active: true });
  } else {
    tab = await chrome.tabs.create({ url: video.pageUrl, ...place });
    if (place.windowId) chrome.windows.update(place.windowId, { focused: true }).catch(() => {});
  }
  pendingOpen = { tabId: tab.id, until: Date.now() + PENDING_OPEN_MS };
  groupTab(tab.id);
  renderGroups();
  if (!navigated) {
    await ensureContentScript(tab.id);
    await sendToFrame(tab.id, 0, { action: 'ensure-frame', frameUrl: video.frameUrl || null });
    sendToFrame(tab.id, null, { action: 'report-videos' });
  }
  const tabId = tab.id;
  setTimeout(() => {
    if (pendingOpen && pendingOpen.tabId === tabId) {
      pendingOpen = null;
      // Nothing synced in it: it must not sit in the group as ⏳.
      if (!syncFrame || syncFrame.tabId !== tabId) ungroupTab(tabId);
      renderGroups();
      sendToFrame(tabId, 0, {
        action: 'toast',
        text: t('toastRoomVideoMissing'),
      });
    }
  }, PENDING_OPEN_MS);
}

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  await ready;
  if (!pendingOpen || pendingOpen.tabId !== tabId) return;
  if (changeInfo.status === 'complete' && roomVideo) {
    const message = { action: 'ensure-frame', frameUrl: roomVideo.frameUrl || null };
    sendToFrame(tabId, 0, message).then(async (res) => {
      if (res) return;
      // The content script was not ready yet (or the page predates the extension).
      await ensureContentScript(tabId);
      sendToFrame(tabId, 0, message);
    });
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  clearSyncFrame({ tabId, save: true, resume: 'ifSuspended' });
});

async function frameHasActiveVideo(frame) {
  const res = await sendToFrame(frame.tabId, frame.frameId, { action: 'ping-frame' });
  return Boolean(res && res.active);
}

async function onVideoPresent(sender, info) {
  if (!info) return;
  const tabId = sender.tab.id;
  const video = withPage(info, sender);
  const opening = pendingOpen && pendingOpen.tabId === tabId && Date.now() < pendingOpen.until;
  const synced = syncFrame && syncFrame.tabId === tabId;
  if (!opening && !synced) return;

  const activate = () =>
    sendToFrame(tabId, sender.frameId, {
      action: 'activate-sync',
      mode: 'key',
      mediaKey: info.mediaKey || null,
      explicit: false,
    });

  if (roomVideo && sameVideo(video, roomVideo)) {
    const already =
      synced && syncFrame.frameId === sender.frameId && !suspended &&
      localVideo && sameVideo(localVideo, roomVideo);
    if (!already) activate();
    return;
  }
  // The site replaced the player with a new one (next episode in a new iframe): if our synced
  // player is gone and we were in sync, this is our new video and the room may follow.
  if (
    synced &&
    !opening &&
    !suspended &&
    info.duration >= MIN_EPISODE_S &&
    !(await frameHasActiveVideo(syncFrame))
  ) {
    activate();
  }
}

// --- Tab group: the "▶ <code>" group is the control ---
// A tab in our group is the synced one. Dragging a tab in syncs its video, dragging it out
// stops; the popup button and Alt+Shift+S do the same. The title and colour show the state.

/** Our groups by window, remembered by id: the title changes with the state. */
let syncGroups = {};
/**
 * Tabs whose group we are changing ourselves: their next groupId event is not the user's.
 * Entries expire, so a change Chrome never reports cannot swallow the user's next one.
 */
const expectedGroupChange = new Map(); // tabId -> expiry timer
const EXPECTED_GROUP_CHANGE_MS = 2000;
const pendingDetach = new Map();
/** The last group seen per tab: only a tab leaving OUR group is the user stopping sync. */
const tabGroupSeen = new Map();
const retiredGroups = new Set(); // our groups Chrome already removed (tab events may come after)

function expectGroupChange(tabId) {
  clearTimeout(expectedGroupChange.get(tabId));
  expectedGroupChange.set(
    tabId,
    setTimeout(() => expectedGroupChange.delete(tabId), EXPECTED_GROUP_CHANGE_MS),
  );
}

/** True (once) if this groupId event of the tab is one we caused. */
function takeExpectedGroupChange(tabId) {
  if (!expectedGroupChange.has(tabId)) return false;
  clearTimeout(expectedGroupChange.get(tabId));
  expectedGroupChange.delete(tabId);
  return true;
}

function saveGroups() {
  chrome.storage.local.set({ syncGroups });
}

function isOurGroup(groupId) {
  return groupId >= 0 && Object.values(syncGroups).includes(groupId);
}

async function liveGroupId(windowId) {
  const groupId = syncGroups[windowId];
  if (groupId === undefined) return undefined;
  try {
    await chrome.tabGroups.get(groupId);
    return groupId;
  } catch (err) {
    delete syncGroups[windowId];
    saveGroups();
    return undefined;
  }
}

async function groupTab(tabId) {
  const { roomId } = await chrome.storage.local.get('roomId');
  if (!roomId || !chrome.tabGroups) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    let groupId = await liveGroupId(tab.windowId);
    if (groupId !== undefined && tab.groupId === groupId) {
      renderGroups();
      return;
    }
    // The tab is in someone else's group (the user's, another extension's): leave it there.
    // Taking it would start a tug of war, and each move back would look like "stop syncing".
    if (tab.groupId >= 0 && !isOurGroup(tab.groupId)) return;
    expectGroupChange(tabId);
    if (groupId !== undefined) {
      await chrome.tabs.group({ groupId, tabIds: [tabId] });
    } else {
      groupId = await chrome.tabs.group({
        tabIds: [tabId],
        createProperties: { windowId: tab.windowId },
      });
      syncGroups[tab.windowId] = groupId;
      saveGroups();
    }
    renderGroups();
  } catch (err) {
    takeExpectedGroupChange(tabId);
    console.log('Tab group:', err.message);
  }
}

async function ungroupTab(tabId) {
  if (!chrome.tabGroups) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!isOurGroup(tab.groupId)) return;
    expectGroupChange(tabId);
    await chrome.tabs.ungroup(tabId);
  } catch (err) {
    takeExpectedGroupChange(tabId);
  }
}

async function ungroupAll() {
  if (!chrome.tabGroups) return;
  for (const groupId of Object.values(syncGroups)) {
    try {
      const tabs = await chrome.tabs.query({ groupId });
      tabs.forEach((tab) => expectGroupChange(tab.id));
      if (tabs.length) await chrome.tabs.ungroup(tabs.map((tab) => tab.id));
    } catch (err) {
      // group gone
    }
  }
  syncGroups = {};
  saveGroups();
}

/** Title and colour of our groups: what the sync is doing right now. */
async function renderGroups() {
  if (!chrome.tabGroups) return;
  const s = await chrome.storage.local.get(['roomId', 'connected']);
  if (!s.roomId) return;
  let icon = '▶';
  let color = 'green';
  if (!s.connected) {
    icon = '⚠';
    color = 'grey';
  } else if (pendingOpen) {
    icon = '⏳';
    color = 'blue';
  } else if (suspended || !syncFrame) {
    icon = '⏸';
    color = 'orange';
  }
  for (const groupId of Object.values(syncGroups)) {
    chrome.tabGroups
      .update(groupId, { title: `${icon} ${s.roomId}`, color })
      .catch(() => {});
  }
}

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local') return;
  await ready;
  if (changes.connected || changes.suspended || changes.videoAttached || changes.roomId) {
    renderGroups();
  }
});

chrome.tabGroups?.onRemoved.addListener(async (group) => {
  await ready;
  for (const [windowId, groupId] of Object.entries(syncGroups)) {
    if (groupId === group.id) {
      delete syncGroups[windowId];
      retiredGroups.add(group.id);
    }
  }
  saveGroups();
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (!('groupId' in changeInfo)) return;
  await ready;
  const previous = tabGroupSeen.get(tabId);
  tabGroupSeen.set(tabId, changeInfo.groupId);
  if (takeExpectedGroupChange(tabId)) return;
  onUserGroupChange(tabId, changeInfo.groupId, previous);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  tabGroupSeen.delete(tabId);
});

/** The user moved a tab into or out of our group. */
async function onUserGroupChange(tabId, groupId, previous) {
  const { roomId } = await chrome.storage.local.get('roomId');
  if (!roomId) return;
  if (isOurGroup(groupId)) {
    clearTimeout(pendingDetach.get(tabId));
    pendingDetach.delete(tabId);
    if (syncFrame && syncFrame.tabId === tabId) return;
    const found = await syncVideoInTab(tabId);
    if (!found) ungroupTab(tabId); // nothing to sync: give the tab back
    return;
  }
  // Moves between other groups (or out of them) are not about us.
  if (!isOurGroup(previous) && !retiredGroups.has(previous)) return;
  if (syncFrame && syncFrame.tabId === tabId) {
    // Debounced: moving a tab between windows briefly ungroups it.
    clearTimeout(pendingDetach.get(tabId));
    pendingDetach.set(
      tabId,
      setTimeout(() => {
        pendingDetach.delete(tabId);
        if (!syncFrame || syncFrame.tabId !== tabId) return;
        detachVideo(tabId);
        sendToFrame(tabId, 0, { action: 'toast', text: t('toastSyncOff') });
        renderGroups();
      }, 500),
    );
  }
}

// --- Startup ---

/**
 * Chrome may stop this service worker at any time and wake it for an event: every listener
 * waits for the state below before acting (e.g. a video reported while roomVideo is still
 * unknown must not move the room to it).
 */
const ready = (async () => {
  try {
    const res = await chrome.storage.local.get([
      'clock',
      'roomState',
      'roomVideo',
      'localVideo',
      'syncFrame',
      'suspended',
      'syncGroups',
    ]);
    if (res.clock && typeof res.clock.offset === 'number') clockOffset = res.clock.offset;
    if (res.roomState) roomState = res.roomState;
    roomVideo = res.roomVideo || null;
    localVideo = res.localVideo || null;
    syncFrame = res.syncFrame || null;
    suspended = Boolean(res.suspended);
    syncGroups = res.syncGroups || {};
    for (const groupId of Object.values(syncGroups)) {
      const tabs = await chrome.tabs.query({ groupId }).catch(() => []);
      tabs.forEach((tab) => tabGroupSeen.set(tab.id, groupId));
    }
  } catch (err) {
    console.log('Restoring state failed:', err.message);
  }
})();

ready.then(resumeIfNeeded);
