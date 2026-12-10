import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { Connection } from '../domain/room.js';
import type { RoomService } from '../domain/room-service.js';
import type { Logger } from '../logger.js';
import {
  type ClientMessage,
  type ServerMessage,
  droppedVideoUpdateAck,
  errorMessage,
  parseClientMessage,
  peekMessage,
} from '../protocol.js';

const MAX_PAYLOAD_BYTES = 64 * 1024;
const HEARTBEAT_INTERVAL_MS = 30_000;

export type SyncServerOptions = {
  service: RoomService;
  logger: Logger;
  /**
   * A header the proxy in front of the server puts the client's address in (e.g.
   * x-forwarded-for on Render); its first entry is used. Unset: the socket's own address.
   */
  clientIpHeader?: string;
};

export type SyncServer = {
  listen(port: number, host?: string): Promise<AddressInfo>;
  close(): Promise<void>;
};

/**
 * Per-socket state: who it is (fixed by its first message), which room it joined and a queue
 * keeping its messages in order.
 */
class ClientSession implements Connection {
  roomId: string | null = null;
  userId: string | null = null;
  alive = true;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    readonly socket: WebSocket,
    /** The client's address, for the wrong-password limit. */
    readonly address: string,
  ) {}

  get isOpen(): boolean {
    return this.socket.readyState === WebSocket.OPEN;
  }

  send(message: ServerMessage): void {
    if (this.isOpen) this.socket.send(JSON.stringify(message));
  }

  enqueue(task: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(task);
    return this.queue;
  }
}

export function createSyncServer({
  service,
  logger,
  clientIpHeader,
}: SyncServerOptions): SyncServer {
  let shuttingDown = false;
  const httpServer = createServer((req, res) => {
    handleHttp(req, res);
  });
  const wss = new WebSocketServer({
    server: httpServer,
    maxPayload: MAX_PAYLOAD_BYTES,
  });

  function handleHttp(req: IncomingMessage, res: ServerResponse) {
    if (req.method === 'GET' && req.url === '/health') {
      const ok = !shuttingDown;
      res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          status: ok ? 'ok' : 'unavailable',
          rooms: service.roomCount,
          connections: wss.clients.size,
        }),
      );
      return;
    }
    res.writeHead(404).end();
  }

  /**
   * Room-scoped actions only act on the room this socket joined. Playback messages from a
   * client that is still (re)joining are routine, so they are dropped without an error that
   * the popup would show; a refused settings change is reported.
   */
  function inSessionRoom(
    session: ClientSession,
    roomId: string,
    { quiet = false }: { quiet?: boolean } = {},
  ): boolean {
    if (session.roomId !== null && session.roomId === roomId) return true;
    if (quiet)
      logger.debug({ roomId }, 'Dropped message for a room not joined');
    else session.send(errorMessage('notInRoom'));
    return false;
  }

  /** Runs in the session's queue; `message.userId` is already checked against the session. */
  async function handleMessage(session: ClientSession, message: ClientMessage) {
    logger.debug(
      { action: message.action, userId: message.userId },
      'Received',
    );

    switch (message.action) {
      case 'create-room': {
        await leaveCurrentRoom(session);
        const room = await service.createRoom(
          message.userId,
          session,
          message.payload?.url,
          message.displayName,
          message.password,
        );
        if (room) session.roomId = room.id;
        break;
      }
      case 'join-room': {
        if (session.roomId !== message.roomId) await leaveCurrentRoom(session);
        const room = await service.joinRoom(
          message.roomId,
          message.userId,
          session,
          message.restore,
          message.displayName,
          {
            ...(message.password === undefined
              ? {}
              : { password: message.password }),
            ...(message.accessToken === undefined
              ? {}
              : { accessToken: message.accessToken }),
            client: session.address,
          },
        );
        if (room) session.roomId = room.id;
        break;
      }
      case 'leave-room':
        await leaveCurrentRoom(session);
        break;
      case 'ping':
        // Answered on arrival (see the message handler); never queued.
        break;
      case 'get-state':
        if (!inSessionRoom(session, message.roomId, { quiet: true })) break;
        service.getState(message.roomId, session);
        break;
      case 'video-update':
        if (!inSessionRoom(session, message.roomId, { quiet: true })) {
          // Every video-update is acked: the client counts acks to match them.
          session.send(
            droppedVideoUpdateAck(
              'notInRoom',
              Date.now(),
              message.payload.updateId,
            ),
          );
          break;
        }
        service.videoUpdate(
          message.roomId,
          message.userId,
          message.payload,
          session,
        );
        break;
      case 'buffering':
        // From a socket not in this room (still joining, or left): dropped quietly.
        if (!inSessionRoom(session, message.roomId, { quiet: true })) break;
        service.setBuffering(
          message.roomId,
          message.userId,
          message.payload.buffering,
          session,
        );
        break;
      case 'point':
        if (!inSessionRoom(session, message.roomId, { quiet: true })) break;
        service.point(
          message.roomId,
          message.userId,
          message.payload.x,
          message.payload.y,
          session,
        );
        break;
      case 'update-settings':
        if (!inSessionRoom(session, message.roomId)) break;
        await service.updateSettings(
          message.roomId,
          message.userId,
          message.payload.settings,
          session,
        );
        break;
      case 'set-password':
        if (!inSessionRoom(session, message.roomId)) break;
        await service.setPassword(
          message.roomId,
          message.userId,
          message.payload.password,
          session,
        );
        break;
    }
  }

  async function leaveCurrentRoom(session: ClientSession) {
    const { roomId, userId } = session;
    session.roomId = null;
    if (roomId && userId) await service.leaveRoom(roomId, userId, session);
  }

  /** Acks a video-update that was rejected before reaching the queue, in the queue's order. */
  function ackInvalid(session: ClientSession, updateId: number | undefined) {
    void session
      .enqueue(() => {
        session.send(droppedVideoUpdateAck('invalid', Date.now(), updateId));
        return Promise.resolve();
      })
      .catch((err: unknown) => {
        logger.error({ err }, 'Failed to ack a rejected video-update');
      });
  }

  const sessions = new WeakMap<WebSocket, ClientSession>();

  wss.on('connection', (socket, req) => {
    const session = new ClientSession(
      socket,
      clientAddress(req, clientIpHeader),
    );
    sessions.set(socket, session);
    socket.on('pong', () => {
      session.alive = true;
    });

    socket.on('message', (data: RawData) => {
      const raw = rawToString(data);
      const parsed = parseClientMessage(raw);
      if (!parsed.ok) {
        logger.warn({ error: parsed.error }, 'Rejected client message');
        session.send({
          action: 'error',
          message: parsed.error,
          code: 'invalidMessage',
        });
        // Every video-update is acked, even one that failed validation (see video-update-ack),
        // in order: behind the messages already queued, like the acks of valid ones.
        const peeked = peekMessage(raw);
        if (peeked.action === 'video-update')
          ackInvalid(session, peeked.updateId);
        return;
      }
      const message = parsed.message;
      // The first message fixes who this socket is; nobody can switch identity mid-connection.
      if (session.userId === null) {
        session.userId = message.userId;
      } else if (message.userId !== session.userId) {
        logger.warn(
          { userId: session.userId, claimed: message.userId },
          'Rejected message with a different user id',
        );
        session.send(errorMessage('identityMismatch'));
        if (message.action === 'video-update')
          ackInvalid(session, message.payload.updateId);
        return;
      }
      // Clock sync measures the round trip, so a ping must not wait behind queued messages.
      if (message.action === 'ping') {
        session.send({
          action: 'pong',
          clientTime: message.clientTime,
          serverTime: Date.now(),
        });
        return;
      }
      void session
        .enqueue(() => handleMessage(session, message))
        .catch((err: unknown) => {
          logger.error({ err }, 'Unhandled error while processing message');
        });
    });

    socket.on('close', () => {
      if (shuttingDown) return; // keep rooms persisted so clients can rejoin after restart
      void session
        .enqueue(async () => {
          const { roomId, userId } = session;
          session.roomId = null;
          // A drop, unlike leave-room, may wait out the room's grace period.
          if (roomId && userId)
            await service.disconnect(roomId, userId, session);
        })
        .catch((err: unknown) => {
          logger.error({ err }, 'Failed to clean up closed connection');
        });
    });
  });

  // Drop sockets that stopped answering pings (e.g. a suspended MV3 service worker).
  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      const session = sessions.get(socket);
      if (session && !session.alive) {
        socket.terminate();
        continue;
      }
      if (session) session.alive = false;
      socket.ping();
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref();

  return {
    listen(port, host) {
      return new Promise((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(port, host, () => {
          httpServer.off('error', reject);
          resolve(httpServer.address() as AddressInfo);
        });
      });
    },
    async close() {
      shuttingDown = true;
      clearInterval(heartbeat);
      service.detachAll();
      for (const socket of wss.clients)
        socket.close(1001, 'Server shutting down');
      await new Promise<void>((resolve) => {
        wss.close(() => {
          resolve();
        });
      });
      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };
}

/** The client's address: from the proxy's header if configured, else the socket's. */
function clientAddress(
  req: IncomingMessage,
  header: string | undefined,
): string {
  const forwarded = header ? req.headers[header.toLowerCase()] : undefined;
  const value = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const first = value?.split(',')[0]?.trim();
  return first || req.socket.remoteAddress || 'unknown';
}

function rawToString(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return data.toString('utf8');
}
