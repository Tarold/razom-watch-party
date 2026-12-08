import { describe, expect, it } from 'vitest';
import { signRoomToken, verifyRoomToken } from '../../src/domain/room-token.js';

const SECRET = 'a-test-secret-of-some-length';
const claims = { roomId: '777', ownerId: 'alice', hosts: ['alice', 'carol'] };

describe('room tokens', () => {
  it('verifies a token it signed', () => {
    const token = signRoomToken(SECRET, claims);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(verifyRoomToken(SECRET, token, claims)).toBe(true);
  });

  it('ignores host order, duplicates and whether the owner is listed', () => {
    const token = signRoomToken(SECRET, claims);
    for (const hosts of [['carol', 'alice'], ['carol'], ['carol', 'carol']]) {
      expect(verifyRoomToken(SECRET, token, { ...claims, hosts })).toBe(true);
    }
  });

  it('rejects a token for another room, owner or host list', () => {
    const token = signRoomToken(SECRET, claims);
    expect(verifyRoomToken(SECRET, token, { ...claims, roomId: '778' })).toBe(
      false,
    );
    expect(
      verifyRoomToken(SECRET, token, { ...claims, ownerId: 'carol' }),
    ).toBe(false);
    expect(
      verifyRoomToken(SECRET, token, { ...claims, hosts: ['alice'] }),
    ).toBe(false);
    expect(
      verifyRoomToken(SECRET, token, {
        ...claims,
        hosts: ['alice', 'carol', 'mallory'],
      }),
    ).toBe(false);
  });

  it('rejects tokens signed with another secret, altered or malformed', () => {
    const token = signRoomToken(SECRET, claims);
    const other = signRoomToken('another-secret-0123456', claims);
    expect(verifyRoomToken(SECRET, other, claims)).toBe(false);
    const flipped = (token[0] === 'A' ? 'B' : 'A') + token.slice(1);
    expect(verifyRoomToken(SECRET, flipped, claims)).toBe(false);
    expect(verifyRoomToken(SECRET, token.slice(1), claims)).toBe(false);
    expect(verifyRoomToken(SECRET, `${token}A`, claims)).toBe(false);
    expect(verifyRoomToken(SECRET, '', claims)).toBe(false);
    expect(verifyRoomToken(SECRET, 'é'.repeat(22), claims)).toBe(false);
  });

  it('does not confuse ids that only differ in how they would be joined', () => {
    const a = signRoomToken(SECRET, { roomId: '1', ownerId: '23', hosts: [] });
    expect(
      verifyRoomToken(SECRET, a, { roomId: '12', ownerId: '3', hosts: [] }),
    ).toBe(false);
  });
});
