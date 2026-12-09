import assert from 'node:assert/strict';
import { benchTest, sleep } from '../lib/test.mjs';

benchTest('a video in a cross-origin iframe syncs', async ({ bench }) => {
  const alice = await bench.user('alice');
  const bob = await bench.user('bob');
  const code = await alice.createRoom();
  const a = await alice.openVideo('/iframe.html?v=a');
  await bob.joinRoom(code);
  const b = await bob.waitSyncedTab();
  await sleep(1000);
  await a.seek(25);
  await b.waitTime(25, { tolerance: 0.5 });
});

benchTest('the largest of two videos is the one synced', async ({ bench }) => {
  const alice = await bench.user('alice');
  await alice.createRoom();
  await alice.openVideo('/two-videos.html');
  const { roomVideo } = await alice.storage(['roomVideo']);
  assert.match(JSON.stringify(roomVideo), /big\.webm/);
});

benchTest('a page without a video reports nothing found', async ({ bench }) => {
  const alice = await bench.user('alice');
  await alice.createRoom();
  const tab = await alice.openPage('/no-video.html');
  assert.equal(await tab.sync(), false);
});
