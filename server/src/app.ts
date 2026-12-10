import type { Config } from './config.js';
import { RoomService, type RoomServiceOptions } from './domain/room-service.js';
import type { Logger } from './logger.js';
import { MemoryRoomStore } from './persistence/memory-store.js';
import { createSyncServer } from './ws/server.js';

export type App = {
  port: number;
  service: RoomService;
  close(): Promise<void>;
};

/** Wires config → room service → WebSocket server, and starts listening. */
export async function startApp(
  config: Config,
  logger: Logger,
  /** Test hooks (e.g. a faster grace period); not settable from the environment. */
  serviceOptions: Pick<RoomServiceOptions, 'graceMsPerSec'> = {},
): Promise<App> {
  // Rooms live in memory: after a restart, clients recreate them (see room-token.ts).
  const store = new MemoryRoomStore();

  // No secret, no tokens: a random one would make every token invalid after a restart,
  // which is exactly when a client needs it to recreate its room.
  const roomTokenSecret = config.roomTokenSecret;
  if (!roomTokenSecret) {
    logger.warn('ROOM_TOKEN_SECRET is not set: room tokens are off');
  }
  const service = new RoomService(store, logger, {
    ...(roomTokenSecret ? { roomTokenSecret } : {}),
    requireRoomToken: config.requireRoomToken,
    ...serviceOptions,
  });
  const server = createSyncServer({
    service,
    logger,
    ...(config.clientIpHeader ? { clientIpHeader: config.clientIpHeader } : {}),
  });
  const address = await server.listen(config.port, config.host);
  logger.info({ host: config.host, port: address.port }, 'Server listening');

  return {
    port: address.port,
    service,
    async close() {
      await server.close();
    },
  };
}
