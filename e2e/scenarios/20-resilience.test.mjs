import assert from 'node:assert/strict';
import { benchTest, expectInSync, waitFor, sleep } from '../lib/test.mjs';

// The room's start delay (default 1.5 s): a pause before a play's common start is taken for
// the player's own and not sent. Wait it out before acting on a video that just started.
const START_DELAY_MS = 1500;

async function twoInRoom(bench) {
  const alice = await bench.user('alice');
  const bob = await bench.user('bob');
  const code = await alice.createRoom();
  const a = await alice.openVideo('a');
  await bob.joinRoom(code);
  const b = await bob.waitSyncedTab();
  await bob.waitSettled(code);
  return { alice, bob, code, a, b };
}

benchTest('server restart: both reconnect into the same room and keep syncing', async ({ bench }) => {
  const { alice, bob, code, a, b } = await twoInRoom(bench);
  await a.seek(40);
  await b.waitTime(40, { tolerance: 0.5 });

  await bench.server.restart({ downMs: 1500 });
  await alice.waitSettled(code);
  await bob.waitSettled(code);

  await a.play();
  await b.waitPlaying({ timeout: 8000 });
  await waitFor(async () => (await b.time()) > 41, { message: 'bob plays on' });
  await expectInSync([a, b]);
});

benchTest('server restart: owner and settings survive it (rooms live in memory, tokens prove the owner)', async ({ bench }) => {
  const alice = await bench.user('alice');
  const bob = await bench.user('bob');
  const code = await alice.createRoom();
  await alice.send({ action: 'update-settings', settings: { democracy: false } });
  await alice.waitStorage((s) => s.settings && s.settings.democracy === false);
  await bob.joinRoom(code);
  await bob.waitSettled(code);

  await bench.server.restart({ downMs: 1000 });
  await bob.waitSettled(code); // bob may come back first: he must not end up owner
  await alice.waitSettled(code);
  assert.equal((await alice.storage(['isOwner'])).isOwner, true);
  assert.equal((await bob.storage(['isOwner'])).isOwner, false);
  assert.equal((await bob.storage(['settings'])).settings.democracy, false);
}, { serverEnv: { ROOM_TOKEN_SECRET: 'e2e-bench-secret-0123456789', REQUIRE_ROOM_TOKEN: 'true' } });

benchTest('server restart: a play right after reconnecting reaches the room', async ({ bench }) => {
  const { alice, bob, code, a, b } = await twoInRoom(bench);
  await bench.server.restart({ downMs: 1500 });
  await alice.waitStorage((s) => s.roomId === code && s.connected, { timeout: 30_000 });
  await bob.waitStorage((s) => s.roomId === code && s.connected, { timeout: 30_000 });
  await a.play(); // no settling: the user presses play as soon as the popup says connected
  await b.waitPlaying({ timeout: 8000 });
}, { todo: 'known bug (found by the bench 2026-12-08): the play is not sent, alice plays alone' });

benchTest('offline pause: made while the server is down, it reaches the room after reconnect', async ({ bench }) => {
  const { alice, bob, code, a, b } = await twoInRoom(bench);
  await a.play();
  await b.waitPlaying();
  await sleep(START_DELAY_MS + 500);

  await bench.server.stop();
  await bob.waitStorage((s) => !s.connected, { message: 'bob sees the drop' });
  await b.pause();
  await bench.server.start();
  await bob.waitSettled(code);
  await alice.waitSettled(code);
  await a.waitPaused({ timeout: 8000 });
  await expectInSync([a, b], { tolerance: 0.3 });
});

// Chrome stops an idle worker; the room keeps it alive, but a forced stop (update, crash) is
// recovered by the 'reconnect' alarm, which Chrome fires at most once a minute.
benchTest('service worker stopped by Chrome: it comes back and catches up with the room', async ({ bench }) => {
  const { alice, code, a, b } = await twoInRoom(bench);
  await alice.killWorker();
  bench.note('alice worker killed');
  await b.seek(70); // while alice's worker is gone
  await a.waitTime(70, { tolerance: 0.5, timeout: 90_000 });
  await alice.waitSettled(code);
}, { timeout: 150_000 });
