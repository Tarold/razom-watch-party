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
