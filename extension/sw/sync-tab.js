// Syncing a video in a tab: content script injection, frame measuring, syncVideoInTab,
// the context menu and the keyboard command.

// Init: Context Menu for Right Click
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'sync-video-action',
    title: t('menuSyncVideo'),
    contexts: ['all'],
  });
});

// The popup's language toggle renames the menu item; a worker woken later reads the picked
// language from storage, while onInstalled may have run with the browser's.
function renameMenu() {
  chrome.contextMenus.update('sync-video-action', { title: t('menuSyncVideo') }, () => {
    void chrome.runtime.lastError; // not created yet
  });
}
RazomShared.onLanguageChange(renameMenu);
RazomShared.languageReady.then(renameMenu);

/**
 * Content scripts only load into pages opened after the extension was installed or reloaded;
 * inject into the tab's frames now (content.js ignores a second injection).
 */
async function ensureContentScript(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: chrome.runtime.getManifest().content_scripts[0].js,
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
