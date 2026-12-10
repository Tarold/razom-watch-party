import { randomBytes } from 'node:crypto';
import type { Logger } from '../logger.js';
import type { RoomStore } from '../persistence/room-store.js';
import {
  type PlaybackVersion,
  type PlayerState,
  type RoomRestore,
  type ServerMessage,
  type SettingsPatch,
  type VideoInfo,
  droppedVideoUpdateAck,
  errorMessage,
} from '../protocol.js';
import { KeyedMutex } from './keyed-mutex.js';
import { AttemptLimiter, hashPassword, verifyPassword } from './password.js';
import {
  signAccessToken,
  signRoomToken,
  verifyAccessToken,
  verifyRoomToken,
} from './room-token.js';
import {
  type Connection,
  type Room,
  DEFAULT_SETTINGS,
  applyVideoUpdate,
  broadcast,
  canChangeSettings,
  canControlPlayback,
  changedByOthersSince,
  currentPlayerState,
  initialPlayerState,
  memberMessage,
  newPlaybackVersion,
  normalizeTimestamp,
  mergeSettings,
  randomRoomId,
  randomRoomName,
  missedUpdateSince,
  recordPlaybackUpdate,
  recordServerUpdate,
  roleOf,
  samePlayback,
  sameVideo,
  roomMetaMessage,
  transferOwnership,
} from './room.js';

export { ERRORS } from '../protocol.js';

const MAX_ROOM_ID_ATTEMPTS = 50;
type GraceTimer = ReturnType<typeof setTimeout>;
/**
 * A room waiting for dropped members (pauseWhenMemberDrops). `resume`: the server paused a
 * playing room for this wait, so it starts it again (with the start delay) once all are back.
 * A room that was already paused stays paused: only a pause the server made is undone.
 */
/** `users`: who it waits for now; `everyone`: all it waited for (named in its resume). */
type Wait = { users: Set<string>; everyone: Set<string>; resume: boolean };
/**
 * A member whose player is buffering (they report it after 1.5 s of stalling). `timer`: they
 * hold the room's wait (pauseWhenMemberDrops) until it fires, after BUFFERING_MAX_WAIT_MS; null
 * once they no longer hold it (timed out, the wait was ended, or they never held it).
 */
type Buffering = { timer: GraceTimer | null };
/** The longest a room waits for one buffering member before it plays on without them. */
export const BUFFERING_MAX_WAIT_MS = 15_000;
/** A paused seek further than this during a wait is a manual change that ends the wait. */
const WAIT_SEEK_TOLERANCE_S = 0.5;
/** A member's pings closer together than this are dropped (a stuck button, a script). */
export const POINT_MIN_INTERVAL_MS = 150;
/** Room codes are three digits; only such codes can be recreated. */
const ROOM_ID_PATTERN = /^\d{3}$/;

export type RoomServiceOptions = {
  random?: () => number;
  now?: () => number;
  /**
   * Signs room tokens (see room-token.ts). Without it no tokens are issued or checked, and a
   * room is recreated from whatever a reconnecting client claims (the pre-token behaviour).
   */
  roomTokenSecret?: string;
  /** With a secret: refuse to recreate a room for a client that sends no token. */
  requireRoomToken?: boolean;
  /**
   * Milliseconds per second of a room's grace period (default 1000). Only tests change it, so
   * a 10 s grace period passes quickly; rooms still only accept 0, 10, 30 or 60 s.
   */
  graceMsPerSec?: number;
  /** Wrong room passwords per client (default 5 per 5 min; tests pass their own clock). */
  attemptLimiter?: AttemptLimiter;
  /**
   * Wrong passwords per room, whoever sends them (default 10 per 5 min): client addresses can
   * be faked behind a proxy, a room cannot. Members with an access token are never held up.
   */
  roomAttemptLimiter?: AttemptLimiter;
};

/** How a join proves it may enter a room with a password (see checkAccess). */
export type JoinAccess = {
  password?: string;
  accessToken?: string;
  /** Who is trying (an IP address), for the wrong-password limit. */
  client?: string;
};

type AccessRefusal = 'passwordRequired' | 'wrongPassword' | 'tooManyAttempts';

/**
 * Owns all live rooms. Persistent facts (room, owner, members, settings) go through the
 * RoomStore; sockets and playback state live only here. Operations on the same room are
 * serialised, so a join can never race the deletion of the room it is joining.
 */
export class RoomService {
  private readonly rooms = new Map<string, Room>();
  private readonly lock = new KeyedMutex();
  /** Room codes handed out but not yet created, so concurrent creates never collide. */
  private readonly reserved = new Set<string>();
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly roomTokenSecret: string | undefined;
  private readonly requireRoomToken: boolean;
  private readonly graceMsPerSec: number;
  /**
   * Signs access tokens: the room token secret, else one per process (a restart then asks
   * members who come back for the password again).
   */
  private readonly accessSecret: string;
  private readonly attempts: AttemptLimiter;
  private readonly roomAttempts: AttemptLimiter;
  /** Pending grace periods by room, then user: when one fires, that member has left. */
  private readonly graceTimers = new Map<string, Map<string, GraceTimer>>();
  /** Rooms waiting for dropped members, by room id. */
  private readonly waits = new Map<string, Wait>();
  /** Members whose player is buffering, by room, then user. */
  private readonly buffering = new Map<string, Map<string, Buffering>>();
  /** When each connection last pinged a point (see point()). */
  private readonly lastPointAt = new WeakMap<Connection, number>();

  constructor(
    private readonly store: RoomStore,
    private readonly logger: Logger,
    options: RoomServiceOptions = {},
  ) {
    this.random = options.random ?? Math.random;
    this.now = options.now ?? Date.now;
    this.roomTokenSecret = options.roomTokenSecret;
    this.requireRoomToken = options.requireRoomToken ?? false;
    this.graceMsPerSec = options.graceMsPerSec ?? 1000;
    this.accessSecret =
      options.roomTokenSecret ?? randomBytes(32).toString('base64url');
    this.attempts = options.attemptLimiter ?? new AttemptLimiter();
    this.roomAttempts =
      options.roomAttemptLimiter ?? new AttemptLimiter({ maxFailures: 10 });
  }

  get roomCount(): number {
    return this.rooms.size;
  }

  getRoom(roomId: string): Room | undefined {
    return this.rooms.get(roomId);
  }

  async createRoom(
    userId: string,
    connection: Connection,
    url: string | undefined,
    displayName?: string,
    password?: string,
  ): Promise<Room | null> {
    let passwordHash: string | null = null;
    let id: string | null;
    try {
      if (password !== undefined) passwordHash = await hashPassword(password);
    } catch (err) {
      this.logger.error({ err }, 'Failed to hash a room password');
      connection.send(errorMessage('internal'));
      return null;
    }
    try {
      id = await this.reserveRoomId();
    } catch (err) {
      this.logger.error({ err }, 'Failed to allocate room id');
      connection.send(errorMessage('internal'));
      return null;
    }
    if (!id) {
      connection.send(errorMessage('noFreeRoomIds'));
      return null;
    }
    const roomId = id;
    try {
      return await this.lock.run(roomId, () =>
        this.createReservedRoom(
          roomId,
          userId,
          connection,
          url,
          displayName,
          passwordHash,
        ),
      );
    } finally {
      this.reserved.delete(roomId);
    }
  }

  private async createReservedRoom(
    id: string,
    userId: string,
    connection: Connection,
    url: string | undefined,
    displayName: string | undefined,
    passwordHash: string | null,
  ): Promise<Room | null> {
    const room: Room = {
      id,
      name: randomRoomName(this.random),
      ownerId: userId,
      hosts: [userId],
      settings: { ...DEFAULT_SETTINGS },
      passwordHash,
      videoUrl: url ?? null,
      video: url ? { pageUrl: url } : null,
      playerState: initialPlayerState(this.now()),
      playback: newPlaybackVersion(),
      lastUpdates: new Map(),
      waitedFor: new Map(),
      members: new Map(),
      names: new Map(),
      departed: new Set(),
    };
    try {
      await this.store.createRoom({
        id,
        name: room.name,
        ownerId: userId,
        settings: room.settings,
        passwordHash,
      });
      await this.store.addMember(id, userId, 'OWNER');
    } catch (err) {
      this.logger.error({ err, roomId: id }, 'Failed to persist new room');
      connection.send(errorMessage('internal'));
      return null;
    }
    this.rooms.set(id, room);
    this.logger.info(
      { roomId: id, userId, hasPassword: passwordHash !== null },
      'Room created',
    );
    this.addMember(room, userId, connection, displayName);
    return room;
  }

  /**
   * Joins a live room, else one restored from storage. If neither exists and the client sent
   * `restore` (it was in this room before the server restarted), the room is recreated from
   * what the client remembers. A room with a password lets in only its members, a client with
   * an access token or the password, and whoever recreates it (proven by its room token).
   */
  async joinRoom(
    roomId: string,
    userId: string,
    connection: Connection,
    restore?: RoomRestore,
    displayName?: string,
    access: JoinAccess = {},
  ): Promise<Room | null> {
    return this.lock.run(roomId, async () => {
      try {
        let room = this.rooms.get(roomId) ?? null;
        let loaded = false;
        let recreated = false;
        if (!room) {
          room = await this.restoreRoom(roomId);
          loaded = room !== null;
        }
        if (!room && restore) {
          room = await this.recreateRoom(roomId, userId, restore);
          recreated = room !== null;
        }
        if (!room) {
          connection.send(errorMessage('roomNotFound'));
          return null;
        }
        const refusal = recreated
          ? null
          : await this.checkAccess(room, userId, access);
        if (refusal) {
          // A room loaded from storage just for this join does not stay in memory empty.
          if (loaded && room.members.size === 0) this.rooms.delete(roomId);
          connection.send(errorMessage(refusal));
          return null;
        }
        await this.store.addMember(roomId, userId, roleOf(room, userId));
        this.addMember(room, userId, connection, displayName);
        return room;
      } catch (err) {
        // A room restored or recreated just for this join must not linger empty in memory.
        const live = this.rooms.get(roomId);
        if (live && live.members.size === 0) this.rooms.delete(roomId);
        this.logger.error({ err, roomId, userId }, 'Failed to join room');
        connection.send(errorMessage('internal'));
        return null;
      }
    });
  }

  /**
   * Removes a member at once (an explicit leave, or the end of a grace period). When
   * `connection` is given, the member is only removed if it is still that socket, so a stale
   * socket closing cannot evict a user who already reconnected.
   */
  async leaveRoom(
    roomId: string,
    userId: string,
    connection?: Connection,
  ): Promise<void> {
    await this.lock.run(roomId, () =>
      this.removeMember(roomId, userId, connection),
    );
  }

  /**
   * A member's socket closed. With the room's grace period on, they still count as present
   * (same member list, same roles) for that long: if they rejoin in time, nobody is told
   * anything. When it runs out, or with no grace period, they leave as in leaveRoom.
   */
  async disconnect(
    roomId: string,
    userId: string,
    connection: Connection,
  ): Promise<void> {
    await this.lock.run(roomId, async () => {
      const room = this.rooms.get(roomId);
      if (!room || room.members.get(userId) !== connection) return;
      const graceSec = room.settings.gracePeriodSec;
      if (graceSec === 0) {
        await this.removeMember(roomId, userId, connection, true);
        return;
      }
      this.cancelGrace(roomId, userId);
      const timer = setTimeout(() => {
        this.cancelGrace(roomId, userId, timer);
        // Still guarded by the socket: if they rejoined meanwhile, this does nothing.
        this.lock
          .run(roomId, () =>
            this.removeMember(roomId, userId, connection, true),
          )
          .catch((err: unknown) => {
            this.logger.error(
              { err, roomId, userId },
              'Failed to end grace period',
            );
          });
      }, graceSec * this.graceMsPerSec);
      timer.unref();
      const timers =
        this.graceTimers.get(roomId) ?? new Map<string, GraceTimer>();
      this.graceTimers.set(roomId, timers.set(userId, timer));
      this.logger.debug(
        { roomId, userId, graceSec },
        'Member dropped, waiting',
      );
    });
  }

  /**
   * Must run under the room's lock. `dropped`: their connection was lost (not an explicit
   * leave), which may make the room wait for them (pauseWhenMemberDrops).
   */
  private async removeMember(
    roomId: string,
    userId: string,
    connection: Connection | undefined,
    dropped = false,
  ): Promise<void> {
    const room = this.rooms.get(roomId);
    if (!room) return;
    const current = room.members.get(userId);
    if (!current || (connection && current !== connection)) return;
    // Host-only rooms wait only for a host: a participant could not have paused anyway.
    const wait =
      dropped &&
      room.settings.pauseWhenMemberDrops &&
      canControlPlayback(room, userId);

    this.cancelGrace(roomId, userId);
    room.members.delete(userId);
    const buffered = this.forgetBuffering(roomId, userId);
    try {
      if (room.members.size === 0) {
        this.rooms.delete(roomId);
        this.cancelGrace(roomId);
        this.waits.delete(roomId);
        this.forgetBuffering(roomId);
        this.logger.info({ roomId }, 'Room deleted (empty)');
        await this.store.deleteRoom(roomId);
        return;
      }
      await this.store.removeMember(roomId, userId);
      if (room.ownerId === userId) {
        const newOwner = transferOwnership(room);
        if (newOwner) await this.store.transferOwnership(roomId, newOwner);
      }
    } catch (err) {
      // Leaving cannot be refused; live state stays authoritative.
      this.logger.error({ err, roomId, userId }, 'Failed to persist leave');
    }
    if (!this.rooms.has(roomId)) return;
    room.departed.add(userId);
    if (buffered) broadcast(room, this.bufferingMessage(room, userId, false));
    broadcast(room, memberMessage(room, 'member-left', userId));
    broadcast(room, this.metaMessage(room));
    // A buffering member who drops stays in the same wait (once), now as a dropped member.
    if (wait) this.waitFor(room, userId);
    else if (buffered?.timer) this.releaseFromWait(room, userId);
  }

  /** Pauses a playing room until `userId` is back, and tells everyone who it waits for. */
  private waitFor(room: Room, userId: string): void {
    const wait = this.waits.get(room.id) ?? {
      users: new Set(),
      everyone: new Set(),
      resume: false,
    };
    this.waits.set(room.id, wait);
    wait.users.add(userId);
    wait.everyone.add(userId);
    const now = this.now();
    const state = currentPlayerState(room.playerState, now);
    if (state.playerStatus === 'PLAYING') {
      room.playerState = { ...state, playerStatus: 'PAUSE', timestamp: now };
      recordServerUpdate(room, [userId]);
      wait.resume = true;
      broadcast(room, this.syncMessage(room, now));
    }
    this.logger.info({ roomId: room.id, userId }, 'Waiting for member');
    broadcast(room, this.waitingMessage(room, wait));
  }

  /**
   * A member joined: if the room waited for them and nobody else, the wait is over (and a
   * room the server paused starts again after the start delay); a newcomer learns of the wait.
   */
  private memberBack(room: Room, userId: string, connection: Connection): void {
    const wait = this.waits.get(room.id);
    if (wait && !this.releaseFromWait(room, userId))
      connection.send(this.waitingMessage(room, wait));
  }

  /**
   * `userId` no longer holds the room's wait: the others learn who is left, or the wait ends
   * (resuming a room the server paused) if it was the last one. False if they were not in it.
   */
  private releaseFromWait(room: Room, userId: string): boolean {
    const wait = this.waits.get(room.id);
    if (!wait?.users.delete(userId)) return false;
    if (wait.users.size > 0) broadcast(room, this.waitingMessage(room, wait));
    else this.endWait(room, wait.resume);
    return true;
  }

  /** Ends a room's wait, if any: everyone hides the notice; `resume` starts the countdown. */
  private endWait(room: Room, resume: boolean): void {
    const wait = this.waits.get(room.id);
    if (!wait) return;
    this.waits.delete(room.id);
    // Buffering members still buffering stop holding the room (until they buffer again).
    for (const entry of this.buffering.get(room.id)?.values() ?? []) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
    }
    broadcast(room, { action: 'waiting', users: [] });
    if (!resume || room.playerState.playerStatus === 'PLAYING') return;
    // The same common start as a play pressed in the room: everyone starts after the delay.
    const now = this.now();
    room.playerState = {
      ...room.playerState,
      playerStatus: 'PLAYING',
      timestamp: now + room.settings.startDelayMs,
    };
    recordServerUpdate(room, [...wait.everyone]);
    broadcast(room, this.syncMessage(room, now));
  }

  private waitingMessage(room: Room, wait: Wait): ServerMessage {
    return {
      action: 'waiting',
      users: [...wait.users].map((id) => ({
        userId: id,
        displayName: room.names.get(id) ?? null,
      })),
    };
  }

  /**
   * A member's player started or stopped buffering (only reported after 1.5 s of stalling).
   * The others are told; with pauseWhenMemberDrops on, a playing room also waits for them as
   * for a dropped member (host-only rooms: hosts only), but at most BUFFERING_MAX_WAIT_MS:
   * then it plays on and their buffering no longer holds it until they recover and buffer
   * again. Repeated reports, and reports from a socket that is not the member's, are ignored.
   */
  setBuffering(
    roomId: string,
    userId: string,
    buffering: boolean,
    connection: Connection,
  ): void {
    const room = this.rooms.get(roomId);
    if (!room || room.members.get(userId) !== connection) return;
    if (buffering === Boolean(this.buffering.get(roomId)?.get(userId))) return;
    if (!buffering) {
      const entry = this.forgetBuffering(roomId, userId);
      broadcast(room, this.bufferingMessage(room, userId, false), connection);
      if (entry?.timer) this.releaseFromWait(room, userId);
      return;
    }
    const entry: Buffering = { timer: null };
    const members = this.buffering.get(roomId) ?? new Map<string, Buffering>();
    this.buffering.set(roomId, members.set(userId, entry));
    broadcast(room, this.bufferingMessage(room, userId, true), connection);
    const playing =
      currentPlayerState(room.playerState, this.now()).playerStatus ===
      'PLAYING';
    if (
      !playing ||
      !room.settings.pauseWhenMemberDrops ||
      !canControlPlayback(room, userId)
    )
      return;
    entry.timer = setTimeout(() => {
      if (this.buffering.get(roomId)?.get(userId) !== entry || !entry.timer)
        return;
      entry.timer = null;
      this.logger.info({ roomId, userId }, 'Stopped waiting for buffering');
      this.releaseFromWait(room, userId);
    }, BUFFERING_MAX_WAIT_MS);
    entry.timer.unref();
    this.waitFor(room, userId);
  }

  /**
   * A member pinged a point on the video: the others are told (member-point). Only a member's
   * own socket counts, and pings closer together than POINT_MIN_INTERVAL_MS are dropped.
   */
  point(
    roomId: string,
    userId: string,
    x: number,
    y: number,
    connection: Connection,
  ): void {
    const room = this.rooms.get(roomId);
    if (!room || room.members.get(userId) !== connection) return;
    const now = this.now();
    const last = this.lastPointAt.get(connection);
    if (last !== undefined && now - last < POINT_MIN_INTERVAL_MS) return;
    this.lastPointAt.set(connection, now);
    broadcast(
      room,
      {
        action: 'member-point',
        userId,
        displayName: room.names.get(userId) ?? null,
        x,
        y,
      },
      connection,
    );
  }

  /**
   * Forgets a member's buffering (or every member's in the room when no user is given),
   * stopping its max-wait timer; returns what was forgotten for one user. Sends nothing.
   */
  private forgetBuffering(
    roomId: string,
    userId?: string,
  ): Buffering | undefined {
    const members = this.buffering.get(roomId);
    if (!members) return undefined;
    const entries =
      userId === undefined ? [...members.values()] : [members.get(userId)];
    for (const entry of entries) if (entry?.timer) clearTimeout(entry.timer);
    const entry = userId === undefined ? undefined : members.get(userId);
    if (userId === undefined) members.clear();
    else members.delete(userId);
    if (members.size === 0) this.buffering.delete(roomId);
    return entry;
  }

  private bufferingMessage(
    room: Room,
    userId: string,
    buffering: boolean,
  ): ServerMessage {
    return {
      action: 'member-buffering',
      userId,
      displayName: room.names.get(userId) ?? null,
      buffering,
    };
  }

  /**
   * Stops a pending grace period: one member's (only if it is still `timer`, when given), or
   * every one in the room when no user is given.
   */
  private cancelGrace(
    roomId: string,
    userId?: string,
    timer?: GraceTimer,
  ): void {
    const timers = this.graceTimers.get(roomId);
    if (!timers) return;
    if (userId === undefined) {
      for (const t of timers.values()) clearTimeout(t);
      this.graceTimers.delete(roomId);
      return;
    }
    const pending = timers.get(userId);
    if (!pending || (timer && pending !== timer)) return;
    clearTimeout(pending);
    timers.delete(userId);
    if (timers.size === 0) this.graceTimers.delete(roomId);
  }

  /** Replies to one client with the room's current playback state. */
  getState(roomId: string, connection: Connection): void {
    const room = this.rooms.get(roomId);
    if (room) connection.send(this.stateMessage(room));
  }

  /**
   * Applies a playback change and relays it to everyone else. Every video-update gets exactly
   * one video-update-ack, in order (the client counts them). If the sender may not control
   * playback, it gets the room's current state back so its player snaps back instead of
   * drifting away from the room. `baseVersion` is the room version the sender had seen:
   * - `ifUnchanged` (an action taken offline): refused if anyone else changed the room since;
   *   the room's state follows, and it wins.
   * - otherwise the later change wins, and if the sender missed someone's change in flight
   *   (applied in its player after it acted), it is sent the resulting state to apply.
   */
  videoUpdate(
    roomId: string,
    userId: string,
    update: {
      playerState?: PlayerState | undefined;
      videoUrl?: string | undefined;
      video?: VideoInfo | undefined;
      baseVersion?: PlaybackVersion | undefined;
      ifUnchanged?: boolean | undefined;
      updateId?: number | undefined;
    },
    connection: Connection,
  ): boolean {
    const room = this.rooms.get(roomId);
    if (!room) {
      connection.send(
        droppedVideoUpdateAck('notInRoom', this.now(), update.updateId),
      );
      return false;
    }
    if (!canControlPlayback(room, userId)) {
      // Refused: the ack first (nothing applied, version unchanged), then the room's state
      // to snap the sender back to.
      connection.send(
        this.ackMessage(room, false, this.now(), update.updateId, 'refused'),
      );
      connection.send(this.stateMessage(room));
      return false;
    }
    const changed = update.baseVersion
      ? changedByOthersSince(room, update.baseVersion, userId)
      : false;
    if (update.ifUnchanged && (changed || !update.baseVersion)) {
      // The room moved on while the sender was offline: its state wins.
      connection.send(
        this.ackMessage(room, false, this.now(), update.updateId, 'changed'),
      );
      connection.send(this.stateMessage(room));
      return false;
    }
    const now = this.now();
    const before = {
      state: room.playerState,
      videoUrl: room.videoUrl,
      video: room.video,
    };
    applyVideoUpdate(room, update, now);
    // Missed: someone else's update, counted or not, reached the sender's player after it
    // acted (decided before this update is recorded).
    const missed = update.baseVersion
      ? missedUpdateSince(room, update.baseVersion, userId)
      : false;
    // A member's real play/pause/seek/speed or video change: not the same state re-sent, nor
    // mere details of the same video.
    const counted =
      room.videoUrl !== before.videoUrl ||
      (Boolean(before.video || room.video) &&
        !sameVideo(room.video, before.video)) ||
      !samePlayback(before.state, room.playerState, now);
    recordPlaybackUpdate(room, userId, counted);
    broadcast(
      room,
      {
        action: 'sync-video',
        state: room.playerState,
        videoUrl: room.videoUrl,
        video: room.video,
        initiatorId: userId,
        serverTime: now,
        version: room.playback,
      },
      connection,
    );
    // The sender is not sent its own change: it learns the room's resulting version here.
    connection.send(this.ackMessage(room, true, now, update.updateId));
    // Someone else's change crossed ours: the sender's player shows theirs, the room ours.
    if (missed) connection.send(this.stateMessage(room));
    // Someone played, seeked or changed the video: they decided not to wait any longer.
    const after = room.playerState;
    if (
      room.videoUrl !== before.videoUrl ||
      after.playerStatus === 'PLAYING' ||
      Math.abs(after.second - before.state.second) > WAIT_SEEK_TOLERANCE_S
    ) {
      this.endWait(room, false);
    }
    return true;
  }

  async updateSettings(
    roomId: string,
    userId: string,
    patch: SettingsPatch | undefined,
    connection: Connection,
  ): Promise<void> {
    await this.lock.run(roomId, async () => {
      const room = this.rooms.get(roomId);
      if (!room) {
        connection.send(errorMessage('roomNotFound'));
        return;
      }
      if (!canChangeSettings(room, userId)) {
        connection.send(errorMessage('notOwner'));
        return;
      }
      if (patch) {
        const next = mergeSettings(room.settings, patch);
        try {
          await this.store.updateSettings(roomId, next);
        } catch (err) {
          this.logger.error({ err, roomId }, 'Failed to persist settings');
          connection.send(errorMessage('internal'));
          return;
        }
        room.settings = next;
      }
      broadcast(room, this.metaMessage(room));
      if (!room.settings.pauseWhenMemberDrops) this.endWait(room, false);
    });
  }

  /** The owner sets, changes or (null) removes the room's password. Members stay in. */
  async setPassword(
    roomId: string,
    userId: string,
    password: string | null,
    connection: Connection,
  ): Promise<void> {
    await this.lock.run(roomId, async () => {
      const room = this.rooms.get(roomId);
      if (!room) {
        connection.send(errorMessage('roomNotFound'));
        return;
      }
      if (room.ownerId !== userId) {
        connection.send(errorMessage('notOwner'));
        return;
      }
      try {
        const hash = password === null ? null : await hashPassword(password);
        await this.store.updatePassword(roomId, hash);
        room.passwordHash = hash;
      } catch (err) {
        this.logger.error({ err, roomId }, 'Failed to set the room password');
        connection.send(errorMessage('internal'));
        return;
      }
      this.logger.info(
        { roomId, hasPassword: room.passwordHash !== null },
        'Room password changed',
      );
      // New hash, new room token and access token: the old ones no longer let anyone in.
      broadcast(room, this.metaMessage(room));
    });
  }

  /**
   * Forgets all live rooms without touching storage. Used on shutdown so rooms survive a
   * restart and clients can rejoin them.
   */
  detachAll(): void {
    for (const roomId of [...this.graceTimers.keys()]) this.cancelGrace(roomId);
    this.waits.clear();
    for (const roomId of [...this.buffering.keys()])
      this.forgetBuffering(roomId);
    this.rooms.clear();
  }

  private stateMessage(room: Room): ServerMessage {
    const now = this.now();
    return this.syncMessage(
      room,
      now,
      currentPlayerState(room.playerState, now),
    );
  }

  /** Answers a member's video-update: whether it was applied, and the room's state after it. */
  private ackMessage(
    room: Room,
    applied: boolean,
    now: number,
    updateId: number | undefined,
    reason?: 'refused' | 'changed',
  ): ServerMessage {
    return {
      action: 'video-update-ack',
      applied,
      ...(reason ? { reason } : {}),
      ...(updateId === undefined ? {} : { updateId }),
      state: room.playerState,
      videoUrl: room.videoUrl,
      video: room.video,
      version: room.playback,
      serverTime: now,
    };
  }

  /** The room's playback state as the server's own change (a pause or start for a wait). */
  private syncMessage(
    room: Room,
    now: number,
    state: PlayerState = room.playerState,
  ): ServerMessage {
    return {
      action: 'sync-video',
      state,
      videoUrl: room.videoUrl,
      video: room.video,
      initiatorId: 'server',
      serverTime: now,
      // The server's own pause/resume for a wait keeps the version: no member changed it.
      version: room.playback,
    };
  }

  private addMember(
    room: Room,
    userId: string,
    connection: Connection,
    displayName: string | undefined,
  ): void {
    // Back within the grace period: they never left as far as the others know.
    this.cancelGrace(room.id, userId);
    room.members.set(userId, connection);
    if (displayName) room.names.set(userId, displayName);
    connection.send({
      action: 'joined',
      roomId: room.id,
      roomName: room.name,
      isOwner: room.ownerId === userId,
      settings: { ...room.settings },
      videoUrl: room.videoUrl,
      video: room.video,
      ...this.tokenField(room),
      ...this.accessFields(room),
      acksUpdates: true,
      points: true,
    });
    // Only a member the others saw leave is announced; a socket replaced in place is not.
    if (room.departed.delete(userId)) {
      broadcast(
        room,
        memberMessage(room, 'member-returned', userId),
        connection,
      );
    }
    broadcast(room, this.metaMessage(room));
    this.memberBack(room, userId, connection);
    // A socket replaced in place: its player reports again if it still buffers.
    const buffered = this.forgetBuffering(room.id, userId);
    if (buffered) {
      broadcast(room, this.bufferingMessage(room, userId, false), connection);
      if (buffered.timer) this.releaseFromWait(room, userId);
    }
    // A newcomer learns who is buffering right now.
    for (const id of this.buffering.get(room.id)?.keys() ?? [])
      connection.send(this.bufferingMessage(room, id, true));
  }

  /** The member list and roles, with a token for the current owner and hosts. */
  private metaMessage(room: Room): ServerMessage {
    return {
      ...roomMetaMessage(room),
      ...this.tokenField(room),
      ...this.accessFields(room),
    };
  }

  /** What members of a room with a password keep: its hash (for a restore) and an access token. */
  private accessFields(room: Room): {
    hasPassword: boolean;
    passwordHash?: string;
    accessToken?: string;
  } {
    if (!room.passwordHash) return { hasPassword: false };
    return {
      hasPassword: true,
      passwordHash: room.passwordHash,
      accessToken: signAccessToken(
        this.accessSecret,
        room.id,
        room.passwordHash,
      ),
    };
  }

  /**
   * Null if `userId` may enter `room`: it has no password, they are a member already (a
   * replaced socket, or back within the grace period), or they bring a valid access token or
   * the password. Wrong passwords count against the client (AttemptLimiter).
   */
  private async checkAccess(
    room: Room,
    userId: string,
    access: JoinAccess,
  ): Promise<AccessRefusal | null> {
    const hash = room.passwordHash;
    if (!hash || room.members.has(userId)) return null;
    if (
      access.accessToken &&
      verifyAccessToken(this.accessSecret, access.accessToken, room.id, hash)
    )
      return null;
    if (access.password === undefined || access.password === '')
      return 'passwordRequired';
    const client = access.client ?? 'unknown';
    if (!this.attempts.allowed(client) || !this.roomAttempts.allowed(room.id)) {
      this.logger.warn({ roomId: room.id, client }, 'Too many wrong passwords');
      return 'tooManyAttempts';
    }
    if (await verifyPassword(access.password, hash)) return null;
    this.attempts.fail(client);
    this.roomAttempts.fail(room.id);
    this.logger.warn(
      { roomId: room.id, userId, client },
      'Wrong room password',
    );
    return 'wrongPassword';
  }

  private tokenField(room: Room): { roomToken?: string } {
    if (!this.roomTokenSecret) return {};
    return {
      roomToken: signRoomToken(this.roomTokenSecret, {
        roomId: room.id,
        ownerId: room.ownerId,
        hosts: room.hosts,
        passwordHash: room.passwordHash,
      }),
    };
  }

  /**
   * Whether a client may recreate a room with these owner and hosts: a valid token is always
   * enough; a wrong one never is; none at all only while tokens are not required (clients
   * from before tokens existed).
   */
  private mayRecreate(
    roomId: string,
    userId: string,
    ownerId: string,
    hosts: string[],
    token: string | undefined,
    passwordHash: string | null,
  ): boolean {
    if (!this.roomTokenSecret) return true;
    if (token === undefined) {
      if (this.requireRoomToken) {
        this.logger.warn(
          { roomId, userId },
          'Refused to recreate room: no room token',
        );
        return false;
      }
      this.logger.info(
        { roomId, userId },
        'Recreating room without a room token (older client)',
      );
      return true;
    }
    if (
      verifyRoomToken(this.roomTokenSecret, token, {
        roomId,
        ownerId,
        hosts,
        passwordHash,
      })
    )
      return true;
    if (!this.requireRoomToken) {
      // Refusing here adds no protection while a client may simply send no token, and it
      // would lose the room for honest clients whose token predates a secret change.
      this.logger.info(
        { roomId, userId },
        'Recreating room with an invalid room token (tokens not required)',
      );
      return true;
    }
    this.logger.warn(
      { roomId, userId },
      'Refused to recreate room: invalid room token',
    );
    return false;
  }

  private async restoreRoom(roomId: string): Promise<Room | null> {
    const persisted = await this.store.findRoom(roomId);
    if (!persisted) return null;
    const hosts = persisted.hosts.includes(persisted.ownerId)
      ? persisted.hosts
      : [persisted.ownerId, ...persisted.hosts];
    const room: Room = {
      id: persisted.id,
      name: persisted.name,
      ownerId: persisted.ownerId,
      hosts,
      settings: persisted.settings,
      passwordHash: persisted.passwordHash,
      videoUrl: null,
      video: null,
      playerState: initialPlayerState(this.now()),
      playback: newPlaybackVersion(),
      lastUpdates: new Map(),
      waitedFor: new Map(),
      members: new Map(),
      names: new Map(),
      departed: new Set(),
    };
    this.rooms.set(roomId, room);
    this.logger.info({ roomId }, 'Room restored from storage');
    return room;
  }

  private async recreateRoom(
    roomId: string,
    userId: string,
    restore: RoomRestore,
  ): Promise<Room | null> {
    if (!ROOM_ID_PATTERN.test(roomId) || this.reserved.has(roomId)) return null;
    const now = this.now();
    const ownerId = restore.ownerId ?? userId;
    const hosts = [
      ownerId,
      ...new Set((restore.hosts ?? []).filter((id) => id !== ownerId)),
    ];
    const passwordHash = restore.passwordHash ?? null;
    if (
      !this.mayRecreate(
        roomId,
        userId,
        ownerId,
        hosts,
        restore.roomToken,
        passwordHash,
      )
    )
      return null;
    const room: Room = {
      id: roomId,
      name: restore.roomName ?? randomRoomName(this.random),
      ownerId,
      hosts,
      settings: mergeSettings({ ...DEFAULT_SETTINGS }, restore.settings ?? {}),
      passwordHash,
      videoUrl: restore.video?.pageUrl ?? restore.videoUrl ?? null,
      video:
        restore.video ??
        (restore.videoUrl ? { pageUrl: restore.videoUrl } : null),
      playerState: restore.playerState
        ? {
            ...restore.playerState,
            timestamp: normalizeTimestamp(restore.playerState.timestamp, now),
          }
        : initialPlayerState(now),
      playback: newPlaybackVersion(),
      lastUpdates: new Map(),
      waitedFor: new Map(),
      members: new Map(),
      names: new Map(),
      departed: new Set(),
    };
    await this.store.createRoom({
      id: roomId,
      name: room.name,
      ownerId,
      settings: room.settings,
      passwordHash,
    });
    this.rooms.set(roomId, room);
    this.logger.info(
      { roomId, userId },
      'Room recreated by reconnecting client',
    );
    return room;
  }

  /** Picks a free code and reserves it; the caller must release it from `reserved`. */
  private async reserveRoomId(): Promise<string | null> {
    for (let attempt = 0; attempt < MAX_ROOM_ID_ATTEMPTS; attempt++) {
      const id = randomRoomId(this.random);
      if (this.rooms.has(id) || this.reserved.has(id)) continue;
      this.reserved.add(id);
      let taken = true;
      try {
        taken = await this.store.roomExists(id);
      } finally {
        if (taken) this.reserved.delete(id);
      }
      if (!taken) return id;
    }
    return null;
  }
}
