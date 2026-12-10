// Renders the Chrome Web Store screenshots from the extension's real popup and overlays.
//
//   cd e2e && npm ci            # once: Playwright and its Chromium
//   node store/design/render.mjs
//
// Writes store/screenshots/<en|uk>/<n>-<shot>.png (1280×800). Needs ffmpeg once, for the
// background clip in store/design/.cache. stage.html holds the layouts and the headlines.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const { chromium } = createRequire(join(root, 'e2e', 'package.json'))('playwright');

const SHOTS = ['hero', 'countdown', 'ping', 'waiting', 'room'];
const LANGS = ['en', 'uk'];
const manifest = JSON.parse(readFileSync(join(root, 'extension', 'manifest.json'), 'utf8'));
const messages = Object.fromEntries(
  LANGS.map((lang) => {
    const raw = JSON.parse(readFileSync(join(root, 'extension', '_locales', lang, 'messages.json'), 'utf8'));
    return [lang, Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, v.message]))];
  }),
);

/** Storage the popup reads, per popup screen. */
const POPUP_STATE = {
  menu: { prefs: {}, displayName: '' },
  room: {
    roomId: '970',
    connected: true,
    isOwner: true,
    hasPassword: true,
    clock: { rtt: 5 },
    settings: { democracy: true, startDelayMs: 1500, gracePeriodSec: 30, pauseWhenMemberDrops: true },
    videoAttached: true,
    roomVideo: { title: { en: 'Northern Lights · Episode 3', uk: 'Північне сяйво · Серія 3' } },
    prefs: {},
  },
};

/** People in the pictures, by language. */
const PEOPLE = { en: { max: 'Max', olya: 'Olya' }, uk: { max: 'Макс', olya: 'Оля' } };

// A stand-in for the chrome.* APIs the popup and shared.js use, in every frame. A popup frame
// takes its screen and language from its URL hash; Demo Cinema from its query.
function chromeStub({ messages, version, states }) {
  let opts = {};
  try {
    opts = location.hash ? JSON.parse(decodeURIComponent(location.hash.slice(1))) : {};
  } catch (err) {}
  const lang = opts.lang || new URLSearchParams(location.search).get('lang') || 'en';
  const pick = (v) => (v && typeof v === 'object' && !Array.isArray(v) && lang in v ? v[lang] : v);
  const deep = (v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? (lang in v ? v[lang] : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])))
      : pick(v);
  const store = { ...deep(states[opts.popup] || {}), uiLanguage: lang, uiMessages: messages[lang] };
  const listeners = [];
  const get = (keys, cb) => {
    const list = keys == null ? Object.keys(store) : [].concat(keys);
    const out = {};
    for (const k of list) if (k in store) out[k] = store[k];
    if (cb) setTimeout(() => cb(out));
    return Promise.resolve(out);
  };
  const changed = (changes) => listeners.forEach((fn) => fn(changes, 'local'));
  window.chrome = {
    storage: {
      local: {
        get,
        set(items, cb) {
          Object.assign(store, items);
          changed(Object.fromEntries(Object.keys(items).map((k) => [k, { newValue: items[k] }])));
          if (cb) cb();
          return Promise.resolve();
        },
        remove(keys, cb) {
          for (const k of [].concat(keys)) delete store[k];
          if (cb) cb();
          return Promise.resolve();
        },
      },
      onChanged: { addListener: (fn) => listeners.push(fn) },
    },
    runtime: {
      getManifest: () => ({ version }),
      getURL: (p) => p,
      sendMessage: (msg, cb) => cb && cb({}),
      onMessage: { addListener() {} },
    },
    tabs: { query: (q, cb) => (cb ? cb([{ id: 1, url: 'https://demo-cinema.example/watch' }]) : Promise.resolve([])) },
    i18n: {
      getMessage: (key, subs = []) =>
        (messages[lang][key] || '').replace(/\$(\d)/g, (m, n) => [].concat(subs)[n - 1] ?? ''),
      getUILanguage: () => lang,
    },
  };
}

/** A three-minute aurora clip for the player (native controls need a real video). */
async function ensureClip(browser) {
  const cache = join(here, '.cache');
  const clip = join(cache, 'aurora.webm');
  if (existsSync(clip)) return;
  mkdirSync(cache, { recursive: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await page.setContent(`<body style="margin:0;width:1280px;height:720px;background:
    linear-gradient(28deg, #0c1e3a 0 46%, #1f8270 58%, #3f5c9c 66%, #6a3fc0 74%, #b5728a 87%, #e8a845 100%)"></body>`);
  const still = join(cache, 'aurora.png');
  await page.screenshot({ path: still });
  await page.close();
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-loop', '1', '-i', still, '-t', '180', '-r', '1',
    '-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '20', '-pix_fmt', 'yuv420p', clip]);
}

/** Draws the shot's overlays with the extension's own code inside Demo Cinema. */
async function drawOverlays(frame, shot, lang) {
  const people = PEOPLE[lang];
  await frame.waitForFunction(() => document.body.dataset.ready === '1');
  await frame.waitForTimeout(1500); // the player's own loading spinner fades out
  await frame.evaluate(
    ({ shot, people }) => {
      const { overlays } = window.RazomContent;
      const { t, pingColour } = window.RazomShared;
      const video = document.querySelector('video');
      if (shot === 'countdown') {
        // 3 s countdown, a fifth of it gone: "3" with the ring started.
        let calls = 0;
        overlays.showCountdown(video, 3000, () => (calls++ === 0 ? 0 : 520), () => true);
      }
      if (shot === 'ping') {
        overlays.showPing(video, 0.63, 0.34, { name: people.olya, colour: pingColour('user_olya') });
        overlays.showPing(video, 0.3, 0.62, { name: people.max, colour: pingColour('user_max_4') });
      }
      if (shot === 'waiting') {
        overlays.showToast(t('toastMemberLeft', people.max));
        overlays.showWaiting(video, t('waitingFor', people.max));
      }
    },
    { shot, people },
  );
  // Stop the animations at a good frame: rings spreading, cursor and toast fully shown.
  await frame.waitForTimeout(120);
  await frame.evaluate(() => {
    // Only the extension's animations: the player's controls have their own.
    for (const a of document.getAnimations()) {
      if (!a.effect.target || !a.effect.target.closest('.razom-ping')) continue;
      a.pause();
      a.currentTime = 620; // ping rings at 69%, 38% and 7% of their spread; fade-out not begun
    }
  });
}

const browser = await chromium.launch({ args: ['--allow-file-access-from-files', '--autoplay-policy=no-user-gesture-required'] });
await ensureClip(browser);
const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
await context.addInitScript(chromeStub, { messages, version: manifest.version, states: POPUP_STATE });

for (const lang of LANGS) {
  const outDir = join(root, 'store', 'screenshots', lang);
  mkdirSync(outDir, { recursive: true });
  for (const [i, shot] of SHOTS.entries()) {
    const page = await context.newPage();
    await page.goto(`${pathToFileURL(join(here, 'stage.html'))}?shot=${shot}&lang=${lang}`);
    await page.waitForLoadState('load');
    for (const frame of page.frames()) {
      const name = frame.name();
      if (name.startsWith('popup-')) {
        // Let popup.js render from storage, fill the start screen, then size the frame to it.
        await frame.waitForTimeout(150);
        const height = await frame.evaluate(() => {
          const code = document.getElementById('room-code-input');
          if (code && !document.getElementById('screen-menu').classList.contains('hidden')) {
            code.value = '970';
            document.getElementById('room-password-input').value = 'popcorn';
          }
          return document.body.scrollHeight;
        });
        await page.evaluate(({ name, height }) => {
          document.querySelector(`iframe[name="${name}"]`).style.height = `${height}px`;
        }, { name, height });
      }
      if (name === 'cinema') await drawOverlays(frame, shot, lang);
    }
    const path = join(outDir, `${i + 1}-${shot}.png`);
    await page.screenshot({ path });
    console.log(path);
    await page.close();
  }
}
await browser.close();
