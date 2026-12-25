import fp from 'fastify-plugin';
import { gte, count } from 'drizzle-orm';
import { emailDeliveryEvents } from '../db/schema.js';
import type { Database } from '../db/client.js';

interface HealthRoutesOptions {
  db: Database;
  resendApiKey?: string;
}

async function checkPostgres(db: Database): Promise<boolean> {
  try {
    await db.execute('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

/**
 * Count email_delivery_events rows in the last 24 hours.
 * Observability hint only — never fails the health check on its own.
 */
async function emailDeliveryEvents24hCount(db: Database): Promise<number> {
  try {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [row] = await db
      .select({ value: count() })
      .from(emailDeliveryEvents)
      .where(gte(emailDeliveryEvents.createdAt, since));
    return Number(row?.value ?? 0);
  } catch {
    return 0;
  }
}

export const healthRoutes = fp<HealthRoutesOptions>(async (app, opts) => {
  const { db, resendApiKey = '' } = opts;

  // Rate-limited and local-only: NEVER calls external Resend API on public /api/health.
  app.get('/api/health', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, async (_request, reply) => {
    const pgOk = await checkPostgres(db);
    const resendConfigured = resendApiKey.length > 0;
    const eventsCount = pgOk ? await emailDeliveryEvents24hCount(db) : 0;

    const status = pgOk ? 'ok' : 'down';
    const response = {
      status,
      pg: pgOk,
      resend: resendConfigured,
      mode: 'direct' as const,
      email_delivery_events_24h_count: eventsCount,
    };

    if (!pgOk) {
      return reply.status(503).send(response);
    }

    return response;
  });
});
