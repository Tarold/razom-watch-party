import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../../src/domain/room.js';
import { MemoryRoomStore } from '../../src/persistence/memory-store.js';

const room = (id: string, ownerId: string) => ({
  id,
  name: `Room ${id}`,
  ownerId,
  settings: { ...DEFAULT_SETTINGS },
  passwordHash: null,
});

describe('MemoryRoomStore', () => {
  it('forgets a member who leaves, and every member of a deleted room', async () => {
    const store = new MemoryRoomStore();
    await store.createRoom(room('101', 'alice'));
    await store.addMember('101', 'alice', 'OWNER');
    await store.addMember('101', 'bob', 'HOST');
    await store.addMember('101', 'carol', 'PARTICIPANT');
    expect(store.memberCount).toBe(3);

    await store.removeMember('101', 'carol');
    expect(store.memberCount).toBe(2);
    await store.deleteRoom('101');
    expect(store.memberCount).toBe(0);
  });

  it('does not grow with users who come and go', async () => {
    const store = new MemoryRoomStore();
    for (let i = 0; i < 1000; i++) {
      const id = String(100 + (i % 900));
      await store.createRoom(room(id, `owner_${i}`));
      await store.addMember(id, `owner_${i}`, 'OWNER');
      await store.addMember(id, `guest_${i}`, 'PARTICIPANT');
      await store.removeMember(id, `guest_${i}`);
      await store.removeMember(id, `owner_${i}`);
      await store.deleteRoom(id);
    }
    expect(store.memberCount).toBe(0);
  });

  it('keeps a member who moved on when their old room is left or deleted', async () => {
    const store = new MemoryRoomStore();
    await store.createRoom(room('101', 'alice'));
    await store.createRoom(room('202', 'bob'));
    await store.addMember('101', 'alice', 'OWNER');
    await store.addMember('101', 'bob', 'HOST');
    // Bob moves to his own room: leaving or deleting the old one must not drop him there.
    await store.addMember('202', 'bob', 'OWNER');
    await store.removeMember('101', 'bob');
    await store.deleteRoom('101');
    expect(store.memberCount).toBe(1);
    expect((await store.findRoom('202'))?.hosts).toEqual(['bob']);
  });

  it('lists only current hosts of the room', async () => {
    const store = new MemoryRoomStore();
    await store.createRoom(room('101', 'alice'));
    await store.addMember('101', 'alice', 'OWNER');
    await store.addMember('101', 'bob', 'HOST');
    await store.addMember('101', 'carol', 'PARTICIPANT');
    await store.removeMember('101', 'bob');
    expect((await store.findRoom('101'))?.hosts).toEqual(['alice']);
  });
});
