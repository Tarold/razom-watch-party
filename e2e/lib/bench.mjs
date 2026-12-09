// The test bench: the real server, a test video site and Chromium users with the real extension.
//
//   const bench = await createBench();            // server (in memory) + site
//   const alice = await bench.user('alice');      // a Chromium with the extension, own profile
//   const code = await alice.createRoom();
//   const tab = await alice.openVideo('a');       // site page with a <video>, synced to the room
//   await tab.play();
//   ...
//   await bench.close();                          // always (use t.after / try-finally)
//
// Everything a run produces (server log, every console line, screenshots on failure) goes to
// e2e/artifacts/<run>/. See e2e/README.md.

import { spawn } from 'node:child_process';
import { createReadStream, cpSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright';
import { ensureMedia } from './setup.mjs';
import { waitFor, sleep } from './wait.mjs';

const E2E_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = join(E2E_DIR, '..');
const SERVER_DIR = join(ROOT, 'server');
const EXTENSION_DIR = join(ROOT, 'extension');
const SITE_DIR = join(E2E_DIR, 'site');

export const HEADED = process.env.HEADED === '1';

// ---------------------------------------------------------------------------------------------
// Ports and processes

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function portOpen(port) {
  return new Promise((resolve) => {
    const sock = createConnection({ port, host: '127.0.0.1' });
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => resolve(false));
  });
}

// ---------------------------------------------------------------------------------------------
// The server: server/src/index.ts through tsx, restartable on the same port.

/** One readable line from a pino JSON line: msg + the interesting fields. */
function summarizeServerLine(line) {
  try {
    const e = JSON.parse(line);
    const { level, time, pid, hostname, service, msg, ...rest } = e;
    const extra = Object.keys(rest).length ? ` ${JSON.stringify(rest)}` : '';
    return `${msg}${extra}`.slice(0, 600);
  } catch {
    return line.slice(0, 600);
  }
}

class Server {
  constructor({ port, env, logFile, timeline }) {
    this.timeline = timeline;
    this.port = port;
    this.env = env;
    this.logFile = logFile;
    this.proc = null;
    this.lines = [];
  }

  get url() {
    return `ws://127.0.0.1:${this.port}`;
  }

  async start() {
    if (this.proc) return;
    this.timeline?.('test', 'NOTE server start');
    const tsx = join(SERVER_DIR, 'node_modules', '.bin', 'tsx');
    this.proc = spawn(tsx, ['src/index.ts'], {
      cwd: SERVER_DIR,
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(this.port),
        LOG_LEVEL: 'debug',
        DATABASE_URL: '',
        ...this.env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const onData = (chunk) => {
      const text = chunk.toString();
      appendFileSync(this.logFile, text);
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        this.lines.push(line);
        this.timeline?.(`server`, summarizeServerLine(line));
      }
    };
    this.proc.stdout.on('data', onData);
    this.proc.stderr.on('data', onData);
    const proc = this.proc;
    this.exited = new Promise((resolve) => proc.once('exit', resolve));
    proc.once('exit', () => { if (this.proc === proc) this.proc = null; });
    await waitFor(async () => {
      if (!this.proc) throw new Error(`server exited at start, see ${this.logFile}`);
      return portOpen(this.port);
    }, { timeout: 20_000, message: `server on port ${this.port}` });
  }

  /** Graceful stop (SIGTERM, like a deploy). `kill: true` is a crash (SIGKILL). */
  async stop({ kill = false } = {}) {
    if (!this.proc) return;
    this.timeline?.('test', `NOTE server ${kill ? 'kill' : 'stop'}`);
    const proc = this.proc;
    proc.kill(kill ? 'SIGKILL' : 'SIGTERM');
    await Promise.race([this.exited, sleep(5000)]);
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    await this.exited;
    this.proc = null;
  }

  async restart(opts = {}) {
    await this.stop(opts);
    if (opts.downMs) await sleep(opts.downMs);
    await this.start();
  }

  /** Server log lines (pino JSON parsed when possible) since the start of the bench. */
  logs(filter) {
    const parsed = this.lines.map((l) => { try { return JSON.parse(l); } catch { return { msg: l }; } });
    if (!filter) return parsed;
    return parsed.filter((e) => (typeof filter === 'string' ? JSON.stringify(e).includes(filter) : filter(e)));
  }
}

// ---------------------------------------------------------------------------------------------
// The test site: static pages + media with Range support (seeking needs it). Served on
// 127.0.0.1 and localhost alike, which makes two origins for cross-origin iframes.

const MIME = { '.html': 'text/html; charset=utf-8', '.webm': 'video/webm', '.js': 'text/javascript' };

function startSite(port, onLog) {
  const clip = ensureMedia();
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/favicon.ico') { res.writeHead(204).end(); return; }
    let file;
    if (url.pathname.startsWith('/media/')) file = clip;
    else {
      const rel = normalize(url.pathname === '/' ? '/video.html' : url.pathname).replace(/^(\.\.[/\\])+/, '');
      file = join(SITE_DIR, rel);
      if (!file.startsWith(SITE_DIR)) { res.writeHead(403).end(); return; }
    }
    let size;
    try { size = statSync(file).size; } catch {
      onLog?.(`404 ${req.url}`);
      res.writeHead(404).end('not found');
      return;
    }
    const type = MIME[extname(file)] || 'application/octet-stream';
    const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (range) {
      const start = range[1] ? Number(range[1]) : 0;
      const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      res.writeHead(206, {
        'Content-Type': type,
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Content-Length': end - start + 1,
        'Accept-Ranges': 'bytes',
      });
      createReadStream(file, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' });
      createReadStream(file).pipe(res);
    }
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

// ---------------------------------------------------------------------------------------------
// A video tab

export class VideoTab {
  constructor(user, page, selector = 'video') {
    this.user = user;
    this.page = page;
    this.selector = selector;
  }

  /** The frame holding the video (iframe pages: the first frame that has one). */
  async frame() {
    for (const f of this.page.frames()) {
      if (await f.$(this.selector).catch(() => null)) return f;
    }
    throw new Error(`no ${this.selector} in ${this.page.url()}`);
  }

  async eval(fn, arg) {
    const f = await this.frame();
    return f.$eval(this.selector, fn, arg);
  }

  /** { time, paused, muted, readyState, src } of the video. */
  state() {
    return this.eval((v) => ({
      time: v.currentTime,
      paused: v.paused,
      muted: v.muted,
      readyState: v.readyState,
      src: v.currentSrc,
      ended: v.ended,
    }));
  }

  time() {
    return this.eval((v) => v.currentTime);
  }

  /** A user's play (from the page, like the player's own button). */
  play() {
    this.user.log(`ACTION play ${this.page.url()}`);
    return this.eval((v) => v.play().then(() => true, (e) => e.name));
  }

  pause() {
    this.user.log(`ACTION pause ${this.page.url()}`);
    return this.eval((v) => v.pause());
  }

  seek(seconds) {
    this.user.log(`ACTION seek ${seconds} ${this.page.url()}`);
    return this.eval((v, s) => { v.currentTime = s; }, seconds);
  }

  waitPlaying(opts) {
    return waitFor(async () => !(await this.state()).paused, { message: `${this.user.name} playing`, ...opts });
  }

  waitPaused(opts) {
    return waitFor(async () => (await this.state()).paused, { message: `${this.user.name} paused`, ...opts });
  }

  /** Waits until the video is within `tolerance` seconds of `seconds`. */
  waitTime(seconds, { tolerance = 1, ...opts } = {}) {
    return waitFor(async () => Math.abs((await this.time()) - seconds) <= tolerance, {
      message: `${this.user.name} at ${seconds}s ±${tolerance}`,
      ...opts,
    });
  }

  /** Visible text of the extension's overlays/toasts on the page (all frames). */
  async overlayText() {
    const texts = [];
    for (const f of this.page.frames()) {
      const t = await f.evaluate(() => {
        const out = [];
        const walk = (root) => {
          for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) walk(el.shadowRoot);
          }
          for (const el of root.querySelectorAll('[class*="razom"], [id*="razom"]')) {
            const s = getComputedStyle(el);
            if (s.display !== 'none' && s.visibility !== 'hidden' && el.innerText) out.push(el.innerText.trim());
          }
        };
        walk(document);
        return out;
      }).catch(() => []);
      texts.push(...t);
    }
    return [...new Set(texts)].filter(Boolean);
  }

  /** Re-attach sync to this tab's largest video (the popup's "Sync this tab"). */
  sync() {
    return this.user.syncTab(this.page);
  }

  screenshot(name) {
    return this.page.screenshot({ path: join(this.user.bench.artifacts, `${this.user.name}-${name}.png`) });
  }

  close() {
    return this.page.close();
  }
}

// ---------------------------------------------------------------------------------------------
// A user: own Chromium profile with the extension loaded.

export class User {
  constructor(bench, name) {
    this.bench = bench;
    this.name = name;
    this.logFile = join(bench.artifacts, `${name}.log`);
  }

  log(line) {
    appendFileSync(this.logFile, `${new Date().toISOString()} ${line}\n`);
    this.bench.timeline(this.name, line);
  }

  async launch({ locale = 'en-US', autoplay = true, extraArgs = [] } = {}) {
    this.profile = mkdtempSync(join(tmpdir(), `razom-e2e-${this.name}-`));
    this.extDir = join(this.profile, 'extension');
    cpSync(EXTENSION_DIR, this.extDir, { recursive: true });
    writeFileSync(join(this.extDir, 'config.js'), `// e2e bench\nconst SERVER_URL = '${this.bench.server.url}';\n`);
    const args = [
      `--disable-extensions-except=${this.extDir}`,
      `--load-extension=${this.extDir}`,
      `--lang=${locale}`,
      ...extraArgs,
    ];
    if (autoplay) args.push('--autoplay-policy=no-user-gesture-required');
    this.context = await chromium.launchPersistentContext(join(this.profile, 'chrome'), {
      channel: 'chromium',
      headless: !HEADED,
      locale,
      viewport: { width: 1000, height: 700 },
      args,
    });
    this.context.on('page', (p) => this.watchPage(p));
    this.context.pages().forEach((p) => this.watchPage(p));
    this.context.on('serviceworker', (w) => this.watchWorker(w));
    let [sw] = this.context.serviceWorkers();
    if (!sw) sw = await this.context.waitForEvent('serviceworker', { timeout: 15_000 });
    this.watchWorker(sw);
    this.extensionId = new URL(sw.url()).host;
    // The first blank tab gets in the way of "which tab is active"; keep one tab for the popup.
    return this;
  }

  watchWorker(w) {
    if (this._workers?.has(w)) return;
    (this._workers ||= new Set()).add(w);
    w.on('console', (m) => this.log(`[sw ${m.type()}] ${m.text()}`));
  }

  watchPage(p) {
    p.on('console', (m) => {
      // Extension pages (the popup) echo the worker's console: keep only their errors.
      if (p.url().startsWith('chrome-extension://') && m.type() !== 'error') return;
      this.log(`[page ${p.url().slice(0, 60)} ${m.type()}] ${m.text()}`);
    });
    p.on('pageerror', (e) => this.log(`[page error ${p.url().slice(0, 60)}] ${e.message}`));
  }

  /** The service worker, as it is now (Chrome may restart it). */
  async worker() {
    const live = this.context.serviceWorkers().find((w) => w.url().includes(this.extensionId));
    if (live) return live;
    // Wake it: opening an extension page starts the worker.
    await this.popup();
    return this.context.waitForEvent('serviceworker', { timeout: 10_000 });
  }

  /**
   * Runs code in the service worker's global scope: every top-level name of the worker's
   * scripts is reachable (socket, roomState, syncFrame, connect(), syncVideoInTab(), …).
   * `fn` is a function (arg passed) or an expression string.
   */
  async sw(fn, arg) {
    const w = await this.worker();
    return typeof fn === 'string' ? w.evaluate(fn) : w.evaluate(fn, arg);
  }

  /** The worker's in-memory sync state (for debugging a failure; names from extension/sw/state.js). */
  debugState() {
    return this.sw(`({
      socket: socket ? ['CONNECTING','OPEN','CLOSING','CLOSED'][socket.readyState] : null,
      joinPending, resyncPending, connectionLost, suspended, offlineAction,
      roomState, syncFrame, videoUpdatesSent, videoUpdateAcks, reconnectAttempt,
    })`);
  }

  /**
   * Waits until this user is in `code`, connected, and the worker has finished re-joining and
   * resyncing; then `settleMs` more for the tab to apply the room state.
   */
  async waitSettled(code, { settleMs = 1000, timeout = 30_000 } = {}) {
    await this.waitStorage((s) => s.roomId === String(code) && s.connected, { timeout, message: `${this.name} connected to ${code}` });
    await waitFor(async () => {
      const d = await this.debugState();
      return d.socket === 'OPEN' && !d.joinPending && !d.resyncPending;
    }, { timeout, message: `${this.name} resynced` });
    await sleep(settleMs);
  }

  /** chrome.storage.local (all of it, or the given keys). */
  storage(keys = null) {
    return this.sw((k) => chrome.storage.local.get(k), keys);
  }

  /** Waits until `pred(storage)` is truthy; resolves with that storage. */
  waitStorage(pred, opts) {
    return waitFor(async () => {
      const s = await this.storage();
      return pred(s) ? s : false;
    }, { message: `${this.name} storage`, ...opts });
  }

  /** The popup, opened as a tab (one per user, reused). */
  async popup() {
    if (this._popup && !this._popup.isClosed()) {
      return this._popup;
    }
    const page = await this.context.newPage();
    await page.goto(`chrome-extension://${this.extensionId}/popup.html`);
    this._popup = page;
    return page;
  }

  /** Visible popup text (reloaded, so it shows the state right now). */
  async popupText() {
    const p = await this.popup();
    await p.reload();
    await sleep(300);
    return p.evaluate(() => document.body.innerText);
  }

  /** Sends a runtime message as the popup would. */
  async send(message) {
    const p = await this.popup();
    await p.evaluate((m) => chrome.runtime.sendMessage(m).catch(() => {}), message);
  }

  async setDisplayName(name) {
    await this.sw((n) => chrome.storage.local.set({ displayName: n }), name);
  }

  /** Creates a room from the popup; resolves with its 3-digit code once connected. */
  async createRoom() {
    const p = await this.popup();
    await p.click('#btn-create');
    const s = await this.waitStorage((s) => s.roomId && s.connected, { message: `${this.name} created a room` });
    this.log(`created room ${s.roomId}`);
    return s.roomId;
  }

  /** Joins by code from the popup; resolves once connected. */
  async joinRoom(code) {
    const p = await this.popup();
    await p.fill('#room-code-input', String(code));
    await p.press('#room-code-input', 'Enter');
    await this.waitStorage((s) => s.roomId === String(code) && s.connected, { message: `${this.name} joined ${code}` });
    this.log(`joined room ${code}`);
  }

  /** Tries to join and returns the outcome without throwing: { joined, error }. */
  async tryJoinRoom(code, { timeout = 5000 } = {}) {
    const p = await this.popup();
    await p.fill('#room-code-input', String(code));
    await p.press('#room-code-input', 'Enter');
    try {
      const s = await this.waitStorage((s) => (s.roomId === String(code) && s.connected) || s.lastError, { timeout });
      return { joined: Boolean(s.connected && s.roomId), error: s.lastError || null };
    } catch {
      return { joined: false, error: null };
    }
  }

  async leaveRoom() {
    const p = await this.popup();
    await p.click('#btn-leave');
    await this.waitStorage((s) => !s.roomId, { message: `${this.name} left` });
  }

  /** A site page: path like '/video.html?v=a', or just a video name ('a'). */
  pageUrl(pathOrName, host = '127.0.0.1') {
    const path = pathOrName.startsWith('/') ? pathOrName : `/video.html?v=${encodeURIComponent(pathOrName)}`;
    return `http://${host}:${this.bench.sitePort}${path}`;
  }

  /** Opens a site page in a new tab (no syncing). */
  async openPage(pathOrName, { host } = {}) {
    const page = await this.context.newPage();
    await page.goto(this.pageUrl(pathOrName, host));
    await page.bringToFront();
    return new VideoTab(this, page);
  }

  /** Opens a video page and syncs it to the room (as "Sync this tab" in the popup). */
  async openVideo(pathOrName = 'a', opts = {}) {
    const tab = await this.openPage(pathOrName, opts);
    await waitFor(async () => (await tab.state()).readyState >= 1, { message: 'video metadata' });
    const found = await tab.sync();
    if (!found) throw new Error(`${this.name}: no video found to sync on ${tab.page.url()}`);
    return tab;
  }

  /** The extension's tab id of a page (matched by URL). */
  async tabId(page) {
    const url = page.url();
    const id = await this.sw(async (u) => {
      const tabs = await chrome.tabs.query({});
      const t = tabs.find((x) => x.url === u) || tabs.find((x) => x.url && x.url.split('#')[0] === u.split('#')[0]);
      return t ? t.id : null;
    }, url);
    if (id === null) throw new Error(`${this.name}: no tab for ${url}`);
    return id;
  }

  async syncTab(page) {
    const tabId = await this.tabId(page);
    const found = await this.sw((id) => syncVideoInTab(id), tabId); // eslint-disable-line no-undef
    if (found) await this.waitStorage((s) => s.videoAttached, { message: `${this.name} video attached` });
    return found;
  }

  /** Tabs the extension opened or reused for the room video (pages whose URL is on the site). */
  sitePages() {
    return this.context.pages().filter((p) => p.url().includes(`:${this.bench.sitePort}/`));
  }

  /** Waits for a tab of this user that shows the room video and is synced; returns it. */
  async waitSyncedTab(opts) {
    let tab;
    await waitFor(async () => {
      const s = await this.storage(['syncedTabId', 'videoAttached']);
      if (!s.videoAttached || !s.syncedTabId) return false;
      for (const p of this.sitePages()) {
        if ((await this.tabId(p).catch(() => null)) === s.syncedTabId) {
          tab = new VideoTab(this, p);
          return true;
        }
      }
      return false;
    }, { message: `${this.name} has a synced tab`, ...opts });
    return tab;
  }

  /**
   * Chrome's offline emulation for this user's pages (fires their online/offline events).
   * It does NOT close the worker's open WebSocket: for a drop use dropSocket() or
   * bench.server.stop().
   */
  async setOffline(offline) {
    await this.context.setOffline(offline);
    this.log(`network ${offline ? 'offline' : 'online'}`);
  }

  /** Drops only the WebSocket, as a network blip would (the extension reconnects). */
  async dropSocket() {
    await this.sw(() => socket && socket.close()); // eslint-disable-line no-undef
  }

  /** Stops the service worker (Chrome does this to idle workers); the next event restarts it. */
  async killWorker() {
    const cdp = await this.context.newCDPSession(await this.popup());
    await cdp.send('ServiceWorker.enable');
    await cdp.send('ServiceWorker.stopAllWorkers');
    await cdp.detach();
    this.log('service worker stopped');
  }

  async screenshotAll(prefix = 'fail') {
    let i = 0;
    for (const p of this.context.pages()) {
      await p.screenshot({ path: join(this.bench.artifacts, `${prefix}-${this.name}-${i++}.png`) }).catch(() => {});
    }
  }

  async close() {
    await this.context?.close().catch(() => {});
    if (this.profile && !process.env.KEEP_PROFILES) rmSync(this.profile, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Postgres: a database of its own per bench (other test runs may share the server)

const requireFromServer = createRequire(join(SERVER_DIR, 'package.json'));

async function withAdmin(adminUrl, fn) {
  const { Client } = requireFromServer('pg');
  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function createDatabase(adminUrl) {
  const name = `razom_e2e_${randomBytes(4).toString('hex')}`;
  await withAdmin(adminUrl, (c) => c.query(`CREATE DATABASE ${name}`));
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return { name, url: url.toString() };
}

async function dropDatabase(adminUrl, name) {
  await withAdmin(adminUrl, (c) => c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)).catch(() => {});
}

// ---------------------------------------------------------------------------------------------
// The bench

/**
 * Starts the server and the site. Options:
 *   name        artifacts subfolder (default: a timestamp)
 *   serverEnv   extra env for the server, e.g. { ROOM_TOKEN_SECRET: '…16+ chars…' }
 *   postgres    true: the server stores rooms in a fresh database created on the Postgres of
 *               E2E_DATABASE_URL (dropped on close); default: rooms in memory
 */
export async function createBench({ name, serverEnv = {}, postgres = false } = {}) {
  const bench = new Bench(name);
  try {
    await bench.start(serverEnv, postgres);
  } catch (err) {
    await bench.close({ failed: true });
    throw err;
  }
  return bench;
}

class Bench {
  constructor(name) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    this.artifacts = join(E2E_DIR, 'artifacts', `${stamp}${name ? `-${name.replace(/[^\w-]+/g, '_')}` : ''}`);
    mkdirSync(this.artifacts, { recursive: true });
    this.users = [];
    this.timelineFile = join(this.artifacts, 'timeline.log');
    this.timeline = (who, line) =>
      appendFileSync(this.timelineFile, `${new Date().toISOString()} ${who.padEnd(7)} ${line}\n`);
  }

  /** Writes a marker into timeline.log (e.g. bench.note('restarting server')). */
  note(text) {
    this.timeline('test', `NOTE ${text}`);
  }

  async start(serverEnv, postgres) {
    if (postgres) {
      this.adminDbUrl = process.env.E2E_DATABASE_URL;
      if (!this.adminDbUrl) throw new Error('postgres: true needs E2E_DATABASE_URL');
      this.db = await createDatabase(this.adminDbUrl);
      serverEnv = { DATABASE_URL: this.db.url, ...serverEnv };
      this.note(`database ${this.db.name}`);
    }
    this.sitePort = await freePort();
    this.site = await startSite(this.sitePort, (line) => this.timeline('site', line));
    this.server = new Server({ port: await freePort(), env: serverEnv, logFile: join(this.artifacts, 'server.log'), timeline: this.timeline });
    await this.server.start();
  }

  /** A new user (own browser profile). Options: locale, autoplay (default true), extraArgs. */
  async user(name, opts) {
    const u = new User(this, name);
    this.users.push(u);
    await u.launch(opts);
    return u;
  }

  /** Screenshots of every page of every user (call on failure). */
  async snapshot(prefix = 'fail') {
    for (const u of this.users) await u.screenshotAll(prefix);
  }

  async close({ failed = false } = {}) {
    if (failed) await this.snapshot();
    for (const u of this.users) await u.close();
    await this.server?.stop();
    await new Promise((r) => (this.site ? this.site.close(r) : r()));
    if (this.db) await dropDatabase(this.adminDbUrl, this.db.name);
    if (failed) console.error(`e2e artifacts: ${this.artifacts}`);
  }
}

export { waitFor, sleep };
