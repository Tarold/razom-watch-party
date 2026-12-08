// Run: node --test tests/extension/*.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ext = path.join(__dirname, '../../extension');

/** Evaluates lib/shared.js and content/detect.js in a fresh context; returns RazomContent.detect. */
function loadDetect({ href = 'https://site.ua/serial/1', top = true, document = {}, styles } = {}) {
  const ctx = {
    URL,
    location: { href },
    document,
    getComputedStyle: (el) => (styles && styles.get(el)) || {},
  };
  ctx.window = ctx;
  ctx.window.top = top ? ctx : {};
  vm.createContext(ctx);
  for (const f of ['lib/shared.js', 'content/detect.js']) {
    vm.runInContext(fs.readFileSync(path.join(ext, f), 'utf8'), ctx, { filename: f });
  }
  return ctx.RazomContent.detect;
}

/** A tiny element: tag, size, child videos / shadow root. */
function el(tagName, { width = 0, height = 0, videos = [], all = [], shadowRoot = null } = {}) {
  return {
    tagName,
    shadowRoot,
    getBoundingClientRect: () => ({ width, height }),
    querySelectorAll: (sel) => (sel === 'video' ? videos : all),
  };
}

test('detect.js can be evaluated twice and keeps one namespace', () => {
  const ctx = { URL, location: { href: 'https://a.b/' } };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (let i = 0; i < 2; i++) {
    vm.runInContext(fs.readFileSync(path.join(ext, 'content/detect.js'), 'utf8'), ctx);
  }
  assert.equal(typeof ctx.RazomContent.detect.keyOf, 'function');
});

test('isVideo only accepts <video>', () => {
  const d = loadDetect();
  assert.equal(d.isVideo({ tagName: 'VIDEO' }), true);
  assert.equal(d.isVideo({ tagName: 'DIV' }), false);
  assert.ok(!d.isVideo(null));
});

test('videoArea ignores tiny and hidden videos', () => {
  const big = el('VIDEO', { width: 100, height: 50 });
  const tiny = el('VIDEO', { width: 1, height: 500 });
  const hidden = el('VIDEO', { width: 100, height: 100 });
  const styles = new Map([[hidden, { visibility: 'hidden' }]]);
  const d = loadDetect({ styles });
  assert.equal(d.videoArea(big), 5000);
  assert.equal(d.videoArea(tiny), 0);
  assert.equal(d.videoArea(hidden), 0);
});

test('allVideos and biggestVideo look inside shadow roots', () => {
  const small = el('VIDEO', { width: 10, height: 10 });
  const inner = el('VIDEO', { width: 200, height: 100 });
  const host = el('DIV', { shadowRoot: el('#shadow', { videos: [inner] }) });
  const document = el('#document', { videos: [small], all: [small, host] });
  const d = loadDetect({ document });
  const found = d.allVideos();
  assert.equal(found.length, 2);
  assert.equal(found[0], small);
  assert.equal(found[1], inner);
  assert.equal(d.biggestVideo(), inner);
});

test('namesVideo: YouTube pages without a video id do not name one', () => {
  const d = loadDetect();
  assert.equal(d.namesVideo('https://www.youtube.com/watch?v=abc'), true);
  assert.equal(d.namesVideo('https://www.youtube.com/shorts/xyz'), true);
  assert.equal(d.namesVideo('https://www.youtube.com/'), false);
  assert.equal(d.namesVideo('https://www.youtube.com/results?search_query=a'), false);
  assert.equal(d.namesVideo('https://site.ua/anything'), true);
});

test('keyOf prefers the media URL, else the page; describeVideo fills top-frame fields', () => {
  const d = loadDetect({ href: 'https://www.youtube.com/watch?v=abc&t=42' });
  const blob = { src: 'blob:https://www.youtube.com/1', duration: 600, querySelector: () => null };
  assert.equal(d.keyOf(blob), 'https://www.youtube.com/watch?v=abc');
  const file = { currentSrc: 'https://cdn.x/ep1.mp4?k=1', duration: NaN, querySelector: () => null };
  assert.equal(d.keyOf(file), 'https://cdn.x/ep1.mp4');
  assert.equal(
    JSON.stringify(d.describeVideo(blob)),
    JSON.stringify({ frameUrl: null, pageUrl: 'https://www.youtube.com/watch?v=abc', mediaKey: null, duration: 600 }),
  );
});

test('describeVideo in a frame names the frame, not the page', () => {
  const d = loadDetect({ href: 'https://player.x/vod/7?token=1', top: false });
  const video = { src: '', querySelector: () => ({ src: 'https://cdn.x/a.m3u8' }), duration: 100 };
  assert.equal(
    JSON.stringify(d.describeVideo(video)),
    JSON.stringify({ frameUrl: 'https://player.x/vod/7', pageUrl: null, mediaKey: 'https://cdn.x/a.m3u8', duration: 100 }),
  );
});

test('currentPage keeps the last watch page while YouTube shows the home page', () => {
  const ctxHref = { href: 'https://www.youtube.com/watch?v=abc' };
  const ctx = { URL, location: ctxHref, document: {} };
  ctx.window = ctx;
  ctx.window.top = ctx;
  vm.createContext(ctx);
  for (const f of ['lib/shared.js', 'content/detect.js']) {
    vm.runInContext(fs.readFileSync(path.join(ext, f), 'utf8'), ctx);
  }
  const d = ctx.RazomContent.detect;
  assert.equal(d.currentPage(), 'https://www.youtube.com/watch?v=abc');
  ctxHref.href = 'https://www.youtube.com/';
  assert.equal(d.currentPage(), 'https://www.youtube.com/watch?v=abc');
  ctxHref.href = 'https://www.youtube.com/watch?v=def';
  assert.equal(d.currentPage(), 'https://www.youtube.com/watch?v=def');
});
