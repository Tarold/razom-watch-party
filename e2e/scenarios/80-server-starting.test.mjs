import assert from 'node:assert/strict';
import { benchTest, waitFor } from '../lib/test.mjs';

// The free server sleeps and takes about a minute to wake: a create made meanwhile must say so
// in the popup, keep trying, and end in the room once the server is up.

const joinResult = (p) => p.evaluate(() => document.getElementById('join-result').textContent);
const createDisabled = (p) => p.evaluate(() => document.getElementById('btn-create').disabled);

benchTest('server starting: create says "wait" and creates the room once the server is up', async ({ bench }) => {
  const alice = await bench.user('alice');
  const p = await alice.popup();
  await bench.server.stop();

  await p.click('#btn-create');
  await waitFor(async () => /starting up/i.test(await joinResult(p)), {
    timeout: 8000,
    message: 'popup says the server is starting up',
  });
  assert.ok(await createDisabled(p), 'create is off while waiting');
  bench.note('server back');

  await bench.server.start();
  const s = await alice.waitStorage((s) => s.roomId && s.connected, {
    timeout: 20_000,
    message: 'room created after the server woke',
  });
  assert.equal(s.pendingJoin, null);
  // In the room now: the menu (with its notice) is gone, and create works again after leaving.
  await alice.leaveRoom();
  await waitFor(async () => !(await createDisabled(p)), { message: 'create is on again' });
  assert.equal(await joinResult(p), '');
});

benchTest('server starting: a create that never reaches the server gives up and says so', async ({ bench }) => {
  const alice = await bench.user('alice');
  const p = await alice.popup();
  await bench.server.stop();

  await p.click('#btn-create');
  await alice.waitStorage((s) => s.pendingJoin, { message: 'create pending' });
  // Past the retry window: the next failed attempt is the last.
  await alice.sw('freshJoinStartedAt = Date.now() - 10 * 60 * 1000');
  const s = await alice.waitStorage((s) => s.lastError, { timeout: 15_000, message: 'gave up' });
  assert.equal(s.lastError.code, 'serverUnavailable');
  assert.ok(!s.roomId);
  await waitFor(async () => /not responding/i.test(await joinResult(p)), {
    message: 'popup says the server is not responding',
  });
  assert.ok(!(await createDisabled(p)), 'create is on again');
});
