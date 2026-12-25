import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { db, sql } from '../test/setup.js';
import {
  createTestTenant, createTestTemplate, createTestRule,
  createTestPreferences, createTestNotification, cleanupTestData,
} from '../test/factories.js';
import { notifications, tenantSuppressions } from '../db/schema.js';
import { releaseHeldNotifications } from './quiet-hours-release.js';

// Mock email — third-party API (preserve sandbox return flag!)
vi.mock('../channels/email.js', () => ({
  sendEmail: vi.fn().mockImplementation(async (_to, _sub, _body, cfg) => {
    if (cfg?.sandbox === true) {
      return { success: true, sandbox: true };
    }
    return { success: true };
  }),
}));
vi.mock('../channels/sms.js', () => ({
  sendSms: vi.fn().mockResolvedValue({ success: true }),
}));
vi.mock('../channels/in-app.js', () => ({
  sendInApp: vi.fn().mockResolvedValue({ success: true }),
}));

let tenant: Awaited<ReturnType<typeof createTestTenant>>;
let template: Awaited<ReturnType<typeof createTestTemplate>>;
let rule: Awaited<ReturnType<typeof createTestRule>>;

const dispatchConfig = { email: { apiKey: 're_test', from: 'test@test.com' } };

/** Compute a 1-hour quiet-hours window in UTC guaranteed to NOT contain `now`. */
function inactiveUtcWindow(now: Date = new Date()): { start: string; end: string; timezone: string } {
  const startHour = (now.getUTCHours() + 2) % 24;
  const endHour = (startHour + 1) % 24;
  return {
    start: `${String(startHour).padStart(2, '0')}:00`,
    end: `${String(endHour).padStart(2, '0')}:00`,
    timezone: 'UTC',
  };
}

/** Compute a quiet-hours window in UTC guaranteed to CONTAIN `now`. */
function activeUtcWindow(now: Date = new Date()): { start: string; end: string; timezone: string } {
  const startHour = (now.getUTCHours() + 23) % 24;
  const endHour = (now.getUTCHours() + 1) % 24;
  return {
    start: `${String(startHour).padStart(2, '0')}:00`,
    end: `${String(endHour).padStart(2, '0')}:00`,
    timezone: 'UTC',
  };
}

beforeAll(async () => {
  tenant = await createTestTenant(db);
  template = await createTestTemplate(db, tenant.id, {
    subject: 'Hello {{name}}',
    body: 'Message: {{text}}',
  });
  rule = await createTestRule(db, tenant.id, template.id, {
    recipientType: 'static',
    recipientValue: 'user@test.com',
  });
});

afterAll(async () => {
  await db.delete(tenantSuppressions).where(eq(tenantSuppressions.tenantId, tenant.id));
  await cleanupTestData(db, tenant.id);
  await sql.end();
});

beforeEach(async () => {
  await db.delete(tenantSuppressions).where(eq(tenantSuppressions.tenantId, tenant.id));
  await db.delete(notifications).where(eq(notifications.tenantId, tenant.id));
  vi.clearAllMocks();
});

describe('releaseHeldNotifications', () => {
  it('releases held notification when quiet hours have ended', async () => {
    await createTestPreferences(db, tenant.id, 'released-user', {
      email: 'released@test.com',
      quietHours: inactiveUtcWindow(),
    });

    await createTestNotification(db, {
      tenantId: tenant.id,
      ruleId: rule.id,
      eventType: 'test.event',
      eventId: `held-release-${Date.now()}`,
      recipient: 'released-user',
      channel: 'email',
      status: 'held',
      payload: { name: 'Alice', text: 'hello world' },
    });

    const count = await releaseHeldNotifications(db, dispatchConfig);

    expect(count).toBeGreaterThanOrEqual(1);

    const [notif] = await db
      .select()
      .from(notifications)
      .where(eq(notifications.tenantId, tenant.id));
    expect(notif.status).toBe('sent');
  });

  it('skips notification still in quiet hours', async () => {
    await createTestPreferences(db, tenant.id, 'still-quiet-user', {
      email: 'quiet@test.com',
      quietHours: activeUtcWindow(),
    });

    await createTestNotification(db, {
      tenantId: tenant.id,
      ruleId: rule.id,
      eventType: 'test.event',
      eventId: `held-still-${Date.now()}`,
      recipient: 'still-quiet-user',
      channel: 'email',
      status: 'held',
      payload: { name: 'Bob', text: 'still quiet' },
    });

    const count = await releaseHeldNotifications(db, dispatchConfig);

    expect(count).toBe(0);

    const [notif] = await db
      .select()
      .from(notifications)
      .where(eq(notifications.tenantId, tenant.id));
    expect(notif.status).toBe('held');
  });

  it('is idempotent — re-running does not re-dispatch already sent', async () => {
    await createTestPreferences(db, tenant.id, 'idem-user', {
      email: 'idem@test.com',
      quietHours: inactiveUtcWindow(),
    });

    await createTestNotification(db, {
      tenantId: tenant.id,
      ruleId: rule.id,
      eventType: 'test.event',
      eventId: `held-idem-${Date.now()}`,
      recipient: 'idem-user',
      channel: 'email',
      status: 'held',
      payload: { name: 'Carol', text: 'idempotent' },
    });

    await releaseHeldNotifications(db, dispatchConfig);
    const count2 = await releaseHeldNotifications(db, dispatchConfig);

    expect(count2).toBe(0);
  });

  it('enforces tenant sandbox: true and marks released notification sent_sandbox', async () => {
    const { sendEmail } = await import('../channels/email.js');
    const sandboxTenant = await createTestTenant(db, {
      config: {
        channels: {
          email: { from: 'sandbox@test.com', sandbox: true },
        },
      },
    });

    try {
      const sbTmpl = await createTestTemplate(db, sandboxTenant.id, {
        subject: 'SB {{name}}',
        body: 'Sandbox body',
      });
      const sbRule = await createTestRule(db, sandboxTenant.id, sbTmpl.id, {
        recipientType: 'static',
        recipientValue: 'sb@test.com',
      });
      await createTestPreferences(db, sandboxTenant.id, 'sb-user', {
        email: 'sb@test.com',
        quietHours: inactiveUtcWindow(),
      });
      const notif = await createTestNotification(db, {
        tenantId: sandboxTenant.id,
        ruleId: sbRule.id,
        eventType: 'test.sandbox',
        eventId: `held-sb-${Date.now()}`,
        recipient: 'sb-user',
        channel: 'email',
        status: 'held',
        payload: { name: 'SandboxUser' },
      });

      const released = await releaseHeldNotifications(db, dispatchConfig);
      expect(released).toBe(1);

      expect(sendEmail).toHaveBeenCalledWith(
        'sb@test.com',
        'SB SandboxUser',
        'Sandbox body',
        expect.objectContaining({ sandbox: true, from: 'sandbox@test.com' }),
        expect.objectContaining({ tenantId: sandboxTenant.id, notificationId: notif.id }),
      );

      const [updated] = await db
        .select()
        .from(notifications)
        .where(eq(notifications.id, notif.id));
      expect(updated.status).toBe('sent_sandbox');
    } finally {
      await cleanupTestData(db, sandboxTenant.id);
    }
  });

  it('enforces tenant_suppressions and marks held notification skipped/suppressed', async () => {
    const { sendEmail } = await import('../channels/email.js');

    await createTestPreferences(db, tenant.id, 'suppressed-user', {
      email: 'blocked@test.com',
      quietHours: inactiveUtcWindow(),
    });
    await db.insert(tenantSuppressions).values({
      tenantId: tenant.id,
      recipient: 'blocked@test.com',
      reason: 'hard_bounce',
    });

    const notif = await createTestNotification(db, {
      tenantId: tenant.id,
      ruleId: rule.id,
      eventType: 'test.event',
      eventId: `held-supp-${Date.now()}`,
      recipient: 'suppressed-user',
      channel: 'email',
      status: 'held',
      payload: { name: 'Blocked', text: 'do not send' },
    });

    const released = await releaseHeldNotifications(db, dispatchConfig);
    expect(released).toBe(0);
    expect(sendEmail).not.toHaveBeenCalled();

    const [updated] = await db
      .select()
      .from(notifications)
      .where(eq(notifications.id, notif.id));
    expect(updated.status).toBe('skipped');
    expect(updated.skipReason).toBe('suppressed');
  });
});
