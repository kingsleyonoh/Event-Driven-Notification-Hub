import crypto from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import { adminAuthPlugin } from './admin-auth.js';
import { errorHandlerPlugin } from './error-handler.js';

const ADMIN_KEY = 'test-admin-key-secret';

async function buildTestApp() {
  const app = Fastify({ logger: false });
  await app.register(errorHandlerPlugin);
  await app.register(adminAuthPlugin, { adminApiKey: ADMIN_KEY });

  app.get('/api/admin/test', async () => {
    return { admin: true };
  });

  return app;
}

describe('admin auth middleware', () => {
  it('allows requests with valid admin key', async () => {
    const app = await buildTestApp();
    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/test',
      headers: { 'x-admin-key': ADMIN_KEY },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ admin: true });
  });

  it('rejects requests with missing admin key', async () => {
    const app = await buildTestApp();
    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/test',
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe('UNAUTHORIZED');
  });

  it.each([
    ['shorter', ADMIN_KEY.slice(0, -1)],
    ['longer', ADMIN_KEY + 'x'],
    ['same length', ADMIN_KEY.slice(0, -1) + 'x'],
    ['different UTF-8 byte length', ADMIN_KEY.slice(0, -1) + 'é'],
  ])('uses fixed-size comparisons for an invalid key (%s)', async (_, key) => {
    const app = await buildTestApp();
    const compare = vi.spyOn(crypto, 'timingSafeEqual');
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/api/admin/test',
        headers: { 'x-admin-key': key },
      });
      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe('UNAUTHORIZED');
      expect(compare.mock.calls.map(([a, b]) => [a.byteLength, b.byteLength])).toEqual([[32, 32]]);
    } finally {
      compare.mockRestore();
      await app.close();
    }
  });
});
