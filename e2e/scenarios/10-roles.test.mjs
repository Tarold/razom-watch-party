import assert from 'node:assert/strict';
import { benchTest, holds, sleep } from '../lib/test.mjs';

benchTest('democracy off: a participant cannot move the room and is put back', async ({ bench }) => {
  const alice = await bench.user('alice');
  const bob = await bench.user('bob');
  const code = await alice.createRoom();
  await alice.send({ action: 'update-settings', settings: { democracy: false } });
  await alice.waitStorage((s) => s.settings && s.settings.democracy === false);
  const a = await alice.openVideo('a');
  await bob.joinRoom(code);
  const b = await bob.waitSyncedTab();
  await sleep(1000); // bob's first room state applied

  await b.play();
  await b.waitPaused({ timeout: 5000 }); // snapped back to the paused room
  await holds(async () => (await a.state()).paused, { duration: 1500, message: 'alice stays paused' });
  assert.equal((await alice.storage(['isOwner'])).isOwner, true);
});

benchTest('democracy on (default): a participant moves everyone', async ({ bench }) => {
  const alice = await bench.user('alice');
  const bob = await bench.user('bob');
  const code = await alice.createRoom();
  const a = await alice.openVideo('a');
  await bob.joinRoom(code);
  const b = await bob.waitSyncedTab();
  await sleep(1000);

  await b.seek(30);
  await a.waitTime(30, { tolerance: 0.5 });
  await b.play();
  await a.waitPlaying();
});
