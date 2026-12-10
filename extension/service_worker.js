importScripts(
  'config.js', // SERVER_URL
  'lib/shared.js', // RazomShared
  'sw/state.js',
  'sw/socket.js',
  'sw/messages.js',
  'sw/sync-tab.js',
  'sw/room-video.js',
  'sw/tab-groups.js',
);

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
      'offerVideo',
    ]);
    // A create or join of a stopped worker died with it: the popup must not keep saying "wait".
    await chrome.storage.local.remove('pendingJoin');
    const session = await chrome.storage.session.get('offlineAction');
    offlineAction = session.offlineAction || null;
    if (res.clock && typeof res.clock.offset === 'number') clockOffset = res.clock.offset;
    if (res.roomState) roomState = res.roomState;
    roomVideo = res.roomVideo || null;
    localVideo = res.localVideo || null;
    syncFrame = res.syncFrame || null;
    suspended = Boolean(res.suspended);
    syncGroups = res.syncGroups || {};
    offerShown = Boolean(res.offerVideo);
    for (const groupId of Object.values(syncGroups)) {
      const tabs = await chrome.tabs.query({ groupId }).catch(() => []);
      tabs.forEach((tab) => tabGroupSeen.set(tab.id, groupId));
    }
  } catch (err) {
    console.log('Restoring state failed:', err.message);
  }
})();

ready.then(resumeIfNeeded);
