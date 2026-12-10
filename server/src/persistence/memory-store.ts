import type { MemberRole } from '../domain/room.js';
import type { RoomSettings } from '../protocol.js';
import type { PersistedRoom, RoomStore } from './room-store.js';

type StoredRoom = {
  id: string;
  name: string;
  ownerId: string;
  settings: RoomSettings;
  passwordHash: string | null;
};

/** A member of a room; a user in no room has no entry, so the map holds only members. */
type StoredUser = { roomId: string; role: MemberRole };

/** The server's RoomStore: rooms, members and settings in process memory. */
export class MemoryRoomStore implements RoomStore {
  private readonly rooms = new Map<string, StoredRoom>();
  private readonly users = new Map<string, StoredUser>();

  /** How many users are members of some room (for tests: nothing outlives a membership). */
  get memberCount(): number {
    return this.users.size;
  }

  createRoom(room: {
    id: string;
    name: string;
    ownerId: string;
    settings: RoomSettings;
    passwordHash: string | null;
  }): Promise<void> {
    if (this.rooms.has(room.id)) {
      return Promise.reject(new Error(`Room ${room.id} already exists`));
    }
    this.rooms.set(room.id, { ...room, settings: { ...room.settings } });
    return Promise.resolve();
  }

  findRoom(roomId: string): Promise<PersistedRoom | null> {
    const room = this.rooms.get(roomId);
    if (!room) return Promise.resolve(null);
    const hosts = [...this.users]
      .filter(([, u]) => u.roomId === roomId && u.role !== 'PARTICIPANT')
      .map(([id]) => id);
    return Promise.resolve({
      id: room.id,
      name: room.name,
      ownerId: room.ownerId,
      settings: { ...room.settings },
      passwordHash: room.passwordHash,
      hosts,
    });
  }

  roomExists(roomId: string): Promise<boolean> {
    return Promise.resolve(this.rooms.has(roomId));
  }

  deleteRoom(roomId: string): Promise<void> {
    this.rooms.delete(roomId);
    for (const [userId, user] of this.users) {
      if (user.roomId === roomId) this.users.delete(userId);
    }
    return Promise.resolve();
  }

  updateSettings(roomId: string, settings: RoomSettings): Promise<void> {
    const room = this.rooms.get(roomId);
    if (room) room.settings = { ...settings };
    return Promise.resolve();
  }

  updatePassword(roomId: string, passwordHash: string | null): Promise<void> {
    const room = this.rooms.get(roomId);
    if (room) room.passwordHash = passwordHash;
    return Promise.resolve();
  }

  addMember(roomId: string, userId: string, role: MemberRole): Promise<void> {
    if (!this.rooms.has(roomId)) {
      return Promise.reject(new Error(`Room ${roomId} does not exist`));
    }
    this.users.set(userId, { roomId, role });
    return Promise.resolve();
  }

  removeMember(roomId: string, userId: string): Promise<void> {
    const user = this.users.get(userId);
    if (user?.roomId === roomId) this.users.delete(userId);
    return Promise.resolve();
  }

  transferOwnership(roomId: string, newOwnerId: string): Promise<void> {
    const room = this.rooms.get(roomId);
    if (room) room.ownerId = newOwnerId;
    const user = this.users.get(newOwnerId);
    if (user?.roomId === roomId) user.role = 'OWNER';
    return Promise.resolve();
  }
}
