// runtime.onMessage routing: popup and content script messages. The two listeners keep
// their registration order.

// --- Message Listeners (Content/Popup) ---

chrome.runtime.onMessage.addListener((req, sender) => {
  onRuntimeMessage(req, sender); // no response: the channel closes at once
});

async function onRuntimeMessage(req, sender) {
  await ready;
  // Popup actions (create / join / leave)
  if (req.action === 'create-room' || req.action === 'join-room') {
    joinPassword = typeof req.password === 'string' && req.password ? req.password : null;
    connect(req.roomId, req.action);
  }

  if (req.action === 'leave-room') {
    const res = await chrome.storage.local.get('syncedTabId');
    endRoom(res.syncedTabId);
    chrome.storage.local.set({ lastRoom: null, connectionFailed: null });
  }
  if (req.action === 'rejoin-last-room') {
    joinPassword = typeof req.password === 'string' && req.password ? req.password : null;
    rejoinLastRoom();
  }
  // The owner sets, changes or (null) removes the room's password.
  if (req.action === 'set-password') {
    sendRoom('set-password', { password: req.password || null });
  }
  // A content script saw its window go online: the worker's own event may not have fired.
  if (req.action === 'network-online') reconnectNow();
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
    if (req.choice === 'resync') resyncWithRoom();
  }

  if (req.action === 'open-room-video') {
    getPrefs().then((prefs) => openRoomVideo(roomVideo, prefs.replaceTab));
  }

  // Our synced video buffered for over 1.5 s (true), or plays again (false).
  if (req.action === 'buffering') {
    const fromSynced = syncFrame && sender.tab && sender.tab.id === syncFrame.tabId;
    // A start is only news from the synced video; an end is always passed on (the server
    // ignores one it has no start for).
    if (req.buffering && (!fromSynced || suspended)) return;
    const res = await chrome.storage.local.get('roomId');
    if (res.roomId && socketOpen()) {
      sendRoom('buffering', { buffering: Boolean(req.buffering) });
    }
  }

  // A ping on our synced video (fractions of its picture): passed to the room as it is, or
  // dropped (pings are of the moment; nothing is queued while the socket is down).
  if (req.action === 'point') {
    const fromSynced = syncFrame && sender.tab && sender.tab.id === syncFrame.tabId;
    if (!fromSynced || suspended || joinPending || !socketOpen()) return;
    sendRoom('point', { x: req.x, y: req.y });
  }

  // Our player played / paused / seeked.
  if (req.action === 'update-status') {
    if (suspended) return;
    // Joining another room (or this one afresh): our player's action is about the old room's
    // video; it is never sent, and never queued (only a rejoin decides a queued one). Checked
    // before any await: the join may complete meanwhile.
    if (joinPending && freshJoinPending) return;
    const res = await chrome.storage.local.get('roomId');
    if (!res.roomId) return;
    // The room cannot hear us (socket down, or not re-joined and resynced yet): keep the last
    // action for the rejoin, which sends it only if the room did not move on meanwhile.
    if (joinPending && freshJoinPending) return;
    // The room version our player had applied when it acted, if it is of the room instance we
    // know (after a restart or a switch the player may still hold an older one's).
    const known = (roomState && roomState.version) || seenVersion;
    const playerBase = req.baseVersion || null;
    const baseVersion =
      playerBase && (!known || known.epoch === playerBase.epoch) ? playerBase : null;
    if (!socketOpen() || joinPending || resyncPending) {
      queueOfflineAction(req.status, baseVersion);
      return;
    }
    if (localVideo) setRoomVideo(localVideo);
    const payload = { playerState: req.status };
    if (baseVersion) payload.baseVersion = baseVersion;
    if (await sendRoom('video-update', payload)) {
      setOwnRoomState(req.status, roomState ? roomState.videoUrl : null);
    } else {
      queueOfflineAction(req.status, baseVersion); // the socket closed meanwhile
    }
  }
}

chrome.runtime.onMessage.addListener((req, sender, sendResponse) => {
  if (req.action === 'sync-tab-video') {
    ready
      .then(() => syncVideoInTab(req.tabId))
      .then((found) => sendResponse({ found }))
      .catch(() => sendResponse({ found: false }));
    return true; // async response
  }
});
