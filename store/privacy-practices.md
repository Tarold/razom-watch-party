# Chrome Web Store: Privacy practices tab

Answers for the developer dashboard's **Privacy practices** tab (the dashboard is in English).
Checked against extension 2.12.0.

## Single purpose

```text
Razom keeps video playback (play, pause, seek, speed and the current episode) in sync between friends who joined the same room, on any website with an HTML5 video.
```

## Permission justifications

**scripting**

```text
When the user syncs a tab (popup button, Alt+Shift+S, context menu or dragging the tab into the room's tab group), the extension runs a short script in that tab's frames to find which frame holds the video, so the right player is attached.
```

**tabs**

```text
Needed to open the room's video in a tab, to know which tab is the synced one, to notice when that tab navigates to another video (including single-page sites like YouTube and Back/Forward) or is closed, and to ask before opening a video on another site.
```

**storage**

```text
Stores the room code, the user's random id, display name, settings, language and the room's access token locally, so the extension can rejoin the room after the service worker restarts or the connection drops. Nothing is synced to a Google account.
```

**contextMenus**

```text
Adds the "⚡ Sync this video" item to the right-click menu of a video, one of the ways to start syncing it.
```

**tabGroups**

```text
The synced tab is put in a "▶ <room code>" tab group whose title shows the sync state. Dragging a tab into the group syncs its video; dragging it out stops syncing.
```

**alarms**

```text
Schedules reconnect attempts and keeps the connection to the sync server alive while the user is in a room, because Manifest V3 service workers are suspended when idle.
```

**Host permissions (<all_urls>) and the content script on all URLs**

```text
The extension works on any website with an HTML5 video, which the user chooses, so it cannot list sites in advance. The content script runs in all frames because players are often embedded in iframes from another domain. It only looks for <video> elements and, once the user syncs a video, listens to that player's play, pause, seek and speed events and applies the room's state. It does not read page text, forms or other tabs, and sends nothing until the user joins a room and syncs a video.
```

## Remote code

```text
No, I am not using remote code.
```

All JavaScript ships in the package. The extension connects to its own WebSocket server only to exchange JSON sync messages.

## Data usage

What the extension sends to the sync server (only while the user is in a room):

| Data | Why | Kept |
| :-- | :-- | :-- |
| Room code, random user id | Join the room, tell members apart | In server memory while the room exists |
| Display name (optional, user-typed) | Shown to the others on reconnect and next to pings | Same |
| Address of the synced video page, its player frame and media file (session tokens removed) | So the others open and recognise the same video and episode | Same |
| Playback state: playing/paused, position, speed; ping positions on the video | The sync itself | Same; pings are only relayed |
| Room password (only when set or typed) | Locking the room | Only a salted scrypt hash; never stored by the extension and never logged |

The server logs room codes and random user ids, but never page addresses, names or passwords.

Checkboxes to tick under **What user data do you plan to collect from users now or in the future?**:

- **Personally identifiable information**: the optional display name.
- **Web history**: the address of the page whose video the user syncs (one page the user picked, not their browsing history).
- **User activity**: play, pause, seek and speed actions and clicks for pings on the synced video.

Leave the other categories unticked (health, financial, authentication information, personal communications, location, website content).

Certify all three statements:

- I do not sell or transfer user data to third parties, outside of the approved use cases.
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose.
- I do not use or transfer user data to determine creditworthiness or for lending purposes.

## Privacy policy URL

```text
https://github.com/Tarold/razom-watch-party/blob/master/store/PRIVACY.md
```

The link works once `store/PRIVACY.md` is on `master` (the repository is public).
