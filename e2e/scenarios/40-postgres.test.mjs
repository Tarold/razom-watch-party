// Runs only with Postgres: E2E_DATABASE_URL=postgres://videosync:videosync@localhost:55432/videosync
// (any database on that server; the bench creates and drops a database of its own).
import assert from 'node:assert/strict';
import { benchTest } from '../lib/test.mjs';

const skip = process.env.E2E_DATABASE_URL ? false : 'set E2E_DATABASE_URL to run against Postgres';

benchTest('postgres: owner and settings survive a server restart', async ({ bench }) => {
  const alice = await bench.user('alice');
  const bob = await bench.user('bob');
  const code = await alice.createRoom();
  await alice.send({ action: 'update-settings', settings: { democracy: false } });
  await alice.waitStorage((s) => s.settings && s.settings.democracy === false);
  await bob.joinRoom(code);

  await bench.server.restart({ downMs: 1000 });
  await bob.waitSettled(code); // bob may come back first: the room comes from the database
  await alice.waitSettled(code);
  assert.equal((await alice.storage(['isOwner'])).isOwner, true);
  assert.equal((await bob.storage(['isOwner'])).isOwner, false);
  assert.equal((await bob.storage(['settings'])).settings.democracy, false);
}, { skip, postgres: true, serverEnv: { ROOM_TOKEN_SECRET: 'e2e-bench-secret-0123456789' } });
