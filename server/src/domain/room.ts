import type {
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
  /** Live-only state: never persisted, reset when a room is restored after a restart. */
  videoUrl: string | null;
  /** The episode/video being watched; `videoUrl` mirrors its page URL. */
  video: VideoInfo | null;
  playerState: PlayerState;
  members: Map<string, Connection>;
};

/** Runtime defaults. Migration 002 aligns the database column defaults with these. */
export const DEFAULT_SETTINGS: Readonly<RoomSettings> = {
  democracy: true,
  autoSyncUrl: false,
  startDelayMs: 1500,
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
  if (state.playerStatus !== 'PLAYING') return state;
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
    autoSyncUrl: patch.autoSyncUrl ?? current.autoSyncUrl,
    startDelayMs: patch.startDelayMs ?? current.startDelayMs,
  };
}

/**
 * Hands ownership to the longest-standing remaining member (Map insertion order) and makes
 * them a host. Returns the new owner, or undefined if nobody is left.
 */
export function transferOwnership(room: Room): string | undefined {
  const next = room.members.keys().next();
  if (next.done) return undefined;
  room.ownerId = next.value;
  if (!room.hosts.includes(next.value)) room.hosts.push(next.value);
  return next.value;
}

export function roomMetaMessage(room: Room): ServerMessage {
  return {
    action: 'room-meta-update',
    users: [...room.members.keys()],
    ownerId: room.ownerId,
    hosts: [...room.hosts],
    settings: { ...room.settings },
  };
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
