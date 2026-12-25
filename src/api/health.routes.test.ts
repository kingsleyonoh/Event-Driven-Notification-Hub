import { describe, it, expect, afterAll, vi } from 'vitest';
import Fastify from 'fastify';
import { errorHandlerPlugin } from './middleware/error-handler.js';
import { rateLimiterPlugin } from './middleware/rate-limiter.js';
import { healthRoutes } from './health.routes.js';
import { db, sql } from '../test/setup.js';
import type { Database } from '../db/client.js';

afterAll(async () => {
  await sql.end();
});

async function buildTestApp(overrides?: { db?: Database; resendApiKey?: string }) {
  const app = Fastify({ logger: false });
  await app.register(errorHandlerPlugin);
  await app.register(rateLimiterPlugin);
  await app.register(healthRoutes, {
    db: overrides?.db ?? db,
    resendApiKey: overrides?.resendApiKey ?? 're_test_key',
  });
  return app;
}

describe('GET /api/health', () => {
  it('returns 200 ok in direct mode without calling external Resend API', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    try {
      const app = await buildTestApp();
      const response = await app.inject({ method: 'GET', url: '/api/health' });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.status).toBe('ok');
      expect(body.pg).toBe(true);
      expect(body.resend).toBe(true);
      expect(body.mode).toBe('direct');
      expect(typeof body.email_delivery_events_24h_count).toBe('number');
      expect(body.email_delivery_events_24h_count).toBeGreaterThanOrEqual(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('returns 503 down when PostgreSQL check fails', async () => {
    const brokenDb = {
      execute: vi.fn().mockRejectedValue(new Error('connection refused')),
    } as unknown as Database;

    const app = await buildTestApp({ db: brokenDb });
    const response = await app.inject({ method: 'GET', url: '/api/health' });

    expect(response.statusCode).toBe(503);
    const body = response.json();
    expect(body.status).toBe('down');
    expect(body.pg).toBe(false);
  });

  it('applies rate limiting headers to /api/health', async () => {
    const app = await buildTestApp();
    const response = await app.inject({ method: 'GET', url: '/api/health' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-ratelimit-limit']).toBe('60');
  });
});
