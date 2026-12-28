import { lt, sql } from 'drizzle-orm';
import { notifications, digestQueue } from '../db/schema.js';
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

  // Delete old notifications without returning every deleted UUID row into memory
  const result = await db
    .delete(notifications)
    .where(lt(notifications.createdAt, cutoff));
  const deletedCount = result.count ?? 0;

  if (deletedCount > 0) {
    logger.info({ count: deletedCount, retentionDays }, 'cleaned up old notifications');
  }

  return deletedCount;
}
