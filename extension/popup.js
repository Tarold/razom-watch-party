const $ = (id) => document.getElementById(id);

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
      'settings',
      'videoAttached',
      'clock',
      'suspended',
      'offerVideo',
      'roomVideo',
      'prefs',
    ],
    (data) => {
      renderPrefs(data.prefs);
      const inRoom = Boolean(data.roomId);
      show($('screen-menu'), !inRoom);
      show($('screen-room'), inRoom);
      show($('btn-leave'), inRoom);
      if (!inRoom) return;

      $('display-room-id').textContent = data.roomId;
      $('display-room-emoji').textContent = data.roomName || '';

      // Server
      const ping = data.clock && data.clock.rtt;
      const dot = $('connection-dot');
      const status = $('connection-status');
      if (data.connected) {
        dot.className = 'dot ok';
        status.textContent = ping ? `${ping} мс` : '';
        dot.title = 'Сервер на звʼязку';
      } else {
        dot.className = `dot ${data.reconnecting ? 'warn' : 'off'}`;
        status.textContent = data.reconnecting ? 'зʼєднання…' : 'офлайн';
        dot.title = 'Немає звʼязку з сервером';
      }

      // Video
      const title = data.roomVideo && (data.roomVideo.title || data.roomVideo.pageUrl);
      const videoDot = $('video-dot');
      const videoText = $('video-status');
      if (data.videoAttached && data.suspended) {
        videoDot.className = 'dot warn';
        videoText.textContent = 'Тут інше відео — синхрон на паузі';
      } else if (data.videoAttached) {
        videoDot.className = 'dot ok';
        videoText.textContent = title ? `Синхронізовано · ${title}` : 'Синхронізовано';
      } else {
        videoDot.className = 'dot';
        videoText.textContent = title ? `Кімната дивиться: ${title}` : 'Відео не підключено';
      }
      videoText.title = videoText.textContent;

      show($('offer'), Boolean(data.offerVideo));
      if (data.offerVideo) {
        $('offer-title').textContent = data.offerVideo.title || data.offerVideo.pageUrl;
      }

      $('sync-tab-label').textContent = data.videoAttached
        ? 'Перенести синхрон сюди'
        : 'Синхронізувати цю вкладку';
      show($('btn-unsync-video'), Boolean(data.videoAttached));

      // Room settings: the owner only
      show($('admin-controls'), Boolean(data.isOwner));
      if (data.isOwner) {
        $('chk-democracy').checked = Boolean(data.settings && data.settings.democracy);
        const delay = data.settings && Number.isFinite(data.settings.startDelayMs)
          ? data.settings.startDelayMs
          : 0;
        for (const b of $('seg-start-delay').querySelectorAll('button')) {
          b.classList.toggle('on', Number(b.dataset.ms) === delay);
        }
      }
    },
  );
}

$('btn-create').addEventListener('click', () => {
  chrome.runtime.sendMessage({ action: 'create-room' });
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
    $('join-result').textContent = 'Код — це 3 цифри';
    $('room-code-input').focus();
    return;
  }
  $('join-result').textContent = 'Входжу…';
  chrome.runtime.sendMessage({ action: 'join-room', roomId: code });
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

$('btn-sync-tab').addEventListener('click', async (e) => {
  const button = e.currentTarget;
  const result = $('sync-tab-result');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  button.disabled = true;
  result.textContent = 'Шукаю відео…';
  chrome.runtime.sendMessage({ action: 'sync-tab-video', tabId: tab.id }, (res) => {
    button.disabled = false;
    result.textContent =
      res && res.found ? '' : 'Відео не знайдено. Запусти його і спробуй ще раз.';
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
}

for (const [key, id] of Object.entries(PREF_INPUTS)) {
  $(id).addEventListener('change', (e) => {
    chrome.storage.local.get('prefs', (res) => {
      const prefs = { ...DEFAULT_PREFS, ...(res.prefs || {}) };
      prefs[key] = e.target.checked;
      chrome.storage.local.set({ prefs });
    });
  });
}
