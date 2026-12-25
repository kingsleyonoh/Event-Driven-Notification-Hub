import crypto from 'node:crypto';
import fp from 'fastify-plugin';
import type { FastifyRequest } from 'fastify';
import { UnauthorizedError } from '../../lib/errors.js';

interface AdminAuthPluginOptions {
  adminApiKey: string;
}

function timingSafeKeyEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export const adminAuthPlugin = fp<AdminAuthPluginOptions>(async (app, opts) => {
  const { adminApiKey } = opts;

  app.addHook('onRequest', async (request: FastifyRequest) => {
    if (!request.url.startsWith('/api/admin')) {
      return;
    }

    const key = request.headers['x-admin-key'] as string | undefined;

    if (!key) {
      throw new UnauthorizedError('Missing admin API key');
    }

    if (!adminApiKey || !timingSafeKeyEquals(key, adminApiKey)) {
      throw new UnauthorizedError('Invalid admin API key');
    }
  });
});
