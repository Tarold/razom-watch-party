/**
 * Pure helpers shared by the service worker (importScripts), the content script (listed before
 * content.js in manifest.json) and the Node tests (require). No chrome.* APIs except for texts
 * (t() and the language picked in the popup).
 * sameVideo must match server/src/domain/room.ts.
 */
(function (root) {
  /** Shorter videos (ads, trailers) never count as a new episode on their own. */
  const MIN_EPISODE_S = 180;

  /** Query parameters that change without changing the video (position, tracking, playlist). */
  const VOLATILE_PARAMS =
    /^(t|start|time_continue|si|feature|pp|ab_channel|index|list|fbclid|gclid|utm_.*)$/;

  /** Languages the popup's toggle offers; each has a _locales folder. */
  const UI_LANGUAGES = ['en', 'uk'];

  /**
   * The language picked in the popup: { lang, messages: { key: text } }, kept in
   * chrome.storage.local as `uiLanguage` / `uiMessages` (chrome.i18n cannot switch at runtime).
   * Null: the browser's language.
   */
  let picked = null;

  /** `$1`..`$9` in `text` replaced by `subs`, as chrome.i18n does. */
  function substitute(text, subs) {
    return text.replace(/\$(\d)/g, (m, n) => (subs[n - 1] != null ? String(subs[n - 1]) : ''));
  }

  /** Text in the picked language, else the browser's (_locales/uk or en). */
  function t(key, ...subs) {
    if (picked && typeof picked.messages[key] === 'string') {
      return substitute(picked.messages[key], subs);
    }
    try {
      return chrome.i18n.getMessage(key, subs) || key;
    } catch (err) {
      return key; // the extension was reloaded under this page
    }
  }

  /** The language texts are shown in: the picked one, else the browser's if we have it. */
  function uiLanguage() {
    if (picked) return picked.lang;
    let browser = '';
    try {
      browser = chrome.i18n.getUILanguage().toLowerCase();
    } catch (err) {}
    return UI_LANGUAGES.find((lang) => browser.startsWith(lang)) || 'en';
  }

  /** Takes a picked language from storage values; returns whether it changed. */
  function takeLanguage(lang, messages) {
    const next = UI_LANGUAGES.includes(lang) && messages && typeof messages === 'object'
      ? { lang, messages }
      : null;
    const changed = (picked && picked.lang) !== (next && next.lang);
    picked = next;
    return changed;
  }

  /** Language-change listeners (popup re-renders, the service worker renames its menu). */
  const languageListeners = [];
  function onLanguageChange(fn) {
    languageListeners.push(fn);
  }

  /** Resolves once the picked language is loaded from storage (at once outside the extension). */
  const languageReady = new Promise((resolve) => {
    try {
      chrome.storage.local.get(['uiLanguage', 'uiMessages'], (res) => {
        if (res) takeLanguage(res.uiLanguage, res.uiMessages);
        resolve();
      });
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !('uiLanguage' in changes || 'uiMessages' in changes)) return;
        chrome.storage.local.get(['uiLanguage', 'uiMessages'], (res) => {
          takeLanguage(res.uiLanguage, res.uiMessages);
          for (const fn of languageListeners) fn(uiLanguage());
        });
      });
    } catch (err) {
      resolve(); // Node tests, or the extension was reloaded under this page
    }
  });

  /**
   * A page URL that still tells videos apart (YouTube's ?v=) but ignores position/tracking.
   * Null if `url` cannot be parsed.
   */
  function pageKey(url, base) {
    try {
      const u = new URL(url, base);
      for (const key of [...u.searchParams.keys()]) {
        if (VOLATILE_PARAMS.test(key)) u.searchParams.delete(key);
      }
      return u.origin + u.pathname + u.search;
    } catch (err) {
      return null;
    }
  }

  /** Origin + path, or null for blob:/data: and unparsable URLs. */
  function stripUrl(url, base) {
    if (!url || url.startsWith('blob:') || url.startsWith('data:')) return null;
    try {
      const u = new URL(url, base);
      return u.origin + u.pathname;
    } catch (err) {
      return null;
    }
  }

  /** An http(s) page: the only kind the room may open (never javascript:, file:, chrome:, data:). */
  function isWebUrl(url) {
    if (typeof url !== 'string') return false;
    try {
      const { protocol } = new URL(url);
      return protocol === 'https:' || protocol === 'http:';
    } catch (err) {
      return false;
    }
  }

  /**
   * A video the server sent, fit to act on: its page is a web page (else null) and so is its
   * player frame (else the frame is dropped). The server, or whoever took it over, is not trusted.
   */
  function safeVideo(video) {
    if (!video || typeof video !== 'object' || !isWebUrl(video.pageUrl)) return null;
    if (video.frameUrl && !isWebUrl(video.frameUrl)) return { ...video, frameUrl: null };
    return video;
  }

  /** The site a URL is on, for showing and comparing: the host without a leading www. */
  function siteOf(url) {
    try {
      return new URL(url).hostname.replace(/^www\./, '') || null;
    } catch (err) {
      return null;
    }
  }

  /**
   * Whether the room may take us from `from` to `to` without asking: only within one site
   * (the next episode). Another site is asked first, so a member, or a server that was taken
   * over, cannot silently send everyone to a look-alike login page.
   */
  function sameSite(from, to) {
    const a = siteOf(from);
    return Boolean(a) && a === siteOf(to);
  }

  /** "Title — site.com": the site is always shown, since the title comes from the room. */
  function videoLabel(video) {
    if (!video) return '';
    const site = siteOf(video.pageUrl) || video.pageUrl;
    return video.title ? `${video.title} — ${site}` : site;
  }

  /** Session tokens in media paths (e.g. /hls/AamXi3eRkuBdhA79BA==/) differ between viewers. */
  function isTokenSegment(segment) {
    if (segment.length < 12 || /[_.\-]/.test(segment)) return false;
    return (
      segment.endsWith('=') ||
      (/[a-z]/.test(segment) && /[A-Z]/.test(segment) && /\d/.test(segment))
    );
  }

  /** A media URL without query and per-viewer token segments: the same for every viewer. */
  function mediaUrlKey(url, base) {
    const stripped = stripUrl(url, base);
    if (!stripped) return null;
    const u = new URL(stripped);
    const path = u.pathname
      .split('/')
      .filter((segment) => !isTokenSegment(segment))
      .join('/');
    return u.origin + path;
  }

  /** Same rule as the server (server/src/domain/room.ts). */
  function sameVideo(a, b) {
    if (!a || !b) return false;
    // One player page per episode: different players are different videos.
    if (a.frameUrl && b.frameUrl && a.frameUrl !== b.frameUrl) return false;
    if (a.mediaKey && b.mediaKey) return a.mediaKey === b.mediaKey;
    if (a.frameUrl && b.frameUrl) return true;
    return a.pageUrl === b.pageUrl;
  }

  /** Who may play/pause/seek for the room: same rule as the server, plus the owner. */
  function canControlPlayback({ settings, ownerId, hosts, userId }) {
    const democracy = settings ? settings.democracy !== false : true;
    return Boolean(democracy || (userId && (ownerId === userId || (hosts || []).includes(userId))));
  }

  /**
   * What the connection overlay over the synced video shows next: 'down' while the socket is
   * lost (and until the room is joined again), 'back' once it is joined again after being
   * down (content.js hides it after 2 s), 'failed' for FAILED_SHOWN_MS after reconnecting was
   * given up (`failedAt`, Date.now() clock as `now`), else 'hidden'. A fresh join never shows
   * anything.
   */
  function connectionOverlayState(prev, { inRoom, connected, reconnecting, failedAt, now }) {
    // Reconnecting was given up (see joinErrorOutcome): shown for a while, even after the room
    // is forgotten, with the reason instead of a countdown.
    if (connectionFailedShown(failedAt, now)) return 'failed';
    if (!inRoom) return 'hidden';
    if (reconnecting) return 'down';
    if (prev === 'down') return connected ? 'back' : 'down';
    return prev === 'back' ? 'back' : 'hidden';
  }

  /** How long "Can't reconnect: <reason>" stays over the video. The popup keeps showing it. */
  const FAILED_SHOWN_MS = 15000;

  function connectionFailedShown(failedAt, now) {
    return typeof failedAt === 'number' && now - failedAt < FAILED_SHOWN_MS;
  }

  /**
   * What an `error` from the server means while our automatic rejoin (a resume) is pending.
   * Keyed by every error code in server/src/protocol.ts (ERRORS plus 'invalidMessage');
   * tests/extension/connection.test.cjs checks that the two lists match. Errors carry no
   * request id, so a code that only answers some other message is ignored, never fatal.
   * - 'fatal': retrying cannot help: stop reconnecting and tell the user why.
   * - 'retry': a transient server failure: back off and try again, as after a lost socket.
   * - 'ignore': about another message (a settings change, a malformed message), not the join.
   */
  const JOIN_ERROR_OUTCOMES = {
    // The room is gone and the server will not recreate it: no restore sent, or its room token
    // was missing or rejected. The same join gets the same answer every time.
    roomNotFound: 'fatal',
    // Our own messages on one socket disagree about who we are: a reconnect would repeat it.
    identityMismatch: 'fatal',
    // The server is out of room codes ("try again later"): only a create gets it, and a create
    // is never retried automatically; the user retries by hand.
    noFreeRoomIds: 'fatal',
    // A server failure: may well pass. Keep retrying.
    internal: 'retry',
    // Answer a settings change (owner only / not joined yet), e.g. from the popup between the
    // socket opening and `joined`: the join itself is unaffected.
    notOwner: 'ignore',
    notInRoom: 'ignore',
    // The room got a password (or a new one) while we were away: the user has to type it.
    passwordRequired: 'fatal',
    wrongPassword: 'fatal',
    tooManyAttempts: 'fatal',
    // A message the server could not parse (any message, e.g. from an older/newer client).
    invalidMessage: 'ignore',
  };

  /** The codes after which reconnecting stops (see JOIN_ERROR_OUTCOMES). */
  const NON_RETRYABLE_ERRORS = Object.keys(JOIN_ERROR_OUTCOMES).filter(
    (code) => JOIN_ERROR_OUTCOMES[code] === 'fatal',
  );

  /** 'fatal' | 'retry' | 'ignore' for an error `code` during a rejoin; unknown codes: 'ignore'. */
  function joinErrorOutcome(code) {
    return typeof code === 'string' && Object.prototype.hasOwnProperty.call(JOIN_ERROR_OUTCOMES, code)
      ? JOIN_ERROR_OUTCOMES[code]
      : 'ignore';
  }

  /** After this long without an answer, a create or join says the server may be waking up. */
  const SERVER_SLOW_MS = 3000;
  /** A create or join whose socket keeps failing is retried this long (Render wakes in ~1 min). */
  const FRESH_JOIN_GIVE_UP_MS = 120000;

  /**
   * What the popup says about a create or join still waiting for the server (`pendingJoin`
   * from storage: { action, at }): 'none', 'connecting', or 'starting' (slow: the free server
   * is probably waking up). A record older than the retry window is left over from a stopped
   * service worker and says nothing.
   */
  function pendingJoinNotice(pending, now) {
    if (!pending || typeof pending.at !== 'number') return 'none';
    const elapsed = now - pending.at;
    if (elapsed < 0 || elapsed > FRESH_JOIN_GIVE_UP_MS + 10000) return 'none';
    return elapsed < SERVER_SLOW_MS ? 'connecting' : 'starting';
  }

  /** Server errors as locale keys: by code first (newer servers), then by the English text. */
  const ERROR_TEXT_KEYS = {
    roomNotFound: 'errRoomNotFound',
    notOwner: 'errNotOwner',
    noFreeRoomIds: 'errNoFreeRoomIds',
    internal: 'errInternal',
    notInRoom: 'errNotInRoom',
    identityMismatch: 'errIdentityMismatch',
    passwordRequired: 'errPasswordRequired',
    wrongPassword: 'errWrongPassword',
    tooManyAttempts: 'errTooManyAttempts',
    passwordUnsupported: 'errPasswordUnsupported',
    // Ours, not the server's: a create or join that got no server within FRESH_JOIN_GIVE_UP_MS.
    serverUnavailable: 'errServerUnavailable',
  };
  const ERROR_MESSAGE_KEYS = {
    'Room not found': 'errRoomNotFound',
    'Only room owner can change settings': 'errNotOwner',
    'No free room codes, try again later': 'errNoFreeRoomIds',
    'Internal server error': 'errInternal',
    'Not in this room': 'errNotInRoom',
    'User id cannot change on this connection': 'errIdentityMismatch',
  };

  /** The locale key for a server error `{ code, message }`, or null (show its message as is). */
  function errorTextKey(err) {
    if (!err) return null;
    const own = (map, key) =>
      typeof key === 'string' && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
    return own(ERROR_TEXT_KEYS, err.code) || own(ERROR_MESSAGE_KEYS, err.message);
  }

  /** A server error in the user's language. */
  function errorText(err) {
    const key = errorTextKey(err);
    return key ? t(key) : (err && err.message) || '';
  }

  /** Whole seconds until `at` (ms, same clock as `now`), never negative; null if unknown. */
  function secondsUntil(at, now) {
    if (typeof at !== 'number' || !Number.isFinite(at)) return null;
    return Math.max(0, Math.ceil((at - now) / 1000));
  }

  /**
   * The jump made to rejoin the room after a reconnect, as a signed whole number of seconds
   * ("−14": we jumped back, "+3": forward), or null if `diffS` (room − local, seconds) is
   * within `thresholdS` and nothing was jumped.
   */
  function resyncJumpLabel(diffS, thresholdS) {
    if (!Number.isFinite(diffS) || Math.abs(diffS) <= thresholdS) return null;
    const seconds = Math.round(Math.abs(diffS));
    return (diffS < 0 ? '\u2212' : '+') + seconds;
  }

  /**
   * Whether a seek that ended at `second` while we were applying the room's state is just
   * the echo of that: it landed (within `toleranceS`) on one of `ours`, the positions our own
   * changes aimed at (null / non-finite entries are skipped). A seek anywhere else is the
   * user's, even inside that window.
   */
  function seekIsEcho(second, ours, toleranceS) {
    if (!Number.isFinite(second)) return true; // nothing to tell the room
    return ours.some((p) => Number.isFinite(p) && Math.abs(second - p) < toleranceS);
  }

  /**
   * Who the room waits for (the server's `waiting` users), as one line of names for
   * "Waiting for …": us left out, unnamed members as `someone` (once), duplicates once.
   * Null when there is nobody to wait for.
   */
  function waitingNames(users, myUserId, someone) {
    if (!Array.isArray(users)) return null;
    const names = [];
    for (const u of users) {
      if (!u || u.userId === myUserId) continue;
      const name = (typeof u.displayName === 'string' && u.displayName.trim()) || someone;
      if (!names.includes(name)) names.push(name);
    }
    return names.length ? names.join(', ') : null;
  }

  /**
   * The notice over the synced video: whom the room waits for (`waiting`, the server's
   * dropped or buffering members) and who is buffering (`buffering`), us left out. A member
   * who is buffering is named only as such. `someone`: { waiting, buffering } for unnamed
   * members. Returns { waiting, buffering, bufferingMany } (names or null), or null if empty.
   */
  function memberNotice(waiting, buffering, myUserId, someone) {
    const bufferingIds = new Set(Array.isArray(buffering) ? buffering.map((u) => u && u.userId) : []);
    const stillAway = Array.isArray(waiting) ? waiting.filter((u) => u && !bufferingIds.has(u.userId)) : [];
    const waitingLine = waitingNames(stillAway, myUserId, someone.waiting);
    const bufferingLine = waitingNames(buffering, myUserId, someone.buffering);
    if (!waitingLine && !bufferingLine) return null;
    return {
      waiting: waitingLine,
      buffering: bufferingLine,
      bufferingMany: Boolean(bufferingLine) && bufferingLine.includes(', '),
    };
  }

  /** A stall shorter than this is a hiccup: only longer buffering is told to the room. */
  const BUFFERING_REPORT_DELAY_MS = 1500;

  /**
   * Debounces a video's stalls: report(true) once it stalled for `delayMs` without recovering,
   * report(false) when it recovers after that. `stillStalled()` is asked when the delay ends; if
   * it says no (the room paused, the video changed), nothing is reported. A stall while one is
   * pending or reported changes nothing. `setTimer` / `clearTimer`: the timer functions (tests).
   */
  function createBufferingReporter({
    report,
    stillStalled = () => true,
    delayMs = BUFFERING_REPORT_DELAY_MS,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
  }) {
    let timer = null;
    let reported = false;
    return {
      /** The video stalls (a `waiting` event that counts). */
      stalled() {
        if (reported || timer !== null) return;
        timer = setTimer(() => {
          timer = null;
          if (!stillStalled()) return;
          reported = true;
          report(true);
        }, delayMs);
      },
      /** The video plays again, or stopped counting (detached, released, out of the room). */
      recovered() {
        if (timer !== null) clearTimer(timer);
        timer = null;
        if (!reported) return;
        reported = false;
        report(false);
      },
      get reported() {
        return reported;
      },
      get pending() {
        return timer !== null;
      },
    };
  }

  /** After a service-worker restart, rejoin the old room only if we were in it this recently... */
  const RESUME_WINDOW_MS = 10 * 60 * 1000;
  /** ...or this recently while the synced tab is still open in our tab group (sleep, a long break). */
  const RESUME_WINDOW_TAB_MS = 12 * 60 * 60 * 1000;

  /**
   * Whether a restarted service worker rejoins its old room on its own: `elapsedMs` since we
   * last heard from the server; the long window only while the synced tab still exists and is
   * still in our tab group (the user plainly still watches with the room).
   */
  function shouldResume({ elapsedMs, tabExists, inOurGroup }) {
    const windowMs = tabExists && inOurGroup ? RESUME_WINDOW_TAB_MS : RESUME_WINDOW_MS;
    return elapsedMs < windowMs;
  }

  // --- Actions taken while offline (sw/socket.js, sw/messages.js) ---

  /** Positions this close (seconds) count as the same: echo, rounding and clock error. */
  const OFFLINE_UNCHANGED_TOLERANCE_S = 2;
  /**
   * A play/pause/seek queued longer ago than this is dropped on reconnect (the room state wins,
   * as if nothing were queued): a laptop that slept that long did not keep playing the video.
   */
  const OFFLINE_ACTION_MAX_AGE_MS = 10 * 60 * 1000;

  function playing(state) {
    return Boolean(state) && state.playerStatus === 'PLAYING';
  }

  /**
   * Whether the room's state `next` ({ state, videoUrl, video, version }, timestamps on the
   * server clock) is still the state `base` we last saw before the connection dropped (same
   * shape). `version` is the server's playback version ({ epoch, seq }, see
   * server/src/protocol.ts playbackVersionSchema): it counts the members' play/pause/seek/
   * speed/video changes, not the server's own pause and resume for a wait, so:
   * - same epoch: unchanged iff the same seq (a server wait in between is no change);
   * - another epoch (the server restarted and the room was recreated or reloaded): unchanged
   *   only if no member changed it since (seq 0) and its state is ours (strict check below);
   * - the room has a version but our base has none: a change of ours the server has not
   *   confirmed (video-update-ack) yet; it may never have arrived, so we cannot know: changed;
   * - no version on either side (an older server): the strict check,
   *   the same video, speed and status, and a position within `toleranceS` of ours (a playing
   *   room's extrapolated to `next`'s timestamp).
   * Always a change: another video. No base or no state: false (the room wins).
   */
  function roomUnchangedSince(base, next, toleranceS = OFFLINE_UNCHANGED_TOLERANCE_S) {
    if (!base || !next || !base.state || !next.state) return false;
    const sameRoomVideo =
      base.video && next.video
        ? sameVideo(base.video, next.video)
        : (base.videoUrl || null) === (next.videoUrl || null);
    if (!sameRoomVideo) return false;
    const bv = validVersion(base.version);
    const nv = validVersion(next.version);
    if (bv && nv && bv.epoch === nv.epoch) return bv.seq === nv.seq;
    if (bv && nv && nv.seq !== 0) return false;
    if (nv && !bv) return false;
    const b = base.state;
    const n = next.state;
    const rate = b.rate || 1;
    if (Math.abs(rate - (n.rate || 1)) >= 0.01) return false;
    if (playing(b) !== playing(n)) return false;
    if (!playing(b)) return Math.abs(n.second - b.second) <= toleranceS;
    const expected = b.second + (Math.max(0, n.timestamp - b.timestamp) / 1000) * rate;
    return Math.abs(n.second - expected) <= toleranceS;
  }

  function validVersion(version) {
    return version &&
      typeof version.epoch === 'string' &&
      Number.isInteger(version.seq) &&
      version.seq >= 0
      ? version
      : null;
  }

  /**
   * The player state to send for a queued offline action `{ state, queuedAt, serverAt }`
   * (`queuedAt`: Date.now() when queued, `serverAt`: the server clock then) as of `nowLocal` /
   * `nowServer`: a play has moved on by the local time since then (after its start delay, if
   * any); a start still ahead stays ahead. Null if too old (OFFLINE_ACTION_MAX_AGE_MS) or invalid.
   */
  function offlineActionState(action, nowLocal, nowServer) {
    if (!action || !action.state || typeof action.queuedAt !== 'number') return null;
    const age = nowLocal - action.queuedAt;
    if (!(age >= 0) || age > OFFLINE_ACTION_MAX_AGE_MS) return null;
    const s = action.state;
    if (typeof s.second !== 'number') return null;
    if (!playing(s)) return { ...s, timestamp: nowServer };
    const delayMs =
      typeof action.serverAt === 'number' && typeof s.timestamp === 'number'
        ? Math.max(0, s.timestamp - action.serverAt)
        : 0;
    if (age < delayMs) return { ...s, timestamp: nowServer + (delayMs - age) };
    return { ...s, second: s.second + ((age - delayMs) / 1000) * (s.rate || 1), timestamp: nowServer };
  }

  /**
   * What to do with a queued offline action at the first room state after a reconnect.
   * Returns { send, movedOn }:
   * - send: the player state to send to the room (the room did not change while we were away,
   *   and we may control playback), else null;
   * - movedOn: the room changed meanwhile: its state wins, our action is dropped and the user
   *   is told "The room moved on to …" (instead of the "Synced (±N s)" toast).
   * Nothing (or nothing still valid) queued, or we may not control playback: neither; the
   * room state is applied as after any reconnect.
   */
  function reconcileOfflineAction({
    action,
    base,
    next,
    canControl,
    nowLocal,
    nowServer,
    serverChecks = false,
  }) {
    const state = offlineActionState(action, nowLocal, nowServer);
    if (!state || !canControl) return { send: null, movedOn: false };
    if (roomUnchangedSince(base, next)) return { send: state, movedOn: false };
    // The server can tell what we cannot: whether the changes since our base were someone
    // else's or only ours (one it applied but never confirmed). With the same room instance
    // and video, send it as `ifUnchanged` and let the server decide.
    if (serverChecks && sameRoomInstance(base, next)) return { send: state, movedOn: false };
    return { send: null, movedOn: true };
  }

  /** Both states are of the same room instance (version epoch) and the same video. */
  function sameRoomInstance(base, next) {
    if (!base || !next) return false;
    const bv = validVersion(base.version);
    const nv = validVersion(next.version);
    if (!bv || !nv || bv.epoch !== nv.epoch) return false;
    return base.video && next.video
      ? sameVideo(base.video, next.video)
      : (base.videoUrl || null) === (next.videoUrl || null);
  }

  /**
   * Tracks our video-updates until their acks (the server echoes each one's `updateId`).
   * `sent()` numbers a new one; if its ack has not come within `timeoutMs`, `onMissing(id)`
   * runs once and the update is written off. `acked(id)`: 'inTime', 'late' (written off
   * before), or 'unknown'. Matching by number, a late ack never stands in for another one.
   */
  function createAckTracker({
    timeoutMs,
    onMissing,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  }) {
    let lastId = 0;
    const pending = new Map();
    const writtenOff = new Set();
    return {
      sent() {
        const id = ++lastId;
        pending.set(
          id,
          setTimer(() => {
            pending.delete(id);
            writtenOff.add(id);
            onMissing(id);
          }, timeoutMs),
        );
        return id;
      },
      acked(id) {
        if (pending.has(id)) {
          clearTimer(pending.get(id));
          pending.delete(id);
          return 'inTime';
        }
        if (writtenOff.delete(id)) return 'late';
        return 'unknown';
      },
      /** A new socket: nothing sent on the old one will be acked. */
      reset() {
        for (const timer of pending.values()) clearTimer(timer);
        pending.clear();
        writtenOff.clear();
      },
      get pendingCount() {
        return pending.size;
      },
    };
  }

  /** A video position as h:mm:ss, or m:ss under an hour (whole seconds, rounded down). */
  function formatPosition(seconds) {
    const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = String(total % 60).padStart(2, '0');
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
  }

  // --- Pings on the video ---

  /** How long a ping stays on the video. */
  const PING_SHOWN_MS = 1500;
  /** Our own pings closer together than this are not sent (the server drops them too). */
  const PING_MIN_INTERVAL_MS = 300;
  /** Which mouse button pings (personal setting `prefs.pingButton`). */
  const PING_BUTTONS = ['right', 'middle', 'off'];
  const DEFAULT_PING_BUTTON = 'right';

  function pingButtonPref(prefs) {
    const value = prefs && prefs.pingButton;
    return PING_BUTTONS.includes(value) ? value : DEFAULT_PING_BUTTON;
  }

  /** One `object-position` value ('50%', '12px', 'left'...) as px within `free` px of slack. */
  function positionOffset(token, free) {
    const keywords = { left: 0, top: 0, center: 0.5, right: 1, bottom: 1 };
    if (token in keywords) return free * keywords[token];
    const n = parseFloat(token);
    if (!Number.isFinite(n)) return free / 2;
    return /%$/.test(token) ? (free * n) / 100 : n;
  }

  /**
   * Where the picture itself is drawn inside a <video> element's box (client px): the box minus
   * letterboxing, after `object-fit` / `object-position`. Pings are placed relative to this, so
   * a point lands on the same spot of the picture whatever size or shape everyone's player is.
   * Unknown picture size (no metadata yet): the whole box.
   */
  function videoPictureRect(box, videoWidth, videoHeight, fit = 'contain', position = '50% 50%') {
    if (!(videoWidth > 0 && videoHeight > 0) || !(box.width > 0 && box.height > 0)) {
      return { left: box.left, top: box.top, width: box.width, height: box.height };
    }
    let sx = box.width / videoWidth;
    let sy = box.height / videoHeight;
    if (fit === 'fill') {
      // stretched: both scales as they are
    } else if (fit === 'cover') {
      sx = sy = Math.max(sx, sy);
    } else if (fit === 'none') {
      sx = sy = 1;
    } else if (fit === 'scale-down') {
      sx = sy = Math.min(1, sx, sy);
    } else {
      sx = sy = Math.min(sx, sy); // contain, the default
    }
    const width = videoWidth * sx;
    const height = videoHeight * sy;
    const [px = '50%', py = '50%'] = String(position || '').trim().split(/\s+/);
    return {
      left: box.left + positionOffset(px, box.width - width),
      top: box.top + positionOffset(py, box.height - height),
      width,
      height,
    };
  }

  /** A client point as fractions { x, y } of `rect` (the picture), or null if outside it. */
  function pointOnPicture(rect, clientX, clientY) {
    if (!(rect.width > 0 && rect.height > 0)) return null;
    const x = (clientX - rect.left) / rect.width;
    const y = (clientY - rect.top) / rect.height;
    if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return null;
    return { x, y };
  }

  /** Fractions of the picture back to a client point. */
  function pictureToClient(rect, x, y) {
    return { left: rect.left + x * rect.width, top: rect.top + y * rect.height };
  }

  /** A steady colour per member (same user, same colour for everyone). */
  const PING_COLOURS = ['#ff5d6c', '#3ddc84', '#4cc9f0', '#ffb703', '#c77dff', '#ff8fab', '#90e0ef'];
  function pingColour(userId) {
    let h = 0;
    for (const ch of String(userId || '')) h = (h * 31 + ch.codePointAt(0)) >>> 0;
    return PING_COLOURS[h % PING_COLOURS.length];
  }

  const shared = {
    PING_SHOWN_MS,
    PING_MIN_INTERVAL_MS,
    PING_BUTTONS,
    DEFAULT_PING_BUTTON,
    pingButtonPref,
    videoPictureRect,
    pointOnPicture,
    pictureToClient,
    pingColour,
    OFFLINE_UNCHANGED_TOLERANCE_S,
    OFFLINE_ACTION_MAX_AGE_MS,
    roomUnchangedSince,
    offlineActionState,
    reconcileOfflineAction,
    createAckTracker,
    formatPosition,
    MIN_EPISODE_S,
    RESUME_WINDOW_MS,
    RESUME_WINDOW_TAB_MS,
    shouldResume,
    VOLATILE_PARAMS,
    t,
    UI_LANGUAGES,
    uiLanguage,
    takeLanguage,
    onLanguageChange,
    languageReady,
    pageKey,
    stripUrl,
    isWebUrl,
    safeVideo,
    siteOf,
    sameSite,
    videoLabel,
    isTokenSegment,
    mediaUrlKey,
    sameVideo,
    canControlPlayback,
    connectionOverlayState,
    FAILED_SHOWN_MS,
    JOIN_ERROR_OUTCOMES,
    NON_RETRYABLE_ERRORS,
    joinErrorOutcome,
    errorTextKey,
    errorText,
    SERVER_SLOW_MS,
    FRESH_JOIN_GIVE_UP_MS,
    pendingJoinNotice,
    secondsUntil,
    resyncJumpLabel,
    seekIsEcho,
    waitingNames,
    memberNotice,
    BUFFERING_REPORT_DELAY_MS,
    createBufferingReporter,
  };
  root.RazomShared = shared;
  if (typeof module !== 'undefined' && module.exports) module.exports = shared;
})(typeof globalThis !== 'undefined' ? globalThis : self);
