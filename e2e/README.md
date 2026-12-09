# E2E test bench

Tests the extension and the server together the way a user would, with no manual steps: real
Chromium windows (one per user, each with its own profile and the unpacked extension), the real
server from `server/src` and a local site with test videos. Made for agents: change code, run a
scenario, read `timeline.log` when it fails.

## Run

Needs Node 22 (`export PATH=~/.nvm/versions/node/v22.23.5/bin:$PATH` on this machine), ffmpeg
(the test clip is generated once into `e2e/.cache`) and `npm ci` in both `server/` and `e2e/`.

```bash
cd e2e && npm ci && npm test                       # all scenarios, headless, ~3 min
node --test --test-reporter=spec scenarios/20-resilience.test.mjs            # one file
node --test --test-reporter=spec --test-name-pattern "offline pause" scenarios/   # by name
HEADED=1 npm test                                  # watch the browsers (needs a display)
E2E_DATABASE_URL=postgres://videosync:videosync@localhost:55432/videosync npm test  # + Postgres
```

Postgres scenarios are skipped without `E2E_DATABASE_URL`. Each bench creates its own database
on that server and drops it at the end, so it never collides with `npm run test:integration`.
A throwaway server: `docker run -d --name videosync-test-pg -e POSTGRES_USER=videosync -e
POSTGRES_PASSWORD=videosync -e POSTGRES_DB=videosync -p 55432:5432 postgres:17-alpine`.

The extension is copied per user with `config.js` pointing at the bench's server, so the code
under `extension/` is tested as it is on disk; nothing needs building.

## When a test fails

Its folder is printed (`e2e artifacts: e2e/artifacts/<time>-<test name>/`) and holds:

- `timeline.log`: everything in one ordered stream: test actions (`ACTION play`, `NOTE …`), each
  user's service worker and page console, the server's log (one line per pino entry), site 404s.
  Start here. `grep -v "pong\|clock\|get-state\|GET-STATE"` removes the ping noise.
- `<user>.log`, `server.log`: the same per source (server.log is raw pino JSON).
- `fail-<user>-<n>.png`: a screenshot of every open tab.

Passing runs leave their folders too; delete `e2e/artifacts/` whenever you like.
`KEEP_PROFILES=1` keeps the Chromium profiles in the temp dir.

## Writing a scenario

Add `scenarios/NN-topic.test.mjs`. One `benchTest` = a fresh server, site and users.

```js
import assert from 'node:assert/strict';
import { benchTest, expectInSync, waitFor, holds, sleep } from '../lib/test.mjs';

benchTest('bob follows alice', async ({ bench }) => {
  const alice = await bench.user('alice');       // Chromium + extension
  const bob = await bench.user('bob');
  const code = await alice.createRoom();         // through the popup; waits until connected
  const a = await alice.openVideo('a');          // /video.html?v=a, synced ("Sync this tab")
  await bob.joinRoom(code);
  const b = await bob.waitSyncedTab();           // the tab the extension opened for bob
  await bob.waitSettled(code);                   // joined, resynced, state applied

  await a.play();
  await b.waitPlaying();
  await expectInSync([a, b]);
});
```

Options: `benchTest(name, fn, { timeout, postgres: true, serverEnv: {...}, todo: 'why', skip, only })`.

### API (lib/bench.mjs)

**bench**: `user(name, { locale, autoplay, extraArgs })`, `server` (`url`, `stop({ kill })`,
`start()`, `restart({ downMs, kill })`, `logs(filter)`), `note(text)` (marker in timeline.log),
`snapshot(prefix)`, `artifacts` (folder path), `sitePort`.

**user**:

| | |
|---|---|
| Room | `createRoom()` → code, `joinRoom(code)`, `tryJoinRoom(code)` → `{ joined, error }`, `leaveRoom()`, `send({ action, ... })` (any popup message, e.g. `update-settings`), `setDisplayName(n)` |
| Tabs | `openVideo(nameOrPath)` (open + sync), `openPage(nameOrPath, { host })` (open only), `syncTab(page)`, `waitSyncedTab()`, `sitePages()`, `tabId(page)` |
| State | `storage(keys)`, `waitStorage(pred)` → storage, `waitSettled(code)`, `debugState()` (socket, joinPending, resyncPending, offlineAction, roomState, …), `sw(fn \| 'expr')` (runs in the worker's global scope: every top-level name in `extension/sw/*.js` is reachable), `popup()`, `popupText()` |
| Faults | `dropSocket()` (close the WebSocket; the extension reconnects), `setOffline(bool)` (pages only: their online/offline events; the worker's open socket stays up), `killWorker()` (Chrome stops the service worker; it comes back on the next alarm, up to a minute) |

**VideoTab** (from `openVideo` / `waitSyncedTab`): `play()`, `pause()`, `seek(s)`, `state()` →
`{ time, paused, muted, readyState, src, ended }`, `time()`, `waitPlaying()`, `waitPaused()`,
`waitTime(s, { tolerance })`, `overlayText()`, `sync()`, `screenshot(name)`, `page` (Playwright page).

Helpers (lib/test.mjs): `waitFor(fn, { timeout, message })` polls until truthy; `holds(fn, {
duration })` asserts something stays true (e.g. "alice stays paused"); `expectInSync(tabs, {
tolerance })`.

### Site pages (e2e/site)

| Path | |
|---|---|
| `/video.html?v=<name>` | one video, media `/media/<name>.webm` (distinct names = distinct videos). `&autoplay=1` starts it muted, `&next=<name>` switches the same element to another video at the end |
| `/iframe.html?v=<name>` | the video page in a cross-origin iframe (127.0.0.1 ↔ localhost) |
| `/two-videos.html` | a small and a big video (the big one, `big.webm`, should be picked) |
| `/no-video.html` | nothing to sync |

Every `/media/*.webm` is the same 120 s clip (VP8 + Opus, a keyframe per second). Add pages to
`e2e/site/` for new player shapes.

### Timing rules

- The room's start delay (default 1.5 s): a play is scheduled for everyone that far ahead, and a
  pause before that start is treated as the player's own and **not sent**. Wait `START_DELAY_MS
  + 500` after a play before testing a pause.
- After a (re)connect, `waitSettled(code)` before acting, unless acting early is the point.
- Wait for conditions (`waitFor`, `waitPlaying`, `waitTime`), not fixed sleeps, wherever you can.

### Known bugs

A scenario that reproduces a bug nobody fixed yet stays in the suite with `todo: 'why'`: it
runs and is reported as `# TODO` but does not fail the run. Remove `todo` with the fix.

Current: *server restart: a play right after reconnecting reaches the room* (a play within ~0.2 s
of the reconnect is never sent; that user plays alone).

### Ad-hoc checks

For a one-off check, write a throwaway `*.test.mjs` outside the repo that imports
`<repo>/e2e/lib/test.mjs` by absolute path, `console.log` what you need (`debugState()`,
`state()`), and run it with `node --test`. Promote it into `scenarios/` if it is worth keeping.
