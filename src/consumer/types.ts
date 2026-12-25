import { z } from 'zod/v4';

export const notificationEventSchema = z.object({
  tenant_id: z.string().min(1),
  event_type: z.string().min(1),
  event_id: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
  timestamp: z.string(),
});

export type NotificationEvent = z.infer<typeof notificationEventSchema>;

/** Backward-compatible alias for event payload shape. */
export type KafkaEvent = NotificationEvent;
