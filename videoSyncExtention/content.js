// Guard: the service worker may inject this file again into a tab that already has it.
(() => {
// After the extension is reloaded, a copy left on the page is orphaned (no chrome.runtime):
// then a fresh one must take over.
if (window.__syncPlayerAlive && window.__syncPlayerAlive()) return;
window.__syncPlayerAlive = () => Boolean(chrome.runtime && chrome.runtime.id);

let activeVideo = null;
let isRemoteUpdate = false;
let isInitializing = false;
let lastRightClickedVideo = null;
let roomSettings = null;
let isOwner = false;

// --- Playback clock ---
// Room state timestamps are on the server clock; the service worker measures our offset to it.
const DRIFT_CHECK_MS = 1000;
const SEEK_THRESHOLD_S = 1.0; // drift above this: jump
const NUDGE_THRESHOLD_S = 0.1; // drift above this: speed up / slow down slightly
const SETTLED_THRESHOLD_S = 0.04; // back to normal speed below this
// Speed change proportional to drift (closes it in ~4 s), at most ±10%; the browser keeps
// the pitch, so this is barely noticeable.
const NUDGE_TIME_CONSTANT_S = 4;
const MAX_NUDGE = 0.1;
const SEEK_COOLDOWN_MS = 5000; // let a slow connection buffer before jumping again
const APPLY_SEEK_THRESHOLD_S = 0.4; // while playing; smaller drift is nudged away
const PAUSED_SEEK_THRESHOLD_S = 0.05; // a jump while paused is invisible, so be exact
const ECHO_TOLERANCE_S = 1.0;

let clockOffset = 0;
/** Last known room state { playerStatus, second, timestamp } on the server clock. */
let roomState = null;
let driftTimer = null;
let nudging = false;
let lastCorrectionSeekAt = 0;

chrome.storage.local.get('clock', (res) => {
  if (res.clock && typeof res.clock.offset === 'number') {
    clockOffset = res.clock.offset;
  }
});

function serverNow() {
  return Date.now() + clockOffset;
}

function isPlayingStatus(state) {
  return state.playerStatus === 'PLAYING';
}

/** Where the room is right now, in seconds of video. */
function expectedPosition(state) {
  if (!isPlayingStatus(state)) return state.second;
  return state.second + Math.max(0, serverNow() - state.timestamp) / 1000;
}

/** True if a local player event just reflects the room's state, so it is not news. */
function matchesRoom(status) {
  if (!roomState) return false;
  return (
    isPlayingStatus(status) === isPlayingStatus(roomState) &&
    Math.abs(status.second - expectedPosition(roomState)) < ECHO_TOLERANCE_S
  );
}

function seekAsRemote(video, second) {
  isRemoteUpdate = true;
  video.currentTime = second;
  setTimeout(() => {
    isRemoteUpdate = false;
  }, 500);
}

function setNudge(video, rate) {
  if (video.playbackRate !== rate) video.playbackRate = rate;
  nudging = rate !== 1;
}

function stopNudge(video) {
  if (nudging && video) video.playbackRate = 1;
  nudging = false;
}

/**
 * Keeps a playing video on the room's timeline: small drift (buffering hiccups, the delay
 * of the last message) is absorbed by playing slightly faster or slower; large drift is a jump.
 */
function correctDrift() {
  const video = activeVideo;
  if (!video || !roomState || isInitializing || isRemoteUpdate) return;
  if (
    !isPlayingStatus(roomState) ||
    video.paused ||
    video.seeking ||
    video.readyState < 3 // HAVE_FUTURE_DATA: still buffering
  ) {
    stopNudge(video);
    return;
  }
  const expected = expectedPosition(roomState);
  if (Number.isFinite(video.duration) && expected > video.duration - 1) {
    stopNudge(video);
    return;
  }
  const drift = expected - video.currentTime; // positive: we are behind
  const size = Math.abs(drift);
  if (size > SEEK_THRESHOLD_S) {
    if (Date.now() - lastCorrectionSeekAt < SEEK_COOLDOWN_MS) return;
    lastCorrectionSeekAt = Date.now();
    stopNudge(video);
    seekAsRemote(video, expected);
  } else if (size > NUDGE_THRESHOLD_S) {
    const nudge = Math.max(
      -MAX_NUDGE,
      Math.min(MAX_NUDGE, drift / NUDGE_TIME_CONSTANT_S),
    );
    setNudge(video, Math.round((1 + nudge) * 100) / 100);
  } else if (size < SETTLED_THRESHOLD_S) {
    stopNudge(video);
  }
}

function startDriftCorrection() {
  stopDriftCorrection();
  driftTimer = setInterval(correctDrift, DRIFT_CHECK_MS);
}

function stopDriftCorrection() {
  if (driftTimer) clearInterval(driftTimer);
  driftTimer = null;
  stopNudge(activeVideo);
}

// --- Helpers ---
function safeSendMessage(message) {
  if (!chrome.runtime?.id) {
    return;
  }
  try {
    chrome.runtime.sendMessage(message).catch((err) => {
      if (err.message.includes('Extension context invalidated')) return;
      console.error('SyncPlayer Send Error:', err);
    });
  } catch (e) {
    console.log('Context lost.');
  }
}

function showToast(text) {
  // 1. Знаходимо всі активні тости, щоб розрахувати загальний зсув
  const activeToasts = document.querySelectorAll('.toast-notification');
  let offset = 20;
  const toastHeight = 50; // Припустима фіксована висота тоста + відступ

  if (activeToasts.length > 0) {
    // Розраховуємо загальну висоту
    offset += activeToasts.length * toastHeight;
  }

  const div = document.createElement('div');
  div.textContent = text;
  div.classList.add('toast-notification'); // Додаємо клас для пошуку

  div.style.cssText = `
  position: fixed; 
  top: ${offset}px; 
  right: 20px; 
  z-index: 999999; 
  background: rgba(0,0,0,0.8); 
  color: white; 
  padding: 10px 20px; 
  border-radius: 5px; 
  font-family: sans-serif; 
  pointer-events: none;
    `;

  document.body.appendChild(div);
  setTimeout(() => div.remove(), 3000);
}

// --- НОВЕ: Логіка відключення відео ---
function detachListeners() {
  stopDriftCorrection();
  roomState = null;
  if (activeVideo) {
    activeVideo.style.border = 'none';
    // activeVideo = null; // Залишаємо його, але знімаємо рамку
    showToast('Відео відключено від синхронізації 🚫');
  }
  // Відправляємо Service Worker, що ми відключилися (щоб скинути syncedTabId),
  // але тільки якщо activeVideo був встановлений, щоб уникнути спаму
  if (activeVideo) {
    activeVideo = null; // Очищуємо активне відео після відключення
    safeSendMessage({ action: 'video-detached-manual' });
  }
  isInitializing = false;
}

// --- Video Selection & Listeners ---
// Players often cover the <video> with controls, overlays or put it in a shadow root, so the
// right-click target is rarely the video itself.
function isVideo(el) {
  return el && el.tagName === 'VIDEO';
}

function videoArea(video) {
  const rect = video.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return 0;
  const style = getComputedStyle(video);
  if (style.display === 'none' || style.visibility === 'hidden') return 0;
  return rect.width * rect.height;
}

function allVideos(root = document, out = []) {
  root.querySelectorAll('video').forEach((v) => out.push(v));
  root.querySelectorAll('*').forEach((el) => {
    if (el.shadowRoot) allVideos(el.shadowRoot, out);
  });
  return out;
}

/** The largest visible video in this frame, or null. */
function biggestVideo() {
  let best = null;
  let bestArea = 0;
  for (const video of allVideos()) {
    const area = videoArea(video);
    if (area > bestArea) {
      best = video;
      bestArea = area;
    }
  }
  return best;
}

function videoAtPoint(x, y) {
  for (const el of document.elementsFromPoint(x, y)) {
    if (isVideo(el)) return el;
    if (el.shadowRoot && el.shadowRoot.elementsFromPoint) {
      const inner = el.shadowRoot.elementsFromPoint(x, y).find(isVideo);
      if (inner) return inner;
    }
  }
  return null;
}

// Lets the service worker compare frames and pick the one with the main video.
window.__syncPlayerMeasure = () => {
  const video = biggestVideo();
  return video ? videoArea(video) : 0;
};

document.addEventListener(
  'contextmenu',
  (event) => {
    lastRightClickedVideo =
      event.composedPath().find(isVideo) ||
      videoAtPoint(event.clientX, event.clientY) ||
      biggestVideo();
  },
  true,
);

/** Stops syncing quietly: another frame or tab is taking over. */
function releaseVideo() {
  if (!activeVideo) return;
  stopDriftCorrection();
  activeVideo.style.border = 'none';
  activeVideo = null;
  roomState = null;
  isInitializing = false;
}

function attachListeners(video) {
  if (!video) return;

  // Якщо відео вже синхронізоване, і це та сама вкладка, то нічого не робимо
  if (activeVideo === video) {
    showToast('Відео вже синхронізовано! ✅');
    return;
  }

  // Якщо якесь інше відео було активне, відключаємо його (на випадок, якщо користувач змінив відео на сторінці)
  if (activeVideo) {
    stopDriftCorrection();
    activeVideo.style.border = 'none';
  }

  activeVideo = video;
  activeVideo.style.border = '4px solid #4CAF50';

  showToast('Відео знайдено! Перевірка стану кімнати... ⏳');

  // 1. Реєструємо вкладку та статус (для Service Worker). SW перевірить, чи є кімната.
  safeSendMessage({
    action: 'video-attached-request', // Змінено на "request"
    url: window.location.href,
  });

  // 2. Вмикаємо режим ініціалізації (блокуємо відправку локальних подій)
  isInitializing = true;

  // Отримуємо поточні налаштування кімнати
  chrome.storage.local.get(['settings', 'isOwner'], (res) => {
    roomSettings = res.settings || { democracy: true };
    isOwner = res.isOwner || false;
  });

  const eventHandler = (event) => {
    // Якщо це оновлення від сервера АБО ми ще не отримали перший стан сервера (isInitializing)
    // АБО activeVideo = null (після detach)
    if (isRemoteUpdate || isInitializing || event.target !== activeVideo) return;

    // Перевіряємо, чи дозволено користувачу змінювати стан відео (перевірка democracy)
    if (roomSettings && !roomSettings.democracy && !isOwner) {
      // democracy відключено (false) і користувач не адмін
      return;
    }

    // Pressing play while the room is already playing (e.g. autoplay was blocked) means
    // "catch up", not "everyone jump to where I am".
    if (event.type === 'play' && roomState && isPlayingStatus(roomState)) {
      const expected = expectedPosition(roomState);
      if (Math.abs(activeVideo.currentTime - expected) > SEEK_THRESHOLD_S) {
        seekAsRemote(activeVideo, expected);
      }
      return;
    }

    setTimeout(() => {
      if (isRemoteUpdate || isInitializing || !activeVideo) return;

      const status = {
        playerStatus: activeVideo.paused ? 'PAUSE' : 'PLAYING',
        second: activeVideo.currentTime,
        timestamp: serverNow(),
      };
      // Our own drift corrections and remote changes that already match the room are not news.
      if (matchesRoom(status)) return;
      roomState = status;
      safeSendMessage({ action: 'update-status', status: status });
    }, 100);
  };

  // Додаємо слухачів до активного відео
  activeVideo.addEventListener('play', eventHandler);
  activeVideo.addEventListener('pause', eventHandler);
  activeVideo.addEventListener('seeked', eventHandler);
  startDriftCorrection();
}

// --- Sync Logic ---

function applyRemoteStatus(serverState) {
  if (!activeVideo) return;

  // 🔥 ВИПРАВЛЕННЯ: Знімаємо блок після першого успішного sync
  if (isInitializing) {
    console.log('Initial sync complete ✅');
    isInitializing = false;
    showToast('Синхронізовано ✅');
    // Запитуємо стан сервера після успішного підключення
    safeSendMessage({ action: 'request-server-state' });
  }

  isRemoteUpdate = true;
  roomState = serverState;

  // The state was stamped when it was sent: a playing video has moved on since then.
  const target = expectedPosition(serverState);
  const delta = Math.abs(activeVideo.currentTime - target);
  const threshold = isPlayingStatus(serverState)
    ? APPLY_SEEK_THRESHOLD_S
    : PAUSED_SEEK_THRESHOLD_S;
  if (delta > threshold) {
    activeVideo.currentTime = target;
  }

  if (serverState.playerStatus === 'PLAYING') {
    activeVideo.play().catch(() => {});
  } else {
    activeVideo.pause();
  }

  setTimeout(() => {
    isRemoteUpdate = false;
  }, 500);
}

// --- Message Listener ---
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === 'activate-sync') {
    // 'context': the video under the right-click; 'auto': the largest one in this frame.
    const candidate =
      msg.mode === 'context' && lastRightClickedVideo?.isConnected
        ? lastRightClickedVideo
        : biggestVideo();
    if (candidate) attachListeners(candidate);
    sendResponse({ found: Boolean(candidate) });
    return;
  }

  if (msg.action === 'release-video') {
    releaseVideo();
  }

  if (msg.action === 'toast') {
    showToast(msg.text);
  }

  // --- НОВЕ: Обробка відключення ---
  if (msg.action === 'detach-video') {
    detachListeners();
  }

  // --- НОВЕ: Обробка помилки (Немає кімнати) ---
  if (msg.action === 'sync-failed-no-room') {
    if (activeVideo) {
      detachListeners();
      showToast('⚠️ Помилка: Спочатку створіть або приєднайтеся до кімнати.');
    }
  }

  if (msg.action === 'apply-status') {
    chrome.storage.local.get('myUserId', (res) => {
      if (msg.initiatorId !== res.myUserId || msg.initiatorId === 'server') {
        applyRemoteStatus(msg.status);
      }
    });
  }

  // --- НОВЕ: Обновлення налаштувань кімнати ---
  if (msg.action === 'room-settings-updated') {
    roomSettings = msg.settings;
    isOwner = msg.isOwner;
  }
});

// Слухаємо зміни в chrome.storage для оновлення налаштувань
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local') {
    if (changes.settings) {
      roomSettings = changes.settings.newValue || { democracy: true };
    }
    if (changes.isOwner) {
      isOwner = changes.isOwner.newValue || false;
    }
    if (changes.clock && changes.clock.newValue) {
      clockOffset = changes.clock.newValue.offset || 0;
    }
  }
});

})();
