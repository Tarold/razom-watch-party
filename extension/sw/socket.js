// The server connection: keep-alive, WebSocket connect / reconnect / resume, ping and
// clock sync, sendRoom, and the handler for messages from the server.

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
    ['roomName', 'ownerId', 'hosts', 'settings', 'roomToken'],
    (res) => {
      const restore = {};
      // The server's signature over ownerId + hosts: without it nobody can recreate the room
      // with themselves as owner. Sent together with the ownerId/hosts it was issued for.
      if (res.roomToken) restore.roomToken = res.roomToken;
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
        roomToken: null,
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
        // Signed over exactly this ownerId + hosts, so it is stored only together with them
        // (not from 'joined'); re-signed whenever they change. Older servers send none.
        roomToken: data.roomToken || null,
      });
      break;
  }
}

async function requestServerState() {
  const res = await chrome.storage.local.get('roomId');
  if (res.roomId && socketOpen()) {
    console.log(`Sending GET-STATE request for Room ${res.roomId}`);
    sendRoom('get-state');
  }
}
