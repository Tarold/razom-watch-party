import { describe, expect, it } from 'vitest';
import { parseClientMessage } from '../../src/protocol.js';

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
