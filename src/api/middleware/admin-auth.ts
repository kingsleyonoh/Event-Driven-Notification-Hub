import crypto from 'node:crypto';
import fp from 'fastify-plugin';
import type { FastifyRequest } from 'fastify';
import { UnauthorizedError } from '../../lib/errors.js';

interface AdminAuthPluginOptions {
  adminApiKey: string;
}

// Fixed-size inputs keep even wrong-length keys on the timingSafeEqual path.
function keyDigest(key: string): Buffer {
  return crypto.createHash('sha256').update(key, 'utf8').digest();
}

export const adminAuthPlugin = fp<AdminAuthPluginOptions>(async (app, opts) => {
  const expected = opts.adminApiKey ? keyDigest(opts.adminApiKey) : null;

  app.addHook('onRequest', async (request: FastifyRequest) => {
    if (!request.url.startsWith('/api/admin')) {
      return;
    }

    const key = request.headers['x-admin-key'];

    if (typeof key !== 'string' || !key) {
      throw new UnauthorizedError('Missing admin API key');
    }

    if (!expected || !crypto.timingSafeEqual(keyDigest(key), expected)) {
      throw new UnauthorizedError('Invalid admin API key');
    }
  });
});
