import assert from 'node:assert/strict';
import { benchTest, waitFor, sleep } from '../lib/test.mjs';

// The test clip is 320x180 (see lib/setup.mjs).
const CLIP_W = 320;
const CLIP_H = 180;

/** Client point of fractions (x, y) of the picture inside the page's #video (object-fit: contain). */
function pictureClientPoint(page, x, y) {
  return page.evaluate(
    ([x, y, w, h]) => {
      const r = document.getElementById('video').getBoundingClientRect();
      const s = Math.min(r.width / w, r.height / h);
      const left = r.left + (r.width - w * s) / 2;
      const top = r.top + (r.height - h * s) / 2;
      return { left: left + x * w * s, top: top + y * h * s };
    },
    [x, y, CLIP_W, CLIP_H],
  );
}

/** The ping shown on the page right now, if any: where it is and whose name it carries. */
function shownPing(page) {
  return page.evaluate(() => {
    const el = document.querySelector('.razom-ping');
    if (!el) return null;
    return {
      left: parseFloat(el.style.left),
      top: parseFloat(el.style.top),
      name: el.querySelector('.razom-ping-name')?.textContent ?? null,
      inFullscreen: Boolean(document.fullscreenElement && document.fullscreenElement.contains(el)),
    };
  });
}

/** Counts the context menus the page itself gets (a ping click must not reach it). */
function countPageMenus(page) {
  return page.evaluate(() => {
    window.__menus = 0;
    document.addEventListener('contextmenu', () => window.__menus++);
  });
}

async function twoUsers(bench) {
  const alice = await bench.user('alice');
  const bob = await bench.user('bob');
  await alice.setDisplayName('Alice');
  await bob.setDisplayName('Bob');
  const code = await alice.createRoom();
  const a = await alice.openVideo('a');
  await bob.joinRoom(code);
  const b = await bob.waitSyncedTab();
  await bob.waitSettled(code);
  await a.waitTime(0, { tolerance: 1 });
  return { alice, bob, a, b };
}

benchTest('a right click pings the same spot of the picture in a fullscreen player of another shape', async ({ bench }) => {
  const { a, b } = await twoUsers(bench);

  // Bob watches in fullscreen (a player container, as sites do), on a screen of another shape
  // than Alice's 640x360 player: his picture is scaled and letterboxed differently.
  await b.page.evaluate(() => {
    const button = document.createElement('button');
    button.id = 'fs';
    button.textContent = 'fullscreen';
    button.onclick = () => {
      const video = document.getElementById('video');
      video.style.cssText = 'width:100vw;height:100vh;object-fit:contain';
      document.body.requestFullscreen();
    };
    document.body.prepend(button);
  });
  await b.page.click('#fs');
  await waitFor(() => b.page.evaluate(() => Boolean(document.fullscreenElement)), {
    message: 'bob in fullscreen',
  });
  await sleep(300);

  await countPageMenus(a.page);
  const at = await pictureClientPoint(a.page, 0.25, 0.75);
  bench.note('alice right-clicks a quarter in, three quarters down');
  await a.page.mouse.click(at.left, at.top, { button: 'right' });

  const seen = await waitFor(() => shownPing(b.page), { timeout: 5000, message: 'bob sees the ping' });
  const shownAt = Date.now();
  const want = await pictureClientPoint(b.page, 0.25, 0.75);
  assert.ok(Math.abs(seen.left - want.left) < 2 && Math.abs(seen.top - want.top) < 2,
    `ping at ${JSON.stringify(seen)}, want ${JSON.stringify(want)}`);
  assert.equal(seen.name, 'Alice');
  assert.equal(seen.inFullscreen, true, 'drawn inside the fullscreen element');

  // Alice sees her own ping where she clicked (no name), and the page got no menu.
  const own = await shownPing(a.page);
  assert.ok(own, 'alice sees her own ping');
  assert.ok(Math.abs(own.left - at.left) < 2 && Math.abs(own.top - at.top) < 2);
  assert.equal(own.name, null);
  assert.equal(await a.page.evaluate(() => window.__menus), 0, 'no context menu for the page');

  // Gone after about 1.5 s.
  await waitFor(async () => !(await shownPing(b.page)), { timeout: 4000, message: 'ping gone' });
  const shownFor = Date.now() - shownAt;
  assert.ok(shownFor > 900 && shownFor < 2500, `shown for ${shownFor} ms`);

  // Shift + right click is the page's menu again, and on the black bars nothing is pinged.
  await a.page.keyboard.down('Shift');
  await a.page.mouse.click(at.left, at.top, { button: 'right' });
  await a.page.keyboard.up('Shift');
  assert.equal(await a.page.evaluate(() => window.__menus), 1);
  await sleep(1000);
  assert.equal(await shownPing(b.page), null);
});

benchTest('with the wheel picked in the settings, a middle click pings and a right click is the menu', async ({ bench }) => {
  const { bob, a, b } = await twoUsers(bench);

  const p = await bob.popup();
  await p.reload();
  await p.evaluate(() => {
    const select = document.getElementById('pref-ping-button');
    select.value = 'middle';
    select.dispatchEvent(new Event('change'));
  });
  await bob.waitStorage((s) => s.prefs && s.prefs.pingButton === 'middle', { message: 'setting saved' });
  await sleep(200);

  await countPageMenus(b.page);
  const corner = await pictureClientPoint(b.page, 0.9, 0.1);
  await b.page.mouse.click(corner.left, corner.top, { button: 'right' });
  assert.equal(await b.page.evaluate(() => window.__menus), 1, 'right click opens the menu');
  await sleep(800);
  assert.equal(await shownPing(a.page), null, 'no ping from a right click');

  await b.page.mouse.click(corner.left, corner.top, { button: 'middle' });
  const seen = await waitFor(() => shownPing(a.page), { timeout: 5000, message: 'alice sees the ping' });
  const want = await pictureClientPoint(a.page, 0.9, 0.1);
  assert.ok(Math.abs(seen.left - want.left) < 2 && Math.abs(seen.top - want.top) < 2,
    `ping at ${JSON.stringify(seen)}, want ${JSON.stringify(want)}`);
  assert.equal(seen.name, 'Bob');
  await waitFor(async () => !(await shownPing(a.page)), { timeout: 4000, message: 'ping gone' });

  // Alice puts the <video> itself in fullscreen (native controls): nothing inside a video is
  // drawn, so the ping must be in the top layer above it.
  await a.page.evaluate(() => {
    const button = document.createElement('button');
    button.id = 'fs';
    button.textContent = 'fullscreen';
    button.onclick = () => document.getElementById('video').requestFullscreen();
    document.body.prepend(button);
  });
  await a.page.click('#fs');
  await waitFor(() => a.page.evaluate(() => document.fullscreenElement?.id === 'video'), {
    message: 'alice\'s video in fullscreen',
  });
  await sleep(300);
  await b.page.mouse.click(corner.left, corner.top, { button: 'middle' });
  const top = await waitFor(
    () => a.page.evaluate(() => {
      const el = document.querySelector('.razom-ping');
      if (!el) return null;
      return {
        open: el.matches(':popover-open'),
        left: parseFloat(el.style.left),
        top: parseFloat(el.style.top),
      };
    }),
    { timeout: 5000, message: 'alice sees the ping over her fullscreen video' },
  );
  assert.equal(top.open, true, 'shown in the top layer');
  const wantFull = await pictureClientPoint(a.page, 0.9, 0.1);
  assert.ok(Math.abs(top.left - wantFull.left) < 2 && Math.abs(top.top - wantFull.top) < 2,
    `ping at ${JSON.stringify(top)}, want ${JSON.stringify(wantFull)}`);
});
