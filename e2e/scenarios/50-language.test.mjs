import assert from 'node:assert/strict';
import { benchTest, waitFor } from '../lib/test.mjs';

benchTest('the language toggle switches the popup and the worker, and back', async ({ bench }) => {
  const alice = await bench.user('alice');
  const p = await alice.popup();
  await p.reload();
  const text = () => p.evaluate(() => document.body.innerText);
  const onLang = () => p.evaluate(() => document.querySelector('.lang-toggle button.on').dataset.lang);

  assert.match(await text(), /Create a room/); // the bench browser is English
  assert.equal(await onLang(), 'en');

  await p.click('#screen-menu .lang-toggle button[data-lang="uk"]');
  await waitFor(async () => /Створити кімнату/.test(await text()), { message: 'popup in Ukrainian' });
  assert.equal(await onLang(), 'uk');
  await waitFor(async () => /Спочатку створіть/.test(await alice.sw("t('toastNoRoom')")), {
    message: 'worker texts in Ukrainian',
  });

  // Kept after reopening, and shown on the room screen's toggle beside the ping.
  const code = await alice.createRoom();
  assert.match(await alice.popupText(), new RegExp(code));
  assert.equal(
    await p.evaluate(() => document.querySelector('#screen-room .lang-toggle button.on').dataset.lang),
    'uk',
  );

  await p.click('#screen-room .lang-toggle button[data-lang="en"]');
  await waitFor(async () => /Create or join/.test(await alice.sw("t('toastNoRoom')")), {
    message: 'worker texts back in English',
  });
});
