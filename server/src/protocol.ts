/**
 * WebSocket protocol shared with the Chrome extension (extension/service_worker.js).
 * Message names and shapes must stay backwards compatible with the published extension.
 */
import { z } from 'zod';
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  PASSWORD_HASH_PATTERN,
} from './domain/password.js';
import { MAX_ROOM_TOKEN_LENGTH } from './domain/room-token.js';

const MAX_ID_LENGTH = 50;
const MAX_URL_LENGTH = 4096;

export const userIdSchema = z.string().min(1).max(MAX_ID_LENGTH);
const roomIdSchema = z.string().min(1).max(MAX_ID_LENGTH);
const urlSchema = z.string().min(1).max(MAX_URL_LENGTH);

/** An http(s) URL: the room never carries javascript:, file:, data: or chrome: pages. */
export function isWebUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

/** A page members' browsers will open: refused unless it is a web page. */
const webUrlSchema = urlSchema.refine(isWebUrl, {
  message: 'Expected an http(s) URL',
});

/**
 * `schema`'s value, or undefined when it does not fit: for what a client only remembers (a
 * room's start page, its video at a reconnect), where older extensions may hold a non-web page
 * such as chrome://newtab. Dropping it keeps them in their room; nobody is sent there.
 */
function dropUnless<T extends z.ZodType>(schema: T) {
  return z.unknown().transform((value): z.output<T> | undefined => {
    const result = schema.safeParse(value);
    return result.success ? result.data : undefined;
  });
}

export const playerStateSchema = z.object({
  playerStatus: z.string().min(1).max(32), // 'INIT' | 'PAUSE' | 'PLAYING'
  second: z.number().nonnegative(),
  timestamp: z.number(),
  /** Playback speed (1 = normal); positions advance `rate` seconds per second. */
  rate: z.number().min(0.0625).max(16).optional(),
});

/**
 * Which member-made playback state a room is at: `seq` counts the members' play/pause/seek/
 * speed/video changes since the room came into this server's memory; `epoch` is new for every
 * such room instance (create, load from storage, recreate after a restart), so a version seen
 * before a restart never matches one after it. The server's own pause and resume for a wait
 * (members dropped or buffering) do not count. Clients compare it after a reconnect to tell
 * whether anyone changed the room while they were away.
 */
export const playbackVersionSchema = z.object({
  epoch: z.string().min(1).max(64),
  seq: z.number().int().nonnegative(),
  /**
   * Counts the server's own pauses and resumes for a wait (left out while 0). Not a member
   * change, so not in `seq`, but the server tells from it whether a member's `baseVersion`
   * predates one (see video-update `ifUnchanged`). Clients pass it back as they got it.
   */
  srv: z.number().int().nonnegative().optional(),
});

export const settingsPatchSchema = z.object({
  democracy: z.boolean().optional(),
  /** Play/seek take effect this long after they are sent, for everyone (0 = immediately). */
  startDelayMs: z.number().int().min(0).max(5000).optional(),
  /**
   * How long a member whose connection dropped still counts as present, so a quick reconnect
   * is not announced as leaving and returning (0 = announced at once).
   */
  gracePeriodSec: z
    .union([z.literal(0), z.literal(10), z.literal(30), z.literal(60)])
    .optional(),
  /**
   * Pause the room while a member whose connection dropped is away (once the grace period is
   * over), and resume with the start delay when they are back. Also waits for a member who is
   * buffering, at most 15 s (see RoomService.setBuffering). Host-only rooms: hosts only.
   */
  pauseWhenMemberDrops: z.boolean().optional(),
});

/**
 * Which video the room is watching. On many sites the page URL is the same for every episode,
 * so the player frame and the media file identify it; any of them may be missing.
 */
export const videoInfoSchema = z.object({
  pageUrl: webUrlSchema,
  frameUrl: urlSchema.nullish(),
  mediaKey: urlSchema.nullish(),
  title: z.string().max(300).nullish(),
});

/** A room password as typed; the server only ever keeps its hash (domain/password.ts). */
export const passwordSchema = z
  .string()
  .min(MIN_PASSWORD_LENGTH)
  .max(MAX_PASSWORD_LENGTH);
const passwordHashSchema = z.string().regex(PASSWORD_HASH_PATTERN);
/** An access token (domain/room-token.ts): proof of an earlier join, instead of the password. */
const accessTokenSchema = z.string().min(1).max(MAX_ROOM_TOKEN_LENGTH);

/**
 * What a reconnecting client remembers about its room. If the server restarted and lost the
 * room, it is recreated from this, so the session continues with the same code.
 */
export const roomRestoreSchema = z.object({
  roomName: z.string().min(1).max(64).optional(),
  ownerId: userIdSchema.optional(),
  hosts: z.array(userIdSchema).max(100).optional(),
  settings: settingsPatchSchema.optional(),
  videoUrl: dropUnless(webUrlSchema).optional(),
  video: dropUnless(videoInfoSchema).optional(),
  playerState: playerStateSchema.optional(),
  /**
   * The last `roomToken` the server sent (newer clients). It proves `ownerId`/`hosts`, so a
   * client cannot make itself owner by recreating a room; see domain/room-token.ts.
   */
  roomToken: z.string().min(1).max(MAX_ROOM_TOKEN_LENGTH).optional(),
  /** The room's password hash, as the server sent it; covered by `roomToken`. */
  passwordHash: passwordHashSchema.optional(),
});

const base = { userId: userIdSchema };

/** How a member is shown to the others ("Olya is back"); blank means none. */
export const MAX_DISPLAY_NAME_LENGTH = 32;
const displayNameSchema = z
  .string()
  .max(200)
  .transform(
    (name) => name.trim().slice(0, MAX_DISPLAY_NAME_LENGTH) || undefined,
  )
  .optional();

export const clientMessageSchema = z.discriminatedUnion('action', [
  z.object({
    ...base,
    action: z.literal('create-room'),
    roomId: z.unknown().optional(), // the extension sends `roomId: undefined`
    payload: z.object({ url: dropUnless(webUrlSchema).optional() }).nullish(),
    displayName: displayNameSchema,
    /** Locks the new room with a password (newer clients). */
    password: passwordSchema.optional(),
  }),
  z.object({
    ...base,
    action: z.literal('join-room'),
    roomId: roomIdSchema,
    restore: roomRestoreSchema.optional(),
    displayName: displayNameSchema,
    /** For a room with a password: the password, or an access token from an earlier join. */
    password: z.string().max(MAX_PASSWORD_LENGTH).optional(),
    accessToken: accessTokenSchema.optional(),
  }),
  /** Clock sync and keep-alive: answered with `pong` carrying the server time. */
  z.object({
    ...base,
    action: z.literal('ping'),
    clientTime: z.number(),
  }),
  z.object({
    ...base,
    action: z.literal('leave-room'),
    roomId: roomIdSchema.nullish(),
  }),
  z.object({ ...base, action: z.literal('get-state'), roomId: roomIdSchema }),
  z.object({
    ...base,
    action: z.literal('video-update'),
    roomId: roomIdSchema,
    payload: z.object({
      playerState: playerStateSchema.optional(),
      videoUrl: webUrlSchema.optional(),
      video: videoInfoSchema.optional(),
      /** The room's playback version the sender had seen when it acted (newer clients). */
      baseVersion: playbackVersionSchema.optional(),
      /** Apply only if nobody else changed the room since `baseVersion` (an offline action). */
      ifUnchanged: z.boolean().optional(),
      /** The sender's number for this update: echoed in its ack (newer clients). */
      updateId: z.number().int().nonnegative().optional(),
    }),
  }),
  /** Our player buffered for over 1.5 s (true), or plays again (false). */
  z.object({
    ...base,
    action: z.literal('buffering'),
    roomId: roomIdSchema,
    payload: z.object({ buffering: z.boolean() }),
  }),
  /**
   * A ping on the video ("look here"): a point on the video picture itself, as a fraction of
   * its width (`x`) and height (`y`) from the top left, so it lands on the same spot of the
   * picture for everyone whatever the size of their player (fullscreen, letterboxing).
   */
  z.object({
    ...base,
    action: z.literal('point'),
    roomId: roomIdSchema,
    payload: z.object({
      x: z.number().min(0).max(1),
      y: z.number().min(0).max(1),
    }),
  }),
  z.object({
    ...base,
    action: z.literal('update-settings'),
    roomId: roomIdSchema,
    payload: z.object({ settings: settingsPatchSchema.optional() }),
  }),
  /** The owner sets, changes (a password) or removes (null) the room's password. */
  z.object({
    ...base,
    action: z.literal('set-password'),
    roomId: roomIdSchema,
    payload: z.object({ password: passwordSchema.nullable() }),
  }),
]);

export type ClientMessage = z.infer<typeof clientMessageSchema>;
export type PlayerState = z.infer<typeof playerStateSchema>;
export type PlaybackVersion = z.infer<typeof playbackVersionSchema>;
export type SettingsPatch = z.infer<typeof settingsPatchSchema>;
export type RoomRestore = z.infer<typeof roomRestoreSchema>;
export type VideoInfo = z.infer<typeof videoInfoSchema>;

export type GracePeriodSec = NonNullable<SettingsPatch['gracePeriodSec']>;

export type RoomSettings = {
  democracy: boolean;
  startDelayMs: number;
  gracePeriodSec: GracePeriodSec;
  pauseWhenMemberDrops: boolean;
};

export type ServerMessage =
  | {
      action: 'joined';
      roomId: string;
      roomName: string;
      isOwner: boolean;
      settings: RoomSettings;
      videoUrl: string | null;
      video: VideoInfo | null;
      /** Signed owner/hosts attestation to send back in `restore.roomToken` (newer clients). */
      roomToken?: string;
      hasPassword: boolean;
      /** With a password: its hash, to send back in `restore.passwordHash`. */
      passwordHash?: string;
      /** With a password: send it back as `accessToken` on later joins (not the password). */
      accessToken?: string;
      /**
       * This server acks every video-update with its `updateId` and checks `baseVersion` /
       * `ifUnchanged` (see video-update-ack). Older servers leave it out.
       */
      acksUpdates: true;
      /** This server passes `point` on as member-point. Older servers leave it out. */
      points?: true;
    }
  | {
      action: 'sync-video';
      state: PlayerState;
      videoUrl: string | null;
      video: VideoInfo | null;
      /** userId of whoever caused the change, or 'server' for a direct get-state reply. */
      initiatorId: string;
      /** Server clock when this was sent; `state.timestamp` is on the same clock. */
      serverTime: number;
      /** The room's playback version after this state (see playbackVersionSchema). */
      version: PlaybackVersion;
    }
  /**
   * Sent only to the member whose video-update this answers: exactly one per video-update, in
   * order, with the update's `updateId` if it had one. `applied: false` with `reason`:
   * - 'refused': may not control playback; the room's state follows as a sync-video.
   * - 'changed': `ifUnchanged` and someone else changed the room since `baseVersion`; the
   *   room's state follows as a sync-video.
   * `state`/`version`: the room's after it (the version counts the change only if it changed
   * the playback; see playbackVersionSchema). After an applied update whose sender had missed
   * someone else's change, the room's state follows as a sync-video too.
   */
  | {
      action: 'video-update-ack';
      applied: boolean;
      reason?: 'refused' | 'changed';
      updateId?: number;
      state: PlayerState;
      videoUrl: string | null;
      video: VideoInfo | null;
      version: PlaybackVersion;
      serverTime: number;
    }
  /**
   * The ack of a video-update that never reached a room: from a socket not in that room
   * (still joining, or left), for a room gone, or a message that failed validation.
   */
  | {
      action: 'video-update-ack';
      applied: false;
      reason: 'notInRoom' | 'invalid';
      updateId?: number;
      serverTime: number;
    }
  | { action: 'pong'; clientTime: number; serverTime: number }
  /**
   * Sent to the other members when someone's socket is gone (dropped or left), and when a
   * member who was gone joins again. `displayName` is null if they never gave one.
   */
  | {
      action: 'member-left' | 'member-returned';
      userId: string;
      displayName: string | null;
    }
  /**
   * Another member's player started (`buffering` true) or stopped buffering; also sent to a
   * newcomer for each member buffering when they join, and with false when one leaves.
   */
  | {
      action: 'member-buffering';
      userId: string;
      displayName: string | null;
      buffering: boolean;
    }
  /** Another member pinged a point on the video (see the `point` client message). */
  | {
      action: 'member-point';
      userId: string;
      displayName: string | null;
      x: number;
      y: number;
    }
  /**
   * The dropped (or buffering) members the room is waiting for (pauseWhenMemberDrops), sent whenever that
   * list changes and to anyone joining while it is not empty. An empty list ends the wait.
   */
  | {
      action: 'waiting';
      users: { userId: string; displayName: string | null }[];
    }
  | {
      action: 'room-meta-update';
      users: string[];
      ownerId: string;
      hosts: string[];
      settings: RoomSettings;
      /** Recomputed on every change of owner or hosts; replaces the previous one. */
      roomToken?: string;
      /** The password fields as in `joined`: they change when the owner changes the password. */
      hasPassword: boolean;
      passwordHash?: string;
      accessToken?: string;
    }
  | {
      action: 'error';
      /** Human-readable text; the published popup maps it, so existing texts never change. */
      message: string;
      /** Machine-readable reason (newer clients); old clients ignore it. */
      code?: ErrorCode;
    };

/**
 * Error texts by code. The texts are matched by the published popup (extension/popup.js),
 * so they must stay byte-identical; add new codes instead of rewording.
 */
/**
 * Adding a code? Classify it for the extension's automatic rejoin too (fatal / retry / ignore):
 * JOIN_ERROR_OUTCOMES in extension/lib/shared.js; tests/extension/connection.test.cjs fails
 * until both lists match.
 */
export const ERRORS = {
  roomNotFound: 'Room not found',
  notOwner: 'Only room owner can change settings',
  noFreeRoomIds: 'No free room codes, try again later',
  internal: 'Internal server error',
  notInRoom: 'Not in this room',
  identityMismatch: 'User id cannot change on this connection',
  passwordRequired: 'This room needs a password',
  wrongPassword: 'Wrong room password',
  tooManyAttempts: 'Too many wrong passwords, try again in a few minutes',
} as const;

/** Every error code; `invalidMessage` has no fixed text (it carries the parse error). */
export type ErrorCode = keyof typeof ERRORS | 'invalidMessage';

/** The ack of a video-update that was dropped before reaching a room (see ServerMessage). */
export function droppedVideoUpdateAck(
  reason: 'notInRoom' | 'invalid',
  serverTime: number,
  updateId?: number,
): ServerMessage {
  return {
    action: 'video-update-ack',
    applied: false,
    reason,
    ...(updateId === undefined ? {} : { updateId }),
    serverTime,
  };
}

/**
 * The `action` (and a video-update's `payload.updateId`) of a raw client message that may
 * have failed validation.
 */
export function peekMessage(raw: string): {
  action: string | null;
  updateId: number | undefined;
} {
  const none = { action: null, updateId: undefined };
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return none;
    const action =
      'action' in value && typeof value.action === 'string'
        ? value.action
        : null;
    const payload: unknown = 'payload' in value ? value.payload : undefined;
    const id =
      payload && typeof payload === 'object' && 'updateId' in payload
        ? payload.updateId
        : undefined;
    const updateId =
      typeof id === 'number' && Number.isInteger(id) && id >= 0
        ? id
        : undefined;
    return { action, updateId };
  } catch {
    return none; // not JSON
  }
}

/** An `error` message with a fixed text and its code. */
export function errorMessage(code: keyof typeof ERRORS): ServerMessage {
  return { action: 'error', message: ERRORS[code], code };
}

export type ParseResult =
  { ok: true; message: ClientMessage } | { ok: false; error: string };

export function parseClientMessage(raw: string): ParseResult {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'Invalid JSON' };
  }
  const result = clientMessageSchema.safeParse(json);
  if (!result.success) {
    return {
      ok: false,
      error: `Invalid message: ${formatIssues(result.error)}`,
    };
  }
  return { ok: true, message: result.data };
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) =>
      issue.path.length > 0
        ? `${issue.path.join('.')}: ${issue.message}`
        : issue.message,
    )
    .join('; ');
}
