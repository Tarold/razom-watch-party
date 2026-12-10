import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

/**
 * Room passwords. The server keeps only a salted scrypt hash, never the password; members get
 * the hash (to recreate the room after a restart, see room-token.ts), which is useless without
 * a slow offline guess per candidate.
 */

export const MIN_PASSWORD_LENGTH = 4;
export const MAX_PASSWORD_LENGTH = 128;

/** scrypt cost: ~16 MiB and tens of ms per hash, so guessing costs every attacker the same. */
const N = 16384;
const R = 8;
const P = 1;
const KEY_LENGTH = 32;
const SALT_LENGTH = 16;
const PREFIX = `scrypt$${N}$${R}$${P}$`;

/**
 * `scrypt$N$r$p$<salt>$<key>` with these exact parameters (base64url). Hashes come back from
 * clients in a restore, so only our own parameters are accepted: a huge N would be a DoS.
 */
export const PASSWORD_HASH_PATTERN = new RegExp(
  `^scrypt\\$${N}\\$${R}\\$${P}\\$[A-Za-z0-9_-]{22}\\$[A-Za-z0-9_-]{43}$`,
);

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password.normalize('NFC'),
      salt,
      KEY_LENGTH,
      { N, r: R, p: P },
      (err, key) => {
        if (err) reject(err);
        else resolve(key);
      },
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  const key = await derive(password, salt);
  return `${PREFIX}${salt.toString('base64url')}$${key.toString('base64url')}`;
}

/** Whether `password` matches `hash`, in constant time; false for a malformed hash. */
export async function verifyPassword(
  password: string,
  hash: string,
): Promise<boolean> {
  if (!PASSWORD_HASH_PATTERN.test(hash)) return false;
  const [saltPart, keyPart] = hash.slice(PREFIX.length).split('$');
  if (!saltPart || !keyPart) return false;
  const expected = Buffer.from(keyPart, 'base64url');
  const actual = await derive(password, Buffer.from(saltPart, 'base64url'));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export type AttemptLimiterOptions = {
  maxFailures?: number;
  windowMs?: number;
  now?: () => number;
  /** Clients tracked at most; the oldest entries are dropped beyond it. */
  maxClients?: number;
};

/**
 * Wrong passwords per client (its IP address): after `maxFailures` within `windowMs`, further
 * tries are refused until the window passes. Room codes are three digits, so without this a
 * password would be the only thing between a script and every room.
 */
export class AttemptLimiter {
  private readonly failures = new Map<
    string,
    { count: number; since: number }
  >();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly maxClients: number;

  constructor(options: AttemptLimiterOptions = {}) {
    this.maxFailures = options.maxFailures ?? 5;
    this.windowMs = options.windowMs ?? 5 * 60_000;
    this.now = options.now ?? Date.now;
    this.maxClients = options.maxClients ?? 10_000;
  }

  /** Whether `client` may try a password now. */
  allowed(client: string): boolean {
    const entry = this.current(client);
    return !entry || entry.count < this.maxFailures;
  }

  fail(client: string): void {
    const entry = this.current(client);
    if (entry) {
      entry.count++;
      return;
    }
    if (this.failures.size >= this.maxClients) {
      const oldest = this.failures.keys().next().value;
      if (oldest !== undefined) this.failures.delete(oldest);
    }
    this.failures.set(client, { count: 1, since: this.now() });
  }

  private current(client: string): { count: number; since: number } | null {
    const entry = this.failures.get(client);
    if (!entry) return null;
    if (this.now() - entry.since >= this.windowMs) {
      this.failures.delete(client);
      return null;
    }
    return entry;
  }
}
