# Chrome Web Store: English listing

Text for the **Store listing** tab (language: English). The store does not render Markdown, so
copy the blocks as they are.

## Name

Comes from `extension/_locales/en/messages.json` (`appName`):

```text
Razom
```

## Summary (up to 132 characters)

Comes from `appDesc` in `extension/_locales/en/messages.json` (it can only be changed in the manifest, not in the store):

```text
Watch videos together with friends: play, pause, seek and episodes in sync on any website.
```

## Description

```text
Razom keeps a video in sync between friends on any website with an HTML5 player: YouTube, streaming sites, TV-series sites, videos in embedded players (iframes). Press play, pause or seek, and the same happens for everyone in the room, within a tenth of a second.

HOW IT WORKS
1. Open the extension and create a room. You get a three-digit code.
2. Send the code to your friends. They enter it in their extension.
3. Right-click the video and choose "⚡ Sync this video" (or press Alt+Shift+S, or use the button in the extension).
That's it: the video now plays the same for everyone.

FEATURES
• Any website. The extension finds the video on the page by itself, embedded players included, with nothing to set up per site.
• Starting together. A play or seek starts for everyone at the same moment after a short countdown, so nobody misses the start while the video loads.
• Precise sync. The extension aligns its clock with the server and, once a second, quietly corrects the player: a little faster or slower (pitch preserved), or a jump if it is far behind.
• Episodes. The room knows which episode you are watching. When someone starts the next one, everyone else is taken there too. Whoever joins late lands in the same episode at the same minute.
• Speed. Playback speed (0.5×, 1.5× and so on) is shared too.
• The tab group is the switch. The synced tab sits in the "▶ code" group. Drag a tab into the group to sync its video, drag it out to stop. The icon in the group's title shows the state.
• Pings on the video. Right-click (or wheel-click) the video, and everyone briefly sees your cursor at the same spot of the picture, with your name.
• Room permissions. The owner decides whether anyone may control playback and pick videos, or only the owner and hosts.
• Room password. The owner can lock the room with a password. The extension keeps only an access token, never the password.
• Dropped connections. The extension reconnects by itself and brings you back into the room. The owner can pause for everyone while someone is offline or their video is buffering, and resume with a countdown once everyone is back.
• Safe links. The extension opens only web pages and asks before opening a video on another site.
• English and Ukrainian. The interface follows the browser's language; the EN / УК toggle is in the extension's window.

PRIVACY
No sign-up and no accounts. Only what sync needs is sent to the server: the room code, the address of the synced video, the playback state and your name, if you set one. The extension does not read other tabs or collect your browsing history. Rooms live only in the server's memory and disappear when the last person leaves. The code is open: https://github.com/Tarold/razom-watch-party

Every member needs access to the same video (for example, their own subscription to the service). The extension does not stream video; it only keeps your players in sync.
```

## Category

`Lifestyle → Entertainment`.

## Images

| What | Size | Note |
| :-- | :-- | :-- |
| Icon | 128×128 PNG | `extension/icons/icon128.png` |
| Screenshots | 1280×800, 5 | `store/screenshots/en/1-hero.png` … `5-room.png`: popup in a room, countdown, pings, waiting for a dropped friend, start screen with a password |
| Small promo tile | 440×280 PNG | `store/screenshots/promo-tile-440x280.png` |
| Marquee promo tile | 1400×560 | Optional |

The screenshots are rendered from the extension's real popup and overlays: `cd e2e && npm ci`, then `node store/design/render.mjs` (needs ffmpeg). Headlines and layouts are in `store/design/stage.html`.
