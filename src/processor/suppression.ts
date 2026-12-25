import { eq, and, or, isNull, gt, sql as sqlOp } from 'drizzle-orm';
import { tenantSuppressions } from '../db/schema.js';
import type { Database } from '../db/client.js';

/**
 * Per-tenant suppression check. Returns true if the recipient is suppressed
 * (and the suppression hasn't expired). Recipient comparison is case-insensitive.
 */
export async function isSuppressed(
  db: Database,
  tenantId: string,
  recipient: string,
): Promise<boolean> {
  const now = new Date();
  const [hit] = await db
    .select({ id: tenantSuppressions.id })
    .from(tenantSuppressions)
    .where(
      and(
        eq(tenantSuppressions.tenantId, tenantId),
        sqlOp`lower(${tenantSuppressions.recipient}) = lower(${recipient})`,
        or(isNull(tenantSuppressions.expiresAt), gt(tenantSuppressions.expiresAt, now)),
      ),
    )
    .limit(1);
  return Boolean(hit);
}
