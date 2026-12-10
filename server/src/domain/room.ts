import { randomUUID } from 'node:crypto';
import type {
  PlaybackVersion,
  PlayerState,
  RoomSettings,
  ServerMessage,
  SettingsPatch,
  VideoInfo,
} from '../protocol.js';

/** A live client socket, abstracted so room logic can be tested without `ws`. */
export interface Connection {
  readonly isOpen: boolean;
  send(message: ServerMessage): void;
}

export type MemberRole = 'OWNER' | 'HOST' | 'PARTICIPANT';

export type Room = {
  id: string;
  name: string;
  ownerId: string;
  /** Users allowed to control playback when democracy mode is off. */
  hosts: string[];
  settings: RoomSettings;
  /** Salted scrypt hash of the room's password (domain/password.ts), null for an open room. */
  passwordHash: string | null;
  /** Live-only state: never persisted, reset when a room is restored after a restart. */
  videoUrl: string | null;
  /** The episode/video being watched; `videoUrl` mirrors its page URL. */
  video: VideoInfo | null;
  playerState: PlayerState;
  /** Live only: counts member-made playback changes (see playbackVersionSchema). */
  playback: PlaybackVersion;
  /**
   * Live only, per member: their last applied playback update (the `seq` it was applied at,
   * and whether it was a real change), and the `seq` of their last real change (null if none).
   * See missedUpdateSince and changedByOthersSince.
   */
  lastUpdates: Map<
    string,
    { seq: number; counted: boolean; countedSeq: number | null }
  >;
  /**
   * Live only, per member: the `srv` of the last server pause/resume for a wait that waited
   * for them (see recordServerUpdate and changedByOthersSince).
   */
  waitedFor: Map<string, number>;
  members: Map<string, Connection>;
  /** Display names by user id; kept after a member leaves, for "… is back". Live only. */
  names: Map<string, string>;
  /** Members who left while the room lived on: their next join is announced as a return. */
  departed: Set<string>;
};

/** Runtime defaults for a new room. */
export const DEFAULT_SETTINGS: Readonly<RoomSettings> = {
  democracy: true,
  startDelayMs: 1500,
  gracePeriodSec: 0,
  pauseWhenMemberDrops: false,
};

export const ROOM_EMOJIS = [
  '🍿',
  '🎬',
  '🍕',
  '🚀',
  '🐱',
  '🌵',
  '👻',
  '👾',
  '📀',
  '📺',
] as const;

const ROOM_NAME_LENGTH = 3;
const MIN_ROOM_ID = 100;
const ROOM_ID_RANGE = 900; // three-digit codes: 100-999

export function randomRoomId(random: () => number): string {
  return String(Math.floor(random() * ROOM_ID_RANGE) + MIN_ROOM_ID);
}

export function randomRoomName(random: () => number): string {
  return Array.from(
    { length: ROOM_NAME_LENGTH },
    () => ROOM_EMOJIS[Math.floor(random() * ROOM_EMOJIS.length)],
  ).join('');
}

/** Positions this close count as the same place (the extension's SEEK_THRESHOLD_S). */
export const SAME_POSITION_TOLERANCE_S = 1;

/** Where `state` is at `t`: a playing state moves on from its timestamp; a future start holds. */
function positionAt(state: PlayerState, t: number): number {
  if (state.playerStatus !== 'PLAYING' || t <= state.timestamp)
    return state.second;
  return state.second + ((t - state.timestamp) / 1000) * (state.rate ?? 1);
}

/**
 * Whether `b`, received at `now`, is the same playback as `a`: same status and speed, and
 * at the same place both now and once both have started (a start scheduled ahead holds its
 * position until then, so a seek that only shows up as a later start still counts). A member
 * re-sending what the room already does (a reloaded page reporting its player, a player
 * echoing a state it was given) is not a change.
 */
export function samePlayback(
  a: PlayerState,
  b: PlayerState,
  now: number,
): boolean {
  if (a.playerStatus !== b.playerStatus) return false;
  if ((a.rate ?? 1) !== (b.rate ?? 1)) return false;
  const later = Math.max(now, a.timestamp, b.timestamp);
  return [now, later].every(
    (t) =>
      Math.abs(positionAt(a, t) - positionAt(b, t)) <=
      SAME_POSITION_TOLERANCE_S,
  );
}

/**
 * Records a member's applied playback update. A real change (`counted`) gets a new version;
 * every update, counted or not, is remembered per member with the version it was applied at,
 * and with the version of their last real change (see missedUpdateSince and
 * changedByOthersSince). One entry per member, so nothing is ever too old to tell.
 */
export function recordPlaybackUpdate(
  room: Room,
  userId: string,
  counted: boolean,
): void {
  if (counted) room.playback = { ...room.playback, seq: room.playback.seq + 1 };
  const countedSeq = counted
    ? room.playback.seq
    : (room.lastUpdates.get(userId)?.countedSeq ?? null);
  room.lastUpdates.set(userId, { seq: room.playback.seq, counted, countedSeq });
}

/**
 * Records the server's own playback change (a pause or resume for a wait for `users`): not a
 * member change, so not in `seq`, but counted in the version's `srv`, so a member's update
 * based on a version from before it can be told apart; remembered per member it waited for
 * (see changedByOthersSince and missedUpdateSince).
 */
export function recordServerUpdate(room: Room, users: string[]): void {
  const srv = (room.playback.srv ?? 0) + 1;
  room.playback = { ...room.playback, srv };
  for (const user of users) room.waitedFor.set(user, srv);
}

/**
 * Whether the sender of an update based on `base` may have missed another member's update,
 * or a server pause/resume for a wait, that reached its player after it acted: any update by
 * someone else, counted or not (an uncounted one is still relayed and applied). An uncounted
 * member update made at `base` itself may have come before or after the sender's view of it:
 * it counts as missed, which only costs the sender a state it already has.
 */
export function missedUpdateSince(
  room: Room,
  base: PlaybackVersion,
  userId: string,
): boolean {
  if (base.epoch !== room.playback.epoch) {
    return room.lastUpdates.size > 0 || (room.playback.srv ?? 0) > 0;
  }
  if ((room.playback.srv ?? 0) > (base.srv ?? 0)) return true;
  for (const [other, update] of room.lastUpdates) {
    if (other === userId) continue;
    if (update.counted ? update.seq > base.seq : update.seq >= base.seq)
      return true;
  }
  return false;
}

/**
 * Whether the room's playback changed after version `base` (the room state `userId` had seen
 * when it acted) other than by `userId`: a member's change, or a server pause/resume for a
 * wait for someone else (one only for `userId` itself, who dropped and came back, does not
 * count). Exact however long ago `base` is: each member's last real change and last wait are
 * kept. Another room instance with changes is unknowable and counts as changed; a room instance
 * new since `base` with no change yet (restored after a restart) counts as unchanged: its state
 * is the one a member restored, and the client compares positions itself in that case.
 */
export function changedByOthersSince(
  room: Room,
  base: PlaybackVersion,
  userId: string,
): boolean {
  if (base.epoch !== room.playback.epoch) {
    return room.playback.seq > 0 || (room.playback.srv ?? 0) > 0;
  }
  for (const [other, update] of room.lastUpdates) {
    if (other === userId) continue;
    if (update.countedSeq !== null && update.countedSeq > base.seq) return true;
  }
  const baseSrv = base.srv ?? 0;
  for (const [other, srv] of room.waitedFor) {
    if (other !== userId && srv > baseSrv) return true;
  }
  return false;
}

/** A fresh playback version for a room instance new to this server's memory. */
export function newPlaybackVersion(): PlaybackVersion {
  return { epoch: randomUUID(), seq: 0 };
}

export function initialPlayerState(now: number): PlayerState {
  return { playerStatus: 'INIT', second: 0, timestamp: now };
}

/**
 * Clients stamp playback events with their estimate of the server clock. Anything outside
 * this window (a client without clock sync, a skewed clock) is replaced by the receive time.
 */
export const MAX_TIMESTAMP_SKEW_MS = 10_000;

/** A play/seek may be scheduled this far ahead (the room's start delay), but no further. */
export const MAX_START_DELAY_MS = 5_000;

export function normalizeTimestamp(timestamp: number, now: number): number {
  if (!Number.isFinite(timestamp)) return now;
  if (
    timestamp - now > MAX_START_DELAY_MS ||
    now - timestamp > MAX_TIMESTAMP_SKEW_MS
  ) {
    return now;
  }
  return timestamp;
}

/**
 * The state as of `now`: a playing video has moved on since its last event, so its position
 * is extrapolated and re-stamped. Late joiners get where the room is, not where it was.
 */
export function currentPlayerState(
  state: PlayerState,
  now: number,
): PlayerState {
  // Paused, or a start scheduled for everyone that is still ahead: keep it as it is.
  if (state.playerStatus !== 'PLAYING' || state.timestamp >= now) return state;
  const elapsed = Math.max(0, now - state.timestamp) / 1000;
  const rate = state.rate ?? 1;
  return { ...state, second: state.second + elapsed * rate, timestamp: now };
}

export function canControlPlayback(room: Room, userId: string): boolean {
  return room.settings.democracy || room.hosts.includes(userId);
}

export function canChangeSettings(room: Room, userId: string): boolean {
  return room.ownerId === userId;
}

export function roleOf(room: Room, userId: string): MemberRole {
  if (room.ownerId === userId) return 'OWNER';
  return room.hosts.includes(userId) ? 'HOST' : 'PARTICIPANT';
}

/**
 * Whether two descriptions point at the same video. Series sites keep one page URL for every
 * episode, so the player frame and the media file decide; the page only when nothing else is known.
 */
export function sameVideo(
  a: VideoInfo | null | undefined,
  b: VideoInfo | null | undefined,
): boolean {
  if (!a || !b) return false;
  // One player page per episode: different players are different videos.
  if (a.frameUrl && b.frameUrl && a.frameUrl !== b.frameUrl) return false;
  if (a.mediaKey && b.mediaKey) return a.mediaKey === b.mediaKey;
  if (a.frameUrl && b.frameUrl) return true;
  return a.pageUrl === b.pageUrl;
}

/**
 * Applies a playback update. A new video URL resets the player to a paused state at 0s,
 * taking precedence over any player state sent in the same update.
 */
export function applyVideoUpdate(
  room: Room,
  update: {
    playerState?: PlayerState | undefined;
    videoUrl?: string | undefined;
    video?: VideoInfo | undefined;
  },
  now: number,
): void {
  const playerState = update.playerState
    ? {
        ...update.playerState,
        timestamp: normalizeTimestamp(update.playerState.timestamp, now),
      }
    : undefined;
  if (update.video) {
    if (!sameVideo(update.video, room.video)) {
      // A new episode: the sender's state describes it; without one, start it paused at 0.
      room.video = update.video;
      room.videoUrl = update.video.pageUrl;
      room.playerState = playerState ?? {
        playerStatus: 'PAUSE',
        second: 0,
        timestamp: now,
      };
      return;
    }
    room.video = { ...room.video, ...update.video };
  }
  if (playerState) room.playerState = playerState;
  if (update.videoUrl && update.videoUrl !== room.videoUrl) {
    room.videoUrl = update.videoUrl;
    room.video = null;
    room.playerState = { playerStatus: 'PAUSE', second: 0, timestamp: now };
  }
}

export function mergeSettings(
  current: RoomSettings,
  patch: SettingsPatch,
): RoomSettings {
  return {
    democracy: patch.democracy ?? current.democracy,
    startDelayMs: patch.startDelayMs ?? current.startDelayMs,
    gracePeriodSec: patch.gracePeriodSec ?? current.gracePeriodSec,
    pauseWhenMemberDrops:
      patch.pauseWhenMemberDrops ?? current.pauseWhenMemberDrops,
  };
}

/**
 * Hands ownership to the longest-standing remaining member (Map insertion order) and makes
 * them a host. A member still connected goes before one whose connection dropped and who is
 * only kept during the grace period. Returns the new owner, or undefined if nobody is left.
 */
export function transferOwnership(room: Room): string | undefined {
  let next: string | undefined;
  for (const [userId, connection] of room.members) {
    next ??= userId;
    if (connection.isOpen) {
      next = userId;
      break;
    }
  }
  if (next === undefined) return undefined;
  room.ownerId = next;
  if (!room.hosts.includes(next)) room.hosts.push(next);
  return next;
}

export function roomMetaMessage(room: Room): ServerMessage {
  return {
    action: 'room-meta-update',
    users: [...room.members.keys()],
    ownerId: room.ownerId,
    hosts: [...room.hosts],
    settings: { ...room.settings },
    hasPassword: room.passwordHash !== null,
  };
}

export function memberMessage(
  room: Room,
  action: 'member-left' | 'member-returned',
  userId: string,
): ServerMessage {
  return { action, userId, displayName: room.names.get(userId) ?? null };
}

export function broadcast(
  room: Room,
  message: ServerMessage,
  exclude?: Connection,
): void {
  for (const connection of room.members.values()) {
    if (connection !== exclude && connection.isOpen) connection.send(message);
  }
}
