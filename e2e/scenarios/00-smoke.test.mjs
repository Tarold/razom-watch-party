import assert from 'node:assert/strict';
import { benchTest, expectInSync, waitFor } from '../lib/test.mjs';

benchTest('bench boots: the extension connects and creates a room', async ({ bench }) => {
  const alice = await bench.user('alice');
  const code = await alice.createRoom();
  assert.match(code, /^\d{3}$/);
  const s = await alice.storage(['isOwner', 'connected']);
  assert.equal(s.isOwner, true);
  assert.match(await alice.popupText(), new RegExp(code));
});

benchTest('a joiner opens the room video and follows play, pause and seek', async ({ bench }) => {
  const alice = await bench.user('alice');
  const bob = await bench.user('bob');
  const code = await alice.createRoom();
  const a = await alice.openVideo('a');

  await bob.joinRoom(code);
  const b = await bob.waitSyncedTab(); // opened by the extension (autoOpenOnJoin)
  assert.match(b.page.url(), /v=a/);

  await a.play();
  await b.waitPlaying();
  await waitFor(async () => (await b.time()) > 1, { message: 'bob advances' });
  await expectInSync([a, b]);

  await a.pause();
  await b.waitPaused();
  await expectInSync([a, b], { tolerance: 0.3 });

  await a.seek(60);
  await b.waitTime(60, { tolerance: 0.5 });
});
