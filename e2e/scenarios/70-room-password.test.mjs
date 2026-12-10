import assert from 'node:assert/strict';
import { benchTest, waitFor } from '../lib/test.mjs';

const PASSWORD = 'popcorn-night';
const SECRET = { ROOM_TOKEN_SECRET: 'e2e-room-token-secret-0123' };

/** Everything the extension keeps, as one string: the password must not be in it. */
const storageDump = async (user) => JSON.stringify(await user.storage());

benchTest('a room with a password: asked, refused when wrong, kept out of storage, back on a drop without it', async ({ bench }) => {
  const alice = await bench.user('alice');
  const bob = await bench.user('bob');
  const code = await alice.createRoom({ password: PASSWORD });
  await alice.waitStorage((s) => s.hasPassword === true, { message: 'alice sees the lock' });

  const none = await bob.tryJoinRoom(code);
  assert.equal(none.joined, false);
  assert.equal(none.error && none.error.code, 'passwordRequired');

  const wrong = await bob.tryJoinRoom(code, { password: 'not-it' });
  assert.equal(wrong.joined, false);
  assert.equal(wrong.error && wrong.error.code, 'wrongPassword');

  await bob.joinRoom(code, { password: PASSWORD });
  await bob.waitSettled(code);
  const s = await bob.storage(['hasPassword', 'roomAccess']);
  assert.equal(s.hasPassword, true);
  assert.ok(s.roomAccess && s.roomAccess.accessToken, 'bob keeps an access token');
  for (const user of [alice, bob]) {
    assert.ok(!(await storageDump(user)).includes(PASSWORD), `${user.name} stores no password`);
  }
  assert.ok(!JSON.stringify(bench.server.logs()).includes(PASSWORD), 'the server logs no password');

  // A dropped socket comes back with the access token: nobody asks bob again.
  await bob.dropSocket();
  await bob.waitSettled(code);
  assert.equal((await bob.storage(['roomId'])).roomId, String(code));
});

benchTest('the owner removes the password; a room recreated after a restart keeps it', async ({ bench }) => {
  const alice = await bench.user('alice');
  const bob = await bench.user('bob');
  const carol = await bench.user('carol');
  const code = await alice.createRoom({ password: PASSWORD });
  await alice.openVideo('a');
  await bob.joinRoom(code, { password: PASSWORD });
  await bob.waitSettled(code);

  // Rooms live in memory: after a restart the first one back recreates it, with its password.
  await bench.server.restart();
  await alice.waitSettled(code);
  await bob.waitSettled(code);
  const refused = await carol.tryJoinRoom(code);
  assert.equal(refused.error && refused.error.code, 'passwordRequired');

  // The owner opens the room from the popup.
  const p = await alice.popup();
  await p.reload();
  await p.click('#btn-remove-password');
  await waitFor(async () => (await carol.storage(['lastError'])).lastError, { message: 'carol saw the refusal' });
  await alice.waitStorage((s) => s.hasPassword === false, { message: 'the room is open' });
  await carol.joinRoom(code);
}, { serverEnv: SECRET });
