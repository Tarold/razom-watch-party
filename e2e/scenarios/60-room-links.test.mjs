import assert from 'node:assert/strict';
import { benchTest, waitFor, holds } from '../lib/test.mjs';

/** Every tab's URL in a user's browser. */
const tabUrls = (user) =>
  user.sw(async () => (await chrome.tabs.query({})).map((t) => t.url)); // eslint-disable-line no-undef

benchTest('the next video on the same site opens for the others by itself', async ({ bench }) => {
  const alice = await bench.user('alice');
  const bob = await bench.user('bob');
  const code = await alice.createRoom();
  await alice.openVideo('a');
  await bob.joinRoom(code);
  await bob.waitSyncedTab();
  await bob.waitSettled(code);

  await alice.openVideo('b'); // same host: the next episode
  await waitFor(async () => (await tabUrls(bob)).some((u) => u && u.includes('v=b')), {
    timeout: 15000,
    message: 'bob opened video b',
  });
  const { offerVideo } = await bob.storage(['offerVideo']);
  assert.equal(offerVideo, null);
});

benchTest('a video on another site is offered with its site, never opened by itself', async ({ bench }) => {
  const alice = await bench.user('alice');
  const bob = await bench.user('bob');
  const code = await alice.createRoom();
  await alice.openVideo('a'); // on 127.0.0.1
  await bob.joinRoom(code);
  await bob.waitSyncedTab();
  await bob.waitSettled(code);

  await alice.openVideo('c', { host: 'localhost' }); // the room moves to another site
  const s = await bob.waitStorage((st) => st.offerVideo && st.offerVideo.pageUrl.includes('localhost'), {
    timeout: 15000,
    message: 'bob is offered the video on localhost',
  });
  assert.match(s.offerVideo.pageUrl, /v=c/);
  await holds(async () => !(await tabUrls(bob)).some((u) => u && u.includes('localhost')), {
    duration: 3000,
  });
  // The popup names the site, whatever title the room sent.
  await waitFor(async () => /localhost/.test(await bob.popupText()), { message: 'popup shows the site' });
});
