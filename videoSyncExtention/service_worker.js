importScripts('config.js'); // defines SERVER_URL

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

chrome.storage.local.get(['clock', 'roomState'], (res) => {
  if (res.clock && typeof res.clock.offset === 'number') {
    clockOffset = res.clock.offset;
  }
  if (res.roomState) roomState = res.roomState;
});

function serverNow() {
  return Date.now() + clockOffset;
}

/** Where a state is now: a playing video has moved on since it was stamped. */
function extrapolate(state) {
  if (!state || state.playerStatus !== 'PLAYING') return state;
  const elapsed = Math.max(0, serverNow() - state.timestamp) / 1000;
  return { ...state, second: state.second + elapsed, timestamp: serverNow() };
}

function setRoomState(next) {
  roomState = next;
  chrome.storage.local.set({ roomState: next });
}

// Helper: Get User ID
function getUserId(cb) {
  chrome.storage.local.get('myUserId', (res) => {
    if (res.myUserId) cb(res.myUserId);
    else {
      const id = 'user_' + Math.floor(Math.random() * 100000);
      chrome.storage.local.set({ myUserId: id });
      cb(id);
    }
  });
}

// Helper: Keep Alive (for MV3)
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

function detachVideo(tabId) {
  chrome.storage.local.set({
    videoAttached: false,
    syncedTabId: null,
  });
  if (tabId) {
    // Кажемо content script прибрати рамку та зупинити відправку даних
    chrome.tabs.sendMessage(tabId, { action: 'detach-video' }).catch(() => {
      // Якщо вкладка закрита, просто ігноруємо помилку
    });
  }
}

// --- WebSocket Management ---

function send(message) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message));
    return true;
  }
  return false;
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

  getUserId((userId) => {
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
      const data = JSON.parse(event.data);
      handleServerMessage(data, resume);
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
    const delay =
      RECONNECT_DELAYS_MS[
        Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)
      ];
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

function handleServerMessage(data, resume) {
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
      // Редірект-логіка (якщо URL не співпадає)
      if (data.videoUrl && !resume) {
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
          const currentTab = tabs[0];
          if (currentTab && currentTab.url !== data.videoUrl) {
            // Inject script to ask user
            chrome.scripting.executeScript({
              target: { tabId: currentTab.id },
              func: (url) => {
                if (confirm(`Room is watching: ${url}\nGo there?`))
                  window.location.href = url;
              },
              args: [data.videoUrl],
            });
          }
        });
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
      // Отримали наказ синхронізуватися (від сервера або як відповідь на запит get-state)

      // --- ВИПРАВЛЕННЯ ПРОБЛЕМИ №2: Відправка в ЗБЕРЕЖЕНУ ВКЛАДКУ ---
      chrome.storage.local.get('syncedTabId', (res) => {
        const targetTabId = res.syncedTabId;
        if (targetTabId) {
          chrome.tabs
            .sendMessage(targetTabId, {
              action: 'apply-status',
              status: data.state, // { playerStatus, second, timestamp (server clock) }
              initiatorId: data.initiatorId,
            })
            .catch((err) => {
              // Вкладка закрита: скидаємо стан
              if (err.message.includes('Could not establish connection')) {
                chrome.storage.local.set({
                  videoAttached: false,
                  syncedTabId: null,
                });
              }
            });
        }
      });
      break;

    case 'error':
      alert('SyncPlayer Error: ' + data.message);
      break;

    case 'room-meta-update':
      // Оновлення метаданих кімнати (користувачі, налаштування, тощо)
      chrome.storage.local.set({
        settings: data.settings,
        hosts: data.hosts,
        users: data.users,
        ownerId: data.ownerId,
      });
      break;
  }
}

// --- Message Listeners (Content/Popup) ---

chrome.runtime.onMessage.addListener((req, sender, sendResponse) => {
  // Popup Actions (Create/Join/Leave)
  if (req.action === 'create-room' || req.action === 'join-room')
    connect(req.roomId, req.action);

  if (req.action === 'leave-room') {
    chrome.storage.local.get('syncedTabId', (res) => {
      connectGeneration++; // abandon any connect or reconnect in flight
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      dropSocket();
      stopKeepAlive();
      setRoomState(null);
      // 1. Відключаємо відео
      detachVideo(res.syncedTabId);
      // 2. Очищаємо решту
      chrome.storage.local.set({
        roomId: null,
        connected: false,
        reconnecting: false,
      });
    });
  }
  if (req.action === 'request-server-state') {
    requestServerState();
  }
  if (req.action === 'unsync-video-manual') {
    chrome.storage.local.get('syncedTabId', (res) => {
      detachVideo(res.syncedTabId);
    });
  }

  if (req.action === 'video-detached-manual') {
    chrome.storage.local.set({
      videoAttached: false,
      syncedTabId: null,
    });
  }

  // Update Settings: Popup sends new settings
  if (req.action === 'update-settings') {
    chrome.storage.local.get(['myUserId'], (res) => {
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(
          JSON.stringify({
            action: 'update-settings',
            roomId: req.roomId,
            userId: res.myUserId,
            payload: { settings: req.settings },
          }),
        );
      }
    });
  }

  // Video Selection: Content Script informs us it attached a video
  if (req.action === 'video-attached-request') {
    // --- ЗАПИТ НА СТАН (SERVER AUTHORITY) ---
    chrome.storage.local.get(['roomId', 'myUserId'], (res) => {
      if (!res.roomId) {
        chrome.tabs
          .sendMessage(sender.tab.id, { action: 'sync-failed-no-room' })
          .catch(() => {});
        return;
      }
      chrome.storage.local.set({
        videoAttached: true,
        syncedTabId: sender.tab.id, // ЗБЕРІГАЄМО ID Вкладки
      });

      if (socket && socket.readyState === WebSocket.OPEN) {
        // Шлемо запит на сервер, щоб отримати актуальний стан
        socket.send(
          JSON.stringify({
            action: 'get-state',
            roomId: res.roomId,
            userId: res.myUserId,
          }),
        );
      }
    });
  }

  // Video Control: Content Script sends update
  if (req.action === 'update-status') {
    chrome.storage.local.get(['roomId', 'myUserId'], (res) => {
      if (res.roomId && socket && socket.readyState === WebSocket.OPEN) {
        setRoomState({
          state: req.status,
          videoUrl: roomState ? roomState.videoUrl : null,
        });
        socket.send(
          JSON.stringify({
            action: 'video-update',
            roomId: res.roomId,
            userId: res.myUserId,
            payload: { playerState: req.status },
          }),
        );
      }
    });
  }
});

function requestServerState() {
  chrome.storage.local.get(['roomId', 'myUserId'], (res) => {
    if (res.roomId && socket && socket.readyState === WebSocket.OPEN) {
      console.log(`Sending GET-STATE request for Room ${res.roomId}`);
      socket.send(
        JSON.stringify({
          action: 'get-state',
          roomId: res.roomId,
          userId: res.myUserId,
        }),
      );
    }
  });
}

// Init: Context Menu for Right Click
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'sync-video-action',
    title: '⚡ Синхронізувати це відео',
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
      files: ['content.js'],
    });
  } catch (err) {
    console.log('Cannot inject into this tab:', err.message);
  }
}

function sendToFrame(tabId, frameId, message) {
  return chrome.tabs
    .sendMessage(tabId, message, { frameId })
    .catch(() => undefined);
}

/** The frame showing the largest video, if any. */
async function frameWithBiggestVideo(tabId) {
  let results = [];
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => (window.__syncPlayerMeasure ? window.__syncPlayerMeasure() : 0),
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
      text: '⚠️ Спочатку створіть кімнату або увійдіть у неї.',
    });
    return false;
  }
  await ensureContentScript(tabId);

  // Only one video in one frame of one tab follows the room.
  if (syncedTabId && syncedTabId !== tabId) detachVideo(syncedTabId);

  let frameId = null;
  if (clickedFrameId !== undefined) {
    const measured = await frameWithBiggestVideo(tabId);
    // Prefer the frame that was clicked when it has a video at all.
    const clickedHasVideo = await chrome.scripting
      .executeScript({
        target: { tabId, frameIds: [clickedFrameId] },
        func: () => (window.__syncPlayerMeasure ? window.__syncPlayerMeasure() : 0),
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
      text: '⚠️ Не знайшов відео на сторінці. Запустіть відео і спробуйте ще раз.',
    });
    return false;
  }

  await chrome.tabs.sendMessage(tabId, { action: 'release-video' }).catch(() => {});
  const mode = frameId === clickedFrameId ? 'context' : 'auto';
  const res = await sendToFrame(tabId, frameId, { action: 'activate-sync', mode });
  return Boolean(res && res.found);
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'sync-video-action' && tab) {
    syncVideoInTab(tab.id, info.frameId ?? 0);
  }
});

// Keyboard shortcut (Alt+Shift+S): for players that replace the right-click menu with their own.
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'sync-video') return;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab) syncVideoInTab(tab.id);
});

chrome.runtime.onMessage.addListener((req, sender, sendResponse) => {
  if (req.action === 'sync-tab-video') {
    syncVideoInTab(req.tabId).then((found) => sendResponse({ found }));
    return true; // async response
  }
});

resumeIfNeeded();
