import assert from 'node:assert/strict';
import { benchTest, waitFor, holds, sleep } from '../lib/test.mjs';

// A speed change made right after applying someone else's action (inside the ~500 ms window
// in which player events are taken as the echo of that remote change) must still reach the room.

const rateOf = (tab) => tab.eval((v) => v.playbackRate);

/** The user picks a speed in the player (like a speed menu: sets video.playbackRate). */
function setRate(tab, rate) {
  tab.user.log(`ACTION rate ${rate} ${tab.page.url()}`);
  return tab.eval((v, r) => { v.playbackRate = r; }, rate);
}

async function pausedPair(bench) {
  const max = await bench.user('max');
  const olya = await bench.user('olya');
  const code = await max.createRoom();
  const m = await max.openVideo('a');
  await olya.joinRoom(code);
  const o = await olya.waitSyncedTab();
  await olya.waitSettled(code);
  await m.waitPaused();
  await o.waitPaused();
  return { max, olya, m, o };
}

async function rateRightAfterSeek(bench, second) {
  const { m, o } = await pausedPair(bench);

  await m.seek(second);
  // Poll fast: the speed change must land well inside the window after the seek arrives.
  await o.waitTime(second, { tolerance: 0.5, interval: 20 });
  await setRate(o, 1.5);

  await waitFor(async () => (await rateOf(m)) === 1.5, { message: 'max at 1.5x', timeout: 5000 });
  // And it sticks for both (no re-applied room state resets it).
  await holds(async () => (await rateOf(m)) === 1.5 && (await rateOf(o)) === 1.5, {
    duration: 2000,
    message: 'both stay at 1.5x',
  });
}

benchTest('a speed change right after a remote seek to the end reaches the room', async ({ bench }) => {
  await rateRightAfterSeek(bench, 120);
});

benchTest('a speed change right after a remote seek mid-video reaches the room', async ({ bench }) => {
  await rateRightAfterSeek(bench, 60);
});

benchTest('a speed change right after a remote play reaches the room', async ({ bench }) => {
  const { m, o } = await pausedPair(bench);
  await m.play();
  await o.waitPlaying({ interval: 20 });
  await setRate(o, 1.5);
  // Playing: drift nudges may add up to ±10% around the room's speed.
  const near = async (tab) => Math.abs((await rateOf(tab)) - 1.5) < 0.16;
  await waitFor(() => near(m), { message: 'max at ~1.5x', timeout: 5000 });
  await sleep(1500);
  assert.ok(await near(m), 'max stays at ~1.5x');
  assert.ok(await near(o), 'olya stays at ~1.5x');
});

// Early: inside the remote window after the start was scheduled (was dropped). Late: after it,
// still before the start (was sent as a pause: nobody started).
for (const [when, afterMs] of [['early', 400], ['late', 900]]) {
benchTest(`a speed change during the common start keeps the start (${when})`, async ({ bench }) => {
  const { m, o } = await pausedPair(bench);
  await m.play();
  // Within the room's start delay (1.5 s): olya's player is held paused for the common start.
  await sleep(afterMs);
  assert.equal((await o.state()).paused, true, 'olya still waits for the start');
  await setRate(o, 1.5);
  // The start goes ahead for both, at the new speed (a speed change is not a pause).
  await m.waitPlaying();
  await o.waitPlaying();
  const near = async (tab) => Math.abs((await rateOf(tab)) - 1.5) < 0.16;
  await waitFor(() => near(m), { message: 'max at ~1.5x', timeout: 5000 });
  await holds(async () => !(await m.state()).paused && !(await o.state()).paused && (await near(o)), {
    duration: 2000,
    message: 'both keep playing at ~1.5x',
  });
});
}
