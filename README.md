# Разом (Razom): watch videos together

A Chrome extension and a small WebSocket server that keep video playback in sync between friends on **any website with an HTML5 `<video>`**, including videos embedded in iframes. Create a room, share its three-digit code, right-click a video and choose **⚡ Синхронізувати це відео** (_Sync this video_). From then on, play, pause and seek are mirrored for everyone in the room.

The extension is built on Manifest V3. The server is a TypeScript service on Node.js 22 (`ws`, Zod, PostgreSQL), tested with Vitest and shipped as a Docker image.

## Features

- **Works on any site.** The content script runs in every frame (iframes and shadow DOM included) and finds the video under the cursor or the largest one on the page, so no per-site integration is needed. Sync it from the popup button, **Alt+Shift+S**, or the right-click menu (some players replace that menu with their own).
- **Rooms.** Each room gets a random three-digit code and an emoji name such as 🍿🎬🚀. Anyone with the code can join. A room is deleted when its last member leaves.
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
- **Loop-free sync.** Changes that arrive from the server are applied with a short guard window and are tagged with the user who started them, so a remote play or seek is not echoed back. Seeks are applied only when the drift exceeds 0.5 s.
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
| `extension/manifest.json`     | MV3 manifest: context menu, storage, scripting, content script for all frames                           |
| `extension/service_worker.js` | WebSocket client, room lifecycle, message routing between popup, tabs and server                        |
| `extension/content.js`        | Video attachment, player event capture, applying remote state, toasts                                   |
| `extension/popup.*`           | Create or join a room, room info and settings                                                           |
| `server/src/protocol.ts`      | Zod schemas for incoming messages and types for outgoing ones                                           |
| `server/src/domain/`          | Room rules (permissions, ownership transfer, playback updates) and `RoomService`, which owns live rooms |
| `server/src/persistence/`     | `RoomStore` interface with PostgreSQL and in-memory implementations                                     |
| `server/src/ws/server.ts`     | WebSocket and HTTP layer: validation, per-socket ordering, heartbeat, `GET /health`                     |
| `server/migrations/`          | SQL migrations, applied on startup                                                                      |

### Server design

- **Split state.** Durable facts (rooms, owners, members and their roles, settings) are stored in PostgreSQL. Sockets and playback state change many times a second and mean nothing after a restart, so they stay in memory.
- **Survives restarts.** On shutdown the server closes sockets without deleting rooms. When a client sends `join-room` for a room that is not live, it is restored from the database with its owner, hosts and settings.
- **Validated input.** Every message is parsed with a Zod discriminated union. Malformed messages get an `error` reply instead of crashing the handler. The protocol is unchanged, so the published extension works as is.
- **No races.** Messages from one socket are processed in order, and operations on one room are serialised with a per-room async mutex. A join can't interleave with the deletion of the same room, and two concurrent creates never get the same code.
- **Reconnect-safe.** If a user reconnects before their old socket closes, the late close does not remove them from the room.
- **Operable.** Configuration comes from the environment and is validated at startup. Logs are structured JSON (pino). `GET /health` checks the database. `SIGTERM` triggers a graceful shutdown. Idle persisted rooms are pruned on startup.

## Running locally

**1. Start the server.** With Docker, this starts PostgreSQL and the server:

```bash
cd server
docker compose up --build        # ws://localhost:3000, health check at http://localhost:3000/health
```

Or run it with Node.js 22:

```bash
cd server
npm install
docker compose up -d postgres --wait   # or point DATABASE_URL at your own PostgreSQL
cp .env.example .env                   # `npm run dev` loads it; production reads real env vars
npm run dev                            # watch mode via tsx; `npm run build && npm start` for production
```

Without `DATABASE_URL` the server still runs, but keeps rooms in memory only.

| Variable              | Default            | Purpose                                                                   |
| :-------------------- | :----------------- | :------------------------------------------------------------------------ |
| `HOST` / `PORT`       | `0.0.0.0` / `3000` | Listen address                                                            |
| `DATABASE_URL`        | unset              | PostgreSQL connection string. If unset, rooms are kept in memory          |
| `DATABASE_POOL_MAX`   | `10`               | Connection pool size                                                      |
| `MIGRATE_ON_START`    | `true`             | Apply pending migrations at startup (`npm run migrate` does it on demand) |
| `ROOM_IDLE_TTL_HOURS` | `24`               | Persisted rooms idle for longer than this are pruned at startup           |
| `LOG_LEVEL`           | `info`             | pino log level                                                            |
| `ROOM_TOKEN_SECRET`   | unset (tokens off) | Signs room tokens (proof of room ownership after a restart). 16+ chars    |
| `REQUIRE_ROOM_TOKEN`  | `false`            | Recreate rooms only with a valid token (old extensions can't); needs secret |

**2. Load the extension:**

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select the `extension` folder.

**3. Try it.** Open the popup and create a room. In a second browser profile, join it with the code. Then right-click a video in each profile and choose **⚡ Синхронізувати це відео**.

The extension connects to `SERVER_URL` in `extension/config.js` (`ws://localhost:3000`). To sync across machines, deploy the server (see below) and package the extension with its address.

## Deploying for free on Render

The server needs no database for a group of friends: rooms live in memory, and if the instance restarts, each extension reconnects and recreates its room (same code, owner, settings and playback position).

1. Push this branch to GitHub. On [render.com](https://render.com) (no card needed): **New → Blueprint**, pick the repository and the `render` branch. [`render.yaml`](render.yaml) creates a free Docker web service in Frankfurt with a health check on `/health`.
2. Once it is live, note its address, e.g. `https://razom.onrender.com`.
3. Package the extension with that address (as `wss://`):

   ```bash
   scripts/build-extension.sh wss://razom.onrender.com
   ```

   This writes `dist/razom.zip`. Friends unzip it and load the `razom` folder via **Load unpacked**.

Free-plan behaviour: the instance sleeps after 15 minutes without traffic and takes about a minute to wake. While anyone is in a room, the extension pings every 20 s, so it never sleeps mid-film; the first connection after a pause shows _reconnecting…_ until the server is up.

## Playback accuracy

- **Clock sync.** Every 20 s the extension pings the server and estimates the offset to the server clock (NTP-style, keeping the lowest-round-trip sample). Playback events are stamped on the server clock, so network delay is compensated rather than added.
- **Late joiners.** The server extrapolates the position of a playing video, so someone joining mid-film lands where the room is, not where the last event left it.
- **Starting together.** A play or seek is scheduled for everyone, host included, on the shared clock after the room's start delay (owner's setting: off / 1 / 1.5 / 2 / 3 s, default 1.5 s), so every viewer has the stream loaded. A paused joiner's player is warmed up (preload, or a silent play/pause for players that load lazily) before anyone presses play.
- **Speed.** The player's speed (0.5×, 1.5×, …) is part of the room state; positions are extrapolated at that speed.
- **Continuous correction.** Once a second each player compares itself to the room's timeline. Drift over 0.1 s is closed by playing up to 10% faster or slower (pitch is preserved); over 1 s, the player jumps. A lagging viewer never drags the others back.

Measured with two Chrome instances against the Docker image: late join, pause, seek and server restart all end within 0.1 s of each other; 1 s of simulated lag is closed to about 0.2 s within 8 s.

## Development

All commands run from `server/`:

```bash
npm run lint              # ESLint (typescript-eslint strict, type-aware) + Prettier
npm run typecheck         # tsc --noEmit, strict mode
npm test                  # unit tests: room rules, RoomService, protocol, config
npm run test:integration  # against real PostgreSQL: migrations, repository, end-to-end WebSocket flows
npm run smoke             # scripted two-client session against a running server (SERVER_URL)
```

Integration tests need `DATABASE_URL`. They drop and recreate the `public` schema, so point them at a throwaway database, such as the one from `docker compose up -d postgres`.

GitHub Actions ([`.github/workflows/server.yml`](.github/workflows/server.yml)) runs lint, typecheck, unit and integration tests against a PostgreSQL service container, then builds the Docker image, starts the compose stack and runs the smoke client against it.

## Status and roadmap

Done:

- server ported from a single JavaScript file to strict TypeScript, with an unchanged wire protocol;
- rooms, members, roles and settings persisted in PostgreSQL with versioned migrations. Migration 002 aligns the old schema defaults (`democracy FALSE`, `auto_sync_url TRUE`) with the runtime defaults (democracy on, URL auto-sync off); migration 005 drops the unused `auto_sync_url` column;
- unit and integration tests, a Docker image, docker compose and CI.

Planned:

- configure the server URL from the popup instead of `config.js`;
- localize the extension UI (currently Ukrainian) to English.

## Tech stack

**Server:** TypeScript (strict) · Node.js 22 · WebSocket (`ws`) · Zod · PostgreSQL (`pg`) · pino · Vitest · ESLint · Docker · GitHub Actions

**Extension:** JavaScript · Chrome Extensions Manifest V3 (service worker, content scripts, `chrome.storage`, context menus)
