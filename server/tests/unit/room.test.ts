import { describe, expect, it } from 'vitest';
import {
  type Room,
  ROOM_EMOJIS,
  applyVideoUpdate,
  canControlPlayback,
  currentPlayerState,
  mergeSettings,
  normalizeTimestamp,
  randomRoomId,
  randomRoomName,
  roleOf,
  sameVideo,
  transferOwnership,
} from '../../src/domain/room.js';
import { FakeConnection } from '../helpers.js';

function makeRoom(overrides: Partial<Room> = {}): Room {
  return {
    id: '123',
    name: '🍿🍿🍿',
    ownerId: 'owner',
    hosts: ['owner'],
    settings: {
      democracy: true,
      startDelayMs: 1500,
      gracePeriodSec: 0,
      pauseWhenMemberDrops: false,
    },
    passwordHash: null,
    videoUrl: null,
    video: null,
    playerState: { playerStatus: 'INIT', second: 0, timestamp: 0 },
    playback: { epoch: 'test', seq: 0 },
    lastUpdates: new Map(),
    waitedFor: new Map(),
    members: new Map(),
    names: new Map(),
    departed: new Set(),
    ...overrides,
  };
}

describe('room codes and names', () => {
  it('generates three-digit codes across the full range', () => {
    expect(randomRoomId(() => 0)).toBe('100');
    expect(randomRoomId(() => 0.999_999)).toBe('999');
  });

  it('builds names from three emojis', () => {
    expect(randomRoomName(() => 0)).toBe(ROOM_EMOJIS[0].repeat(3));
  });
});

describe('permissions', () => {
  it('lets anyone control playback in democracy mode', () => {
    expect(canControlPlayback(makeRoom(), 'guest')).toBe(true);
  });

  it('restricts playback to hosts when democracy is off', () => {
    const room = makeRoom({
      settings: {
        democracy: false,
        startDelayMs: 1500,
        gracePeriodSec: 0,
        pauseWhenMemberDrops: false,
      },
    });
    expect(canControlPlayback(room, 'guest')).toBe(false);
    expect(canControlPlayback(room, 'owner')).toBe(true);
  });

  it('derives roles', () => {
    const room = makeRoom({ hosts: ['owner', 'former-owner'] });
    expect(roleOf(room, 'owner')).toBe('OWNER');
    expect(roleOf(room, 'former-owner')).toBe('HOST');
    expect(roleOf(room, 'guest')).toBe('PARTICIPANT');
  });
});

describe('currentPlayerState before a scheduled start', () => {
  it('stays at the start position until the start time', () => {
    const state = { playerStatus: 'PLAYING', second: 30, timestamp: 2000 };
    expect(currentPlayerState(state, 1000).second).toBe(30);
    expect(currentPlayerState(state, 3000).second).toBe(31);
  });

  it('keeps the scheduled start time until it has come', () => {
    const state = { playerStatus: 'PLAYING', second: 30, timestamp: 2000 };
    expect(currentPlayerState(state, 1000)).toEqual(state);
  });
});

describe('mergeSettings start delay', () => {
  it('keeps the delay unless patched', () => {
    const base = {
      democracy: true,
      startDelayMs: 1500,
      gracePeriodSec: 0 as const,
      pauseWhenMemberDrops: false,
    };
    expect(mergeSettings(base, { democracy: false }).startDelayMs).toBe(1500);
    expect(mergeSettings(base, { startDelayMs: 0 }).startDelayMs).toBe(0);
  });

  it('keeps the grace period unless patched', () => {
    const base = {
      democracy: true,
      startDelayMs: 1500,
      gracePeriodSec: 30 as const,
      pauseWhenMemberDrops: false,
    };
    expect(mergeSettings(base, { democracy: false }).gracePeriodSec).toBe(30);
    expect(mergeSettings(base, { gracePeriodSec: 0 }).gracePeriodSec).toBe(0);
  });
});

describe('currentPlayerState with speed', () => {
  it('advances a 1.5x video 1.5 seconds per second', () => {
    const state = {
      playerStatus: 'PLAYING',
      second: 10,
      timestamp: 0,
      rate: 1.5,
    };
    expect(currentPlayerState(state, 4000)).toEqual({
      ...state,
      second: 16,
      timestamp: 4000,
    });
  });
});

describe('sameVideo', () => {
  const page = 'https://site.example/series';
  it('tells episodes on one page apart by media file or player frame', () => {
    expect(
      sameVideo(
        { pageUrl: page, mediaKey: 'e1' },
        { pageUrl: page, mediaKey: 'e2' },
      ),
    ).toBe(false);
    expect(
      sameVideo(
        { pageUrl: page, frameUrl: 'f1' },
        { pageUrl: page, frameUrl: 'f1' },
      ),
    ).toBe(true);
    expect(
      sameVideo(
        { pageUrl: page, frameUrl: 'f1' },
        { pageUrl: page, frameUrl: 'f2' },
      ),
    ).toBe(false);
  });
  it('falls back to the page and never matches nothing', () => {
    expect(
      sameVideo({ pageUrl: page }, { pageUrl: page, mediaKey: 'e1' }),
    ).toBe(true);
    expect(sameVideo({ pageUrl: page }, null)).toBe(false);
  });
});

describe('applyVideoUpdate with video info', () => {
  const ep1 = {
    pageUrl: 'https://site.example/s',
    mediaKey: 'https://cdn/e1.mp4',
  };
  const ep2 = {
    pageUrl: 'https://site.example/s',
    mediaKey: 'https://cdn/e2.mp4',
  };

  it('a new episode with a state takes that state', () => {
    const room = makeRoom({ video: ep1 });
    const state = { playerStatus: 'PLAYING', second: 3, timestamp: 9 };
    applyVideoUpdate(room, { video: ep2, playerState: state }, 10);
    expect(room.video).toEqual(ep2);
    expect(room.videoUrl).toBe(ep2.pageUrl);
    expect(room.playerState).toEqual(state);
  });

  it('a new episode without a state starts paused at 0', () => {
    const room = makeRoom({
      video: ep1,
      playerState: { playerStatus: 'PLAYING', second: 50, timestamp: 1 },
    });
    applyVideoUpdate(room, { video: ep2 }, 10);
    expect(room.playerState).toEqual({
      playerStatus: 'PAUSE',
      second: 0,
      timestamp: 10,
    });
  });

  it('the same episode only updates the state', () => {
    const room = makeRoom({ video: ep1 });
    const state = { playerStatus: 'PAUSE', second: 7, timestamp: 9 };
    applyVideoUpdate(
      room,
      { video: { ...ep1, title: 'Ep 1' }, playerState: state },
      10,
    );
    expect(room.video).toEqual({ ...ep1, title: 'Ep 1' });
    expect(room.playerState).toEqual(state);
  });
});

describe('applyVideoUpdate', () => {
  it('replaces the player state', () => {
    const room = makeRoom();
    const state = { playerStatus: 'PLAYING', second: 42, timestamp: 5 };
    applyVideoUpdate(room, { playerState: state }, 10);
    expect(room.playerState).toEqual(state);
  });

  it('resets to a paused state at 0s when the URL changes', () => {
    const room = makeRoom({ videoUrl: 'https://a.example' });
    applyVideoUpdate(
      room,
      {
        videoUrl: 'https://b.example',
        playerState: { playerStatus: 'PLAYING', second: 42, timestamp: 5 },
      },
      10,
    );
    expect(room.videoUrl).toBe('https://b.example');
    expect(room.playerState).toEqual({
      playerStatus: 'PAUSE',
      second: 0,
      timestamp: 10,
    });
  });

  it('keeps the player state when the same URL is sent again', () => {
    const room = makeRoom({ videoUrl: 'https://a.example' });
    const state = { playerStatus: 'PLAYING', second: 3, timestamp: 1 };
    applyVideoUpdate(
      room,
      { videoUrl: 'https://a.example', playerState: state },
      10,
    );
    expect(room.playerState).toEqual(state);
  });
});

describe('mergeSettings', () => {
  it('only overrides provided keys', () => {
    expect(
      mergeSettings(
        {
          democracy: true,
          startDelayMs: 1500,
          gracePeriodSec: 0,
          pauseWhenMemberDrops: false,
        },
        { democracy: false },
      ),
    ).toEqual({
      democracy: false,
      startDelayMs: 1500,
      gracePeriodSec: 0,
      pauseWhenMemberDrops: false,
    });
  });
});

describe('transferOwnership', () => {
  it('promotes the longest-standing member to owner and host', () => {
    const room = makeRoom();
    room.members.set('first', new FakeConnection());
    room.members.set('second', new FakeConnection());
    expect(transferOwnership(room)).toBe('first');
    expect(room.ownerId).toBe('first');
    expect(room.hosts).toEqual(['owner', 'first']);
  });

  it('returns undefined for an empty room', () => {
    expect(transferOwnership(makeRoom())).toBeUndefined();
  });

  it('prefers a connected member to one waiting out a grace period', () => {
    const room = makeRoom();
    const dropped = new FakeConnection();
    dropped.isOpen = false;
    room.members.set('dropped', dropped);
    room.members.set('online', new FakeConnection());
    expect(transferOwnership(room)).toBe('online');

    const alone = makeRoom();
    alone.members.set('dropped', dropped);
    expect(transferOwnership(alone)).toBe('dropped');
  });
});

describe('playback clock', () => {
  const now = 1_700_000_000_000;

  it('extrapolates a playing video and re-stamps it', () => {
    expect(
      currentPlayerState(
        { playerStatus: 'PLAYING', second: 10, timestamp: now - 2_500 },
        now,
      ),
    ).toEqual({ playerStatus: 'PLAYING', second: 12.5, timestamp: now });
  });

  it('leaves a paused video where it is', () => {
    const paused = {
      playerStatus: 'PAUSE',
      second: 10,
      timestamp: now - 9_000,
    };
    expect(currentPlayerState(paused, now)).toBe(paused);
  });

  it('keeps timestamps within the allowed skew and replaces the rest', () => {
    expect(normalizeTimestamp(now - 200, now)).toBe(now - 200);
    // A scheduled start (the room's start delay) may lie up to 5 s ahead.
    expect(normalizeTimestamp(now + 1500, now)).toBe(now + 1500);
    expect(normalizeTimestamp(now + 60_000, now)).toBe(now);
    expect(normalizeTimestamp(now - 60_000, now)).toBe(now);
    expect(normalizeTimestamp(Number.NaN, now)).toBe(now);
  });
});
