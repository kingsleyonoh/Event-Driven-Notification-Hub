import { eq, and } from 'drizzle-orm';
import {
  notifications,
  notificationRules,
  templates,
  tenants,
  userPreferences,
} from '../db/schema.js';
import { isWithinQuietHours } from './preferences.js';
import { isSuppressed } from './suppression.js';
import { renderSubjectAndBody } from '../templates/renderer.js';
import { dispatch, type DispatchConfig } from '../channels/dispatcher.js';
import { createLogger } from '../lib/logger.js';
import type { Database } from '../db/client.js';

const logger = createLogger('quiet-hours-release');

export async function releaseHeldNotifications(
  db: Database,
  dispatchConfig?: DispatchConfig,
): Promise<number> {
  // 1. Query all held notifications
  const held = await db
    .select()
    .from(notifications)
    .where(eq(notifications.status, 'held'));

  if (held.length === 0) return 0;

  // Cache tenant configs for the duration of this sweep
  const tenantConfigCache = new Map<string, Record<string, unknown> | null>();

  let released = 0;

  for (const notif of held) {
    // 2. Look up user's quiet hours
    const [prefs] = await db
      .select()
      .from(userPreferences)
      .where(
        and(
          eq(userPreferences.tenantId, notif.tenantId),
          eq(userPreferences.userId, notif.recipient),
        ),
      );

    // If still in quiet hours, skip
    if (prefs && isWithinQuietHours(prefs.quietHours)) {
      continue;
    }

    // 3. Look up rule's template to re-render (tenant-scoped)
    if (!notif.ruleId || !notif.payload) {
      await db
        .update(notifications)
        .set({ status: 'failed', errorMessage: 'missing rule or payload for re-render' })
        .where(eq(notifications.id, notif.id));
      continue;
    }

    const [ruleTmpl] = await db
      .select({
        subject: templates.subject,
        body: templates.body,
        bodyText: templates.bodyText,
        replyTo: templates.replyTo,
        fromDomainOverride: notificationRules.fromDomainOverride,
      })
      .from(notificationRules)
      .innerJoin(templates, eq(notificationRules.templateId, templates.id))
      .where(
        and(
          eq(notificationRules.id, notif.ruleId),
          eq(notificationRules.tenantId, notif.tenantId),
          eq(templates.tenantId, notif.tenantId),
        ),
      );

    if (!ruleTmpl) {
      await db
        .update(notifications)
        .set({ status: 'failed', errorMessage: 'template not found for re-render' })
        .where(eq(notifications.id, notif.id));
      continue;
    }

    // 4. Resolve delivery address
    let address = notif.recipient;
    if (prefs) {
      if (notif.channel === 'email' && prefs.email) address = prefs.email;
      else if (notif.channel === 'sms' && prefs.phone) address = prefs.phone;
      else if (notif.channel === 'telegram' && prefs.telegramChatId) address = prefs.telegramChatId;
    }

    // 5. Enforce tenant_suppressions before dispatching (non-in_app channels)
    if (notif.channel !== 'in_app' && (await isSuppressed(db, notif.tenantId, address))) {
      await db
        .update(notifications)
        .set({ status: 'skipped', skipReason: 'suppressed' })
        .where(eq(notifications.id, notif.id));
      logger.info(
        { notificationId: notif.id, tenantId: notif.tenantId, recipient: address },
        'held notification skipped — suppressed',
      );
      continue;
    }

    // 6. Load tenant config (honoring sandbox: true, per-tenant keys, fromDomains, telegram)
    if (!tenantConfigCache.has(notif.tenantId)) {
      const [tenant] = await db
        .select({ config: tenants.config })
        .from(tenants)
        .where(eq(tenants.id, notif.tenantId))
        .limit(1);
      tenantConfigCache.set(
        notif.tenantId,
        (tenant?.config as Record<string, unknown> | null) ?? null,
      );
    }
    const tenantConfig = tenantConfigCache.get(notif.tenantId) ?? null;

    // 7. Re-render
    const payload = notif.payload as Record<string, unknown>;
    const { renderedSubject, renderedBody } = renderSubjectAndBody(
      ruleTmpl.subject,
      ruleTmpl.body,
      payload,
    );

    // 8. Dispatch with full tenant config so sandbox: true and tenant credentials apply
    const effectiveDispatchConfig: DispatchConfig = {
      ...dispatchConfig,
      ...(tenantConfig ? { tenantConfig } : {}),
      ...(notif.channel === 'email' && ruleTmpl.replyTo ? { templateReplyTo: ruleTmpl.replyTo } : {}),
      ...(notif.channel === 'email' && ruleTmpl.fromDomainOverride
        ? { ruleFromDomainOverride: ruleTmpl.fromDomainOverride }
        : {}),
    };

    const result = await dispatch(
      notif.channel,
      address,
      renderedSubject,
      renderedBody,
      {
        tenantId: notif.tenantId,
        notificationId: notif.id,
        eventType: notif.eventType,
      },
      effectiveDispatchConfig,
    );

    if (result.success) {
      const finalStatus: 'sent' | 'sent_sandbox' =
        result.sandbox === true ? 'sent_sandbox' : 'sent';
      const deliveredAt = notif.channel === 'in_app' ? undefined : new Date();
      await db
        .update(notifications)
        .set({
          status: finalStatus,
          ...(deliveredAt ? { deliveredAt } : {}),
          subject: renderedSubject,
          bodyPreview: renderedBody.slice(0, 500),
        })
        .where(eq(notifications.id, notif.id));
      released++;
    } else {
      await db
        .update(notifications)
        .set({ status: 'failed', errorMessage: result.error ?? 'dispatch failed' })
        .where(eq(notifications.id, notif.id));
    }

    logger.info(
      {
        notificationId: notif.id,
        recipient: notif.recipient,
        channel: notif.channel,
        sandbox: result.sandbox === true,
      },
      'released held notification',
    );
  }

  return released;
}
