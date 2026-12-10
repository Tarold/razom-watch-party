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

/** A socket is open or on its way (including a connect() still before `new WebSocket`). */
function socketActive() {
  if (connectStarting !== 0 && connectStarting === connectGeneration) return true;
  return (
    Boolean(socket) &&
    (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN)
  );
}

/** How long a video-update may wait for its ack before we tell the user (see warnAckMissing). */
const ACK_TIMEOUT_MS = 5000;

function send(message) {
  if (socketOpen()) {
    // Numbered for its ack (the server echoes the number; older servers ignore it).
    if (message.action === 'video-update' && ackTracker) {
      message.payload = { ...message.payload, updateId: ackTracker.sent() };
    }
    socket.send(JSON.stringify(message));
    return true;
  }
  return false;
}

/** The ack tracker of a new socket: reports a missing ack (warnAckMissing). */
function newAckTracker() {
  if (ackTracker) ackTracker.reset();
  const generation = connectGeneration;
  ackTracker = createAckTracker({
    timeoutMs: ACK_TIMEOUT_MS,
    onMissing: (updateId) => {
      if (generation === connectGeneration) warnAckMissing(updateId);
    },
  });
}

/**
 * A video-update of ours got no ack in time (the server acks every one; a half-open socket
 * may have swallowed it): the room may not have our change. Drop the stale-state guard waiting
 * for it, and offer to sync the video with the room.
 */
function warnAckMissing(updateId) {
  // An older server sends no acks at all: nothing is missing then.
  if (!serverAcks) return;
  if (supersededRoomState && supersededRoomState.updateId === updateId) {
    supersededRoomState = null;
  }
  if (!syncFrame) return;
  // Over the synced video, in its own frame (it may be a player iframe, or fullscreen).
  sendToFrame(syncFrame.tabId, syncFrame.frameId, {
    action: 'ack-warning',
    text: t('bannerAckMissing'),
    buttons: [
      { choice: 'resync', label: t('btnSync') },
      { choice: 'later', label: t('btnLater') },
    ],
  });
}

/** The ack came after all, or we rejoined: the warning is old news. */
function hideAckWarning() {
  if (syncFrame) sendToFrame(syncFrame.tabId, syncFrame.frameId, { action: 'hide-ack-warning' });
}

/**
 * "Sync" from the banner: the socket that swallowed an ack may be half-open, so rejoin on a
 * new one. The rejoin applies the room's state with the "Synced (−14 s)" toast, and decides a
 * play/pause/seek made meanwhile like any offline action.
 */
async function resyncWithRoom() {
  await ready;
  const { roomId } = await chrome.storage.local.get('roomId');
  if (!roomId || joinPending) return; // not in a room, or a (re)join already under way
  reconnectAttempt = 0;
  connect(roomId, 'join-room', true);
}

/**
 * Sends a room action as us; false if not connected. Same wire format as send(). `onSent`, if
 * given, runs right after the message went out (before anything else can be sent).
 */
async function sendRoom(action, payload, onSent) {
  const { roomId, myUserId } = await chrome.storage.local.get(['roomId', 'myUserId']);
  const message = { action, roomId, userId: myUserId };
  if (payload !== undefined) message.payload = payload;
  // The room state we had seen when we acted (our player's, else the newest we received):
  // the server tells us if someone's change crossed ours.
  if (action === 'video-update' && seenVersion && !message.payload.baseVersion) {
    message.payload = { ...message.payload, baseVersion: seenVersion };
  }
  const sent = send(message);
  if (sent && onSent) onSent(message.payload && message.payload.updateId);
  return sent;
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
 * `withRestore` sends that too on a fresh join (rejoining the last room from the popup).
 * `retry` is a fresh join tried again because the server did not answer (still waking up).
 */
function connect(roomId, actionType, resume = false, withRestore = resume, retry = false) {
  lastConnectAction = actionType;
  joinPending = true;
  dropSocket();
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  // A new socket may take another route (or the clock moved while asleep): the old
  // socket's samples, kept as "best" by their low round trip, would hold a stale offset.
  clockSamples = [];
  resyncPending = false;
  // Acks and server states now come on the new socket, in its own order: the old socket's
  // stale-state guard would drop the new get-state reply (and leave resyncPending stuck).
  supersededRoomState = null;
  offlineDecisionDue = false;
  offlineActionRefused = false;
  serverAcks = false;
  freshJoinPending = !resume;
  // Another room, or this one afresh: its versions are not comparable with what we saw.
  if (!resume) seenVersion = null;
  if (!resume) {
    reconnectAttempt = 0;
    // Another room, or the same one joined afresh: an action queued for the old one is void.
    clearOfflineAction();
    // The room we are in keeps its state (in memory and storage) until the join succeeds
    // (see 'joined'): if it fails, or the worker restarts meanwhile, we resume that room, and
    // its state is the base of any play/pause/seek made meanwhile.
    // A warning about an unacked update in it is moot now.
    hideAckWarning();
    setConnectionLost(false);
    // A join or create by hand: the reason we last gave up on reconnecting is old news.
    chrome.storage.local.set({ connectionFailed: null });
    // The popup says "connecting…", then "the server is starting up" until joined or refused.
    if (!retry) {
      freshJoinStartedAt = Date.now();
      chrome.storage.local.set({ pendingJoin: { action: actionType, at: freshJoinStartedAt } });
    }
  }
  startKeepAlive();
  const generation = ++connectGeneration;
  connectStarting = generation;
  newAckTracker();
  const started = () => {
    if (connectStarting === generation) connectStarting = 0;
  };

  Promise.all([
    getUserId(),
    chrome.storage.local.get(['displayName', 'roomAccess']),
  ]).then(([userId, res]) => {
    started();
    if (generation !== connectGeneration) return;
    const ws = new WebSocket(SERVER_URL);
    socket = ws;
    // A superseded socket's late events must not touch the state of the current one.
    const current = () => socket === ws && generation === connectGeneration;

    ws.onopen = () => {
      if (!current()) return;
      console.log('WS Connected');
      // The backoff restarts at `joined`, not here: a server that accepts the socket but fails
      // the join (an 'internal' error) must not be retried every second.
      chrome.storage.local.set({ reconnecting: false, reconnectAt: null });
      startPing(userId);

      const msg = { action: actionType, userId: userId, roomId: roomId };
      // Shown to the others when we drop or come back ("Olya is back").
      if (res.displayName) msg.displayName = res.displayName;
      // A room with a password: the one just typed (sent once), else proof of an earlier join.
      if (joinPassword) msg.password = joinPassword;
      const access = res.roomAccess;
      if (actionType === 'join-room' && access && access.roomId === roomId && access.accessToken) {
        msg.accessToken = access.accessToken;
      }

      if (actionType === 'create-room') {
        chrome.storage.local.get(['syncedTabId'], (res) => {
          if (res.syncedTabId) {
            // A tab is already synced: share its URL
            chrome.tabs.get(res.syncedTabId, (tab) => {
              const url = tab && roomPageUrl(tab.url);
              if (url) msg.payload = { url };
              send(msg);
            });
          } else {
            chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
              const url = tabs[0] && roomPageUrl(tabs[0].url);
              if (url) msg.payload = { url };
              send(msg);
            });
          }
        });
      } else if (withRestore) {
        buildRestore((restore) => {
          // A recreated room keeps its password: the hash is covered by the room token.
          if (access && access.roomId === roomId && access.passwordHash) {
            restore.passwordHash = access.passwordHash;
          }
          send({ ...msg, restore });
        });
      } else {
        send(msg);
      }
    };

    ws.onmessage = (event) => {
      if (!current()) return;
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
      if (!current()) return;
      socket = null;
      stopPing();
      chrome.storage.local.set({ connected: false });
      // Lost: the "Connection lost" overlay says it, and the rejoin resyncs; acks of this
      // socket will never come, so no warning about them either.
      if (ackTracker) ackTracker.reset();
      hideAckWarning();
      // A fresh join cut short: the reconnect resumes the room we are still in (storage has
      // its roomId), and our player's actions until then are queued for it as usual.
      const wasFresh = freshJoinPending;
      freshJoinPending = false;
      if (wasFresh) retryFreshJoin(roomId, actionType, withRestore);
      else scheduleReconnect();
    };
  }, (err) => {
    started(); // nothing will reconnect but the alarm (reconnectNow)
    console.log('Connect failed:', err.message);
  });
}

/**
 * The socket of a create or join from the popup closed before `joined`. In no room: the free
 * server is most likely still waking up (or refused the handshake meanwhile), so try again
 * until FRESH_JOIN_GIVE_UP_MS, then say it is unavailable. In a room: resume that one.
 */
function retryFreshJoin(roomId, actionType, withRestore) {
  const generation = connectGeneration;
  chrome.storage.local.get('roomId', (res) => {
    if (generation !== connectGeneration) return;
    if (res.roomId) {
      chrome.storage.local.set({ pendingJoin: null });
      scheduleReconnect();
      return;
    }
    if (Date.now() - freshJoinStartedAt >= RazomShared.FRESH_JOIN_GIVE_UP_MS) {
      joinPending = false;
      joinPassword = null;
      stopKeepAlive();
      chrome.storage.local.set({
        pendingJoin: null,
        lastError: { message: '', code: 'serverUnavailable', at: Date.now() },
      });
      return;
    }
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (generation !== connectGeneration) return;
      connect(roomId, actionType, false, withRestore, true);
    }, 3000);
  });
}

/** Unexpected disconnect (server restart, network, sleeping Render instance): retry. */
function scheduleReconnect() {
  const generation = connectGeneration;
  chrome.storage.local.get('roomId', (res) => {
    // A connect (or leave) since then owns the state now.
    if (generation !== connectGeneration) return;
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
    // The content script counts down to reconnectAt over the synced video.
    chrome.storage.local.set({ reconnecting: true, reconnectAt: Date.now() + delay });
    setConnectionLost(true);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (generation !== connectGeneration) return;
      chrome.storage.local.get('roomId', (now) => {
        if (now.roomId) connect(now.roomId, 'join-room', true);
      });
    }, delay);
  });
}

/**
 * The service worker was restarted by Chrome: get back into our room if it is recent (12 h
 * while the synced tab is still in our group, else 10 min); otherwise offer it in the popup.
 */
async function resumeIfNeeded() {
  const res = await chrome.storage.local.get(['roomId', 'lastSeenAt', 'syncedTabId']);
  if (!res.roomId || socketActive() || connectGeneration > 0) return;
  // syncedTabId is cleared while the tab reloads; syncFrame keeps the tab until it is closed.
  const tabId = res.syncedTabId || (syncFrame && syncFrame.tabId);
  const tab = tabId ? await chrome.tabs.get(tabId).catch(() => null) : null;
  // Checked again after the awaits: the startup call and an alarm may both be here.
  if (socketActive() || connectGeneration > 0) return;
  const resume = shouldResume({
    elapsedMs: Date.now() - (res.lastSeenAt || 0),
    tabExists: Boolean(tab),
    inOurGroup: Boolean(tab) && isOurGroup(tab.groupId),
  });
  if (resume) connect(res.roomId, 'join-room', true);
  else forgetRoom();
}

/**
 * Online again, or the minute alarm: if we are in a room and no socket is open or on its
 * way, reconnect now (with a fresh backoff) instead of waiting for the backoff timer.
 */
async function reconnectNow() {
  await ready;
  const { roomId } = await chrome.storage.local.get('roomId');
  if (!roomId) {
    chrome.alarms.clear(RECONNECT_ALARM);
    return;
  }
  if (socketActive()) return;
  // A restarted worker that has not connected yet: the resume window decides.
  if (connectGeneration === 0) return resumeIfNeeded();
  reconnectAttempt = 0;
  connect(roomId, 'join-room', true); // cancels a pending backoff timer
}

/** Leaves the room on this side only: the socket, the alarm, the video, our tab group. */
function endRoom(syncedTabId) {
  connectGeneration++; // abandon any connect or reconnect in flight
  joinPending = false;
  freshJoinPending = false;
  if (ackTracker) ackTracker.reset();
  hideAckWarning(); // before detachVideo forgets the synced frame
  seenVersion = null;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  dropSocket();
  stopKeepAlive();
  chrome.alarms.clear(RECONNECT_ALARM);
  setRoomState(null);
  clearOfflineAction(); // leave, forgetRoom, giving up: a queued action dies with the room
  resetVideoState();
  bufferingMembers = [];
  ungroupAll();
  detachVideo(syncedTabId);
  chrome.storage.local.set({
    roomId: null,
    roomToken: null,
    ownerId: null,
    hosts: null,
    connected: false,
    reconnecting: false,
    reconnectAt: null,
    waiting: null,
    buffering: null,
    pendingJoin: null,
  });
  setConnectionLost(false);
}

/**
 * Past the resume window, or the server refused our rejoin: leave, but keep the room as
 * "last room" (with what a restore needs) so the popup offers to rejoin it.
 */
async function forgetRoom() {
  connectGeneration++; // at once: a concurrent resumeIfNeeded / reconnectNow must not connect
  const res = await chrome.storage.local.get([
    'roomId',
    'roomName',
    'roomToken',
    'ownerId',
    'hosts',
    'settings',
    'syncedTabId',
  ]);
  if (!res.roomId) return;
  endRoom(res.syncedTabId);
  chrome.storage.local.set({
    lastRoom: {
      roomId: res.roomId,
      roomName: res.roomName || null,
      roomToken: res.roomToken || null,
      ownerId: res.ownerId || null,
      hosts: Array.isArray(res.hosts) ? res.hosts : null,
      settings: res.settings || null,
    },
  });
}

/**
 * The server refused our automatic rejoin for good (see joinErrorOutcome): stop the reconnect
 * loop (forgetRoom ends the socket, the backoff timer and the alarm and clears `reconnecting`)
 * and keep the room as "last room" for the popup's Rejoin, with the reason next to it and,
 * for a while, over the synced video.
 */
async function giveUpReconnecting(err) {
  connectGeneration++; // at once: nothing may reconnect while storage is written
  // Stored before forgetRoom detaches the video, so the content script still has it to cover.
  await chrome.storage.local.set({
    connectionFailed: { code: err.code || null, message: err.message || '', at: Date.now() },
  });
  await forgetRoom();
}

/** The popup's "Rejoin room …?": a fresh join that can recreate the room if the server lost it. */
async function rejoinLastRoom() {
  const { lastRoom, roomId } = await chrome.storage.local.get(['lastRoom', 'roomId']);
  if (!lastRoom || !lastRoom.roomId || roomId) return;
  // buildRestore reads these from storage when the socket opens.
  await chrome.storage.local.set({
    roomName: lastRoom.roomName,
    roomToken: lastRoom.roomToken,
    ownerId: lastRoom.ownerId,
    hosts: lastRoom.hosts,
    settings: lastRoom.settings,
  });
  connect(lastRoom.roomId, 'join-room', false, true);
}

// Back online (the SW global scope gets online/offline like any worker; content scripts
// forward their window's too, and the alarm covers a worker that was asleep).
self.addEventListener('online', () => reconnectNow());
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) reconnectNow();
});

/**
 * What lets us back into a room with a password without asking again: its access token, and
 * its hash for a restore. Kept after leaving, so rejoining the same room by its code works
 * while the password stays the same. Never the password itself.
 */
function roomAccessFrom(data) {
  if (data.hasPassword !== true || !data.accessToken) return { roomAccess: null };
  return {
    roomAccess: {
      roomId: data.roomId,
      accessToken: data.accessToken,
      passwordHash: data.passwordHash || null,
    },
  };
}

// --- Server Message Handler ---

function handleServerMessage(data, resume, userId) {
  switch (data.action) {
    case 'pong':
      handlePong(data);
      break;

    case 'joined': {
      // A server from before room passwords ignores one: the room is open, and the user must know.
      if (joinPassword && lastConnectAction === 'create-room' && data.hasPassword !== true) {
        chrome.storage.local.set({
          lastError: { message: '', code: 'passwordUnsupported', at: Date.now() },
        });
      }
      joinPassword = null; // in: from now on the access token stands in for it
      const joined = {
        hasPassword: data.hasPassword === true,
        ...roomAccessFrom(data),
        roomId: data.roomId,
        roomName: data.roomName,
        connected: true,
        reconnecting: false,
        reconnectAt: null,
        lastRoom: null, // rejoined, or in another room now: no more "Rejoin room …?"
        pendingJoin: null, // the popup's "the server is starting up" is over
        connectionFailed: null,
        waiting: null, // the server says again if the room waits for someone
        buffering: null, // ...and who is buffering (member-buffering, right after this)
        isOwner: data.isOwner,
        settings: data.settings,
        lastSeenAt: Date.now(),
        // This server passes pings on the video to the others (older ones refuse `point`).
        pointsSupported: data.points === true,
      };
      // A fresh join resets the video until the content script confirms it; a reconnect
      // keeps the synced tab, which is still attached.
      if (!resume) joined.videoAttached = false;
      // A fresh join (another room, or this one afresh): a play/pause queued while joining was
      // about the old video, and is never decided (only a rejoin decides one).
      if (!resume) {
        // In the new room now: the old one's state and anything queued in it are gone.
        clearOfflineAction();
        setRoomState(null);
      }
      freshJoinPending = false;
      // Rejoined: whatever an unacked update did, this join resyncs.
      hideAckWarning();
      bufferingMembers = [];
      chrome.storage.local.set(joined);
      joinPending = false;
      reconnectAttempt = 0;
      // This server acks every video-update by id and checks `ifUnchanged` itself.
      serverAcks = data.acksUpdates === true;
      // Backstop for a socket that stays down (sleep, a missed online event, a stopped worker).
      chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 1 });
      // The video kept playing on its own while we were away: the next state shows how far off.
      resyncPending = resume;
      setConnectionLost(false);
      // Only a web page is ever opened for the room, whatever the server sends.
      const joinedVideo = safeVideo(data.video);
      if (joinedVideo) setRoomVideo(joinedVideo);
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
      // We just sent a queued offline action: a server-sent state still showing what it
      // replaced (our get-state reply, already on its way) must not undo it.
      // A server that acks by id ends it at the ack (or warnAckMissing writes it off); an
      // older one sends no ack, so it lasts until `until`.
      if (supersededRoomState && !serverAcks && Date.now() >= supersededRoomState.until) {
        supersededRoomState = null;
      }
      if (supersededRoomState && data.initiatorId === 'server') {
        // Sent before the server got our action (it is answered by the ack, still to come).
        if (data.version) break;
        const stale = roomUnchangedSince(supersededRoomState.base, data);
        supersededRoomState = null;
        if (stale) break;
      }
      setRoomState({ state: data.state, videoUrl: data.videoUrl, version: data.version || null });
      if (data.version) {
        seenVersion = data.version;
      }
      // The room's state after the server refused our offline action: it moved on.
      const refusedOffline = offlineActionRefused;
      offlineActionRefused = false;
      const video = safeVideo(data.video);
      if (video && !sameVideo(video, roomVideo)) {
        const previous = roomVideo;
        setRoomVideo(video);
        onRoomVideoChanged({ joining: false, previous });
      } else if (video) {
        const previous = roomVideo;
        setRoomVideo({ ...roomVideo, ...video });
        // The room now names the exact episode: ours may have matched only by page.
        if (syncFrame && localVideo && !sameVideo(localVideo, roomVideo)) {
          onRoomVideoChanged({ joining: false, previous });
        }
      }
      const handled = ++syncVideosHandled;
      let afterReconnect = resyncPending;
      resyncPending = false;
      // Our play/pause/seek while offline is decided on at this first state after the rejoin
      // (or a newer one that arrives before the decision is made), or never (see offlineAction).
      if (afterReconnect) offlineDecisionDue = true;
      // Our player shows another video: its position means nothing to the room.
      if (suspended) {
        offlineDecisionDue = false;
        takeOfflineAction();
        break;
      }

      chrome.storage.local.get(
        ['syncedTabId', 'settings', 'ownerId', 'hosts', 'isOwner', 'myUserId'],
        (res) => {
          let movedOn = refusedOffline;
          if (refusedOffline) afterReconnect = true;
          let queued = null;
          if (offlineDecisionDue) {
            // A newer room state came in meanwhile (e.g. someone seeked right after our
            // rejoin): it decides, against that state, and applies it; this one is outdated.
            if (handled !== syncVideosHandled) return;
            offlineDecisionDue = false;
            afterReconnect = true;
            queued = takeOfflineAction();
          }
          if (queued) {
            const next = {
              state: data.state,
              videoUrl: data.videoUrl,
              video: roomVideo,
              version: data.version || null,
            };
            const decision = reconcileOfflineAction({
              action: queued,
              base: queued.base,
              next,
              // Without democracy only the owner and hosts may (same rule as content.js).
              canControl:
                Boolean(res.isOwner) ||
                canControlPlayback({
                  settings: res.settings,
                  ownerId: res.ownerId,
                  hosts: res.hosts,
                  userId: res.myUserId,
                }),
              nowLocal: Date.now(),
              nowServer: serverNow(),
              // A server that acks by id checks `ifUnchanged` itself (see below).
              serverChecks: serverAcks,
            });
            if (decision.send) {
              if (!socketOpen()) {
                // Dropped again meanwhile: decided at the next rejoin instead.
                offlineAction = queued;
                chrome.storage.session.set({ offlineAction });
                return;
              }
              // The room did not move on: our action stands. Our video is already there (the
              // content script played/paused it itself): nothing to apply, no toast.
              setOwnRoomState(decision.send, data.videoUrl);
              const guard = { base: next, until: Date.now() + 5000, updateId: null };
              supersededRoomState = guard;
              // The server checks too, atomically: if anyone changed the room since our
              // base (in flight, after this decision), it refuses ours and its state wins.
              const payload = { playerState: decision.send };
              if (queued.base && queued.base.version) {
                payload.baseVersion = queued.base.version;
                payload.ifUnchanged = true;
              }
              sendRoom('video-update', payload, (updateId) => {
                // Its ack is the one with this id (see ackTracker).
                guard.updateId = updateId === undefined ? null : updateId;
              }).then((sent) => {
                if (sent) return;
                // Dropped again meanwhile: decided at the next rejoin instead.
                if (supersededRoomState === guard) supersededRoomState = null;
                offlineAction = queued;
                chrome.storage.session.set({ offlineAction });
              });
              return;
            }
            movedOn = decision.movedOn;
          }
          // Apply it in the synced tab.
          const targetTabId = res.syncedTabId;
          if (!targetTabId) return;
          chrome.tabs
            .sendMessage(targetTabId, {
              action: 'apply-status',
              mediaKey: roomVideo ? roomVideo.mediaKey : null,
              status: data.state, // { playerStatus, second, timestamp (server clock) }
              initiatorId: data.initiatorId,
              // The room version this state is: our player sends it back as the base of its
              // next play/pause/seek (see baseVersion).
              version: data.version || null,
              afterReconnect,
              // The room moved on while we were away: "The room moved on to …" instead.
              movedOn,
            })
            .catch((err) => {
              // No content script there right now (the tab is reloading, or closed). Storage
              // only: syncFrame stays, so a reloaded page's video-present re-attaches it;
              // a closed tab is cleared by tabs.onRemoved.
              if (err.message.includes('Could not establish connection')) {
                chrome.storage.local.set({ videoAttached: false, syncedTabId: null });
              }
            });
        },
      );
      break;

    case 'video-update-ack':
      // The server got our video-update: what the room's state and version are after it.
      // Only now does our change count as the room's (see setOwnRoomState); a refused one is
      // followed by the room's state as a sync-video, applied as usual.
      if (typeof data.updateId === 'number') {
        // An ack we had given up on: the server got it after all.
        if (ackTracker && ackTracker.acked(data.updateId) === 'late') hideAckWarning();
      }
      if (data.version) seenVersion = data.version;
      // Only the ack of the offline action itself ends the guard: an ack of an update sent
      // before it (e.g. our video details at the rejoin) comes before the stale reply does.
      if (
        supersededRoomState &&
        supersededRoomState.updateId !== null &&
        data.updateId === supersededRoomState.updateId
      ) {
        supersededRoomState = null;
        // Refused: someone changed the room after our decision. Its state follows.
        if (!data.applied && data.reason === 'changed') offlineActionRefused = true;
      }
      if (data.applied && data.state) {
        setRoomState({ state: data.state, videoUrl: data.videoUrl, version: data.version || null });
      }
      // A refused change of ours (not allowed, or the room moved on): the room's state, which
      // follows, puts our player back; until then the room is where the server says.
      if (!data.applied && data.state) {
        setRoomState({ state: data.state, videoUrl: data.videoUrl, version: data.version || null });
      }
      break;

    case 'member-left':
    case 'member-returned': {
      if (data.action === 'member-left') setMemberBuffering(data.userId, false);
      // Another member dropped or came back: a toast over our synced video, if we have one.
      if (data.userId === userId || !syncFrame) break;
      const name = data.displayName || t('memberSomeone');
      sendToFrame(syncFrame.tabId, syncFrame.frameId, {
        action: 'toast',
        text: t(data.action === 'member-left' ? 'toastMemberLeft' : 'toastMemberBack', name),
      });
      break;
    }

    case 'member-buffering':
      // The content script shows "Olya is buffering…" over our synced video while it lasts.
      if (data.userId !== userId) {
        setMemberBuffering(data.userId, Boolean(data.buffering), data.displayName);
      }
      break;

    case 'member-point':
      // Someone pinged a spot of the video: their cursor over our synced video for a moment.
      if (data.userId === userId || !syncFrame || suspended) break;
      sendToFrame(syncFrame.tabId, syncFrame.frameId, {
        action: 'show-point',
        userId: data.userId,
        name: data.displayName || null,
        x: data.x,
        y: data.y,
      });
      break;

    case 'waiting':
      // The room paused for dropped members (or stopped waiting: an empty list). The content
      // script shows "Waiting for …" over our synced video while it is set.
      chrome.storage.local.set({
        waiting: Array.isArray(data.users) && data.users.length ? data.users : null,
      });
      break;

    case 'error': {
      // Shown by the popup (a service worker has no alert()).
      chrome.storage.local.set({
        lastError: { message: data.message, code: data.code || null, at: Date.now() },
      });
      // A fresh join refused (no such room, …): we stay in the room we were in, if any
      // (storage still has its roomId), so rejoin it at once on a new socket; our player's
      // actions until then are queued for it, as while any rejoin is pending.
      if (!resume && joinPending) {
        freshJoinPending = false;
        chrome.storage.local.set({ pendingJoin: null });
        joinPassword = null; // wrong or refused: the user types it again
        // The room we were in is rejoined below without it.
        const generation = connectGeneration;
        chrome.storage.local.get('roomId', (res) => {
          if (generation !== connectGeneration || !res.roomId) return;
          connect(res.roomId, 'join-room', true);
        });
        break;
      }
      // Only our automatic rejoin is decided here; a join by hand just shows the error.
      if (!resume || !joinPending) break;
      const outcome = joinErrorOutcome(data.code);
      if (outcome === 'fatal') {
        // Retrying cannot help (room gone for good, …): stop, and say why.
        giveUpReconnecting(data);
      } else if (outcome === 'retry') {
        // A transient server failure: back off and try again on a new socket.
        dropSocket();
        chrome.storage.local.set({ connected: false });
        scheduleReconnect();
      }
      break;
    }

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
        // The owner may have set, changed or removed the password meanwhile.
        hasPassword: data.hasPassword === true,
      });
      chrome.storage.local.get('roomId', (res) => {
        if (res.roomId) chrome.storage.local.set(roomAccessFrom({ ...data, roomId: res.roomId }));
      });
      break;
  }
}

/** Adds or removes a member in the buffering list the content script shows (storage `buffering`). */
function setMemberBuffering(memberId, buffering, displayName = null) {
  const known = bufferingMembers.some((u) => u.userId === memberId);
  if (!buffering && !known) return;
  bufferingMembers = bufferingMembers.filter((u) => u.userId !== memberId);
  if (buffering) bufferingMembers.push({ userId: memberId, displayName: displayName || null });
  chrome.storage.local.set({ buffering: bufferingMembers.length ? bufferingMembers : null });
}

async function requestServerState() {
  const res = await chrome.storage.local.get('roomId');
  if (res.roomId && socketOpen()) {
    console.log(`Sending GET-STATE request for Room ${res.roomId}`);
    sendRoom('get-state');
  }
}
