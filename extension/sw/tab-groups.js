// Our tab group as the sync control: grouping, ungrouping, rendering its title and colour,
// and the user's drags into and out of it.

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
