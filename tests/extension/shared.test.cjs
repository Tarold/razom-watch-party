// Run: node --test tests/extension/*.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const shared = require(path.join(__dirname, '../../extension/lib/shared.js'));

test('pageKey keeps the video id and drops position and tracking', () => {
  assert.equal(
    shared.pageKey('https://www.youtube.com/watch?v=abc&t=42&si=x&utm_source=y'),
    'https://www.youtube.com/watch?v=abc',
  );
  assert.equal(shared.pageKey('/serial/1?list=9', 'https://site.ua/x'), 'https://site.ua/serial/1');
  assert.equal(shared.pageKey('not a url'), null);
});

test('stripUrl drops query and refuses blob/data', () => {
  assert.equal(shared.stripUrl('https://a.b/c/d?e=1#f'), 'https://a.b/c/d');
  assert.equal(shared.stripUrl('blob:https://a.b/123'), null);
  assert.equal(shared.stripUrl('data:video/mp4;base64,AA'), null);
  assert.equal(shared.stripUrl(''), null);
});

test('isTokenSegment spots per-viewer tokens only', () => {
  assert.equal(shared.isTokenSegment('AamXi3eRkuBdhA79BA=='), true);
  assert.equal(shared.isTokenSegment('aB3dE5gH7jK9'), true);
  assert.equal(shared.isTokenSegment('episode-01.mp4'), false);
  assert.equal(shared.isTokenSegment('short'), false);
  assert.equal(shared.isTokenSegment('alllowercaseletters'), false);
});

test('mediaUrlKey is the same for two viewers with different tokens', () => {
  const a = shared.mediaUrlKey('https://cdn.x/hls/AamXi3eRkuBdhA79BA==/ep1/index.m3u8?k=1');
  const b = shared.mediaUrlKey('https://cdn.x/hls/ZZmXi3eRkuBdhA79QQ==/ep1/index.m3u8?k=2');
  assert.equal(a, 'https://cdn.x/hls/ep1/index.m3u8');
  assert.equal(a, b);
  assert.equal(shared.mediaUrlKey('blob:https://youtube.com/1'), null);
});

test('sameVideo: frame decides, then media, then page', () => {
  const page = 'https://s.ua/serial';
  assert.equal(shared.sameVideo(null, { pageUrl: page }), false);
  assert.equal(shared.sameVideo({ pageUrl: page }, { pageUrl: page }), true);
  assert.equal(
    shared.sameVideo({ pageUrl: page, frameUrl: 'https://p/1' }, { pageUrl: page, frameUrl: 'https://p/2' }),
    false,
  );
  assert.equal(
    shared.sameVideo({ pageUrl: page, frameUrl: 'https://p/1' }, { pageUrl: 'other', frameUrl: 'https://p/1' }),
    true,
  );
  assert.equal(
    shared.sameVideo({ pageUrl: page, mediaKey: 'm1' }, { pageUrl: page, mediaKey: 'm2' }),
    false,
  );
  assert.equal(shared.sameVideo({ pageUrl: page, mediaKey: 'm1' }, { pageUrl: page }), true);
});

test('canControlPlayback: democracy, owner or host', () => {
  const off = { democracy: false };
  assert.equal(shared.canControlPlayback({ settings: null, userId: 'u' }), true);
  assert.equal(shared.canControlPlayback({ settings: { democracy: true }, userId: 'u' }), true);
  assert.equal(shared.canControlPlayback({ settings: off, ownerId: 'u', hosts: [], userId: 'u' }), true);
  assert.equal(shared.canControlPlayback({ settings: off, ownerId: 'o', hosts: ['u'], userId: 'u' }), true);
  assert.equal(shared.canControlPlayback({ settings: off, ownerId: 'o', hosts: ['h'], userId: 'u' }), false);
  assert.equal(shared.canControlPlayback({ settings: off, ownerId: 'o', hosts: [], userId: null }), false);
});

test('resyncJumpLabel: signed whole seconds past the threshold, else null', () => {
  assert.equal(shared.resyncJumpLabel(-14.4, 1), '−14');
  assert.equal(shared.resyncJumpLabel(13.6, 1), '+14');
  assert.equal(shared.resyncJumpLabel(1.2, 1), '+1');
  assert.equal(shared.resyncJumpLabel(-1.6, 1), '−2');
  assert.equal(shared.resyncJumpLabel(1, 1), null);
  assert.equal(shared.resyncJumpLabel(-0.4, 1), null);
  assert.equal(shared.resyncJumpLabel(0, 1), null);
  assert.equal(shared.resyncJumpLabel(NaN, 1), null);
});

test('seekIsEcho: a seek is ours only where our changes sent the video', () => {
  // Landed on our own target (a remote state being applied), or where the room is.
  assert.equal(shared.seekIsEcho(0.02, [0, null], 1), true);
  assert.equal(shared.seekIsEcho(41.6, [null, 42], 1), true);
  assert.equal(shared.seekIsEcho(12.3, [12, 40], 1), true);
  // Anywhere else: the user's seek, even inside the remote window.
  assert.equal(shared.seekIsEcho(30, [0, 0], 1), false);
  assert.equal(shared.seekIsEcho(30, [null, null], 1), false);
  assert.equal(shared.seekIsEcho(30, [NaN, 28.5], 1), false);
  // No position to tell the room: nothing to send.
  assert.equal(shared.seekIsEcho(NaN, [0], 1), true);
});

test('waitingNames lists the awaited members except us', () => {
  const someone = 'someone';
  assert.equal(shared.waitingNames([{ userId: 'b', displayName: 'Olya' }], 'a', someone), 'Olya');
  assert.equal(
    shared.waitingNames(
      [
        { userId: 'b', displayName: 'Olya' },
        { userId: 'c', displayName: null },
        { userId: 'd', displayName: '  ' },
        { userId: 'a', displayName: 'Me' },
      ],
      'a',
      someone,
    ),
    'Olya, someone',
  );
  assert.equal(shared.waitingNames([{ userId: 'a', displayName: 'Me' }], 'a', someone), null);
  assert.equal(shared.waitingNames([], 'a', someone), null);
  assert.equal(shared.waitingNames(undefined, 'a', someone), null);
});

test('memberNotice names the buffering members apart from those the room waits for', () => {
  const someone = { waiting: 'someone', buffering: 'Someone' };
  const olya = { userId: 'b', displayName: 'Olya' };
  const petro = { userId: 'c', displayName: 'Petro' };
  assert.equal(shared.memberNotice(null, null, 'a', someone), null);
  assert.deepEqual(shared.memberNotice(null, [olya], 'a', someone), {
    waiting: null,
    buffering: 'Olya',
    bufferingMany: false,
  });
  // Olya holds the wait by buffering: named once, as buffering.
  assert.deepEqual(shared.memberNotice([olya, petro], [olya, { userId: 'd' }], 'a', someone), {
    waiting: 'Petro',
    buffering: 'Olya, Someone',
    bufferingMany: true,
  });
  assert.equal(shared.memberNotice([], [{ userId: 'a', displayName: 'Me' }], 'a', someone), null);
});

test('createBufferingReporter reports only stalls longer than the delay, and their end', () => {
  assert.equal(shared.BUFFERING_REPORT_DELAY_MS, 1500);
  const timers = [];
  const reports = [];
  let stalled = true;
  const reporter = shared.createBufferingReporter({
    report: (value) => reports.push(value),
    stillStalled: () => stalled,
    setTimer: (fn, ms) => timers.push({ fn, ms, cleared: false }) - 1,
    clearTimer: (id) => {
      timers[id].cleared = true;
    },
  });
  const fire = () => {
    const pending = timers.filter((x) => !x.cleared && !x.fired);
    for (const x of pending) {
      x.fired = true;
      x.fn();
    }
  };

  // A hiccup: recovered before the delay, nothing reported.
  reporter.stalled();
  assert.equal(timers[0].ms, 1500);
  assert.equal(reporter.pending, true);
  reporter.recovered();
  assert.equal(timers[0].cleared, true);
  fire();
  assert.deepEqual(reports, []);

  // A real stall: one report, however many waiting events; then its end once.
  reporter.stalled();
  reporter.stalled();
  assert.equal(timers.length, 2);
  fire();
  reporter.stalled();
  assert.equal(timers.length, 2);
  assert.equal(reporter.reported, true);
  reporter.recovered();
  reporter.recovered();
  assert.deepEqual(reports, [true, false]);

  // No longer stalled when the delay ends (the room paused meanwhile): nothing to report.
  stalled = false;
  reporter.stalled();
  fire();
  reporter.recovered();
  assert.deepEqual(reports, [true, false]);
  assert.equal(reporter.reported, false);
});

test('t uses the language picked in the popup, then falls back to the browser', () => {
  assert.equal(shared.takeLanguage('uk', { hello: 'Привіт, $1! $2' }), true);
  assert.equal(shared.uiLanguage(), 'uk');
  assert.equal(shared.t('hello', 'Оля'), 'Привіт, Оля! ');
  assert.equal(shared.t('missingKey'), 'missingKey'); // no chrome.i18n in Node
  assert.equal(shared.takeLanguage('fr', { hello: 'Salut' }), true); // not offered: browser's
  assert.equal(shared.t('hello'), 'hello');
  assert.equal(shared.uiLanguage(), 'en');
});

test('isWebUrl and safeVideo let only http(s) pages be opened for the room', () => {
  assert.equal(shared.isWebUrl('https://site.ua/ep/1'), true);
  assert.equal(shared.isWebUrl('http://site.ua/'), true);
  for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'chrome://settings', '', null, 'x']) {
    assert.equal(shared.isWebUrl(bad), false, String(bad));
  }
  assert.equal(shared.safeVideo({ pageUrl: 'javascript:alert(1)' }), null);
  assert.equal(shared.safeVideo(null), null);
  assert.deepEqual(shared.safeVideo({ pageUrl: 'https://a.ua/', frameUrl: 'javascript:x' }), {
    pageUrl: 'https://a.ua/',
    frameUrl: null,
  });
  const ok = { pageUrl: 'https://a.ua/', frameUrl: 'https://player.ua/e/1' };
  assert.equal(shared.safeVideo(ok), ok);
});

test('sameSite: the next episode opens by itself, another site is asked first', () => {
  assert.equal(shared.sameSite('https://www.site.ua/ep/1', 'https://site.ua/ep/2'), true);
  assert.equal(shared.sameSite('https://site.ua/ep/1', 'https://site.ua.evil.com/login'), false);
  assert.equal(shared.sameSite('https://site.ua/ep/1', 'https://evil.com/'), false);
  assert.equal(shared.sameSite(undefined, 'https://site.ua/'), false);
});

test('videoLabel always shows the site, not only the title the room sent', () => {
  assert.equal(
    shared.videoLabel({ pageUrl: 'https://www.evil.com/x', title: 'YouTube — Login' }),
    'YouTube — Login — evil.com',
  );
  assert.equal(shared.videoLabel({ pageUrl: 'https://site.ua/x' }), 'site.ua');
});

test('every server error code has a text in both languages', () => {
  const fs = require('node:fs');
  const protocol = fs.readFileSync(path.join(__dirname, '../../server/src/protocol.ts'), 'utf8');
  const block = protocol.slice(protocol.indexOf('export const ERRORS = {'));
  const codes = [...block.slice(0, block.indexOf('} as const')).matchAll(/^  (\w+):/gm)].map((m) => m[1]);
  assert.ok(codes.includes('wrongPassword'));
  for (const lang of ['en', 'uk']) {
    const messages = JSON.parse(
      fs.readFileSync(path.join(__dirname, `../../extension/_locales/${lang}/messages.json`), 'utf8'),
    );
    for (const code of [...codes, 'passwordUnsupported']) {
      const key = shared.errorTextKey({ code });
      assert.ok(key, `${code} has a text key`);
      assert.ok(messages[key], `${lang}: ${key}`);
    }
  }
});

test('videoPictureRect finds the picture inside a letterboxed player', () => {
  // 16:9 video in a 4:3 box: bars top and bottom.
  const box = { left: 10, top: 20, width: 800, height: 600 };
  assert.deepEqual(shared.videoPictureRect(box, 1920, 1080), {
    left: 10, top: 20 + 75, width: 800, height: 450,
  });
  // Fullscreen on a wider screen: bars left and right.
  assert.deepEqual(shared.videoPictureRect({ left: 0, top: 0, width: 2560, height: 1080 }, 1920, 1080), {
    left: 320, top: 0, width: 1920, height: 1080,
  });
  // cover crops, fill stretches, object-position moves the picture.
  assert.deepEqual(shared.videoPictureRect(box, 1920, 1080, 'cover'), {
    left: 10 - (1066.6666666666667 - 800) / 2, top: 20, width: 1066.6666666666667, height: 600,
  });
  assert.deepEqual(shared.videoPictureRect(box, 1920, 1080, 'fill'), box);
  assert.deepEqual(shared.videoPictureRect(box, 1920, 1080, 'contain', '0% 0%'), {
    left: 10, top: 20, width: 800, height: 450,
  });
  assert.deepEqual(shared.videoPictureRect(box, 1920, 1080, 'contain', 'left bottom'), {
    left: 10, top: 20 + 150, width: 800, height: 450,
  });
  // No metadata yet: the whole box.
  assert.deepEqual(shared.videoPictureRect(box, 0, 0), box);
});

test('a point on the picture lands on the same spot in a player of another size', () => {
  const small = shared.videoPictureRect({ left: 100, top: 50, width: 640, height: 480 }, 1280, 720);
  const full = shared.videoPictureRect({ left: 0, top: 0, width: 1920, height: 1200 }, 1280, 720);
  // A quarter in from the left, three quarters down the picture (not the box).
  const sent = shared.pointOnPicture(small, 100 + 160, small.top + 0.75 * small.height);
  assert.deepEqual(sent, { x: 0.25, y: 0.75 });
  assert.deepEqual(shared.pictureToClient(full, sent.x, sent.y), {
    left: 480, top: full.top + 0.75 * 1080,
  });
  // On the black bars, or off the player: not a ping.
  assert.equal(shared.pointOnPicture(small, 300, small.top - 5), null);
  assert.equal(shared.pointOnPicture(small, 10, 10), null);
});

test('pingButtonPref defaults to the right button; pingColour is steady per user', () => {
  assert.equal(shared.pingButtonPref(undefined), 'right');
  assert.equal(shared.pingButtonPref({ pingButton: 'middle' }), 'middle');
  assert.equal(shared.pingButtonPref({ pingButton: 'off' }), 'off');
  assert.equal(shared.pingButtonPref({ pingButton: 'left' }), 'right');
  assert.equal(shared.pingColour('user_1'), shared.pingColour('user_1'));
  assert.match(shared.pingColour('user_2'), /^#[0-9a-f]{6}$/);
});
