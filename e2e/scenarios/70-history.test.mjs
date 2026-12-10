// Back / Forward in the synced tab. Chrome restores the page from its back/forward cache
// (`bfcache: true`; Playwright turns the cache off by default) or, without it, loads it again.
import assert from 'node:assert/strict';
import { benchTest, expectInSync, holds, waitFor, sleep } from '../lib/test.mjs';

/** alice (synced on video a) and bob in one room, both settled. */
async function room(bench, { bfcache }) {
  const alice = await bench.user('alice', { bfcache });
  const bob = await bench.user('bob');
  const code = await alice.createRoom();
  const a = await alice.openVideo('a');
  await bob.joinRoom(code);
  const b = await bob.waitSyncedTab();
  await bob.waitSettled(code);
  return { alice, bob, a, b };
}

/** Leaves the video page for one without a video. */
async function leave(bench, tab) {
  bench.note('alice leaves the video page');
  await tab.page.evaluate(() => {
    window.__restored = false;
    addEventListener('pageshow', (e) => { window.__restored = e.persisted; });
  });
  await tab.page.goto(tab.page.url().replace(/video\.html.*/, 'no-video.html'));
}

/** Back to the video page; a page restored from the cache fires no load, so wait for the commit. */
async function back(bench, tab) {
  bench.note('alice goes back');
  await tab.page.goBack({ waitUntil: 'commit' });
  await waitFor(async () => /video\.html/.test(tab.page.url()), { message: 'back on the video page' });
  return tab.page.evaluate(() => window.__restored === true).catch(() => false);
}

for (const bfcache of [true, false]) {
  const how = bfcache ? 'from the back/forward cache' : 'reloaded';

  benchTest(`back to the video (${how}): catches up with a room that moved on, then leads again`, async ({ bench }) => {
    const { alice, a, b } = await room(bench, { bfcache });
    await leave(bench, a);
    await sleep(1000);
    await b.seek(60);
    await b.play();
    await b.waitPlaying();

    const restored = await back(bench, a);
    assert.equal(restored, bfcache, bfcache ? 'restored from the cache' : 'loaded again');
    await a.waitPlaying();
    await expectInSync([a, b]);
    assert.equal((await alice.storage(['videoAttached'])).videoAttached, true);

    await sleep(2000); // the start delay and the resync settle
    await a.seek(20);
    await b.waitTime(20, { tolerance: 1.5 });
    await a.pause();
    await b.waitPaused();
  });

  benchTest(`leaving the video page (${how}) does not pause the room; back plays along`, async ({ bench }) => {
    const { a, b } = await room(bench, { bfcache });
    await a.play();
    await b.waitPlaying();
    await sleep(2000); // past the start delay: a pause now would be sent
    await leave(bench, a);
    await holds(async () => !(await b.state()).paused, { duration: 2500 });

    await back(bench, a);
    await a.waitPlaying();
    await expectInSync([a, b]);
  });
}

benchTest('back in a tab the room no longer syncs leaves it alone', async ({ bench }) => {
  const { alice, a, b } = await room(bench, { bfcache: true });
  const firstTab = await alice.tabId(a.page);
  await leave(bench, a);
  // Synced elsewhere meanwhile: a new tab with the same video.
  const other = await alice.openVideo('a');
  const otherTab = await alice.tabId(other.page);
  await waitFor(async () => (await alice.storage(['syncedTabId'])).syncedTabId === otherTab, {
    message: 'the new tab is synced',
  });

  assert.equal(await back(bench, a), true, 'restored from the cache');
  await sleep(2000);
  assert.equal((await alice.storage(['syncedTabId'])).syncedTabId, otherTab);
  assert.notEqual(firstTab, otherTab);

  // The old tab's player is not the room's any more: its seek goes nowhere.
  await a.seek(90);
  await holds(async () => Math.abs((await b.time()) - 90) > 5, { duration: 2000 });
  await other.seek(40);
  await b.waitTime(40, { tolerance: 1 });
});
