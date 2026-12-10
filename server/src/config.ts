import { z } from 'zod';

const LOG_LEVELS = [
  'fatal',
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'silent',
] as const;

const booleanFromEnv = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

const envSchema = z.object({
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(0).max(65_535).default(3000),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  /**
   * Signs room tokens (owner/hosts attestations used to recreate rooms after a restart). If
   * unset, tokens are off and rooms are recreated from what clients claim, as before tokens.
   */
  ROOM_TOKEN_SECRET: z.string().min(16).optional(),
  /** Refuse to recreate a room without a valid room token (pre-token extensions). Needs a secret. */
  REQUIRE_ROOM_TOKEN: booleanFromEnv.default(false),
  /**
   * The header a proxy in front of the server puts the client's address in (x-forwarded-for
   * on Render), for the wrong-password limit. Unset: the socket's own address.
   */
  CLIENT_IP_HEADER: z.string().min(1).optional(),
});

export type Config = {
  host: string;
  port: number;
  logLevel: (typeof LOG_LEVELS)[number];
  roomTokenSecret: string | undefined;
  requireRoomToken: boolean;
  clientIpHeader: string | undefined;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Treat empty strings (e.g. `ROOM_TOKEN_SECRET=` in a .env file) as unset.
  const cleaned = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== ''),
  );
  const result = envSchema.safeParse(cleaned);
  if (!result.success) {
    throw new Error(`Invalid environment:\n${z.prettifyError(result.error)}`);
  }
  const parsed = result.data;
  if (parsed.REQUIRE_ROOM_TOKEN && !parsed.ROOM_TOKEN_SECRET) {
    throw new Error(
      'Invalid environment:\nREQUIRE_ROOM_TOKEN needs ROOM_TOKEN_SECRET (tokens are off without it)',
    );
  }
  return {
    host: parsed.HOST,
    port: parsed.PORT,
    logLevel: parsed.LOG_LEVEL,
    roomTokenSecret: parsed.ROOM_TOKEN_SECRET,
    requireRoomToken: parsed.REQUIRE_ROOM_TOKEN,
    clientIpHeader: parsed.CLIENT_IP_HEADER,
  };
}
