// Run: node --test tests/extension/*.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {
  connectionOverlayState,
  FAILED_SHOWN_MS,
  JOIN_ERROR_OUTCOMES,
  NON_RETRYABLE_ERRORS,
  joinErrorOutcome,
  errorTextKey,
  secondsUntil,
  shouldResume,
  RESUME_WINDOW_MS,
  RESUME_WINDOW_TAB_MS,
} = require(
  path.join(__dirname, '../../extension/lib/shared.js'),
);

const room = (connected, reconnecting) => ({ inRoom: true, connected, reconnecting });

test('connectionOverlayState: a fresh join shows nothing', () => {
  assert.equal(connectionOverlayState('hidden', room(false, false)), 'hidden');
  assert.equal(connectionOverlayState('hidden', room(true, false)), 'hidden');
});

test('connectionOverlayState: down while reconnecting, until joined again', () => {
  assert.equal(connectionOverlayState('hidden', room(false, true)), 'down');
  // The socket opened (reconnecting cleared) but the room is not joined yet.
  assert.equal(connectionOverlayState('down', room(false, false)), 'down');
  assert.equal(connectionOverlayState('down', room(true, false)), 'back');
});

test('connectionOverlayState: back stays until hidden, unless the socket drops again', () => {
  assert.equal(connectionOverlayState('back', room(true, false)), 'back');
  assert.equal(connectionOverlayState('back', room(false, true)), 'down');
});

test('connectionOverlayState: leaving the room hides it at once', () => {
  const left = { inRoom: false, connected: false, reconnecting: true };
  assert.equal(connectionOverlayState('down', left), 'hidden');
  assert.equal(connectionOverlayState('back', left), 'hidden');
});

test('secondsUntil rounds up, never goes negative, and needs a time', () => {
  assert.equal(secondsUntil(10_000, 6_500), 4);
  assert.equal(secondsUntil(10_000, 9_999), 1);
  assert.equal(secondsUntil(10_000, 10_000), 0);
  assert.equal(secondsUntil(10_000, 12_000), 0);
  assert.equal(secondsUntil(null, 0), null);
  assert.equal(secondsUntil(undefined, 0), null);
});
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

test('resume windows: 10 min, or 12 h with the synced tab in our group', () => {
  assert.equal(RESUME_WINDOW_MS, 10 * MIN);
  assert.equal(RESUME_WINDOW_TAB_MS, 12 * HOUR);
});

test('shouldResume: the synced tab still in our group keeps the room for 12 h', () => {
  const tab = { tabExists: true, inOurGroup: true };
  assert.equal(shouldResume({ elapsedMs: 5 * MIN, ...tab }), true);
  assert.equal(shouldResume({ elapsedMs: 11 * HOUR, ...tab }), true);
  assert.equal(shouldResume({ elapsedMs: 12 * HOUR, ...tab }), false);
  assert.equal(shouldResume({ elapsedMs: 13 * HOUR, ...tab }), false);
});

test('shouldResume: without the tab, or with it out of our group, only 10 min', () => {
  for (const tab of [
    { tabExists: false, inOurGroup: false },
    { tabExists: true, inOurGroup: false },
  ]) {
    assert.equal(shouldResume({ elapsedMs: 9 * MIN, ...tab }), true);
    assert.equal(shouldResume({ elapsedMs: 10 * MIN, ...tab }), false);
    assert.equal(shouldResume({ elapsedMs: 2 * HOUR, ...tab }), false);
  }
});

test('shouldResume: an unknown elapsed time never resumes', () => {
  assert.equal(shouldResume({ elapsedMs: NaN, tabExists: true, inOurGroup: true }), false);
});

test('connectionOverlayState: a given-up reconnect shows "failed" for a while, even out of the room', () => {
  const at = 1_000_000;
  const out = { inRoom: false, connected: false, reconnecting: false, failedAt: at };
  assert.equal(connectionOverlayState('down', { ...out, now: at }), 'failed');
  assert.equal(connectionOverlayState('failed', { ...out, now: at + FAILED_SHOWN_MS - 1 }), 'failed');
  assert.equal(connectionOverlayState('failed', { ...out, now: at + FAILED_SHOWN_MS }), 'hidden');
  // Rejoined: the failure is cleared and a fresh join shows nothing.
  const rejoined = { inRoom: true, connected: true, reconnecting: false, failedAt: null, now: at };
  assert.equal(connectionOverlayState('failed', rejoined), 'hidden');
});

/** The error codes the server can send: ERRORS keys in server/src/protocol.ts + invalidMessage. */
function serverErrorCodes() {
  const src = fs.readFileSync(path.join(__dirname, '../../server/src/protocol.ts'), 'utf8');
  const block = src.match(/export const ERRORS = \{([\s\S]*?)\} as const;/);
  assert.ok(block, 'ERRORS not found in protocol.ts');
  const codes = [...block[1].matchAll(/^\s*(\w+):/gm)].map((m) => m[1]);
  const extra = src.match(/export type ErrorCode = keyof typeof ERRORS((?:\s*\|\s*'\w+')*)/);
  assert.ok(extra, 'ErrorCode not found in protocol.ts');
  for (const m of extra[1].matchAll(/'(\w+)'/g)) codes.push(m[1]);
  return codes.sort();
}

test('every server error code is classified for a rejoin, and nothing else', () => {
  assert.deepEqual(Object.keys(JOIN_ERROR_OUTCOMES).sort(), serverErrorCodes());
  for (const outcome of Object.values(JOIN_ERROR_OUTCOMES)) {
    assert.ok(['fatal', 'retry', 'ignore'].includes(outcome));
  }
});

test('non-retryable errors: the room is gone, the identity is wrong, no free codes, a password', () => {
  assert.deepEqual([...NON_RETRYABLE_ERRORS].sort(), [
    'identityMismatch',
    'noFreeRoomIds',
    'passwordRequired',
    'roomNotFound',
    'tooManyAttempts',
    'wrongPassword',
  ]);
  for (const code of NON_RETRYABLE_ERRORS) assert.equal(joinErrorOutcome(code), 'fatal');
});

test('joinErrorOutcome: a server failure is retried; unrelated errors do not end the room', () => {
  assert.equal(joinErrorOutcome('internal'), 'retry');
  // e.g. the popup's update-settings between the socket opening and `joined`
  assert.equal(joinErrorOutcome('notInRoom'), 'ignore');
  assert.equal(joinErrorOutcome('notOwner'), 'ignore');
  assert.equal(joinErrorOutcome('invalidMessage'), 'ignore');
  // Older servers send no code; unknown codes and prototype keys are not fatal either.
  assert.equal(joinErrorOutcome(null), 'ignore');
  assert.equal(joinErrorOutcome(undefined), 'ignore');
  assert.equal(joinErrorOutcome('somethingNew'), 'ignore');
  assert.equal(joinErrorOutcome('constructor'), 'ignore');
});

test('errorTextKey: by code, else by the English text, else none', () => {
  assert.equal(errorTextKey({ code: 'roomNotFound', message: 'x' }), 'errRoomNotFound');
  assert.equal(errorTextKey({ code: 'identityMismatch' }), 'errIdentityMismatch');
  assert.equal(errorTextKey({ code: null, message: 'Room not found' }), 'errRoomNotFound');
  assert.equal(errorTextKey({ code: 'invalidMessage', message: 'Invalid JSON' }), null);
  assert.equal(errorTextKey({ message: 'toString' }), null);
  assert.equal(errorTextKey(null), null);
});

test('every error text key exists in both locales', () => {
  const keys = (loc) =>
    JSON.parse(
      fs.readFileSync(path.join(__dirname, `../../extension/_locales/${loc}/messages.json`), 'utf8'),
    );
  for (const loc of ['en', 'uk']) {
    const messages = keys(loc);
    for (const code of serverErrorCodes()) {
      const key = errorTextKey({ code });
      if (key) assert.ok(messages[key], `${loc}: ${key}`);
    }
    for (const key of ['connFailed', 'cantReconnect']) assert.ok(messages[key], `${loc}: ${key}`);
  }
});

test('pendingJoinNotice: connecting first, then "the server is starting up"', () => {
  const { pendingJoinNotice, SERVER_SLOW_MS, FRESH_JOIN_GIVE_UP_MS } = require(
    path.join(__dirname, '../../extension/lib/shared.js'),
  );
  const at = 1_000_000;
  const pending = { action: 'create-room', at };
  assert.equal(pendingJoinNotice(null, at), 'none');
  assert.equal(pendingJoinNotice(pending, at), 'connecting');
  assert.equal(pendingJoinNotice(pending, at + SERVER_SLOW_MS - 1), 'connecting');
  assert.equal(pendingJoinNotice(pending, at + SERVER_SLOW_MS), 'starting');
  assert.equal(pendingJoinNotice(pending, at + FRESH_JOIN_GIVE_UP_MS), 'starting');
  // Left over from a stopped worker: says nothing.
  assert.equal(pendingJoinNotice(pending, at + FRESH_JOIN_GIVE_UP_MS + 60000), 'none');
});

test('errorTextKey: serverUnavailable has its own text', () => {
  assert.equal(errorTextKey({ code: 'serverUnavailable', message: '' }), 'errServerUnavailable');
});
