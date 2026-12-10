const $ = (id) => document.getElementById(id);
/** Texts and server errors in the picked or the browser's language (lib/shared.js). */
const { t, errorText, uiLanguage } = RazomShared;

// Static texts: data-i18n fills the text, data-i18n-title the tooltip.
function applyTexts() {
  const lang = uiLanguage();
  document.documentElement.lang = lang;
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of document.querySelectorAll('[data-i18n-title]')) {
    el.title = t(el.dataset.i18nTitle);
  }
  for (const el of document.querySelectorAll('[data-i18n-placeholder]')) {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  }
  for (const b of document.querySelectorAll('.lang-toggle button')) {
    b.classList.toggle('on', b.dataset.lang === lang);
  }
}
applyTexts();
RazomShared.languageReady.then(() => {
  applyTexts();
  updateUI();
});
RazomShared.onLanguageChange(() => {
  applyTexts();
  updateUI();
});

// The language toggle: its messages.json goes to storage, where every script reads it.
for (const toggle of document.querySelectorAll('.lang-toggle')) {
  toggle.addEventListener('click', async (e) => {
    const button = e.target.closest('button');
    if (!button || button.dataset.lang === uiLanguage()) return;
    const lang = button.dataset.lang;
    const res = await fetch(chrome.runtime.getURL(`_locales/${lang}/messages.json`));
    const raw = await res.json();
    const messages = {};
    for (const [key, entry] of Object.entries(raw)) messages[key] = entry.message;
    chrome.storage.local.set({ uiLanguage: lang, uiMessages: messages });
  });
}

document.getElementById('version').textContent = chrome.runtime.getManifest().version;

function show(el, visible) {
  el.classList.toggle('hidden', !visible);
}

function sendSettings(settings) {
  chrome.storage.local.get('roomId', (res) => {
    if (res.roomId) {
      chrome.runtime.sendMessage({ action: 'update-settings', roomId: res.roomId, settings });
    }
  });
}

// Everything on screen comes from storage, which the service worker keeps current.
function updateUI() {
  chrome.storage.local.get(
    [
      'roomId',
      'roomName',
      'connected',
      'reconnecting',
      'isOwner',
      'hasPassword',
      'settings',
      'videoAttached',
      'clock',
      'suspended',
      'offerVideo',
      'roomVideo',
      'prefs',
      'lastError',
      'lastRoom',
      'connectionFailed',
      'pendingJoin',
    ],
    (data) => {
      renderPrefs(data.prefs);
      // A server error from the last few seconds (e.g. a wrong room code).
      const err = data.lastError && Date.now() - data.lastError.at < 10000 ? data.lastError : null;
      const inRoom = Boolean(data.roomId);
      // Dropped out of a room (too long away, or the server refused the rejoin): offer it.
      const last = !inRoom && data.lastRoom && data.lastRoom.roomId ? data.lastRoom : null;
      // Reconnecting was given up on (the server refused for good): say why, until we rejoin,
      // join another room or leave. That error is then not repeated as lastError.
      const failed = last && data.connectionFailed ? data.connectionFailed : null;
      if (err && !(failed && failed.code === err.code)) {
        $(inRoom ? 'sync-tab-result' : 'join-result').textContent = errorText(err);
      }
      if (!inRoom) renderPendingJoin(data.pendingJoin, err);
      show($('rejoin'), Boolean(last));
      if (last) {
        $('rejoin-text').textContent = t('rejoinRoom', last.roomId);
      }
      show($('rejoin-reason'), Boolean(failed));
      if (failed) $('rejoin-reason').textContent = t('cantReconnect', errorText(failed));
      show($('screen-menu'), !inRoom);
      show($('screen-room'), inRoom);
      show($('btn-leave'), inRoom);
      if (!inRoom) return;

      $('display-room-id').textContent = data.roomId;

      // Server
      const ping = data.clock && data.clock.rtt;
      const dot = $('connection-dot');
      const status = $('connection-status');
      if (data.connected) {
        dot.className = 'dot ok';
        status.textContent = ping ? t('pingMs', String(ping)) : '';
        dot.title = t('serverOk');
      } else {
        dot.className = `dot ${data.reconnecting ? 'warn' : 'off'}`;
        status.textContent = data.reconnecting ? t('reconnecting') : t('offline');
        dot.title = t('serverOff');
      }

      // Video
      const title = data.roomVideo && (data.roomVideo.title || data.roomVideo.pageUrl);
      const videoDot = $('video-dot');
      const videoText = $('video-status');
      if (data.videoAttached && data.suspended) {
        videoDot.className = 'dot warn';
        videoText.textContent = t('statusOtherVideo');
      } else if (data.videoAttached) {
        videoDot.className = 'dot ok';
        videoText.textContent = title ? t('statusSyncedTitle', title) : t('statusSynced');
      } else {
        videoDot.className = 'dot';
        videoText.textContent = title ? t('statusRoomWatching', title) : t('statusNoVideo');
      }
      videoText.title = videoText.textContent;

      show($('offer'), Boolean(data.offerVideo));
      if (data.offerVideo) {
        $('offer-title').textContent = RazomShared.videoLabel(data.offerVideo);
      }

      $('sync-tab-label').textContent = data.videoAttached
        ? t('moveSyncHere')
        : t('syncThisTab');
      show($('btn-unsync-video'), Boolean(data.videoAttached));

      // Room settings: the owner only
      show($('room-lock'), Boolean(data.hasPassword));
      // Only the owner sets the password (the server checks it too).
      show($('password-form'), Boolean(data.isOwner));
      show($('btn-remove-password'), Boolean(data.isOwner && data.hasPassword));
      show($('admin-controls'), Boolean(data.isOwner));
      if (data.isOwner) {
        $('chk-democracy').checked = Boolean(data.settings && data.settings.democracy);
        const delay = data.settings && Number.isFinite(data.settings.startDelayMs)
          ? data.settings.startDelayMs
          : 1500; // the server's default
        for (const b of $('seg-start-delay').querySelectorAll('button')) {
          b.classList.toggle('on', Number(b.dataset.ms) === delay);
        }
        // Off unless the server says otherwise (older servers send no grace period).
        $('sel-grace-period').value = String((data.settings && data.settings.gracePeriodSec) || 0);
        $('chk-pause-when-member-drops').checked = Boolean(
          data.settings && data.settings.pauseWhenMemberDrops,
        );
      }
    },
  );
}

/**
 * A create or join still waiting for the server: "connecting…", and after a few seconds that
 * the (free, sleeping) server is starting up and the room will come by itself. Create and join
 * are off meanwhile, so a second click does not start another one.
 */
let pendingNoticeShown = false;
let pendingNoticeTimer = null;
function renderPendingJoin(pending, err) {
  const notice = RazomShared.pendingJoinNotice(pending, Date.now());
  const busy = notice !== 'none';
  $('btn-create').disabled = busy;
  $('btn-join-action').disabled = busy;
  $('btn-rejoin').disabled = busy;
  const result = $('join-result');
  result.classList.toggle('notice-wait', notice === 'starting');
  if (notice === 'connecting') {
    result.textContent = t('connectingServer');
    // Turn into "the server is starting up" when it is due, without waiting for storage.
    clearTimeout(pendingNoticeTimer);
    pendingNoticeTimer = setTimeout(
      updateUI,
      pending.at + RazomShared.SERVER_SLOW_MS - Date.now() + 50,
    );
  } else if (notice === 'starting') {
    result.textContent = t(
      pending.action === 'create-room' ? 'serverStartingCreate' : 'serverStartingJoin',
    );
  } else if (pendingNoticeShown && !err) {
    result.textContent = ''; // done (or a leftover): an error, if any, is already shown
  }
  pendingNoticeShown = busy;
}

/**
 * The password typed for the next create or join: '' for none, null if it is too short or long
 * (and says so). Sent to the service worker once and cleared from the field: nothing stores it.
 */
function takePassword(resultId) {
  const input = $('room-password-input');
  const password = input.value;
  if (password && (password.length < 4 || password.length > 128)) {
    $(resultId).textContent = t('passwordTooShort');
    input.focus();
    return null;
  }
  input.value = '';
  return password;
}

$('btn-create').addEventListener('click', () => {
  const password = takePassword('join-result');
  if (password === null) return;
  chrome.storage.local.remove('lastError');
  chrome.runtime.sendMessage({ action: 'create-room', password });
});

// Join: type the code and press ➤ or Enter.
$('room-code-input').addEventListener('input', (e) => {
  e.target.value = e.target.value.replace(/\D/g, '').slice(0, 3);
  $('join-result').textContent = '';
});
$('join-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const code = $('room-code-input').value;
  if (!/^\d{3}$/.test(code)) {
    $('join-result').textContent = t('codeError');
    $('room-code-input').focus();
    return;
  }
  // Any length here: a wrong one is the server's to refuse (and count).
  const password = $('room-password-input').value;
  $('room-password-input').value = '';
  $('join-result').textContent = t('joining');
  chrome.storage.local.remove('lastError');
  chrome.runtime.sendMessage({ action: 'join-room', roomId: code, password });
});

$('btn-rejoin').addEventListener('click', () => {
  const password = $('room-password-input').value;
  $('room-password-input').value = '';
  $('join-result').textContent = t('joining');
  chrome.storage.local.remove('lastError');
  chrome.runtime.sendMessage({ action: 'rejoin-last-room', password });
});

// The owner sets or changes the room's password (➤), or removes it (✕).
$('password-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('new-password-input');
  const password = input.value;
  if (password.length < 4 || password.length > 128) {
    $('password-result').textContent = t('passwordTooShort');
    input.focus();
    return;
  }
  input.value = '';
  $('password-result').textContent = t('passwordSet');
  chrome.runtime.sendMessage({ action: 'set-password', password });
});
$('btn-remove-password').addEventListener('click', () => {
  $('password-result').textContent = t('passwordRemoved');
  chrome.runtime.sendMessage({ action: 'set-password', password: null });
});

$('btn-copy').addEventListener('click', async () => {
  const code = $('display-room-id').textContent;
  try {
    await navigator.clipboard.writeText(code);
    $('btn-copy').textContent = '✓';
    setTimeout(() => ($('btn-copy').textContent = '⧉'), 1200);
  } catch (err) {
    // Clipboard refused: the code is on screen anyway.
  }
});

$('btn-leave').addEventListener('click', () => {
  chrome.runtime.sendMessage({ action: 'leave-room' });
});

$('chk-democracy').addEventListener('change', (e) => {
  sendSettings({ democracy: e.target.checked });
});

$('seg-start-delay').addEventListener('click', (e) => {
  const button = e.target.closest('button');
  if (button) sendSettings({ startDelayMs: Number(button.dataset.ms) });
});

$('sel-grace-period').addEventListener('change', (e) => {
  sendSettings({ gracePeriodSec: Number(e.target.value) });
});

$('chk-pause-when-member-drops').addEventListener('change', (e) => {
  sendSettings({ pauseWhenMemberDrops: e.target.checked });
});

$('btn-sync-tab').addEventListener('click', async (e) => {
  const button = e.currentTarget;
  const result = $('sync-tab-result');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  button.disabled = true;
  result.textContent = t('searching');
  chrome.runtime.sendMessage({ action: 'sync-tab-video', tabId: tab.id }, (res) => {
    button.disabled = false;
    result.textContent =
      res && res.found ? '' : t('notFound');
  });
});

$('btn-unsync-video').addEventListener('click', () => {
  chrome.runtime.sendMessage({ action: 'unsync-video-manual' });
});

$('btn-open-room-video').addEventListener('click', () => {
  chrome.runtime.sendMessage({ action: 'open-room-video' });
});

chrome.storage.onChanged.addListener(updateUI);
document.addEventListener('DOMContentLoaded', updateUI);

// --- Personal settings ---
const DEFAULT_PREFS = {
  autoOpenOnJoin: true,
  autoOpenOnChange: true,
  replaceTab: true,
};
const PREF_INPUTS = {
  autoOpenOnJoin: 'pref-open-on-join',
  autoOpenOnChange: 'pref-open-on-change',
  replaceTab: 'pref-replace-tab',
};

function renderPrefs(saved) {
  const prefs = { ...DEFAULT_PREFS, ...(saved || {}) };
  for (const [key, id] of Object.entries(PREF_INPUTS)) {
    $(id).checked = prefs[key];
  }
  $('pref-ping-button').value = RazomShared.pingButtonPref(prefs);
}

// Which mouse button pings a spot of the video for the others (content.js reads it).
$('pref-ping-button').addEventListener('change', (e) => {
  chrome.storage.local.get('prefs', (res) => {
    const prefs = { ...DEFAULT_PREFS, ...(res.prefs || {}) };
    prefs.pingButton = e.target.value;
    chrome.storage.local.set({ prefs });
  });
});

for (const [key, id] of Object.entries(PREF_INPUTS)) {
  $(id).addEventListener('change', (e) => {
    chrome.storage.local.get('prefs', (res) => {
      const prefs = { ...DEFAULT_PREFS, ...(res.prefs || {}) };
      prefs[key] = e.target.checked;
      chrome.storage.local.set({ prefs });
    });
  });
}

// The name the others see when we drop or come back; sent with the next join.
chrome.storage.local.get('displayName', (res) => {
  $('pref-display-name').value = res.displayName || '';
});
$('pref-display-name').addEventListener('change', (e) => {
  const name = e.target.value.trim().slice(0, 32);
  e.target.value = name;
  chrome.storage.local.set({ displayName: name || null });
});
