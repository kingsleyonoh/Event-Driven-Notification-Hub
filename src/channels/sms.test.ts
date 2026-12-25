import { describe, it, expect, vi } from 'vitest';
import { sendSms } from './sms.js';

vi.mock('../lib/logger.js', () => {
  const warnFn = vi.fn();
  return {
    createLogger: vi.fn().mockReturnValue({
      info: vi.fn(),
      warn: warnFn,
      error: vi.fn(),
      debug: vi.fn(),
    }),
    __mockWarn: warnFn,
  };
});

async function getMockWarn() {
  const mod = await import('../lib/logger.js');
  return (mod as unknown as { __mockWarn: ReturnType<typeof vi.fn> }).__mockWarn;
}

describe('sendSms', () => {
  it('fails closed when SMS channel is not configured', async () => {
    const result = await sendSms('+15551234567', 'Your order shipped!', {
      tenantId: 'test-tenant',
      notificationId: 'notif-1',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('not configured');
  });

  it('does not log recipient phone number or SMS body PII', async () => {
    const mockWarn = await getMockWarn();
    mockWarn.mockClear();

    await sendSms('+15559876543', 'Sensitive OTP 123456', {
      tenantId: 'tenant-abc',
      notificationId: 'notif-2',
    });

    expect(mockWarn).toHaveBeenCalledTimes(1);
    const loggedMeta = mockWarn.mock.calls[0][0] as Record<string, unknown>;
    expect(loggedMeta).not.toHaveProperty('to');
    expect(loggedMeta).not.toHaveProperty('body');
    expect(loggedMeta.notificationId).toBe('notif-2');
  });
});
