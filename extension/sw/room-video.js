// The room's video: which episode the room and our synced frame show, opening it,
// pausing sync on another one, and forgetting the synced frame.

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

/**
 * The URL a new room starts with: a web page only (not chrome://newtab), as pageKey, so the
 * server never gets the position, tracking parameters or #fragment. Null if none.
 */
function roomPageUrl(url) {
  return isWebUrl(url) ? RazomShared.pageKey(url) : null;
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
  offerShown = Boolean(video);
  updateBadge();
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
      if (fresh) payload.playerState = status;
      // Our state counts only once sent; its version only once acked (setOwnRoomState).
      const sent = await sendRoom('video-update', payload);
      if (sent && fresh) setOwnRoomState(status, roomVideo.pageUrl);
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
    const sent = await sendRoom('video-update', payload);
    if (sent && status) setOwnRoomState(status, video.pageUrl);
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

/**
 * The room moved to another video (or we just joined): follow it per the user's settings.
 * `previous` is the room's video before: a move to another site is offered, never opened
 * by itself.
 */
function onRoomVideoChanged({ joining, previous }) {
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
    // On join the user just chose this room. Afterwards, only the next video on the site we
    // are on opens by itself.
    const from = (localVideo && localVideo.pageUrl) || (previous && previous.pageUrl);
    const auto = joining
      ? prefs.autoOpenOnJoin
      : prefs.autoOpenOnChange && sameSite(from, roomVideo.pageUrl);
    if (auto) {
      openRoomVideo(roomVideo, prefs.replaceTab);
    } else {
      setOffer(roomVideo);
      if (syncFrame) {
        sendToFrame(syncFrame.tabId, 0, {
          action: 'banner',
          text: t('bannerRoomWatching', videoLabel(roomVideo)),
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
  if (!video || !isWebUrl(video.pageUrl)) return;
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
    // A reloaded page reports from the same tab and frame, but its fresh content script has
    // no video attached yet: only a frame that confirms an active video is "already" synced.
    if (!already || !(await frameHasActiveVideo(syncFrame))) activate();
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
