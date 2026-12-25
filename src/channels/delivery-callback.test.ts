import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  signPayload,
  dispatchDeliveryCallback,
  type DeliveryCallbackEvent,
} from './delivery-callback.js';
import type { Database } from '../db/client.js';

describe('signPayload (HMAC-SHA256 outbound callback signing)', () => {
  const fixedEvent: DeliveryCallbackEvent = {
    event_type: 'email.delivered',
    resend_email_id: 'email_abc123',
    notification_id: '11111111-2222-3333-4444-555555555555',
    payload: { to: 'user@example.com', subject: 'Hello' },
    created_at: '2026-04-25T10:00:00.000Z',
  };

  it('produces identical signatures given the same secret + payload', () => {
    const secret = 'd34db33fcafef00d0123456789abcdef';

    const sig1 = signPayload(fixedEvent, secret);
    const sig2 = signPayload(fixedEvent, secret);

    expect(sig1).toBe(sig2);
    expect(sig1).toMatch(/^[0-9a-f]{64}$/); // sha256 hex digest
  });

  it('produces different signatures for different secrets on the same payload', () => {
    const secretA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const secretB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

    const sigA = signPayload(fixedEvent, secretA);
    const sigB = signPayload(fixedEvent, secretB);

    expect(sigA).not.toBe(sigB);
    expect(sigA).toMatch(/^[0-9a-f]{64}$/);
    expect(sigB).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('dispatchDeliveryCallback SSRF guard', () => {
  const event: DeliveryCallbackEvent = {
    event_type: 'email.delivered',
    resend_email_id: 'email_ssrf_1',
    notification_id: '11111111-2222-3333-4444-555555555555',
    payload: {},
    created_at: '2026-12-25T00:00:00.000Z',
  };

  function makeFakeDb(callbackUrl: string) {
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });
    const fakeDb = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([
            {
              config: {
                channels: {
                  email: {
                    apiKey: 're_key',
                    from: 'noreply@example.com',
                    deliveryCallbackUrl: callbackUrl,
                  },
                },
              },
              secret: 'a'.repeat(64),
            },
          ]),
        }),
      }),
      update: vi.fn().mockReturnValue({ set: updateSet }),
    } as unknown as Database;
    return { fakeDb, updateSet };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('blocks private/internal callback URLs without invoking fetch', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const { fakeDb, updateSet } = makeFakeDb('https://example.com/hook');
    await dispatchDeliveryCallback(fakeDb, 'tenant-1', event, {
      lookupFn: async () => [{ address: '172.18.0.5', family: 4 }],
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(updateSet).toHaveBeenCalledWith({ callbackStatusCode: null });
  });

  it('sends signed POST with redirect=error for validated public HTTPS URLs', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchSpy);

    const { fakeDb, updateSet } = makeFakeDb('https://docs.klevar.ai/api/webhooks/notification-hub');
    await dispatchDeliveryCallback(fakeDb, 'tenant-1', event, {
      lookupFn: async () => [{ address: '93.184.215.14', family: 4 }],
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://docs.klevar.ai/api/webhooks/notification-hub',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
      }),
    );
    expect(updateSet).toHaveBeenCalledWith({ callbackStatusCode: 204 });
  });
});
