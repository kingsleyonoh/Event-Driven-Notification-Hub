import fp from 'fastify-plugin';
import websocket from '@fastify/websocket';
import type { WebSocket, RawData } from 'ws';
import { and, eq } from 'drizzle-orm';
import { tenants, notifications } from '../db/schema.js';
import { createLogger } from '../lib/logger.js';
import type { Database } from '../db/client.js';

const logger = createLogger('ws');
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Connection store: "tenantId:userId" → Set of active sockets
const connections = new Map<string, Set<WebSocket>>();

function getKey(tenantId: string, userId: string): string {
  return `${tenantId}:${userId}`;
}

export function pushToUser(tenantId: string, userId: string, payload: object): boolean {
  const key = getKey(tenantId, userId);
  const sockets = connections.get(key);
  if (!sockets || sockets.size === 0) return false;

  const message = JSON.stringify({ type: 'notification', notification: payload });
  let sent = false;
  for (const socket of sockets) {
    if (socket.readyState === socket.OPEN) {
      socket.send(message);
      sent = true;
    }
  }
  return sent;
}

export function getConnectionCount(): number {
  let count = 0;
  for (const sockets of connections.values()) {
    count += sockets.size;
  }
  return count;
}

async function handleMessage(
  raw: RawData,
  db: Database,
  tenantId: string,
  userId: string,
): Promise<void> {
  try {
    const msg = JSON.parse(raw.toString());

    if (
      msg &&
      typeof msg === 'object' &&
      msg.type === 'acknowledge' &&
      typeof msg.notification_id === 'string' &&
      UUID_REGEX.test(msg.notification_id)
    ) {
      const updated = await db
        .update(notifications)
        .set({ deliveredAt: new Date() })
        .where(
          and(
            eq(notifications.id, msg.notification_id),
            eq(notifications.tenantId, tenantId),
            eq(notifications.recipient, userId),
          ),
        )
        .returning({ id: notifications.id });

      if (updated.length > 0) {
        logger.info({ notificationId: msg.notification_id, tenantId, userId }, 'notification acknowledged');
      } else {
        logger.warn(
          { notificationId: msg.notification_id, tenantId, userId },
          'ignored acknowledge for unknown or non-owned notification',
        );
      }
    }
  } catch (err) {
    logger.warn({ err, tenantId, userId }, 'invalid WebSocket message');
  }
}

interface WsPluginOptions {
  db: Database;
}

export const wsPlugin = fp<WsPluginOptions>(async (app, opts) => {
  const { db } = opts;

  await app.register(websocket);

  // Non-async handler — register listeners synchronously to avoid missing events
  app.get('/ws/notifications', { websocket: true }, (socket, request) => {
    const query = (request.query ?? {}) as Record<string, string | undefined>;
    const userId = query.userId;
    const requestedTenantId = query.tenantId;
    const authenticatedTenantId = request.tenantId || undefined;

    if (!userId) {
      socket.close(4400, 'Missing userId');
      return;
    }

    // If authPlugin already authenticated the upgrade request, enforce tenant match
    if (authenticatedTenantId && requestedTenantId && requestedTenantId !== authenticatedTenantId) {
      socket.close(4403, 'Tenant mismatch');
      return;
    }

    let resolvedTenantId = authenticatedTenantId ?? '';
    let key = resolvedTenantId ? getKey(resolvedTenantId, userId) : '';
    let validated = false;
    let closed = false;
    const messageQueue: RawData[] = [];

    // Register listeners synchronously so no messages are missed
    socket.on('message', (raw) => {
      if (validated && resolvedTenantId) {
        void handleMessage(raw, db, resolvedTenantId, userId);
      } else if (!closed) {
        messageQueue.push(raw);
      }
    });

    socket.on('close', () => {
      closed = true;
      if (key) {
        const sockets = connections.get(key);
        if (sockets) {
          sockets.delete(socket);
          if (sockets.size === 0) {
            connections.delete(key);
          }
        }
      }
      logger.info({ tenantId: resolvedTenantId, userId, connections: getConnectionCount() }, 'client disconnected');
    });

    // Async authentication / tenant validation
    void (async () => {
      try {
        if (!authenticatedTenantId) {
          // Defense-in-depth if wsPlugin is mounted without authPlugin:
          // require a valid API key in header or query param (never trust bare tenantId).
          const headerKey = request.headers['x-api-key'];
          const apiKey =
            (typeof headerKey === 'string' && headerKey.length > 0 ? headerKey : undefined) ??
            query.apiKey ??
            query.api_key;

          if (!apiKey) {
            socket.close(4401, 'Missing API key');
            return;
          }

          const [tenant] = await db
            .select()
            .from(tenants)
            .where(eq(tenants.apiKey, apiKey))
            .limit(1);

          if (!tenant || !tenant.enabled) {
            socket.close(4401, 'Invalid or disabled tenant');
            return;
          }

          if (requestedTenantId && requestedTenantId !== tenant.id) {
            socket.close(4403, 'Tenant mismatch');
            return;
          }

          resolvedTenantId = tenant.id;
        }

        // Guard against client disconnecting before validation completed
        if (closed || socket.readyState !== socket.OPEN) {
          return;
        }

        key = getKey(resolvedTenantId, userId);
        if (!connections.has(key)) {
          connections.set(key, new Set());
        }
        connections.get(key)!.add(socket);
        validated = true;

        // Process any queued messages
        for (const msg of messageQueue) {
          await handleMessage(msg, db, resolvedTenantId, userId);
        }
        messageQueue.length = 0;

        if (closed || socket.readyState !== socket.OPEN) {
          return;
        }

        // Signal client that connection is validated and ready
        socket.send(JSON.stringify({ type: 'connected', tenantId: resolvedTenantId, userId }));
        logger.info({ tenantId: resolvedTenantId, userId, connections: getConnectionCount() }, 'client connected');
      } catch (err) {
        logger.error({ err, userId }, 'WebSocket connection validation failed');
        if (!closed) {
          socket.close(1011, 'Internal server error');
        }
      }
    })();
  });
});
