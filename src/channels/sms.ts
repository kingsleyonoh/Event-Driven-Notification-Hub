import { createLogger } from '../lib/logger.js';
import type { DispatchResult } from './dispatcher.js';

const logger = createLogger('sms');

export async function sendSms(
  _to: string,
  _body: string,
  metadata: { tenantId: string; notificationId: string },
): Promise<DispatchResult> {
  logger.warn(
    { tenantId: metadata.tenantId, notificationId: metadata.notificationId },
    'SMS channel is not configured — skipping delivery',
  );

  return { success: false, error: 'SMS channel is not configured' };
}
