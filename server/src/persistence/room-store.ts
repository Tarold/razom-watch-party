import type { MemberRole } from '../domain/room.js';
import type { RoomSettings } from '../protocol.js';

export type PersistedRoom = {
  id: string;
  name: string;
  ownerId: string;
  settings: RoomSettings;
  passwordHash: string | null;
  /** Members currently assigned the OWNER or HOST role. */
  hosts: string[];
};

/**
 * Storage for rooms, memberships and settings, kept apart from live sockets and playback
 * state. In memory only (MemoryRoomStore): after a restart, clients recreate their rooms
 * (see the room tokens in room-token.ts).
 */
export interface RoomStore {
  createRoom(room: {
    id: string;
    name: string;
    ownerId: string;
    settings: RoomSettings;
    passwordHash: string | null;
  }): Promise<void>;
  findRoom(roomId: string): Promise<PersistedRoom | null>;
  roomExists(roomId: string): Promise<boolean>;
  deleteRoom(roomId: string): Promise<void>;
  updateSettings(roomId: string, settings: RoomSettings): Promise<void>;
  updatePassword(roomId: string, passwordHash: string | null): Promise<void>;
  /** Adds a user to a room (moving them out of any previous room) with the given role. */
  addMember(roomId: string, userId: string, role: MemberRole): Promise<void>;
  removeMember(roomId: string, userId: string): Promise<void>;
  transferOwnership(roomId: string, newOwnerId: string): Promise<void>;
}
