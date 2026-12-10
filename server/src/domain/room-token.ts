import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Signed room tokens. A token attests "room X is owned by O with hosts H": the server hands it
 * to members and accepts it back when a reconnecting client recreates a room the server lost
 * (after a restart: rooms live in memory). It is stateless, so it survives restarts as long as the
 * secret does, and nobody without the secret can mint one for an owner of their choosing.
 */

/** Versioned prefix, so a future token format can never verify as this one. */
const TOKEN_VERSION = 'razom-room-v1';
const TOKEN_VERSION_PASSWORD = 'razom-room-v2';
const ACCESS_VERSION = 'razom-access-v1';
/** base64url of a SHA-256 HMAC is 43 characters; anything longer is rejected unread. */
export const MAX_ROOM_TOKEN_LENGTH = 200;

export type RoomTokenClaims = {
  roomId: string;
  ownerId: string;
  hosts: readonly string[];
  /**
   * The room's password hash, if it has one: signed along, so a room recreated after a
   * restart keeps its password (nobody can drop it from the restore).
   */
  passwordHash?: string | null;
};

/**
 * The owner is always a host, order and duplicates do not matter: the canonical form is the
 * deduplicated, sorted host set including the owner, so a token verifies however the client
 * lists them.
 */
function canonical({
  roomId,
  ownerId,
  hosts,
  passwordHash,
}: RoomTokenClaims): string {
  const hostSet = [...new Set([ownerId, ...hosts])].sort();
  // A room without a password keeps v1, so tokens issued before passwords still verify.
  if (!passwordHash)
    return JSON.stringify([TOKEN_VERSION, roomId, ownerId, hostSet]);
  return JSON.stringify([
    TOKEN_VERSION_PASSWORD,
    roomId,
    ownerId,
    hostSet,
    passwordHash,
  ]);
}

export function signRoomToken(secret: string, claims: RoomTokenClaims): string {
  return createHmac('sha256', secret)
    .update(canonical(claims))
    .digest('base64url');
}

function verify(expectedToken: string, token: string): boolean {
  if (token.length === 0 || token.length > MAX_ROOM_TOKEN_LENGTH) return false;
  const expected = Buffer.from(expectedToken, 'utf8');
  const actual = Buffer.from(token, 'utf8');
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

/**
 * An access token says "you got into room X while its password was H": members send it back
 * on a later join instead of the password, so the extension never stores the password. A new
 * password (a new H) voids every old token.
 */
export function signAccessToken(
  secret: string,
  roomId: string,
  passwordHash: string,
): string {
  return createHmac('sha256', secret)
    .update(JSON.stringify([ACCESS_VERSION, roomId, passwordHash]))
    .digest('base64url');
}

export function verifyAccessToken(
  secret: string,
  token: string,
  roomId: string,
  passwordHash: string,
): boolean {
  return verify(signAccessToken(secret, roomId, passwordHash), token);
}

export function verifyRoomToken(
  secret: string,
  token: string,
  claims: RoomTokenClaims,
): boolean {
  return verify(signRoomToken(secret, claims), token);
}
