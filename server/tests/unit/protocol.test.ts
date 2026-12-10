import { describe, expect, it } from 'vitest';
import {
  parseClientMessage,
  playbackVersionSchema,
} from '../../src/protocol.js';

describe('parseClientMessage', () => {
  it('accepts create-room as sent by the extension', () => {
    const result = parseClientMessage(
      JSON.stringify({
        action: 'create-room',
        userId: 'user_1',
        payload: { url: 'https://x.example' },
      }),
    );
    expect(result).toEqual({
      ok: true,
      message: {
        action: 'create-room',
        userId: 'user_1',
        payload: { url: 'https://x.example' },
      },
    });
  });

  it('only lets a web page be the video members will open', () => {
    const update = (video: unknown, videoUrl?: unknown) =>
      parseClientMessage(
        JSON.stringify({
          action: 'video-update',
          userId: 'user_1',
          roomId: 'r',
          payload: { video, videoUrl },
        }),
      ).ok;
    expect(update({ pageUrl: 'https://site.ua/ep/1' })).toBe(true);
    expect(update({ pageUrl: 'http://site.ua/ep/1' })).toBe(true);
    for (const bad of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,<b>hi</b>',
      'chrome://settings',
      'not a url',
    ]) {
      expect(update({ pageUrl: bad })).toBe(false);
      expect(update({ pageUrl: 'https://site.ua/' }, bad)).toBe(false);
    }
  });

  it('drops a non-web page from create-room and from a restore instead of refusing', () => {
    const created = parseClientMessage(
      JSON.stringify({
        action: 'create-room',
        userId: 'user_1',
        payload: { url: 'chrome://newtab/' },
      }),
    );
    expect(
      created.ok &&
        created.message.action === 'create-room' &&
        created.message.payload?.url,
    ).toBe(undefined);
    const joined = parseClientMessage(
      JSON.stringify({
        action: 'join-room',
        userId: 'user_1',
        roomId: 'r',
        restore: {
          videoUrl: 'chrome://newtab/',
          video: { pageUrl: 'chrome://newtab/' },
        },
      }),
    );
    expect(joined.ok).toBe(true);
    if (joined.ok && joined.message.action === 'join-room') {
      expect(joined.message.restore?.videoUrl).toBeUndefined();
      expect(joined.message.restore?.video).toBeUndefined();
    }
  });

  it('trims a display name, drops a blank one and caps its length', () => {
    const join = (displayName: unknown) =>
      parseClientMessage(
        JSON.stringify({
          action: 'join-room',
          userId: 'u',
          roomId: '123',
          displayName,
        }),
      );
    const nameOf = (r: ReturnType<typeof parseClientMessage>) =>
      r.ok && r.message.action === 'join-room'
        ? r.message.displayName
        : 'rejected';
    expect(nameOf(join('  Olya '))).toBe('Olya');
    expect(nameOf(join('   '))).toBeUndefined();
    expect(nameOf(join('x'.repeat(40)))).toBe('x'.repeat(32));
    expect(nameOf(join(42))).toBe('rejected');
    expect(nameOf(join('x'.repeat(201)))).toBe('rejected');
  });

  it('accepts video-update with a player state', () => {
    const result = parseClientMessage(
      JSON.stringify({
        action: 'video-update',
        userId: 'user_1',
        roomId: '123',
        payload: {
          playerState: { playerStatus: 'PLAYING', second: 1.5, timestamp: 1 },
        },
      }),
    );
    expect(result.ok).toBe(true);
  });

  it('accepts a playback speed and rejects an absurd one', () => {
    const msg = (rate: number) =>
      JSON.stringify({
        action: 'video-update',
        userId: 'u',
        roomId: '123',
        payload: {
          playerState: {
            playerStatus: 'PLAYING',
            second: 1,
            timestamp: 1,
            rate,
          },
        },
      });
    expect(parseClientMessage(msg(1.5)).ok).toBe(true);
    expect(parseClientMessage(msg(100)).ok).toBe(false);
  });

  it('bounds the start delay setting', () => {
    const msg = (startDelayMs: number) =>
      JSON.stringify({
        action: 'update-settings',
        userId: 'u',
        roomId: '123',
        payload: { settings: { startDelayMs } },
      });
    expect(parseClientMessage(msg(1500)).ok).toBe(true);
    expect(parseClientMessage(msg(60_000)).ok).toBe(false);
  });

  it('accepts buffering only as a boolean for a room', () => {
    const msg = (payload: unknown, roomId: unknown = '123') =>
      JSON.stringify({ action: 'buffering', userId: 'u', roomId, payload });
    for (const ok of [true, false])
      expect(parseClientMessage(msg({ buffering: ok })).ok).toBe(true);
    for (const bad of [1, 'true', null, undefined])
      expect(parseClientMessage(msg({ buffering: bad })).ok).toBe(false);
    expect(parseClientMessage(msg(undefined)).ok).toBe(false);
    expect(parseClientMessage(msg({ buffering: true }, null)).ok).toBe(false);
  });

  it('accepts a point only as fractions of the picture, in a room', () => {
    const msg = (payload: unknown, roomId: unknown = '123') =>
      JSON.stringify({ action: 'point', userId: 'u', roomId, payload });
    for (const [x, y] of [
      [0, 0],
      [1, 1],
      [0.25, 0.75],
    ])
      expect(parseClientMessage(msg({ x, y })).ok).toBe(true);
    for (const bad of [
      { x: -0.1, y: 0.5 },
      { x: 0.5, y: 1.2 },
      { x: '0.5', y: 0.5 },
      { x: 0.5 },
      undefined,
    ])
      expect(parseClientMessage(msg(bad)).ok).toBe(false);
    expect(parseClientMessage(msg({ x: 0.5, y: 0.5 }, null)).ok).toBe(false);
  });

  it('accepts only the offered grace periods', () => {
    const msg = (gracePeriodSec: unknown) =>
      JSON.stringify({
        action: 'update-settings',
        userId: 'u',
        roomId: '123',
        payload: { settings: { gracePeriodSec } },
      });
    for (const ok of [0, 10, 30, 60])
      expect(parseClientMessage(msg(ok)).ok).toBe(true);
    for (const bad of [5, 15, 61, 120, -10, 10.5, '10', null])
      expect(parseClientMessage(msg(bad)).ok).toBe(false);
  });

  it('accepts pauseWhenMemberDrops only as a boolean', () => {
    const msg = (pauseWhenMemberDrops: unknown) =>
      JSON.stringify({
        action: 'update-settings',
        userId: 'u',
        roomId: '123',
        payload: { settings: { pauseWhenMemberDrops } },
      });
    for (const ok of [true, false])
      expect(parseClientMessage(msg(ok)).ok).toBe(true);
    for (const bad of [1, 'true', null])
      expect(parseClientMessage(msg(bad)).ok).toBe(false);
  });

  it('strips unknown settings keys', () => {
    const result = parseClientMessage(
      JSON.stringify({
        action: 'update-settings',
        userId: 'u',
        roomId: '123',
        payload: { settings: { democracy: false, isAdmin: true } },
      }),
    );
    expect(result.ok && result.message.action === 'update-settings').toBe(true);
    if (result.ok && result.message.action === 'update-settings') {
      expect(result.message.payload.settings).toEqual({ democracy: false });
    }
  });

  it('rejects invalid JSON', () => {
    expect(parseClientMessage('{nope')).toEqual({
      ok: false,
      error: 'Invalid JSON',
    });
  });

  it.each([
    ['unknown action', { action: 'hack', userId: 'u' }],
    ['missing userId', { action: 'join-room', roomId: '123' }],
    ['missing roomId', { action: 'join-room', userId: 'u' }],
    [
      'negative position',
      {
        action: 'video-update',
        userId: 'u',
        roomId: '123',
        payload: {
          playerState: { playerStatus: 'PLAYING', second: -1, timestamp: 1 },
        },
      },
    ],
    ['oversized userId', { action: 'leave-room', userId: 'u'.repeat(51) }],
  ])('rejects %s', (_name, message) => {
    const result = parseClientMessage(JSON.stringify(message));
    expect(result.ok).toBe(false);
  });

  it('accepts ping and join-room with restore data', () => {
    expect(
      parseClientMessage(
        JSON.stringify({ action: 'ping', userId: 'u1', clientTime: 123 }),
      ),
    ).toEqual({
      ok: true,
      message: { action: 'ping', userId: 'u1', clientTime: 123 },
    });
    const join = parseClientMessage(
      JSON.stringify({
        action: 'join-room',
        userId: 'u1',
        roomId: '555',
        restore: {
          ownerId: 'u2',
          settings: { democracy: false },
          playerState: { playerStatus: 'PAUSE', second: 4, timestamp: 1 },
          roomToken: 'abc_-123',
        },
      }),
    );
    expect(join.ok).toBe(true);
  });

  it('rejects an oversized room token', () => {
    const join = parseClientMessage(
      JSON.stringify({
        action: 'join-room',
        userId: 'u1',
        roomId: '555',
        restore: { roomToken: 't'.repeat(201) },
      }),
    );
    expect(join.ok).toBe(false);
  });
});

describe('playbackVersionSchema', () => {
  it('accepts an epoch and a non-negative whole count, nothing else', () => {
    expect(
      playbackVersionSchema.safeParse({ epoch: 'e', seq: 0 }).success,
    ).toBe(true);
    expect(playbackVersionSchema.safeParse({ epoch: '', seq: 0 }).success).toBe(
      false,
    );
    expect(
      playbackVersionSchema.safeParse({ epoch: 'e', seq: -1 }).success,
    ).toBe(false);
    expect(
      playbackVersionSchema.safeParse({ epoch: 'e', seq: 1.5 }).success,
    ).toBe(false);
    expect(playbackVersionSchema.safeParse({ seq: 1 }).success).toBe(false);
  });
});
