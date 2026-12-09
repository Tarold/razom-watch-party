// node:test glue: one bench per test, artifacts + screenshots kept when it fails.
//
//   import { benchTest } from '../lib/test.mjs';
//   benchTest('two users stay in sync', async ({ bench }) => { ... });
import test from 'node:test';
import { createBench } from './bench.mjs';

/**
 * Options: timeout, serverEnv and postgres (see createBench), skip, only, todo: 'why' (a known bug: the test
 * runs and reports, but its failure does not fail the run; remove todo once it is fixed).
 */
export function benchTest(name, fn, { timeout = 90_000, serverEnv, postgres, skip, only, todo } = {}) {
  return test(name, { timeout, skip, only, todo }, async (t) => {
    const bench = await createBench({ name, serverEnv, postgres });
    let failed = true;
    try {
      await fn({ bench, t });
      failed = false;
    } finally {
      await bench.close({ failed });
    }
  });
}

/** Asserts the videos are within `tolerance` s of each other; returns their times. */
export async function expectInSync(tabs, { tolerance = 0.6 } = {}) {
  const times = await Promise.all(tabs.map((t) => t.time()));
  const spread = Math.max(...times) - Math.min(...times);
  if (spread > tolerance) {
    throw new Error(`out of sync by ${spread.toFixed(2)} s: ${tabs.map((t, i) => `${t.user.name}=${times[i].toFixed(2)}`).join(', ')}`);
  }
  return times;
}

export { waitFor, holds, sleep } from './wait.mjs';
