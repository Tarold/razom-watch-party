const screens = {
  menu: document.getElementById('screen-menu'),
  join: document.getElementById('screen-join'),
  room: document.getElementById('screen-room'),
};

function showScreen(name) {
  Object.values(screens).forEach((s) => s.classList.add('hidden'));
  screens[name].classList.remove('hidden');
}

// Оновлення UI на основі даних зі сховища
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
      'prefs',
    ],
    (data) => {
      renderPrefs(data.prefs);
      if (data.roomId) {
        showScreen('room');
        const offer = document.getElementById('offer');
        if (data.offerVideo) {
          offer.classList.remove('hidden');
          document.getElementById('offer-title').textContent =
            data.offerVideo.title || data.offerVideo.pageUrl;
        } else {
          offer.classList.add('hidden');
        }
        document.getElementById('display-room-id').textContent = data.roomId;
        document.getElementById('display-room-emoji').textContent =
          data.roomName || '⏳';

        // 1. Статус Сервера
        const statusEl = document.getElementById('connection-status');
        const ping = data.clock && data.clock.rtt;
        if (data.connected) {
          statusEl.textContent = ping ? `Server: OK · ${ping} ms` : 'Server: OK';
        } else {
          statusEl.textContent = data.reconnecting
            ? 'Server: reconnecting… ⏳'
            : 'Server: Off';
        }
        statusEl.className = `status-badge ${
          data.connected ? 'status-connected' : 'status-disconnected'
        }`;

        // 2. Статус Відео
        const videoEl = document.getElementById('video-status');
        if (data.videoAttached && data.suspended) {
          videoEl.textContent = 'Video: інше відео ⏸';
          videoEl.className = 'status-badge status-waiting';
        } else if (data.videoAttached) {
          videoEl.textContent = 'Video: Synced 🎬';
          videoEl.className = 'status-badge status-connected';
        } else {
          videoEl.textContent = 'Video: None ❌';
          videoEl.className = 'status-badge status-disconnected';
        }

        // Адмін панель
        const adminPanel = document.getElementById('admin-controls');
        if (data.isOwner) {
          adminPanel.classList.remove('hidden');
          document.getElementById('chk-democracy').checked =
            data.settings?.democracy || false;
          const delay = data.settings?.startDelayMs;
          document.getElementById('sel-start-delay').value = String(
            Number.isFinite(delay) ? delay : 0,
          );
        } else {
          adminPanel.classList.add('hidden');
        }

        document.getElementById('btn-sync-tab').textContent = data.videoAttached
          ? '🔄 Синхронізувати інше відео'
          : '🎬 Синхронізувати відео на цій вкладці';

        const btnUnsync = document.getElementById('btn-unsync-video');
        if (data.videoAttached) {
          btnUnsync.classList.remove('hidden');
        } else {
          btnUnsync.classList.add('hidden');
        }
      } else {
        showScreen('menu');
      }
    }
  );
}

// 1. Кнопка "Створити"
document.getElementById('btn-create').addEventListener('click', () => {
  chrome.runtime.sendMessage({ action: 'create-room' });
});

// 2. Навігація "Увійти"
document.getElementById('btn-join-menu').addEventListener('click', () => {
  showScreen('join');
});
document.getElementById('btn-back').addEventListener('click', () => {
  showScreen('menu');
});

// 3. Дія "Увійти по коду"
document.getElementById('btn-join-action').addEventListener('click', () => {
  const code = document.getElementById('room-code-input').value;
  if (code.length === 3) {
    chrome.runtime.sendMessage({ action: 'join-room', roomId: code });
  } else {
    alert('Введіть 3 цифри!');
  }
});

// 4. Кнопка "Вийти"
document.getElementById('btn-leave').addEventListener('click', () => {
  chrome.runtime.sendMessage({ action: 'leave-room' });
});

// 5. Налаштування (Тільки для адміна)
document.getElementById('chk-democracy').addEventListener('change', (e) => {
  chrome.storage.local.get('roomId', (res) => {
    if (res.roomId) {
      chrome.runtime.sendMessage({
        action: 'update-settings',
        roomId: res.roomId,
        settings: { democracy: e.target.checked },
      });
    }
  });
});

document.getElementById('sel-start-delay').addEventListener('change', (e) => {
  chrome.storage.local.get('roomId', (res) => {
    if (res.roomId) {
      chrome.runtime.sendMessage({
        action: 'update-settings',
        roomId: res.roomId,
        settings: { startDelayMs: Number(e.target.value) },
      });
    }
  });
});

document.getElementById('btn-sync-tab').addEventListener('click', async (e) => {
  const button = e.currentTarget;
  const resultEl = document.getElementById('sync-tab-result');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  button.disabled = true;
  resultEl.textContent = 'Шукаю відео… ⏳';
  chrome.runtime.sendMessage({ action: 'sync-tab-video', tabId: tab.id }, (res) => {
    button.disabled = false;
    resultEl.textContent =
      res && res.found
        ? 'Відео підключено ✅'
        : 'Відео не знайдено ❌ Запустіть його і спробуйте ще раз.';
  });
});

document.getElementById('btn-unsync-video').addEventListener('click', () => {
  if (
    confirm(
      'Ви впевнені, що хочете відключити відео? Ви залишитеся в кімнаті, але керувати відео не будете.'
    )
  ) {
    chrome.runtime.sendMessage({ action: 'unsync-video-manual' });
  }
});

// Слухаємо зміни, щоб оновлювати UI в реальному часі
chrome.storage.onChanged.addListener(() => {
  updateUI();
});

// Ініціалізація
document.addEventListener('DOMContentLoaded', updateUI);

// --- Settings ---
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
    document.getElementById(id).checked = prefs[key];
  }
}

for (const [key, id] of Object.entries(PREF_INPUTS)) {
  document.getElementById(id).addEventListener('change', (e) => {
    chrome.storage.local.get('prefs', (res) => {
      const prefs = { ...DEFAULT_PREFS, ...(res.prefs || {}) };
      prefs[key] = e.target.checked;
      chrome.storage.local.set({ prefs });
    });
  });
}

document.getElementById('btn-open-room-video').addEventListener('click', () => {
  chrome.runtime.sendMessage({ action: 'open-room-video' });
});
