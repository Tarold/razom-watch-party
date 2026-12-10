import { Writable } from 'node:stream';
import { pino } from 'pino';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { type App, startApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { silentLogger } from '../helpers.js';
import { TestClient } from '../ws-client.js';

const GRACE_MS_PER_SEC = 20;

const ROOM_TOKEN_SECRET = 'integration-secret-0123456789';

/** End-to-end: real WebSocket clients against the real server, as started in production. */
describe('WebSocket server', () => {
  let app: App;
  let clients: TestClient[] = [];

  function start(env: Record<string, string> = {}) {
    return startApp(
      loadConfig({ PORT: '0', HOST: '127.0.0.1', ...env }),
      silentLogger,
      // Grace periods pass 50x faster: 10 s takes 200 ms, 30 s takes 600 ms.
      { graceMsPerSec: GRACE_MS_PER_SEC },
    );
  }

  async function client(userId: string) {
    const c = await TestClient.connect(`ws://127.0.0.1:${app.port}`, userId);
    clients.push(c);
    return c;
  }

  async function createRoom(
    owner: TestClient,
    url = 'https://video.example/1',
  ) {
    owner.send({ action: 'create-room', payload: { url } });
    return owner.next('joined');
  }

  beforeAll(async () => {
    app = await start();
  });

  afterEach(async () => {
    await Promise.all(clients.map((c) => c.close()));
    clients = [];
  });

  afterAll(async () => {
    await app.close();
  });

  it('serves a health check', async () => {
    const res = await fetch(`http://127.0.0.1:${app.port}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok' });
  });

  it('runs the extension flow: create, join, get-state, sync, settings', async () => {
    const alice = await client('user_1');
    const joined = await createRoom(alice);
    expect(joined).toMatchObject({
      roomId: expect.stringMatching(/^\d{3}$/) as string,
      isOwner: true,
      settings: { democracy: true, startDelayMs: 1500, gracePeriodSec: 0 },
      videoUrl: 'https://video.example/1',
    });
    const { roomId } = joined;

    const bob = await client('user_2');
    bob.send({ action: 'join-room', roomId });
    expect(await bob.next('joined')).toMatchObject({ roomId, isOwner: false });
    expect(await alice.next('room-meta-update')).toMatchObject({
      users: ['user_1'],
    });
    expect(await alice.next('room-meta-update')).toMatchObject({
      users: ['user_1', 'user_2'],
      ownerId: 'user_1',
    });

    bob.send({ action: 'get-state', roomId });
    expect(await bob.next('sync-video')).toMatchObject({
      state: { playerStatus: 'INIT', second: 0 },
      initiatorId: 'server',
      version: { seq: 0 },
    });

    const playerState = { playerStatus: 'PLAYING', second: 42.5, timestamp: 1 };
    bob.send({ action: 'video-update', roomId, payload: { playerState } });
    // timestamp 1 is far outside the allowed clock skew, so the server re-stamps it.
    expect(await alice.next('sync-video')).toEqual({
      action: 'sync-video',
      state: { ...playerState, timestamp: expect.any(Number) as number },
      videoUrl: 'https://video.example/1',
      video: { pageUrl: 'https://video.example/1' },
      initiatorId: 'user_2',
      serverTime: expect.any(Number) as number,
      // bob's play is the room's first member-made playback change.
      version: { epoch: expect.any(String) as string, seq: 1 },
    });
    // bob learns the version his change got from the ack, sent to him alone (read first:
    // expectNone below skips past it).
    expect(await bob.next('video-update-ack')).toMatchObject({
      applied: true,
      version: { seq: 1 },
    });
    await alice.expectNone('video-update-ack');
    await bob.expectNone('sync-video');

    alice.send({
      action: 'update-settings',
      roomId,
      payload: { settings: { democracy: false } },
    });
    expect(await bob.next('room-meta-update')).toMatchObject({
      settings: { democracy: false, startDelayMs: 1500, gracePeriodSec: 0 },
    });

    // Bob is no longer allowed to control playback; the update is dropped and Bob gets the
    // room's state back.
    bob.send({ action: 'video-update', roomId, payload: { playerState } });
    expect(await bob.next('sync-video')).toMatchObject({
      state: { playerStatus: 'PLAYING', second: expect.any(Number) as number },
      initiatorId: 'server',
    });
    await alice.expectNone('sync-video');

    expect(app.service.getRoom(roomId)?.settings.democracy).toBe(false);
  });

  it('rejects settings changes from non-owners', async () => {
    const alice = await client('user_1');
    const { roomId } = await createRoom(alice);
    const bob = await client('user_2');
    bob.send({ action: 'join-room', roomId });
    await bob.next('joined');

    bob.send({
      action: 'update-settings',
      roomId,
      payload: { settings: { democracy: false } },
    });
    expect(await bob.next('error')).toEqual({
      action: 'error',
      message: 'Only room owner can change settings',
      code: 'notOwner',
    });
  });

  it('reports unknown rooms and invalid messages as errors', async () => {
    const alice = await client('user_1');
    alice.send({ action: 'join-room', roomId: '000' });
    expect((await alice.next('error')).message).toBe('Room not found');

    alice.sendRaw('not json');
    expect((await alice.next('error')).message).toBe('Invalid JSON');

    alice.send({ action: 'video-update', roomId: '123' });
    expect((await alice.next('error')).message).toMatch(
      /^Invalid message: payload/,
    );
  });

  it('transfers ownership when the owner disconnects and deletes empty rooms', async () => {
    const alice = await client('user_1');
    const { roomId } = await createRoom(alice);
    const bob = await client('user_2');
    bob.send({ action: 'join-room', roomId });
    await bob.next('joined');
    await bob.next('room-meta-update');

    await alice.close();
    expect(await bob.next('room-meta-update')).toMatchObject({
      users: ['user_2'],
      ownerId: 'user_2',
      hosts: ['user_1', 'user_2'],
    });
    expect(app.service.getRoom(roomId)?.ownerId).toBe('user_2');

    bob.send({ action: 'leave-room', roomId });
    await expect.poll(() => app.service.getRoom(roomId)).toBeUndefined();
    const carol = await client('user_3');
    carol.send({ action: 'join-room', roomId });
    expect(await carol.next('error')).toMatchObject({ code: 'roomNotFound' });
  });

  it('tells the others when a member drops and when they come back', async () => {
    const alice = await client('user_1');
    const { roomId } = await createRoom(alice);
    const bob = await client('user_2');
    bob.send({ action: 'join-room', roomId, displayName: 'Olya' });
    await bob.next('joined');

    await bob.close();
    expect(await alice.next('member-left')).toEqual({
      action: 'member-left',
      userId: 'user_2',
      displayName: 'Olya',
    });

    const bobAgain = await client('user_2');
    bobAgain.send({ action: 'join-room', roomId, displayName: 'Olya' });
    await bobAgain.next('joined');
    expect(await alice.next('member-returned')).toEqual({
      action: 'member-returned',
      userId: 'user_2',
      displayName: 'Olya',
    });
    await bobAgain.expectNone('member-returned');
  });

  describe('grace period', () => {
    async function roomWithGrace(gracePeriodSec: number) {
      const alice = await client('user_1');
      const { roomId } = await createRoom(alice);
      await alice.next('room-meta-update');
      alice.send({
        action: 'update-settings',
        roomId,
        payload: { settings: { gracePeriodSec } },
      });
      expect(await alice.next('room-meta-update')).toMatchObject({
        settings: { gracePeriodSec },
      });
      const bob = await client('user_2');
      bob.send({ action: 'join-room', roomId, displayName: 'Olya' });
      expect(await bob.next('joined')).toMatchObject({
        settings: { gracePeriodSec },
      });
      await alice.next('room-meta-update');
      return { alice, bob, roomId };
    }

    it('announces nothing when a member reconnects within the grace period', async () => {
      const { alice, bob, roomId } = await roomWithGrace(30);

      await bob.close();
      const bobAgain = await client('user_2');
      bobAgain.send({ action: 'join-room', roomId, displayName: 'Olya' });
      await bobAgain.next('joined');

      // Well past the 30 s (600 ms here) since the drop.
      await alice.expectNone('member-left', 30 * GRACE_MS_PER_SEC + 300);
      await alice.expectNone('member-returned', 0);
      expect(app.service.getRoom(roomId)?.settings.gracePeriodSec).toBe(30);
    });

    it('announces a member who stays away past the grace period as left, then as returned', async () => {
      const { alice, bob, roomId } = await roomWithGrace(10);

      const droppedAt = Date.now();
      await bob.close();
      expect(await alice.next('member-left')).toEqual({
        action: 'member-left',
        userId: 'user_2',
        displayName: 'Olya',
      });
      expect(Date.now() - droppedAt).toBeGreaterThanOrEqual(
        10 * GRACE_MS_PER_SEC - 20,
      );
      expect(await alice.next('room-meta-update')).toMatchObject({
        users: ['user_1'],
      });

      const bobAgain = await client('user_2');
      bobAgain.send({ action: 'join-room', roomId, displayName: 'Olya' });
      await bobAgain.next('joined');
      expect(await alice.next('member-returned')).toEqual({
        action: 'member-returned',
        userId: 'user_2',
        displayName: 'Olya',
      });
    });
  });

  it('pauses for a member who dropped and resumes with the countdown when they are back', async () => {
    const alice = await client('user_1');
    const { roomId } = await createRoom(alice);
    await alice.next('room-meta-update');
    alice.send({
      action: 'update-settings',
      roomId,
      payload: { settings: { pauseWhenMemberDrops: true, gracePeriodSec: 10 } },
    });
    expect(await alice.next('room-meta-update')).toMatchObject({
      settings: { pauseWhenMemberDrops: true },
    });
    expect(app.service.getRoom(roomId)?.settings.pauseWhenMemberDrops).toBe(
      true,
    );
    const bob = await client('user_2');
    bob.send({ action: 'join-room', roomId, displayName: 'Olya' });
    await bob.next('joined');
    await alice.next('room-meta-update');
    alice.send({
      action: 'video-update',
      roomId,
      payload: {
        playerState: {
          playerStatus: 'PLAYING',
          second: 10,
          timestamp: Date.now(),
        },
      },
    });
    await bob.next('sync-video');

    await bob.close();
    await alice.next('member-left');
    expect(await alice.next('sync-video')).toMatchObject({
      state: { playerStatus: 'PAUSE' },
      initiatorId: 'server',
    });
    expect(await alice.next('waiting')).toEqual({
      action: 'waiting',
      users: [{ userId: 'user_2', displayName: 'Olya' }],
    });

    const bobAgain = await client('user_2');
    bobAgain.send({ action: 'join-room', roomId, displayName: 'Olya' });
    await bobAgain.next('joined');
    expect(await bobAgain.next('waiting')).toEqual({
      action: 'waiting',
      users: [],
    });
    expect(await alice.next('waiting')).toEqual({
      action: 'waiting',
      users: [],
    });
    const resumed = await alice.next('sync-video');
    expect(resumed).toMatchObject({
      state: { playerStatus: 'PLAYING' },
      initiatorId: 'server',
    });
    // The room's start delay (1500 ms): everyone starts together after the countdown.
    expect(resumed.state.timestamp - resumed.serverTime).toBe(1500);
  });

  it('passes a point on the video to the other members', async () => {
    const alice = await client('user_1');
    const { roomId } = await createRoom(alice);
    await alice.next('room-meta-update');
    const bob = await client('user_2');
    bob.send({ action: 'join-room', roomId, displayName: 'Olya' });
    expect(await bob.next('joined')).toMatchObject({ points: true });
    await alice.next('room-meta-update');

    bob.send({ action: 'point', roomId, payload: { x: 0.2, y: 0.9 } });
    expect(await alice.next('member-point')).toEqual({
      action: 'member-point',
      userId: 'user_2',
      displayName: 'Olya',
      x: 0.2,
      y: 0.9,
    });
  });

  it('tells the others who is buffering and waits for them until they recover', async () => {
    const alice = await client('user_1');
    const { roomId } = await createRoom(alice);
    await alice.next('room-meta-update');
    alice.send({
      action: 'update-settings',
      roomId,
      payload: { settings: { pauseWhenMemberDrops: true } },
    });
    await alice.next('room-meta-update');
    const bob = await client('user_2');
    bob.send({ action: 'join-room', roomId, displayName: 'Olya' });
    await bob.next('joined');
    await alice.next('room-meta-update');
    alice.send({
      action: 'video-update',
      roomId,
      payload: {
        playerState: {
          playerStatus: 'PLAYING',
          second: 10,
          timestamp: Date.now(),
        },
      },
    });
    await bob.next('sync-video');

    bob.send({ action: 'buffering', roomId, payload: { buffering: true } });
    expect(await alice.next('member-buffering')).toEqual({
      action: 'member-buffering',
      userId: 'user_2',
      displayName: 'Olya',
      buffering: true,
    });
    expect(await alice.next('sync-video')).toMatchObject({
      state: { playerStatus: 'PAUSE' },
      initiatorId: 'server',
    });
    expect(await alice.next('waiting')).toEqual({
      action: 'waiting',
      users: [{ userId: 'user_2', displayName: 'Olya' }],
    });

    bob.send({ action: 'buffering', roomId, payload: { buffering: false } });
    expect(await alice.next('member-buffering')).toMatchObject({
      buffering: false,
    });
    expect(await alice.next('waiting')).toEqual({
      action: 'waiting',
      users: [],
    });
    const resumed = await alice.next('sync-video');
    expect(resumed).toMatchObject({
      state: { playerStatus: 'PLAYING' },
      initiatorId: 'server',
    });
    expect(resumed.state.timestamp - resumed.serverTime).toBe(1500);
  });

  it('lets the owner recreate a room lost in a restart with its token, and nobody else', async () => {
    await app.close();
    app = await start({ ROOM_TOKEN_SECRET, REQUIRE_ROOM_TOKEN: 'true' });

    const alice = await client('user_1');
    const { roomId, roomName, roomToken } = await createRoom(alice);
    expect(roomToken).toEqual(expect.any(String));
    alice.send({
      action: 'update-settings',
      roomId,
      payload: { settings: { democracy: false } },
    });
    await alice.next('room-meta-update');
    await alice.next('room-meta-update');

    // A restart loses every room: they live in memory.
    await app.close();
    app = await start({ ROOM_TOKEN_SECRET, REQUIRE_ROOM_TOKEN: 'true' });

    // Someone else cannot recreate it as theirs: no token, or the owner's token for a claim
    // that makes them owner.
    const mallory = await client('user_3');
    mallory.send({
      action: 'join-room',
      roomId,
      restore: { roomName, ownerId: 'user_3' },
    });
    expect(await mallory.next('error')).toMatchObject({ code: 'roomNotFound' });
    mallory.send({
      action: 'join-room',
      roomId,
      restore: { roomName, ownerId: 'user_3', roomToken },
    });
    expect(await mallory.next('error')).toMatchObject({ code: 'roomNotFound' });
    expect(app.service.getRoom(roomId)).toBeUndefined();

    // The owner recreates it from what the extension remembers, with the same code.
    const rejoined = await client('user_1');
    rejoined.send({
      action: 'join-room',
      roomId,
      restore: {
        roomName,
        ownerId: 'user_1',
        hosts: ['user_1'],
        settings: { democracy: false },
        roomToken,
      },
    });
    expect(await rejoined.next('joined')).toMatchObject({
      roomId,
      roomName,
      isOwner: true,
      settings: { democracy: false, startDelayMs: 1500, gracePeriodSec: 0 },
    });
    // And then the others join it as usual.
    mallory.send({ action: 'join-room', roomId });
    expect(await mallory.next('joined')).toMatchObject({
      roomId,
      isOwner: false,
    });
  });
  it('keeps a room password secret: only a hash, never in a message or a log line', async () => {
    const PASSWORD = 'correct horse battery';
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString('utf8'));
        done();
      },
    });
    await app.close();
    app = await startApp(
      loadConfig({ PORT: '0', HOST: '127.0.0.1', ROOM_TOKEN_SECRET }),
      pino({ level: 'trace' }, sink),
      { graceMsPerSec: GRACE_MS_PER_SEC },
    );

    const alice = await client('user_1');
    alice.send({ action: 'create-room', password: PASSWORD });
    const created = await alice.next('joined');
    expect(created).toMatchObject({ hasPassword: true });
    const { roomId } = created;

    const bob = await client('user_2');
    bob.send({ action: 'join-room', roomId });
    expect(await bob.next('error')).toMatchObject({ code: 'passwordRequired' });
    bob.send({ action: 'join-room', roomId, password: 'wrong guess' });
    expect(await bob.next('error')).toMatchObject({ code: 'wrongPassword' });
    bob.send({ action: 'join-room', roomId, password: PASSWORD });
    const joined = await bob.next('joined');
    expect(joined).toMatchObject({ roomId, hasPassword: true });
    await bob.close();

    // Back later on a new socket: the access token, not the password.
    const again = await client('user_2');
    again.send({
      action: 'join-room',
      roomId,
      accessToken: joined.accessToken,
    });
    expect(await again.next('joined')).toMatchObject({ roomId });

    // The owner opens the room.
    alice.send({ action: 'set-password', roomId, payload: { password: null } });
    await vi.waitFor(() => {
      expect(
        alice.received.some(
          (m) => m.action === 'room-meta-update' && !m.hasPassword,
        ),
      ).toBe(true);
    });
    const carol = await client('user_3');
    carol.send({ action: 'join-room', roomId });
    expect(await carol.next('joined')).toMatchObject({ hasPassword: false });

    const everything = [
      ...lines,
      ...[alice, bob, again, carol].map((c) => JSON.stringify(c.received)),
    ].join('\n');
    expect(everything).not.toContain(PASSWORD);
    expect(lines.join('')).toContain('Wrong room password');
  });
});
