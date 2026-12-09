import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RoomService } from '../../src/domain/room-service.js';
import { MemoryRoomStore } from '../../src/persistence/memory-store.js';
import { type SyncServer, createSyncServer } from '../../src/ws/server.js';
import { silentLogger } from '../helpers.js';
import { TestClient } from '../ws-client.js';

/** The WebSocket layer against the in-memory store: identity, room binding, ping. */
describe('WebSocket server', () => {
  let store: MemoryRoomStore;
  let server: SyncServer;
  let port: number;
  let clients: TestClient[] = [];

  beforeEach(async () => {
    store = new MemoryRoomStore();
    server = createSyncServer({
      service: new RoomService(store, silentLogger),
      logger: silentLogger,
    });
    ({ port } = await server.listen(0, '127.0.0.1'));
  });

  afterEach(async () => {
    await Promise.all(clients.map((c) => c.close()));
    clients = [];
    await server.close();
  });

  async function client(userId: string) {
    const c = await TestClient.connect(`ws://127.0.0.1:${port}`, userId);
    clients.push(c);
    return c;
  }

  /** Alice creates a room, Bob joins it. */
  async function roomOfTwo() {
    const alice = await client('alice');
    alice.send({
      action: 'create-room',
      payload: { url: 'https://v.example' },
    });
    const { roomId } = await alice.next('joined');
    const bob = await client('bob');
    bob.send({ action: 'join-room', roomId });
    await bob.next('joined');
    await alice.next('room-meta-update');
    await alice.next('room-meta-update');
    return { alice, bob, roomId };
  }

  describe('identity', () => {
    it('rejects a message whose userId differs from the first one on the socket', async () => {
      const { alice, roomId } = await roomOfTwo();
      const mallory = await client('mallory');
      mallory.send({ action: 'ping', clientTime: 1 });
      await mallory.next('pong');

      // Mallory tries to act as Alice (the owner) on her own socket.
      mallory.send({
        action: 'join-room',
        roomId,
        userId: 'alice',
      });
      expect(await mallory.next('error')).toEqual({
        action: 'error',
        message: 'User id cannot change on this connection',
        code: 'identityMismatch',
      });
      await mallory.expectNone('joined');
      await alice.expectNone('room-meta-update');
    });

    it('fixes the identity with the first message even if it is a ping', async () => {
      const bob = await client('bob');
      bob.send({ action: 'ping', clientTime: 1 });
      bob.send({ action: 'create-room', userId: 'someone-else' });
      expect((await bob.next('error')).code).toBe('identityMismatch');
      await bob.expectNone('joined');
    });

    it('keeps working for the same userId after a rejected message', async () => {
      const bob = await client('bob');
      bob.send({ action: 'create-room' });
      await bob.next('joined');
      bob.send({ action: 'ping', clientTime: 1, userId: 'eve' });
      expect((await bob.next('error')).code).toBe('identityMismatch');
      bob.send({ action: 'ping', clientTime: 2 });
      expect(await bob.next('pong')).toMatchObject({ clientTime: 2 });
    });
  });

  describe('room binding', () => {
    it('relays buffering only from a socket in that room', async () => {
      const { alice, bob, roomId } = await roomOfTwo();
      const mallory = await client('mallory');
      mallory.send({ action: 'ping', clientTime: 1 });
      await mallory.next('pong');
      mallory.send({
        action: 'buffering',
        roomId,
        payload: { buffering: true },
      });
      await alice.expectNone('member-buffering');
      await mallory.expectNone('error');

      bob.send({ action: 'buffering', roomId, payload: { buffering: true } });
      expect(await alice.next('member-buffering')).toEqual({
        action: 'member-buffering',
        userId: 'bob',
        displayName: null,
        buffering: true,
      });
    });

    it('refuses room actions for a room the socket has not joined', async () => {
      const { alice, roomId } = await roomOfTwo();
      const mallory = await client('mallory');
      mallory.send({ action: 'create-room' });
      await mallory.next('joined');

      // Playback messages are dropped quietly: a rejoining client sends them routinely.
      mallory.send({ action: 'get-state', roomId });
      await mallory.expectNone('sync-video');

      mallory.send({
        action: 'video-update',
        roomId,
        payload: {
          playerState: { playerStatus: 'PLAYING', second: 5, timestamp: 1 },
        },
      });
      // Still acked: clients match acks to their video-updates by counting.
      expect(await mallory.next('video-update-ack')).toMatchObject({
        applied: false,
        reason: 'notInRoom',
      });
      await alice.expectNone('sync-video');
      await mallory.expectNone('error');

      mallory.send({
        action: 'update-settings',
        roomId,
        payload: { settings: { democracy: false } },
      });
      expect(await mallory.next('error')).toEqual({
        action: 'error',
        message: 'Not in this room',
        code: 'notInRoom',
      });
      await alice.expectNone('room-meta-update');
    });

    it('refuses room actions before joining any room', async () => {
      const { roomId } = await roomOfTwo();
      const eve = await client('eve');
      eve.send({ action: 'get-state', roomId });
      await eve.expectNone('sync-video');
      eve.send({
        action: 'update-settings',
        roomId,
        payload: { settings: {} },
      });
      expect((await eve.next('error')).code).toBe('notInRoom');
    });

    it('refuses room actions after leaving the room', async () => {
      const { bob, roomId } = await roomOfTwo();
      bob.send({ action: 'leave-room', roomId });
      bob.send({ action: 'get-state', roomId });
      await bob.expectNone('sync-video');
      bob.send({
        action: 'update-settings',
        roomId,
        payload: { settings: {} },
      });
      expect((await bob.next('error')).code).toBe('notInRoom');
    });

    it('serves room actions queued right behind the join', async () => {
      const alice = await client('alice');
      alice.send({
        action: 'create-room',
        payload: { url: 'https://v.example' },
      });
      const { roomId } = await alice.next('joined');
      const bob = await client('bob');
      bob.send({ action: 'join-room', roomId });
      bob.send({ action: 'get-state', roomId });
      expect(await bob.next('sync-video')).toMatchObject({
        initiatorId: 'server',
      });
      await bob.expectNone('error');
    });

    it('snaps a refused video-update back to the room state', async () => {
      const { alice, bob, roomId } = await roomOfTwo();
      alice.send({
        action: 'update-settings',
        roomId,
        payload: { settings: { democracy: false } },
      });
      await bob.next('room-meta-update');

      bob.send({
        action: 'video-update',
        roomId,
        payload: {
          playerState: { playerStatus: 'PLAYING', second: 5, timestamp: 1 },
        },
      });
      expect(await bob.next('sync-video')).toMatchObject({
        state: { playerStatus: 'INIT', second: 0 },
        initiatorId: 'server',
      });
      await alice.expectNone('sync-video');
    });
  });

  describe('ping', () => {
    it('answers a ping at once even while the socket waits on storage', async () => {
      const alice = await client('alice');
      alice.send({ action: 'create-room' });
      const { roomId } = await alice.next('joined');

      let release = () => {};
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const addMember = store.addMember.bind(store);
      store.addMember = async (...args) => {
        await blocked;
        return addMember(...args);
      };

      const bob = await client('bob');
      bob.send({ action: 'join-room', roomId });
      bob.send({ action: 'ping', clientTime: 123 });
      expect(await bob.next('pong')).toMatchObject({ clientTime: 123 });
      expect(bob.received.some((m) => m.action === 'joined')).toBe(false);

      release();
      await bob.next('joined');
    });

    it('answers a ping before recording activity, without waiting for storage', async () => {
      const alice = await client('alice');
      alice.send({ action: 'create-room' });
      const { roomId } = await alice.next('joined');

      const touched: string[] = [];
      // A write that never finishes: the pong and later messages must not wait for it.
      store.touchMember = (room, userId) => {
        touched.push(`${room}:${userId}`);
        return new Promise<void>(() => {});
      };

      alice.send({ action: 'ping', clientTime: 1 });
      expect(await alice.next('pong')).toMatchObject({ clientTime: 1 });
      expect(touched).toEqual([`${roomId}:alice`]);

      alice.send({ action: 'get-state', roomId });
      await alice.next('sync-video');
      alice.send({ action: 'ping', clientTime: 2 });
      expect(await alice.next('pong')).toMatchObject({ clientTime: 2 });
      expect(touched).toHaveLength(1); // throttled
    });

    it('records no activity for a socket that is not in a room', async () => {
      let touches = 0;
      store.touchMember = () => {
        touches++;
        return Promise.resolve();
      };
      const bob = await client('bob');
      bob.send({ action: 'ping', clientTime: 1 });
      await bob.next('pong');
      expect(touches).toBe(0);
    });
  });

  it('acks a video-update that failed validation, in order and with its id', async () => {
    const { bob, roomId } = await roomOfTwo();
    const playing = {
      playerStatus: 'PLAYING',
      second: 5,
      timestamp: Date.now(),
    };
    bob.send({
      action: 'video-update',
      roomId,
      payload: { playerState: playing, updateId: 1 },
    });
    bob.send({
      action: 'video-update',
      roomId,
      payload: { videoUrl: 'x'.repeat(5000), updateId: 2 },
    });
    expect((await bob.next('error')).code).toBe('invalidMessage');
    const first = await bob.next('video-update-ack');
    const second = await bob.next('video-update-ack');
    expect([first, second]).toMatchObject([
      { applied: true, updateId: 1 },
      { applied: false, reason: 'invalid', updateId: 2 },
    ]);
  });

  it('acks a video-update rejected for a different user id', async () => {
    const { bob, roomId } = await roomOfTwo();
    bob.send({
      action: 'video-update',
      userId: 'mallory',
      roomId,
      payload: { updateId: 7 },
    });
    expect((await bob.next('error')).code).toBe('identityMismatch');
    expect(await bob.next('video-update-ack')).toMatchObject({
      applied: false,
      reason: 'invalid',
      updateId: 7,
    });
  });

  it('tags invalid messages with a code', async () => {
    const bob = await client('bob');
    bob.sendRaw('not json');
    expect(await bob.next('error')).toEqual({
      action: 'error',
      message: 'Invalid JSON',
      code: 'invalidMessage',
    });
  });
});
