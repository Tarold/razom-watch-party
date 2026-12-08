// runtime.onMessage routing: popup and content script messages. The two listeners keep
// their registration order.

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
      roomToken: null,
      ownerId: null,
      hosts: null,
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

chrome.runtime.onMessage.addListener((req, sender, sendResponse) => {
  if (req.action === 'sync-tab-video') {
    ready
      .then(() => syncVideoInTab(req.tabId))
      .then((found) => sendResponse({ found }))
      .catch(() => sendResponse({ found: false }));
    return true; // async response
  }
});
