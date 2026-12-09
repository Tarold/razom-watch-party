import { benchTest, waitFor, holds, sleep } from '../lib/test.mjs';

// A user's seek made in the first moments after "Sync this tab" (before or while the room's
// first state is applied, or while it is re-requested) is a real action: it must become the
// room's state, not be dropped as an echo of our own changes and then rolled back.

/** The room's position as the user's service worker knows it (the server's state). */
async function roomSecond(user) {
  const d = await user.debugState();
  return d.roomState && d.roomState.state ? d.roomState.state.second : null;
}

/** Alice keeps her seek to 30 s, the room takes it, and a joiner lands there. */
async function expectSeekStands(bench, alice, a, code) {
  // Not rolled back: alice stays at 30 well past every initial window (remote, warm-up).
  await holds(async () => Math.abs((await a.time()) - 30) < 0.5, {
    duration: 4000,
    message: 'alice stays at 30 s',
  });
  await waitFor(async () => Math.abs(((await roomSecond(alice)) ?? -1) - 30) < 0.5, {
    message: 'the room is at 30 s',
  });
  const bob = await bench.user('bob');
  await bob.joinRoom(code);
  const b = await bob.waitSyncedTab();
  await bob.waitSettled(code);
  await b.waitTime(30, { tolerance: 0.5 });
}

benchTest('a seek before the first room state is applied becomes the room\'s state', async ({ bench }) => {
  const alice = await bench.user('alice');
  const code = await alice.createRoom();
  const a = await alice.openPage('a');
  await waitFor(async () => (await a.state()).readyState >= 1, { message: 'video metadata' });
  // The user seeks the moment the extension picks the video ("Video found" toast), i.e. while
  // the content script still waits for the room's first state (isInitializing).
  await a.page.evaluate(() => {
    const seekOnToast = new MutationObserver(() => {
      if (!document.getElementById('razom-toasts')) return;
      seekOnToast.disconnect();
      document.querySelector('video').currentTime = 30;
    });
    seekOnToast.observe(document.documentElement, { childList: true, subtree: true });
  });
  alice.log('ACTION seek 30 (in the page, as soon as the video is picked)');
  await alice.syncTab(a.page);
  await expectSeekStands(bench, alice, a, code);
});

// With a real server's latency the first state's re-request ("request-server-state") is still
// on its way when the user seeks: its reply, older than the seek, must not put the video back.
for (const afterMs of [0, 250]) {
  benchTest(`with 300 ms latency, a seek ${afterMs} ms after the room's first state stands`, async ({ bench }) => {
    const alice = await bench.user('alice');
    const code = await alice.createRoom();
    // Every server message reaches alice's worker 300 ms late (in order), as over the internet.
    await alice.sw(() => {
      const handle = socket.onmessage; // eslint-disable-line no-undef
      socket.onmessage = (e) => setTimeout(() => handle(e), 300); // eslint-disable-line no-undef
    });
    const a = await alice.openPage('a');
    await waitFor(async () => (await a.state()).readyState >= 1, { message: 'video metadata' });
    // The second toast ("Synced") shows when the room's first state is applied.
    await a.page.evaluate((ms) => {
      const seekOnSynced = new MutationObserver(() => {
        const toasts = document.getElementById('razom-toasts');
        if (!toasts || toasts.children.length < 2) return;
        seekOnSynced.disconnect();
        setTimeout(() => {
          document.querySelector('video').currentTime = 30;
          window.seekDone = true;
        }, ms);
      });
      seekOnSynced.observe(document.documentElement, { childList: true, subtree: true });
    }, afterMs);
    alice.log(`ACTION seek 30 (in the page, ${afterMs} ms after "Synced")`);
    await alice.syncTab(a.page);
    await waitFor(() => a.page.evaluate(() => window.seekDone), { message: 'alice seeked' });
    await expectSeekStands(bench, alice, a, code);
  });
}

for (const delayMs of [0, 400, 800, 1200]) {
  benchTest(`a seek ${delayMs} ms after syncing becomes the room's state`, async ({ bench }) => {
    const alice = await bench.user('alice');
    const code = await alice.createRoom();
    const a = await alice.openVideo('a'); // returns once videoAttached is true
    if (delayMs) await sleep(delayMs);
    await a.seek(30);
    await expectSeekStands(bench, alice, a, code);
  });
}
