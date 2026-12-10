# Разом (Razom): watch videos together

A Chrome extension and a small WebSocket server that keep video playback in sync between friends on **any website with an HTML5 `<video>`**, including videos embedded in iframes. Create a room, share its three-digit code (and, if you like, a password), right-click a video and choose **⚡ Sync this video**. From then on, play, pause, seek, speed and episode changes are mirrored for everyone in the room.

The interface is in English and Ukrainian: it follows the browser's language, and the **EN / УК** toggle in the popup header switches it.

The extension is built on Manifest V3. The server is a TypeScript service on Node.js 22 (`ws`, Zod), tested with Vitest and shipped as a Docker image.

## Features

- **Works on any site.** The content script runs in every frame (iframes and shadow DOM included) and finds the video under the cursor or the largest one on the page, so no per-site integration is needed. Sync it from the popup button, **Alt+Shift+S**, or the right-click menu (some players replace that menu with their own).
- **Rooms.** Each room gets a random three-digit code. Anyone with the code can join, unless the owner has set a password (see below). A room is deleted when its last member leaves.
- **Room passwords.** The owner can lock a room with a password (4–128 characters) when creating it or later from the room's settings, and remove it again. Whoever joins after that has to type it; members already in the room stay. The extension keeps only an access token, never the password.
- **Names.** Each member can set a display name in the settings. It is shown to the others when they drop out or come back, and next to their pings on the video.
- **Roles and permissions.** The room creator is the owner and can switch **democracy mode**:
  - when it is on, anyone can control playback;
  - when it is off, only hosts can.

  When the owner leaves, ownership passes to the next member.

- **Server-authoritative state.** The server stores the current URL, play or pause status and position. A newly attached player asks for this state first and only then starts sending its own events, so late joiners do not reset the room.
- **Episodes.** The room knows _which_ video it watches, not just the page: series sites keep one page URL for every episode, so the player frame (`ashdi.vip/vod/<id>`) and the media file (session tokens stripped) identify it.
  - Joining a room opens its video and syncs it; a player in an iframe is switched to the room's episode by clicking the site's own playlist item (`[data-file]`) or by pointing the iframe at it.
  - When someone who may control playback switches episode (or their player autoplays the next one), the room follows them, and everyone else is taken there too. If their own player already switched to the same episode, sync simply continues, without reloading anything.
  - A member whose player shows another video is **paused** (popup: "інше відео ⏸"): nothing is sent or applied until the room's video is back, by hand or automatically. Ads in the same player are ignored the same way.
  - Single-page sites such as YouTube reuse one player: the page URL (with `?v=`, without `t=`, `si=` and tracking) identifies the video, and a URL change is noticed within a second.
  - **The tab group is the control.** A tab in the `▶ <код>` group is the synced one: drag a tab in to sync its video, drag it out to stop (the popup button and Alt+Shift+S do the same). The title shows the state: `▶` green synced, `⏸` orange on another video, `⏳` blue opening the room's video, `⚠` grey disconnected. With democracy on (or for the owner/hosts) a tab with another video takes the room along; a participant's is paused until the room's video is there.
  - Settings in the popup: open the room's video on join, open it when the room switches, and open in the current tab or a new one. With auto-open off, a banner on the page and the popup offer it instead.
  - If the browser blocks playback that no click started, a "▶ Натисни, щоб приєднатися" overlay starts it with one click.
- **Back / Forward.** Going back to the room's video page with the browser's Back or Forward buttons re-syncs it with the room.
- **Only web pages, and a question before another site.** The room's video is opened only if it is an `http(s)` page. If the room switches to a video on a site other than the one you are on, the extension asks before opening it.
- **Pings on the video.** A right click (or a wheel click, picked in the popup's settings; or off) on the synced video shows your cursor there to everyone for 1.5 s, with radar rings and your name. The point is sent as a fraction of the video picture itself (letterboxing left out), so it lands on the same spot whatever size, shape or fullscreen mode each player is in. With right click, Shift + right click still opens the menu.
- **Loop-free sync.** Changes that arrive from the server are applied with a short guard window and are tagged with the user who started them, so a remote play or seek is not echoed back. Seeks are applied only when the drift exceeds 0.5 s.
- **Dropped connections.** If the connection drops, the extension reconnects on its own and shows a countdown to the next try; the room and its playback state are restored when it is back. The owner chooses how long a dropped member still counts as being in the room (so nobody sees them leave and come back) and can **pause for everyone while a dropped member is away**: the room then also waits up to 15 s for someone whose video is buffering, and starts again with the countdown once everyone is there.
- **Server waking up.** On the free hosting plan the server sleeps when idle. While a room is created or joined, the popup says the server is starting up and that this can take up to a minute; the room is created or joined on its own once it is up.
- **Resilient to MV3 lifecycle.** A keep-alive stops the service worker from being suspended mid-session. The synced tab is remembered, and if it is closed, its stale state is cleared.

## How it works

```text
 Tab (content.js)              Extension (service_worker.js)          Server (server/src)
 ─────────────────             ─────────────────────────────          ─────────────────
 <video> play/pause/seek ──►   update-status ──────────────►  video-update ──► room state
                                                                                │
 apply-status (skip own) ◄──   sync-video ◄──────────────────────── broadcast to others
 popup.js ── create/join/leave/settings ──► WebSocket ──► create-room · join-room ·
                                                         get-state · update-settings
                                            ◄── joined · room-meta-update · error
```

| Path                                   | Responsibility                                                                                          |
| :------------------------------------- | :------------------------------------------------------------------------------------------------------ |
| `extension/manifest.json`     | MV3 manifest: context menu, storage, scripting, tab groups, content script for all frames               |
| `extension/service_worker.js` | Entry point of the background worker; its parts live in `extension/sw/`                                 |
| `extension/sw/`               | WebSocket client and clock sync (`socket`), room state (`state`), the room's video (`room-video`), the synced tab (`sync-tab`), tab groups, popup and tab messages |
| `extension/content.js`        | Video attachment, player event capture, applying remote state                                           |
| `extension/content/`          | Finding the video (`detect`), switching an embedded player's episode (`steer`), toasts, banners and pings (`overlays`) |
| `extension/lib/shared.js`     | Helpers shared by the worker and the pages (video identity, URL cleaning)                               |
| `extension/popup.*`           | Create or join a room, room info and settings                                                           |
| `extension/_locales/`         | English and Ukrainian strings                                                                           |
| `server/src/protocol.ts`      | Zod schemas for incoming messages and types for outgoing ones                                           |
| `server/src/domain/`          | Room rules (permissions, ownership transfer, playback updates) and `RoomService`, which owns live rooms |
| `server/src/persistence/`     | `RoomStore`: rooms, members, roles and settings, kept in memory                                         |
| `server/src/ws/server.ts`     | WebSocket and HTTP layer: validation, per-socket ordering, heartbeat, `GET /health`                     |

### Server design

- **In memory, no database.** Rooms, owners, members and their roles, settings and playback state all live in the server's memory.
- **Survives restarts.** A restart loses every room, so each extension reconnects and recreates its room from what it remembers: same code, owner, hosts, settings and playback position. A signed room token (`ROOM_TOKEN_SECRET`) proves the owner and hosts, so nobody else can recreate the room as theirs.
- **Room passwords.** The owner may lock a room with a password, at creation or later. The server keeps only a salted scrypt hash, never the password, and never logs it. Members get an access token instead, so the extension never stores the password; a new password voids the old tokens. Wrong passwords are limited to 5 per client and 10 per room in 5 minutes (room codes are only three digits). The hash is part of the signed room token, so a room recreated after a restart keeps its password.
- **Validated input.** Every message is parsed with a Zod discriminated union. Malformed messages get an `error` reply instead of crashing the handler. Message names and shapes stay backwards compatible, so older extensions keep working (except recreating a lost room when `REQUIRE_ROOM_TOKEN` is on).
- **Little in the logs.** The server logs room codes and random user ids, never page URLs, names or passwords.
- **No races.** Messages from one socket are processed in order, and operations on one room are serialised with a per-room async mutex. A join can't interleave with the deletion of the same room, and two concurrent creates never get the same code.
- **Reconnect-safe.** If a user reconnects before their old socket closes, the late close does not remove them from the room.
- **Operable.** Configuration comes from the environment and is validated at startup. Logs are structured JSON (pino). `GET /health` reports readiness. `SIGTERM` triggers a graceful shutdown.

## Running locally

**1. Start the server.** With Docker:

```bash
cd server
docker compose up --build        # ws://localhost:3000, health check at http://localhost:3000/health
```

Or run it with Node.js 22:

```bash
cd server
npm install
cp .env.example .env   # `npm run dev` loads it; production reads real env vars
npm run dev            # watch mode via tsx; `npm run build && npm start` for production
```

| Variable              | Default            | Purpose                                                                   |
| :-------------------- | :----------------- | :------------------------------------------------------------------------ |
| `HOST` / `PORT`       | `0.0.0.0` / `3000` | Listen address                                                            |
| `LOG_LEVEL`           | `info`             | pino log level                                                            |
| `ROOM_TOKEN_SECRET`   | unset (tokens off) | Signs room tokens (proof of room ownership after a restart). 16+ chars    |
| `REQUIRE_ROOM_TOKEN`  | `false`            | Recreate rooms only with a valid token (old extensions can't); needs secret |
| `CLIENT_IP_HEADER`    | unset (socket address) | Header with the client's address behind a proxy (`x-forwarded-for` on Render), for the password limit |

**2. Load the extension:**

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select the `extension` folder.

**3. Try it.** Open the popup and create a room. In a second browser profile, join it with the code. Then right-click a video in each profile and choose **⚡ Sync this video** (or press **Alt+Shift+S**).

The extension connects to `SERVER_URL` in `extension/config.js` (`ws://localhost:3000`). To sync across machines, deploy the server (see below) and package the extension with its address.

## Deploying for free on Render

The server needs no database: rooms live in memory, and if the instance restarts, each extension reconnects and recreates its room (same code, owner, settings and playback position).

1. Push the code you want to deploy to the `render` branch on GitHub. On [render.com](https://render.com) (no card needed): **New → Blueprint**, pick the repository and the `render` branch. [`render.yaml`](render.yaml) creates a free Docker web service in Frankfurt with a health check on `/health`, a generated `ROOM_TOKEN_SECRET`, `REQUIRE_ROOM_TOKEN=true` and `CLIENT_IP_HEADER=x-forwarded-for`. Later pushes to `render` deploy automatically.
2. Once it is live, note its address, e.g. `https://razom.onrender.com`.
3. Package the extension with that address (as `wss://`):

   ```bash
   scripts/build-extension.sh wss://razom.onrender.com
   ```

   This writes `dist/razom.zip` with `manifest.json` at the archive root, ready to upload to the Chrome Web Store, and an unpacked copy in `dist/razom/` that friends can load via **Load unpacked**. A deployed server must use `wss://`; the script refuses `ws://` for anything but localhost. Texts for the store listing are in [`store/`](store/).

Free-plan behaviour: the instance sleeps after 15 minutes without traffic and takes about a minute to wake. While anyone is in a room, the extension pings every 20 s, so it never sleeps mid-film; the first connection after a pause shows that the server is starting up until it is. A scheduled GitHub Actions workflow ([`keepalive.yml`](.github/workflows/keepalive.yml)) also requests `/health` every ~10 minutes, which keeps the instance awake, and fails (so GitHub sends an email) when the server does not answer.

## Playback accuracy

- **Clock sync.** Every 20 s the extension pings the server and estimates the offset to the server clock (NTP-style, keeping the lowest-round-trip sample). Playback events are stamped on the server clock, so network delay is compensated rather than added.
- **Late joiners.** The server extrapolates the position of a playing video, so someone joining mid-film lands where the room is, not where the last event left it.
- **Starting together.** A play or seek is scheduled for everyone, host included, on the shared clock after the room's start delay (owner's setting: off / 1 / 1.5 / 2 / 3 s, default 1.5 s), so every viewer has the stream loaded. A paused joiner's player is warmed up (preload, or a silent play/pause for players that load lazily) before anyone presses play.
- **Speed.** The player's speed (0.5×, 1.5×, …) is part of the room state; positions are extrapolated at that speed.
- **Continuous correction.** Once a second each player compares itself to the room's timeline. Drift over 0.1 s is closed by playing up to 10% faster or slower (pitch is preserved); over 1 s, the player jumps. A lagging viewer never drags the others back.

Measured with two Chrome instances against the Docker image: late join, pause, seek and server restart all end within 0.1 s of each other; 1 s of simulated lag is closed to about 0.2 s within 8 s.

## Development

Server commands run from `server/`:

```bash
npm run lint              # ESLint (typescript-eslint strict, type-aware) + Prettier
npm run typecheck         # tsc --noEmit, strict mode
npm test                  # unit tests: room rules, RoomService, protocol, config
npm run test:integration  # the real server over WebSocket: end-to-end flows, restart with room tokens
npm run smoke             # scripted two-client session against a running server (SERVER_URL)
```

Extension unit tests run from the repository root:

```bash
node --test tests/extension/*.test.cjs
```

End-to-end tests start real Chromium users with the extension (Playwright) against the real server and a local test video site; see [`e2e/README.md`](e2e/README.md):

```bash
cd e2e && npm ci && npm test
```

GitHub Actions runs two workflows. [`server.yml`](.github/workflows/server.yml) runs lint, typecheck, unit and integration tests, then builds the Docker image, starts the compose stack and runs the smoke client against it. [`extension.yml`](.github/workflows/extension.yml) checks the extension's syntax and manifest and runs its unit tests.

## Status and roadmap

Done:

- server ported from a single JavaScript file to strict TypeScript, with a backwards-compatible wire protocol;
- rooms kept in memory and recreated by the extensions after a restart, with signed room tokens proving the owner (the earlier PostgreSQL storage was removed: it only duplicated this);
- room passwords, display names, pings on the video, reconnect with grace period and pause for dropped members;
- English and Ukrainian interface;
- unit, integration and end-to-end tests, a Docker image, docker compose and CI;
- packaging for the Chrome Web Store (extension 2.12.0).

Planned:

- publish the extension in the Chrome Web Store;
- configure the server URL from the popup instead of `config.js`.

## Tech stack

**Server:** TypeScript (strict) · Node.js 22 · WebSocket (`ws`) · Zod · pino · Vitest · ESLint · Docker · GitHub Actions

**Extension:** JavaScript · Chrome Extensions Manifest V3 (service worker, content scripts, `chrome.storage`, context menus, tab groups, `chrome.i18n`)

**Tests:** Vitest · `node:test` · Playwright (end to end)
