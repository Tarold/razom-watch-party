export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Polls `fn` until it returns a truthy value (returned) or throws on timeout with the last
 * value/error. A throwing `fn` counts as "not yet", unless it keeps throwing to the end.
 */
export async function waitFor(fn, { timeout = 10_000, interval = 150, message = 'condition' } = {}) {
  const until = Date.now() + timeout;
  let last;
  let lastErr;
  for (;;) {
    try {
      last = await fn();
      lastErr = undefined;
      if (last) return last;
    } catch (err) {
      lastErr = err;
    }
    if (Date.now() > until) {
      const why = lastErr ? `last error: ${lastErr.message}` : `last value: ${JSON.stringify(last)}`;
      throw new Error(`Timed out after ${timeout} ms waiting for ${message} (${why})`);
    }
    await sleep(interval);
  }
}

/** Asserts that `fn` stays truthy for `duration` ms (e.g. "nobody starts playing"). */
export async function holds(fn, { duration = 2000, interval = 150, message = 'condition' } = {}) {
  const until = Date.now() + duration;
  while (Date.now() < until) {
    const v = await fn();
    if (!v) throw new Error(`${message} stopped holding`);
    await sleep(interval);
  }
}
