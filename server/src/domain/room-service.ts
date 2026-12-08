import type { Logger } from '../logger.js';
import type { RoomStore } from '../persistence/room-store.js';
import {
  type PlayerState,
  type RoomRestore,
  type ServerMessage,
  type SettingsPatch,
  type VideoInfo,
  errorMessage,
} from '../protocol.js';
import { KeyedMutex } from './keyed-mutex.js';
import { signRoomToken, verifyRoomToken } from './room-token.js';
import {
  type Connection,
  type Room,
  DEFAULT_SETTINGS,
  applyVideoUpdate,
  broadcast,
  canChangeSettings,
  canControlPlayback,
  currentPlayerState,
  initialPlayerState,
  normalizeTimestamp,
  mergeSettings,
  randomRoomId,
  randomRoomName,
  roleOf,
  roomMetaMessage,
  transferOwnership,
} from './room.js';

export { ERRORS } from '../protocol.js';

const MAX_ROOM_ID_ATTEMPTS = 50;
/** Room codes are three digits (rooms.id is VARCHAR(3)); only such codes can be recreated. */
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
};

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

  constructor(
    private readonly store: RoomStore,
    private readonly logger: Logger,
    options: RoomServiceOptions = {},
  ) {
    this.random = options.random ?? Math.random;
    this.now = options.now ?? Date.now;
    this.roomTokenSecret = options.roomTokenSecret;
    this.requireRoomToken = options.requireRoomToken ?? false;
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
  ): Promise<Room | null> {
    let id: string | null;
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
        this.createReservedRoom(roomId, userId, connection, url),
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
  ): Promise<Room | null> {
    const room: Room = {
      id,
      name: randomRoomName(this.random),
      ownerId: userId,
      hosts: [userId],
      settings: { ...DEFAULT_SETTINGS },
      videoUrl: url ?? null,
      video: url ? { pageUrl: url } : null,
      playerState: initialPlayerState(this.now()),
      members: new Map(),
    };
    try {
      await this.store.createRoom({
        id,
        name: room.name,
        ownerId: userId,
        settings: room.settings,
      });
      await this.store.addMember(id, userId, 'OWNER');
    } catch (err) {
      this.logger.error({ err, roomId: id }, 'Failed to persist new room');
      connection.send(errorMessage('internal'));
      return null;
    }
    this.rooms.set(id, room);
    this.logger.info({ roomId: id, userId }, 'Room created');
    this.addMember(room, userId, connection);
    return room;
  }

  /**
   * Joins a live room, else one restored from storage. If neither exists and the client sent
   * `restore` (it was in this room before the server restarted), the room is recreated from
   * what the client remembers.
   */
  async joinRoom(
    roomId: string,
    userId: string,
    connection: Connection,
    restore?: RoomRestore,
  ): Promise<Room | null> {
    return this.lock.run(roomId, async () => {
      try {
        const room =
          this.rooms.get(roomId) ??
          (await this.restoreRoom(roomId)) ??
          (restore ? await this.recreateRoom(roomId, userId, restore) : null);
        if (!room) {
          connection.send(errorMessage('roomNotFound'));
          return null;
        }
        await this.store.addMember(roomId, userId, roleOf(room, userId));
        this.addMember(room, userId, connection);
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
   * Removes a member. When `connection` is given, the member is only removed if it is still
   * that socket, so a stale socket closing cannot evict a user who already reconnected.
   */
  async leaveRoom(
    roomId: string,
    userId: string,
    connection?: Connection,
  ): Promise<void> {
    await this.lock.run(roomId, async () => {
      const room = this.rooms.get(roomId);
      if (!room) return;
      const current = room.members.get(userId);
      if (!current || (connection && current !== connection)) return;

      room.members.delete(userId);
      try {
        if (room.members.size === 0) {
          this.rooms.delete(roomId);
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
      if (this.rooms.has(roomId)) broadcast(room, this.metaMessage(room));
    });
  }

  /** Replies to one client with the room's current playback state. */
  getState(roomId: string, connection: Connection): void {
    const room = this.rooms.get(roomId);
    if (room) connection.send(this.stateMessage(room));
  }

  /**
   * Applies a playback change and relays it to everyone else. If the sender may not control
   * playback, it gets the room's current state back so its player snaps back instead of
   * drifting away from the room. Unknown rooms are ignored.
   */
  videoUpdate(
    roomId: string,
    userId: string,
    update: {
      playerState?: PlayerState | undefined;
      videoUrl?: string | undefined;
      video?: VideoInfo | undefined;
    },
    connection: Connection,
  ): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    if (!canControlPlayback(room, userId)) {
      connection.send(this.stateMessage(room));
      return false;
    }
    const now = this.now();
    applyVideoUpdate(room, update, now);
    broadcast(
      room,
      {
        action: 'sync-video',
        state: room.playerState,
        videoUrl: room.videoUrl,
        video: room.video,
        initiatorId: userId,
        serverTime: now,
      },
      connection,
    );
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
    });
  }

  /**
   * Forgets all live rooms without touching storage. Used on shutdown so rooms survive a
   * restart and clients can rejoin them.
   */
  detachAll(): void {
    this.rooms.clear();
  }

  private stateMessage(room: Room): ServerMessage {
    const now = this.now();
    return {
      action: 'sync-video',
      state: currentPlayerState(room.playerState, now),
      videoUrl: room.videoUrl,
      video: room.video,
      initiatorId: 'server',
      serverTime: now,
    };
  }

  private addMember(room: Room, userId: string, connection: Connection): void {
    room.members.set(userId, connection);
    connection.send({
      action: 'joined',
      roomId: room.id,
      roomName: room.name,
      isOwner: room.ownerId === userId,
      settings: { ...room.settings },
      videoUrl: room.videoUrl,
      video: room.video,
      ...this.tokenField(room),
    });
    broadcast(room, this.metaMessage(room));
  }

  /** The member list and roles, with a token for the current owner and hosts. */
  private metaMessage(room: Room): ServerMessage {
    return { ...roomMetaMessage(room), ...this.tokenField(room) };
  }

  private tokenField(room: Room): { roomToken?: string } {
    if (!this.roomTokenSecret) return {};
    return {
      roomToken: signRoomToken(this.roomTokenSecret, {
        roomId: room.id,
        ownerId: room.ownerId,
        hosts: room.hosts,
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
      verifyRoomToken(this.roomTokenSecret, token, { roomId, ownerId, hosts })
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
      videoUrl: null,
      video: null,
      playerState: initialPlayerState(this.now()),
      members: new Map(),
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
    if (!this.mayRecreate(roomId, userId, ownerId, hosts, restore.roomToken))
      return null;
    const room: Room = {
      id: roomId,
      name: restore.roomName ?? randomRoomName(this.random),
      ownerId,
      hosts,
      settings: mergeSettings({ ...DEFAULT_SETTINGS }, restore.settings ?? {}),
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
      members: new Map(),
    };
    await this.store.createRoom({
      id: roomId,
      name: room.name,
      ownerId,
      settings: room.settings,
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
