import { beforeEach, describe, expect, it } from 'vitest';
import {
  AttemptLimiter,
  hashPassword,
  verifyPassword,
} from '../../src/domain/password.js';
import { RoomService } from '../../src/domain/room-service.js';
import { signRoomToken, verifyRoomToken } from '../../src/domain/room-token.js';
import { MemoryRoomStore } from '../../src/persistence/memory-store.js';
import { parseClientMessage } from '../../src/protocol.js';
import { FakeConnection, sequence, silentLogger } from '../helpers.js';

const SECRET = 'test-secret-of-sixteen-chars';
const PASSWORD = 'popcorn42';

describe('password hashing', () => {
  it('verifies the password and nothing else, and salts every hash', async () => {
    const a = await hashPassword(PASSWORD);
    const b = await hashPassword(PASSWORD);
    expect(a).not.toBe(b);
    expect(a).not.toContain(PASSWORD);
    expect(await verifyPassword(PASSWORD, a)).toBe(true);
    expect(await verifyPassword(PASSWORD, b)).toBe(true);
    expect(await verifyPassword('popcorn43', a)).toBe(false);
    expect(await verifyPassword('', a)).toBe(false);
  });

  it('refuses hashes with other parameters (a client could send a costly one)', async () => {
    const hash = await hashPassword(PASSWORD);
    expect(
      await verifyPassword(
        PASSWORD,
        hash.replace('scrypt$16384', 'scrypt$1048576'),
      ),
    ).toBe(false);
    expect(await verifyPassword(PASSWORD, 'not a hash')).toBe(false);
  });
});

describe('AttemptLimiter', () => {
  it('blocks a client after too many failures until the window passes', () => {
    let now = 0;
    const limiter = new AttemptLimiter({
      maxFailures: 2,
      windowMs: 1000,
      now: () => now,
    });
    expect(limiter.allowed('ip')).toBe(true);
    limiter.fail('ip');
    limiter.fail('ip');
    expect(limiter.allowed('ip')).toBe(false);
    expect(limiter.allowed('other')).toBe(true);
    now = 1000;
    expect(limiter.allowed('ip')).toBe(true);
  });
});

describe('room tokens with a password', () => {
  it('keep v1 tokens valid for a room without a password', () => {
    const claims = { roomId: '123', ownerId: 'a', hosts: ['a'] };
    const token = signRoomToken(SECRET, claims);
    expect(
      verifyRoomToken(SECRET, token, { ...claims, passwordHash: null }),
    ).toBe(true);
  });

  it('do not verify once the password hash is dropped or swapped', async () => {
    const passwordHash = await hashPassword(PASSWORD);
    const claims = { roomId: '123', ownerId: 'a', hosts: ['a'], passwordHash };
    const token = signRoomToken(SECRET, claims);
    expect(verifyRoomToken(SECRET, token, claims)).toBe(true);
    expect(
      verifyRoomToken(SECRET, token, { ...claims, passwordHash: null }),
    ).toBe(false);
    expect(
      verifyRoomToken(SECRET, token, {
        ...claims,
        passwordHash: await hashPassword('other'),
      }),
    ).toBe(false);
  });
});

describe('protocol', () => {
  it('accepts a password on create and join, and set-password with null', () => {
    expect(
      parseClientMessage(
        JSON.stringify({
          action: 'create-room',
          userId: 'u',
          password: PASSWORD,
        }),
      ).ok,
    ).toBe(true);
    expect(
      parseClientMessage(
        JSON.stringify({
          action: 'create-room',
          userId: 'u',
          password: 'abc',
        }),
      ).ok,
    ).toBe(false); // too short to set
    expect(
      parseClientMessage(
        JSON.stringify({
          action: 'set-password',
          userId: 'u',
          roomId: '123',
          payload: { password: null },
        }),
      ).ok,
    ).toBe(true);
  });
});

describe('RoomService with room passwords', () => {
  let store: MemoryRoomStore;
  let service: RoomService;

  beforeEach(() => {
    store = new MemoryRoomStore();
    service = new RoomService(store, silentLogger, {
      random: sequence(0.5),
      roomTokenSecret: SECRET,
    });
  });

  async function lockedRoom() {
    const alice = new FakeConnection();
    const room = await service.createRoom(
      'alice',
      alice,
      undefined,
      undefined,
      PASSWORD,
    );
    if (!room) throw new Error('room not created');
    return { room, alice };
  }

  it('keeps only the hash and tells members a hash and an access token, never the password', async () => {
    const { room, alice } = await lockedRoom();
    expect(room.passwordHash).toMatch(/^scrypt\$/);
    expect(JSON.stringify(alice.messages)).not.toContain(PASSWORD);
    const joined = alice.ofType('joined')[0];
    expect(joined).toMatchObject({ hasPassword: true });
    expect(joined?.passwordHash).toBe(room.passwordHash);
    expect(joined?.accessToken).toEqual(expect.any(String));
    expect((await store.findRoom(room.id))?.passwordHash).toBe(
      room.passwordHash,
    );
  });

  it('asks for the password, refuses a wrong one and lets the right one in', async () => {
    const { room } = await lockedRoom();
    const bob = new FakeConnection();
    expect(await service.joinRoom(room.id, 'bob', bob)).toBeNull();
    expect(bob.last()).toMatchObject({ code: 'passwordRequired' });

    expect(
      await service.joinRoom(room.id, 'bob', bob, undefined, undefined, {
        password: 'nope',
        client: 'ip-b',
      }),
    ).toBeNull();
    expect(bob.last()).toMatchObject({ code: 'wrongPassword' });
    expect(room.members.has('bob')).toBe(false);

    expect(
      await service.joinRoom(room.id, 'bob', bob, undefined, undefined, {
        password: PASSWORD,
        client: 'ip-b',
      }),
    ).not.toBeNull();
    expect(bob.ofType('joined')[0]).toMatchObject({ hasPassword: true });
  });

  it('lets a member back in with their access token, and a replaced socket as it is', async () => {
    const { room, alice } = await lockedRoom();
    const accessToken = alice.ofType('joined')[0]?.accessToken ?? '';
    await service.leaveRoom(room.id, 'alice');
    // alice's room is gone with her: make a fresh one with bob still in it.
    const again = await lockedRoom();
    const token = again.alice.ofType('joined')[0]?.accessToken ?? '';
    expect(token).not.toBe('');
    expect(accessToken).not.toBe('');

    const bob = new FakeConnection();
    expect(
      await service.joinRoom(again.room.id, 'bob', bob, undefined, undefined, {
        accessToken: token,
      }),
    ).not.toBeNull();
    // A second socket for the same member: no password asked.
    expect(
      await service.joinRoom(again.room.id, 'bob', new FakeConnection()),
    ).not.toBeNull();
  });

  it('an access token of another room or an old password lets nobody in', async () => {
    const { room, alice } = await lockedRoom();
    const oldToken = alice.ofType('joined')[0]?.accessToken ?? '';
    await service.setPassword(room.id, 'alice', 'new-password', alice);
    const bob = new FakeConnection();
    expect(
      await service.joinRoom(room.id, 'bob', bob, undefined, undefined, {
        accessToken: oldToken,
      }),
    ).toBeNull();
    expect(bob.last()).toMatchObject({ code: 'passwordRequired' });
    expect(
      await service.joinRoom(room.id, 'bob', bob, undefined, undefined, {
        password: PASSWORD,
        client: 'ip-b',
      }),
    ).toBeNull();
    expect(
      await service.joinRoom(room.id, 'bob', bob, undefined, undefined, {
        password: 'new-password',
        client: 'ip-b',
      }),
    ).not.toBeNull();
  });

  it('stops a client after 5 wrong passwords, even with the right one', async () => {
    const { room } = await lockedRoom();
    const eve = new FakeConnection();
    const access = (password: string, client = 'ip-eve') => ({
      password,
      client,
    });
    for (let i = 0; i < 5; i++) {
      await service.joinRoom(
        room.id,
        'eve',
        eve,
        undefined,
        undefined,
        access(`guess${String(i)}`),
      );
    }
    expect(
      await service.joinRoom(
        room.id,
        'eve',
        eve,
        undefined,
        undefined,
        access(PASSWORD),
      ),
    ).toBeNull();
    expect(eve.last()).toMatchObject({ code: 'tooManyAttempts' });
    // Another address is not held up yet.
    expect(
      await service.joinRoom(
        room.id,
        'bob',
        new FakeConnection(),
        undefined,
        undefined,
        access(PASSWORD, 'ip-bob'),
      ),
    ).not.toBeNull();
  });

  it('stops guessing in a room after 10 wrong passwords from any addresses, not members with a token', async () => {
    const { room, alice } = await lockedRoom();
    const token = alice.ofType('joined')[0]?.accessToken ?? '';
    for (let i = 0; i < 10; i++) {
      await service.joinRoom(
        room.id,
        `eve${String(i)}`,
        new FakeConnection(),
        undefined,
        undefined,
        { password: 'guess', client: `ip-${String(i)}` },
      );
    }
    const bob = new FakeConnection();
    expect(
      await service.joinRoom(room.id, 'bob', bob, undefined, undefined, {
        password: PASSWORD,
        client: 'ip-fresh',
      }),
    ).toBeNull();
    expect(bob.last()).toMatchObject({ code: 'tooManyAttempts' });
    expect(
      await service.joinRoom(
        room.id,
        'carol',
        new FakeConnection(),
        undefined,
        undefined,
        { accessToken: token },
      ),
    ).not.toBeNull();
  });

  it('only the owner sets the password; removing it opens the room', async () => {
    const { room, alice } = await lockedRoom();
    const bob = new FakeConnection();
    await service.joinRoom(room.id, 'bob', bob, undefined, undefined, {
      password: PASSWORD,
    });
    await service.setPassword(room.id, 'bob', null, bob);
    expect(bob.last()).toMatchObject({ code: 'notOwner' });
    expect(room.passwordHash).not.toBeNull();

    alice.clear();
    await service.setPassword(room.id, 'alice', null, alice);
    expect(room.passwordHash).toBeNull();
    expect(alice.last()).toMatchObject({
      action: 'room-meta-update',
      hasPassword: false,
    });
    expect(
      await service.joinRoom(room.id, 'carol', new FakeConnection()),
    ).not.toBeNull();
  });

  it('a room recreated after a restart keeps its password; its token cannot drop it', async () => {
    const { room, alice } = await lockedRoom();
    const joined = alice.ofType('joined')[0];
    const roomToken = joined?.roomToken ?? '';
    const passwordHash = joined?.passwordHash ?? '';
    const accessToken = joined?.accessToken ?? '';

    const restarted = () =>
      new RoomService(new MemoryRoomStore(), silentLogger, {
        roomTokenSecret: SECRET,
        requireRoomToken: true,
      });

    // Without the hash the token does not verify: no open copy of the room.
    const stripped = restarted();
    expect(
      await stripped.joinRoom(room.id, 'alice', new FakeConnection(), {
        ownerId: 'alice',
        hosts: ['alice'],
        roomToken,
      }),
    ).toBeNull();

    const server = restarted();
    const recreated = await server.joinRoom(
      room.id,
      'alice',
      new FakeConnection(),
      { ownerId: 'alice', hosts: ['alice'], roomToken, passwordHash },
    );
    expect(recreated?.passwordHash).toBe(passwordHash);
    // Others still need the password, or the access token from before the restart.
    const bob = new FakeConnection();
    expect(await server.joinRoom(room.id, 'bob', bob)).toBeNull();
    expect(bob.last()).toMatchObject({ code: 'passwordRequired' });
    expect(
      await server.joinRoom(
        room.id,
        'carol',
        new FakeConnection(),
        undefined,
        undefined,
        { accessToken },
      ),
    ).not.toBeNull();
  });
});
