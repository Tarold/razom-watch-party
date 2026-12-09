import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Signed room tokens. A token attests "room X is owned by O with hosts H": the server hands it
 * to members and accepts it back when a reconnecting client recreates a room the server lost
 * (after a restart: rooms live in memory). It is stateless, so it survives restarts as long as the
 * secret does, and nobody without the secret can mint one for an owner of their choosing.
 */

/** Versioned prefix, so a future token format can never verify as this one. */
const TOKEN_VERSION = 'razom-room-v1';
/** base64url of a SHA-256 HMAC is 43 characters; anything longer is rejected unread. */
export const MAX_ROOM_TOKEN_LENGTH = 200;

export type RoomTokenClaims = {
  roomId: string;
  ownerId: string;
  hosts: readonly string[];
};

/**
 * The owner is always a host, order and duplicates do not matter: the canonical form is the
 * deduplicated, sorted host set including the owner, so a token verifies however the client
 * lists them.
 */
function canonical({ roomId, ownerId, hosts }: RoomTokenClaims): string {
  const hostSet = [...new Set([ownerId, ...hosts])].sort();
  return JSON.stringify([TOKEN_VERSION, roomId, ownerId, hostSet]);
}

export function signRoomToken(secret: string, claims: RoomTokenClaims): string {
  return createHmac('sha256', secret)
    .update(canonical(claims))
    .digest('base64url');
}

export function verifyRoomToken(
  secret: string,
  token: string,
  claims: RoomTokenClaims,
): boolean {
  if (token.length === 0 || token.length > MAX_ROOM_TOKEN_LENGTH) return false;
  const expected = Buffer.from(signRoomToken(secret, claims), 'utf8');
  const actual = Buffer.from(token, 'utf8');
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}
