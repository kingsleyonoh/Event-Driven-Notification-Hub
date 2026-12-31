import { lt, sql } from 'drizzle-orm';
import {
  notifications,
  digestQueue,
  emailDeliveryEvents,
  tenantSuppressions,
} from '../db/schema.js';
import { createLogger } from '../lib/logger.js';
import type { Database } from '../db/client.js';

const logger = createLogger('notification-cleanup');

export async function cleanupOldNotifications(
  db: Database,
  retentionDays: number,
): Promise<number> {
  const cutoff = sql`now() - (${retentionDays} || ' days')::interval`;

  // Delete digest_queue entries first (FK → notifications)
  await db
    .delete(digestQueue)
    .where(lt(digestQueue.createdAt, cutoff));

  // Delete aged email_delivery_events (stores full Resend raw_payload JSONB)
  const deliveryResult = await db
    .delete(emailDeliveryEvents)
    .where(lt(emailDeliveryEvents.createdAt, cutoff));
  const deliveryDeletedCount = deliveryResult.count ?? 0;

  // Delete expired tenant_suppressions past the retention window.
  // Permanent suppressions (expires_at IS NULL) are untouched by lt().
  const suppressionResult = await db
    .delete(tenantSuppressions)
    .where(lt(tenantSuppressions.expiresAt, cutoff));
  const suppressionDeletedCount = suppressionResult.count ?? 0;

  // Delete old notifications without returning every deleted UUID row into memory
  const result = await db
    .delete(notifications)
    .where(lt(notifications.createdAt, cutoff));
  const deletedCount = result.count ?? 0;

  if (deletedCount > 0 || deliveryDeletedCount > 0 || suppressionDeletedCount > 0) {
    logger.info(
      {
        count: deletedCount,
        emailDeliveryEventsDeleted: deliveryDeletedCount,
        expiredSuppressionsDeleted: suppressionDeletedCount,
        retentionDays,
      },
      'cleaned up old notification records',
    );
  }

  return deletedCount;
}
