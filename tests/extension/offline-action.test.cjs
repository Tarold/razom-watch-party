// Run: node --test tests/extension/*.test.cjs
// L3: a play/pause/seek made while offline, decided on at the first room state after a rejoin.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const shared = require(path.join(__dirname, '../../extension/lib/shared.js'));

const {
  roomUnchangedSince,
  offlineActionState,
  reconcileOfflineAction,
  formatPosition,
  OFFLINE_ACTION_MAX_AGE_MS,
} = shared;

const VIDEO = { pageUrl: 'https://s.ua/serial', mediaKey: 'https://cdn/ep1.m3u8' };
const room = (state, video = VIDEO) => ({ state, videoUrl: video ? video.pageUrl : null, video });
const playing = (second, timestamp, rate) => ({ playerStatus: 'PLAYING', second, timestamp, rate });
const paused = (second, timestamp) => ({ playerStatus: 'PAUSE', second, timestamp });

test('formatPosition: m:ss under an hour, else h:mm:ss', () => {
  assert.equal(formatPosition(0), '0:00');
  assert.equal(formatPosition(65.9), '1:05');
  assert.equal(formatPosition(3599), '59:59');
  assert.equal(formatPosition(3600 + 23 * 60 + 10), '1:23:10');
  assert.equal(formatPosition(-3), '0:00');
  assert.equal(formatPosition(NaN), '0:00');
});

test('roomUnchangedSince: a paused room still paused at the same second', () => {
  const base = room(paused(600, 1000));
  assert.equal(roomUnchangedSince(base, room(paused(600, 90000))), true);
  assert.equal(roomUnchangedSince(base, room(paused(601.5, 90000))), true);
  assert.equal(roomUnchangedSince(base, room(paused(605, 90000))), false); // someone seeked
  assert.equal(roomUnchangedSince(base, room(playing(600, 90000))), false); // someone played
});

test('roomUnchangedSince: a playing room is extrapolated on the server clock', () => {
  const base = room(playing(600, 1000));
  // 60 s later, at 660: it just kept playing.
  assert.equal(roomUnchangedSince(base, room(playing(660, 61000))), true);
  // At double speed it would be at 720.
  assert.equal(roomUnchangedSince(room(playing(600, 1000, 2)), room(playing(720, 61000, 2))), true);
  // Someone seeked forward past where it could be, or back before where it was.
  assert.equal(roomUnchangedSince(base, room(playing(700, 61000))), false);
  assert.equal(roomUnchangedSince(base, room(playing(500, 61000))), false);
  // Someone paused it.
  assert.equal(roomUnchangedSince(base, room(paused(630, 31000))), false);
  // Someone changed the speed.
  assert.equal(roomUnchangedSince(base, room(playing(660, 61000, 1.5))), false);
});

test('roomUnchangedSince: plain uninterrupted playback through a long outage is no change', () => {
  const base = room(playing(600, 1000));
  // 300 s offline: the room is at 900, as it would be.
  assert.equal(roomUnchangedSince(base, room(playing(900, 301000))), true);
  assert.equal(roomUnchangedSince(base, room(playing(901.5, 301000))), true);
});

const v = (seq, epoch = 'e1') => ({ epoch, seq });
const at = (state, version) => ({ ...room(state), version });

test('roomUnchangedSince: someone seeked back during a long outage: changed', () => {
  // Playing at 600; 300 s offline; the room is at 800, not 900: someone seeked back 100 s.
  assert.equal(roomUnchangedSince(room(playing(600, 1000)), room(playing(800, 301000))), false);
  assert.equal(roomUnchangedSince(at(playing(600, 1000), v(3)), at(playing(800, 301000), v(4))), false);
});

test('roomUnchangedSince: another member paused and resumed while we were away: changed', () => {
  // They paused at 650 for 60 s and played on: at 301000 the room is at 840, not 900.
  assert.equal(roomUnchangedSince(room(playing(600, 1000)), room(playing(840, 301000))), false);
  assert.equal(roomUnchangedSince(at(playing(600, 1000), v(3)), at(playing(840, 301000), v(5))), false);
});

test('roomUnchangedSince: a member seeked forward, then the server paused and resumed for us: changed', () => {
  // The room was at 600 when we were last heard; 10 s later the other member seeked to 800;
  // the server paused at 830 when it noticed we were gone, and on our return starts it again
  // from 830, 1.5 s ahead. Only the version shows the seek.
  const base = at(playing(600, 1000), v(3));
  const resume = at(playing(830, 302500), v(4));
  assert.equal(roomUnchangedSince(base, resume), false);
});

test("roomUnchangedSince: the server's own wait (L1/L2) paused and resumed the room: no change", () => {
  // Paused for us at 615, started again from there on our return: the version did not move.
  const base = at(playing(600, 1000), v(3));
  assert.equal(roomUnchangedSince(base, at(playing(615, 63000), v(3))), true);
  // Still paused for someone else: no member changed anything either.
  assert.equal(roomUnchangedSince(base, at(paused(615, 16000), v(3))), true);
  // Without versions (an older server) that position counts as a change.
  assert.equal(roomUnchangedSince(room(playing(600, 1000)), room(playing(615, 63000))), false);
});

test('roomUnchangedSince: a restarted server (new epoch) counts only an untouched room that is ours', () => {
  const base = at(playing(600, 1000), v(7, 'old'));
  // Recreated from our restore, nobody changed it since: the strict check decides.
  assert.equal(roomUnchangedSince(base, at(playing(660, 61000), v(0, 'new'))), true);
  assert.equal(roomUnchangedSince(base, at(paused(0, 61000), v(0, 'new'))), false); // reloaded empty
  // Someone changed it after the restart.
  assert.equal(roomUnchangedSince(base, at(playing(660, 61000), v(1, 'new'))), false);
  // Another video is a change whatever the version says.
  const other = { pageUrl: 'https://s.ua/serial', mediaKey: 'https://cdn/ep2.m3u8' };
  assert.equal(roomUnchangedSince(base, { ...room(playing(660, 61000), other), version: v(7, 'old') }), false);
});

test('roomUnchangedSince: our own change the server never confirmed counts as a change', () => {
  // Room playing at 600 at v3. We seek to 700 on a half-open socket: the seek is lost, and
  // with no video-update-ack our state has no version. Then we pause offline (base: 700, no
  // version) while another member seeks to 100 (v4).
  const base = at(playing(700, 61000), null);
  assert.equal(roomUnchangedSince(base, at(playing(100, 121000), v(4))), false);
  // Even if the room looks just like our unconfirmed state, we cannot know: the room wins.
  assert.equal(roomUnchangedSince(base, at(playing(760, 121000), v(4))), false);
  assert.equal(roomUnchangedSince(base, at(playing(760, 121000), v(3))), false);
  // A refused change, snapped back by the server: the base is the room's state at v3 again.
  assert.equal(roomUnchangedSince(at(playing(600, 1000), v(3)), at(playing(660, 61000), v(3))), true);
});

test('roomUnchangedSince: a fresh attach that was never sent leaves the base as the room had it', () => {
  // INIT room at v0, socket down: our explicit attach is not sent and records nothing, so a
  // pause queued then has the room's INIT v0 as its base; another member pressed play (v1).
  const init = { playerStatus: 'INIT', second: 0, timestamp: 0 };
  const base = at(init, v(0));
  assert.equal(roomUnchangedSince(base, at(playing(0, 5000), v(1))), false);
  // Had it been sent but not acked, the base has no version: changed as well.
  assert.equal(roomUnchangedSince(at(playing(30, 1000), null), at(playing(0, 5000), v(1))), false);
  // Nothing happened: unchanged.
  assert.equal(roomUnchangedSince(base, at(init, v(0))), true);
});

test('reconcileOfflineAction: the half-open-socket repro: their seek wins over our pause', () => {
  const base = at(playing(700, 61000), null);
  const action = { state: paused(720, 81000), queuedAt: 80000, serverAt: 81000, base };
  assert.deepEqual(
    reconcileOfflineAction({
      action,
      base,
      next: at(playing(100, 121000), v(4)),
      canControl: true,
      nowLocal: 120000,
      nowServer: 121000,
    }),
    { send: null, movedOn: true },
  );
});

test('reconcileOfflineAction: an L1 resume keeps our action; a member change drops it', () => {
  const base = at(playing(600, 1000), v(3));
  const action = { state: paused(612, 13000), queuedAt: 12000, serverAt: 13000, base };
  const args = { action, base, canControl: true, nowLocal: 60000, nowServer: 61000 };
  assert.deepEqual(reconcileOfflineAction({ ...args, next: at(playing(615, 63000), v(3)) }), {
    send: paused(612, 61000),
    movedOn: false,
  });
  assert.deepEqual(reconcileOfflineAction({ ...args, next: at(playing(830, 63000), v(4)) }), {
    send: null,
    movedOn: true,
  });
});

test('roomUnchangedSince: another video, or nothing known, is a change', () => {
  const base = room(paused(600, 1000));
  const other = { pageUrl: 'https://s.ua/serial', mediaKey: 'https://cdn/ep2.m3u8' };
  assert.equal(roomUnchangedSince(base, room(paused(600, 2000), other)), false);
  assert.equal(roomUnchangedSince(null, room(paused(600, 2000))), false);
  assert.equal(roomUnchangedSince(base, null), false);
  assert.equal(roomUnchangedSince({ state: null }, room(paused(600, 2000))), false);
  // No video descriptions: the page URLs decide.
  assert.equal(
    roomUnchangedSince(
      { state: paused(1, 0), videoUrl: 'a', video: null },
      { state: paused(1, 9), videoUrl: 'a' },
    ),
    true,
  );
  assert.equal(
    roomUnchangedSince(
      { state: paused(1, 0), videoUrl: 'a', video: null },
      { state: paused(1, 9), videoUrl: 'b' },
    ),
    false,
  );
});

test('offlineActionState: a pause stays where it was, a play moves on by the time offline', () => {
  const nowLocal = 100000;
  const nowServer = 500000;
  const pause = { state: paused(700, 1), queuedAt: nowLocal - 30000, serverAt: 1 };
  assert.deepEqual(offlineActionState(pause, nowLocal, nowServer), paused(700, nowServer));
  const play = { state: playing(700, 1000, 1), queuedAt: nowLocal - 30000, serverAt: 1000 };
  assert.deepEqual(offlineActionState(play, nowLocal, nowServer), playing(730, nowServer, 1));
  const fast = { state: playing(700, 1000, 2), queuedAt: nowLocal - 30000, serverAt: 1000 };
  assert.equal(offlineActionState(fast, nowLocal, nowServer).second, 760);
});

test('offlineActionState: a start delay is not playing time; a start still ahead stays ahead', () => {
  // Queued with a start 3 s ahead (its timestamp), 10 s ago: it has played 7 s.
  const started = { state: playing(100, 13000), queuedAt: 0, serverAt: 10000 };
  assert.equal(offlineActionState(started, 10000, 99000).second, 107);
  // Queued 1 s ago with a start 3 s ahead: still 2 s to go.
  const ahead = { state: playing(100, 13000), queuedAt: 0, serverAt: 10000 };
  assert.deepEqual(offlineActionState(ahead, 1000, 50000), playing(100, 52000));
});

test('offlineActionState: too old or invalid is nothing', () => {
  const action = { state: paused(5, 0), queuedAt: 0, serverAt: 0 };
  assert.equal(offlineActionState(action, OFFLINE_ACTION_MAX_AGE_MS + 1, 0), null);
  assert.notEqual(offlineActionState(action, OFFLINE_ACTION_MAX_AGE_MS, 0), null);
  assert.equal(offlineActionState(action, -1, 0), null); // the clock went back
  assert.equal(offlineActionState(null, 0, 0), null);
  assert.equal(offlineActionState({ state: paused(5, 0) }, 0, 0), null);
});

test('reconcileOfflineAction: the room did not move on, so our action is sent', () => {
  const base = room(playing(600, 1000));
  const action = { state: paused(650, 51000), queuedAt: 50000, serverAt: 51000, base };
  const result = reconcileOfflineAction({
    action,
    base,
    next: room(playing(680, 81000)),
    canControl: true,
    nowLocal: 80000,
    nowServer: 81000,
  });
  assert.deepEqual(result, { send: paused(650, 81000), movedOn: false });
});

test('reconcileOfflineAction: the room moved on, so it wins and we say so', () => {
  const base = room(playing(600, 1000));
  const action = { state: paused(650, 51000), queuedAt: 50000, serverAt: 51000, base };
  const result = reconcileOfflineAction({
    action,
    base,
    next: room(paused(5000, 70000)), // someone seeked far ahead and paused
    canControl: true,
    nowLocal: 80000,
    nowServer: 81000,
  });
  assert.deepEqual(result, { send: null, movedOn: true });
});

test('reconcileOfflineAction: nothing queued, too old, or no control: as after any reconnect', () => {
  const base = room(paused(600, 1000));
  const next = room(paused(600, 81000));
  const args = { base, next, canControl: true, nowLocal: 80000, nowServer: 81000 };
  assert.deepEqual(reconcileOfflineAction({ ...args, action: null }), { send: null, movedOn: false });
  const action = { state: playing(600, 51000), queuedAt: 50000, serverAt: 51000, base };
  assert.deepEqual(reconcileOfflineAction({ ...args, action, canControl: false }), {
    send: null,
    movedOn: false,
  });
  const old = { ...action, queuedAt: 80000 - OFFLINE_ACTION_MAX_AGE_MS - 1 };
  assert.deepEqual(reconcileOfflineAction({ ...args, action: old }), { send: null, movedOn: false });
  // With no base we cannot tell: the room wins.
  assert.deepEqual(reconcileOfflineAction({ ...args, action, base: null }), {
    send: null,
    movedOn: true,
  });
});

test('the "room moved on" toast exists in both locales', () => {
  for (const locale of ['en', 'uk']) {
    const file = path.join(__dirname, `../../extension/_locales/${locale}/messages.json`);
    const messages = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.match(messages.toastRoomMovedOn.message, /\$1/);
  }
});

test('reconcileOfflineAction: serverChecks sends a changed room of the same instance for the server to decide', () => {
  const base = at(playing(600, 1000), v(3));
  const action = { state: paused(612, 13000), queuedAt: 12000, serverAt: 13000, base };
  const args = { action, base, canControl: true, nowLocal: 60000, nowServer: 61000 };
  const moved = at(playing(830, 63000), v(5));
  // Only the server knows whether v4 and v5 were someone else's or our own unconfirmed change.
  assert.deepEqual(reconcileOfflineAction({ ...args, next: moved, serverChecks: true }), {
    send: paused(612, 61000),
    movedOn: false,
  });
  // Without it (an older server), the client decides: changed.
  assert.deepEqual(reconcileOfflineAction({ ...args, next: moved }), { send: null, movedOn: true });
  // Another room instance (server restart) or another video: still decided here.
  const restarted = at(playing(830, 63000), { epoch: 'other', seq: 2 });
  assert.deepEqual(reconcileOfflineAction({ ...args, next: restarted, serverChecks: true }), {
    send: null,
    movedOn: true,
  });
  const ep2 = { pageUrl: 'https://s.ua/serial', mediaKey: 'https://cdn/ep2.m3u8' };
  const otherVideo = { ...room(playing(830, 63000), ep2), version: v(5) };
  assert.deepEqual(reconcileOfflineAction({ ...args, next: otherVideo, serverChecks: true }), {
    send: null,
    movedOn: true,
  });
  // No version on our base: nothing for the server to check against.
  const noBase = at(playing(600, 1000), null);
  assert.deepEqual(
    reconcileOfflineAction({ ...args, base: noBase, action: { ...action, base: noBase }, next: moved, serverChecks: true }),
    { send: null, movedOn: true },
  );
});

test('createAckTracker: matches acks by id; a late ack never stands in for a later one', () => {
  const timers = new Map();
  let nextTimer = 0;
  const missing = [];
  const tracker = shared.createAckTracker({
    timeoutMs: 5000,
    onMissing: (id) => missing.push(id),
    setTimer: (fn) => {
      timers.set(++nextTimer, fn);
      return nextTimer;
    },
    clearTimer: (t) => timers.delete(t),
  });
  const fire = () => {
    for (const [t, fn] of [...timers]) {
      timers.delete(t);
      fn();
    }
  };
  const a = tracker.sent();
  const b = tracker.sent();
  assert.notEqual(a, b);
  assert.equal(tracker.acked(a), 'inTime');
  assert.equal(tracker.acked(a), 'unknown'); // twice: not pending any more
  fire(); // b times out
  assert.deepEqual(missing, [b]);
  const c = tracker.sent();
  assert.equal(tracker.acked(b), 'late'); // b's ack after all: c is still pending
  assert.equal(tracker.pendingCount, 1);
  fire(); // c never acked: reported, though a late ack came in between
  assert.deepEqual(missing, [b, c]);
  assert.equal(tracker.acked(undefined), 'unknown');
  // A new socket: nothing pending fires afterwards.
  tracker.sent();
  tracker.reset();
  assert.equal(timers.size, 0);
  assert.equal(tracker.pendingCount, 0);
});
