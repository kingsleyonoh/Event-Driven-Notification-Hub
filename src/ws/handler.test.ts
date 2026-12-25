import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import WebSocket from 'ws';
import { eq } from 'drizzle-orm';
import { db, sql } from '../test/setup.js';
import {
  createTestTenant,
  createTestTemplate,
  createTestRule,
  createTestNotification,
  cleanupTestData,
} from '../test/factories.js';
import { notifications } from '../db/schema.js';
import { buildApp } from '../server.js';
import { pushToUser } from './handler.js';

let tenant: Awaited<ReturnType<typeof createTestTenant>>;
let app: Awaited<ReturnType<typeof buildApp>>['app'];
let port: number;

beforeAll(async () => {
  tenant = await createTestTenant(db);

  const built = await buildApp({
    db,
    config: {
      PORT: 0,
      HOST: '127.0.0.1',
      NODE_ENV: 'test',
      LOG_LEVEL: 'error',
      DATABASE_URL: 'postgresql://unused',
      ADMIN_API_KEY: 'test-admin-key',
      DEDUP_WINDOW_MINUTES: 60,
      DIGEST_SCHEDULE: 'daily',
      QUIET_HOURS_CHECK_INTERVAL_MS: 900000,
      NOTIFICATION_RETENTION_DAYS: 90,
    },
  });
  app = built.app;
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  port = Number(new URL(address).port);
});

afterAll(async () => {
  await app.close();
  await cleanupTestData(db, tenant.id);
  await sql!.end();
});

function connectWs(
  params: Record<string, string>,
  apiKey: string = tenant.apiKey,
): Promise<WebSocket> {
  const qs = new URLSearchParams(params).toString();
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/notifications?${qs}`, {
      headers: { 'x-api-key': apiKey },
    });
    ws.on('error', reject);
    ws.on('message', function onReady(data) {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'connected') {
        ws.removeListener('message', onReady);
        resolve(ws);
      }
    });
  });
}

function connectWsCollecting(
  params: Record<string, string>,
  apiKey: string = tenant.apiKey,
): {
  ws: WebSocket;
  messages: unknown[];
  ready: Promise<void>;
} {
  const qs = new URLSearchParams(params).toString();
  const messages: unknown[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/notifications?${qs}`, {
    headers: { 'x-api-key': apiKey },
  });
  ws.on('message', (data) => messages.push(JSON.parse(data.toString())));

  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout waiting for connected')), 3000);
    const check = setInterval(() => {
      if (messages.some((m: any) => m.type === 'connected')) {
        clearTimeout(timer);
        clearInterval(check);
        resolve();
      }
    }, 20);
  });

  return { ws, messages, ready };
}

function waitForMessage(ws: WebSocket, timeoutMs = 2000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout waiting for message')), timeoutMs);
    ws.on('message', (data) => {
      clearTimeout(timer);
      resolve(JSON.parse(data.toString()));
    });
  });
}

function waitForClose(ws: WebSocket, timeoutMs = 2000): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout waiting for close')), timeoutMs);
    ws.on('close', (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: reason.toString() });
    });
  });
}

function waitForUnexpectedResponse(
  ws: WebSocket,
  timeoutMs = 2000,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout waiting for HTTP rejection')), timeoutMs);
    ws.on('error', () => {
      // Expected when aborting rejected upgrade socket
    });
    ws.on('unexpected-response', (req, res) => {
      clearTimeout(timer);
      const status = res.statusCode ?? 0;
      res.resume();
      res.destroy();
      req.destroy();
      resolve(status);
    });
    ws.on('open', () => {
      clearTimeout(timer);
      ws.close();
      reject(new Error('expected upgrade rejection, but WebSocket opened'));
    });
  });
}

function closeAndWait(ws: WebSocket): Promise<void> {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve();
      return;
    }
    ws.on('close', () => resolve());
    ws.close();
  });
}

describe('WebSocket Authentication & Connection Manager', () => {
  it('rejects unauthenticated upgrade without API key with HTTP 401', async () => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/notifications?userId=user-1&tenantId=${tenant.id}`,
    );
    const status = await waitForUnexpectedResponse(ws);
    expect(status).toBe(401);
  });

  it('rejects upgrade with invalid API key with HTTP 401', async () => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/notifications?userId=user-1&tenantId=${tenant.id}`,
      { headers: { 'x-api-key': 'invalid-key' } },
    );
    const status = await waitForUnexpectedResponse(ws);
    expect(status).toBe(401);
  });

  it('rejects connection with missing userId', async () => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/notifications?tenantId=${tenant.id}`,
      { headers: { 'x-api-key': tenant.apiKey } },
    );
    const { code } = await waitForClose(ws);
    expect(code).toBe(4400);
  });

  it('rejects connection when query tenantId does not match authenticated tenant', async () => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/notifications?userId=user-1&tenantId=other-tenant`,
      { headers: { 'x-api-key': tenant.apiKey } },
    );
    const { code } = await waitForClose(ws);
    expect(code).toBe(4403);
  });

  it('accepts browser-compatible ?apiKey= query authentication', async () => {
    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const sock = new WebSocket(
        `ws://127.0.0.1:${port}/ws/notifications?userId=query-user&apiKey=${tenant.apiKey}`,
      );
      sock.on('error', reject);
      sock.on('message', function onReady(data) {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'connected') {
          expect(msg.tenantId).toBe(tenant.id);
          sock.removeListener('message', onReady);
          resolve(sock);
        }
      });
    });
    expect(ws.readyState).toBe(WebSocket.OPEN);
    await closeAndWait(ws);
  });

  it('accepts valid authenticated connection and cleans up on close', async () => {
    const ws = await connectWs({ userId: 'cleanup-user', tenantId: tenant.id });
    expect(ws.readyState).toBe(WebSocket.OPEN);
    await closeAndWait(ws);
  });

  it('acknowledge message updates delivered_at for owned notification only', async () => {
    const template = await createTestTemplate(db, tenant.id);
    const rule = await createTestRule(db, tenant.id, template.id);

    const ownNotif = await createTestNotification(db, {
      tenantId: tenant.id,
      ruleId: rule.id,
      eventType: 'test.event',
      eventId: `ws-ack-own-${Date.now()}`,
      recipient: 'ack-user-2',
      channel: 'in_app',
      status: 'sent',
    });

    const otherUserNotif = await createTestNotification(db, {
      tenantId: tenant.id,
      ruleId: rule.id,
      eventType: 'test.event',
      eventId: `ws-ack-other-user-${Date.now()}`,
      recipient: 'different-user',
      channel: 'in_app',
      status: 'sent',
    });

    const tenantB = await createTestTenant(db);
    const templateB = await createTestTemplate(db, tenantB.id);
    const ruleB = await createTestRule(db, tenantB.id, templateB.id);
    const otherTenantNotif = await createTestNotification(db, {
      tenantId: tenantB.id,
      ruleId: ruleB.id,
      eventType: 'test.event',
      eventId: `ws-ack-other-tenant-${Date.now()}`,
      recipient: 'ack-user-2',
      channel: 'in_app',
      status: 'sent',
    });

    const ws = await connectWs({ userId: 'ack-user-2', tenantId: tenant.id });

    // Attempt cross-user and cross-tenant acknowledge first, then own acknowledge
    ws.send(JSON.stringify({ type: 'acknowledge', notification_id: otherUserNotif.id }));
    ws.send(JSON.stringify({ type: 'acknowledge', notification_id: otherTenantNotif.id }));
    ws.send(JSON.stringify({ type: 'acknowledge', notification_id: ownNotif.id }));

    let deliveredAt: Date | null = null;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const [row] = await db
        .select()
        .from(notifications)
        .where(eq(notifications.id, ownNotif.id));
      if (row.deliveredAt) {
        deliveredAt = row.deliveredAt;
        break;
      }
    }

    expect(deliveredAt).toBeInstanceOf(Date);

    // Other user's and other tenant's notifications MUST remain unacknowledged
    const [otherUserRow] = await db
      .select()
      .from(notifications)
      .where(eq(notifications.id, otherUserNotif.id));
    expect(otherUserRow.deliveredAt).toBeNull();

    const [otherTenantRow] = await db
      .select()
      .from(notifications)
      .where(eq(notifications.id, otherTenantNotif.id));
    expect(otherTenantRow.deliveredAt).toBeNull();

    await closeAndWait(ws);
    await cleanupTestData(db, tenantB.id);
  });
});

describe('WebSocket Push', () => {
  it('pushToUser delivers message to connected client', async () => {
    const ws = await connectWs({ userId: 'push-test', tenantId: tenant.id });
    const msgPromise = waitForMessage(ws);
    const pushed = pushToUser(tenant.id, 'push-test', { test: true });
    expect(pushed).toBe(true);
    const msg = await msgPromise;
    expect(msg).toMatchObject({ type: 'notification', notification: { test: true } });
    await closeAndWait(ws);
  });
});

describe('WebSocket Tenant Isolation', () => {
  it('tenant A messages do not reach tenant B connections', async () => {
    const tenantB = await createTestTenant(db);

    const a = connectWsCollecting({ userId: 'iso-user', tenantId: tenant.id }, tenant.apiKey);
    const b = connectWsCollecting({ userId: 'iso-user', tenantId: tenantB.id }, tenantB.apiKey);
    await Promise.all([a.ready, b.ready]);

    const pushed = pushToUser(tenant.id, 'iso-user', {
      id: 'notif-iso-1',
      tenant_id: tenant.id,
      event_type: 'test.event',
      channel: 'in_app',
      subject: 'For Tenant A',
      body_preview: 'Body',
      created_at: new Date().toISOString(),
    });
    expect(pushed).toBe(true);

    await new Promise((r) => setTimeout(r, 200));

    const notifA = a.messages.find((m: any) => m.type === 'notification');
    expect(notifA).toMatchObject({
      type: 'notification',
      notification: { id: 'notif-iso-1', tenant_id: tenant.id },
    });

    const notifB = b.messages.find((m: any) => m.type === 'notification');
    expect(notifB).toBeUndefined();

    await closeAndWait(a.ws);
    await closeAndWait(b.ws);
    await cleanupTestData(db, tenantB.id);
  });
});
