import fp from 'fastify-plugin';
import { eq } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { tenants } from '../../db/schema.js';
import { UnauthorizedError } from '../../lib/errors.js';
import type { Database } from '../../db/client.js';

export interface TenantRecord {
  id: string;
  name: string;
  apiKey: string;
  config: Record<string, unknown> | null;
  enabled: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    tenantId: string;
    tenant: TenantRecord;
  }
}

const PUBLIC_ROUTES = ['/api/health'];
const PUBLIC_PREFIXES = ['/api/admin', '/api/webhooks/'];

interface AuthPluginOptions {
  db: Database;
}

function extractApiKey(request: FastifyRequest, pathname: string): string | undefined {
  const headerKey = request.headers['x-api-key'];
  if (typeof headerKey === 'string' && headerKey.length > 0) {
    return headerKey;
  }

  // Browser WebSocket API cannot set custom headers on upgrade requests,
  // so allow ?apiKey= / ?api_key= on /ws/ paths only.
  if (pathname.startsWith('/ws/')) {
    try {
      const parsed = new URL(request.url, 'http://localhost');
      const queryKey = parsed.searchParams.get('apiKey') ?? parsed.searchParams.get('api_key');
      if (queryKey && queryKey.length > 0) {
        return queryKey;
      }
    } catch {
      return undefined;
    }
  }

  return undefined;
}

export const authPlugin = fp<AuthPluginOptions>(async (app, opts) => {
  const { db } = opts;

  app.decorateRequest('tenantId', '');
  app.decorateRequest('tenant', null as unknown as TenantRecord);

  app.addHook('onRequest', async (request: FastifyRequest) => {
    const pathname = request.url.split('?')[0];

    if (PUBLIC_ROUTES.includes(pathname)) {
      return;
    }

    if (PUBLIC_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
      return;
    }

    const apiKey = extractApiKey(request, pathname);

    if (!apiKey) {
      throw new UnauthorizedError('Missing API key');
    }

    const [tenant] = await db
      .select()
      .from(tenants)
      .where(eq(tenants.apiKey, apiKey))
      .limit(1);

    if (!tenant) {
      throw new UnauthorizedError('Invalid API key');
    }

    if (!tenant.enabled) {
      throw new UnauthorizedError('Tenant is disabled');
    }

    request.tenantId = tenant.id;
    request.tenant = tenant as TenantRecord;
  });
});
