import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { db, sql } from '../test/setup.js';
import {
  createTestTenant,
  createTestTemplate,
  createTestRule,
  cleanupTestData,
} from '../test/factories.js';
import { heartbeats, notifications } from '../db/schema.js';
import { checkStaleHeartbeats } from './checker.js';

// Mock email channel — external dependency
vi.mock('../channels/email.js', () => ({
  sendEmail: vi.fn().mockResolvedValue({ success: true }),
}));

let tenant: Awaited<ReturnType<typeof createTestTenant>>;

beforeAll(async () => {
  tenant = await createTestTenant(db, {
    config: {
      channels: {
        email: { apiKey: 're_test', from: 'alerts@test.com' },
      },
    },
  });
  const tmpl = await createTestTemplate(db, tenant.id, {
    name: 'heartbeat-stale',
    channel: 'email',
    subject: 'Stale heartbeat: {{source_name}}',
    body: 'Source {{source_name}} missed its {{interval_minutes}}m check-in',
  });
  await createTestRule(db, tenant.id, tmpl.id, {
    eventType: 'heartbeat.stale',
    channel: 'email',
    recipientType: 'static',
    recipientValue: 'ops@test.com',
  });
});

afterAll(async () => {
  await db.delete(heartbeats).where(eq(heartbeats.tenantId, tenant.id));
  await cleanupTestData(db, tenant.id);
  await sql.end();
});

beforeEach(async () => {
  await db.delete(heartbeats).where(eq(heartbeats.tenantId, tenant.id));
  await db.delete(notifications).where(eq(notifications.tenantId, tenant.id));
  vi.clearAllMocks();
});

async function insertHeartbeat(overrides: Partial<typeof heartbeats.$inferInsert> = {}) {
  const [hb] = await db
    .insert(heartbeats)
    .values({
      tenantId: tenant.id,
      sourceName: `test-source-${Date.now()}`,
      intervalMinutes: 60,
      lastSeenAt: new Date(Date.now() - 120 * 60_000), // 2 hours ago (stale for 60min interval)
      ...overrides,
    })
    .returning();
  return hb;
}

describe('checkStaleHeartbeats', () => {
  it('detects stale heartbeat and dispatches alert directly', async () => {
    const { sendEmail } = await import('../channels/email.js');
    const hb = await insertHeartbeat();

    const count = await checkStaleHeartbeats(db);

    expect(count).toBe(1);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledWith(
      'ops@test.com',
      `Stale heartbeat: ${hb.sourceName}`,
      expect.stringContaining(hb.sourceName),
      expect.objectContaining({ from: 'alerts@test.com' }),
      expect.objectContaining({ tenantId: tenant.id }),
    );

    const [updated] = await db
      .select()
      .from(heartbeats)
      .where(eq(heartbeats.id, hb.id));
    expect(updated.alertedAt).not.toBeNull();
  });

  it('skips heartbeat that is not yet stale', async () => {
    const { sendEmail } = await import('../channels/email.js');
    await insertHeartbeat({
      lastSeenAt: new Date(),
    });

    const count = await checkStaleHeartbeats(db);

    expect(count).toBe(0);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('skips heartbeat already alerted (no re-alert until new pulse)', async () => {
    const { sendEmail } = await import('../channels/email.js');
    const twoHoursAgo = new Date(Date.now() - 120 * 60_000);
    await insertHeartbeat({
      lastSeenAt: twoHoursAgo,
      alertedAt: new Date(twoHoursAgo.getTime() + 60_000),
    });

    const count = await checkStaleHeartbeats(db);

    expect(count).toBe(0);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('re-alerts after new pulse clears alertedAt', async () => {
    const { sendEmail } = await import('../channels/email.js');
    await insertHeartbeat({
      lastSeenAt: new Date(Date.now() - 120 * 60_000),
      alertedAt: null,
    });

    const count = await checkStaleHeartbeats(db);

    expect(count).toBe(1);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });
});
