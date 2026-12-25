import { eq, and, isNull, or, sql } from 'drizzle-orm';
import { heartbeats, tenants } from '../db/schema.js';
import { matchRules, resolveRecipient } from '../consumer/router.js';
import { processNotification } from '../processor/pipeline.js';
import type { DispatchConfig } from '../channels/dispatcher.js';
import { createLogger } from '../lib/logger.js';
import type { Database } from '../db/client.js';

const logger = createLogger('heartbeat-checker');

export interface HeartbeatCheckConfig {
  dedupWindowMinutes?: number;
  digestSchedule?: 'hourly' | 'daily' | 'weekly';
  dispatch?: DispatchConfig;
}

export async function checkStaleHeartbeats(
  db: Database,
  config: HeartbeatCheckConfig = {},
): Promise<number> {
  // Find heartbeats where:
  //   enabled = true
  //   last_seen_at IS NOT NULL
  //   last_seen_at + interval_minutes < now()  (overdue)
  //   AND (alerted_at IS NULL OR alerted_at < last_seen_at)  (not already alerted for this absence)
  const stale = await db
    .select()
    .from(heartbeats)
    .where(
      and(
        eq(heartbeats.enabled, true),
        sql`${heartbeats.lastSeenAt} IS NOT NULL`,
        sql`${heartbeats.lastSeenAt} + (${heartbeats.intervalMinutes} || ' minutes')::interval < now()`,
        or(
          isNull(heartbeats.alertedAt),
          sql`${heartbeats.alertedAt} < ${heartbeats.lastSeenAt}`,
        ),
      ),
    );

  for (const hb of stale) {
    const eventId = `hb-stale-${hb.id}-${Date.now()}`;
    const event = {
      tenant_id: hb.tenantId,
      event_type: 'heartbeat.stale',
      event_id: eventId,
      payload: {
        source_name: hb.sourceName,
        last_seen_at: hb.lastSeenAt?.toISOString(),
        interval_minutes: hb.intervalMinutes,
      },
      timestamp: new Date().toISOString(),
    };

    const [tenant] = await db
      .select({ config: tenants.config, enabled: tenants.enabled })
      .from(tenants)
      .where(eq(tenants.id, hb.tenantId))
      .limit(1);

    if (tenant?.enabled) {
      const rules = await matchRules(db, hb.tenantId, 'heartbeat.stale');
      const tenantConfig = (tenant.config as Record<string, unknown> | null) ?? null;
      const pipelineCfg = {
        dedupWindowMinutes: config.dedupWindowMinutes ?? 60,
        digestSchedule: config.digestSchedule ?? 'daily',
        dispatch: { ...config.dispatch, tenantConfig },
        tenantConfig,
      };

      for (const rule of rules) {
        const recipient = resolveRecipient(rule.recipientType, rule.recipientValue, event.payload);
        if (recipient) {
          await processNotification(db, event, rule, recipient, pipelineCfg);
        }
      }
    }

    await db
      .update(heartbeats)
      .set({ alertedAt: new Date() })
      .where(eq(heartbeats.id, hb.id));

    logger.info({ sourceName: hb.sourceName, tenantId: hb.tenantId }, 'stale heartbeat detected');
  }

  return stale.length;
}
