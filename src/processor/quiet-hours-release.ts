import { eq, and, inArray } from 'drizzle-orm';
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

type RuleTemplateRow = {
  subject: string | null;
  body: string;
  bodyText: string | null;
  replyTo: string | null;
  fromDomainOverride: string | null;
};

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

  // Batch-prefetch tenants, user preferences, and rule templates for this sweep
  // to eliminate N+1 DB queries when releasing a backlog of held notifications.
  const tenantIds = new Set<string>();
  const usersByTenant = new Map<string, Set<string>>();
  const ruleIds = new Set<string>();

  for (const notif of held) {
    tenantIds.add(notif.tenantId);
    let users = usersByTenant.get(notif.tenantId);
    if (!users) {
      users = new Set<string>();
      usersByTenant.set(notif.tenantId, users);
    }
    users.add(notif.recipient);
    if (notif.ruleId && notif.payload) {
      ruleIds.add(notif.ruleId);
    }
  }

  const tenantConfigCache = new Map<string, Record<string, unknown> | null>();
  const prefsCache = new Map<string, typeof userPreferences.$inferSelect>();
  const ruleTmplCache = new Map<string, RuleTemplateRow | null>();

  if (tenantIds.size > 0) {
    const tenantRows = await db
      .select({ id: tenants.id, config: tenants.config })
      .from(tenants)
      .where(inArray(tenants.id, [...tenantIds]));
    for (const t of tenantRows) {
      tenantConfigCache.set(t.id, (t.config as Record<string, unknown> | null) ?? null);
    }
  }

  for (const [tenantId, userIdSet] of usersByTenant) {
    if (userIdSet.size === 0) continue;
    const prefRows = await db
      .select()
      .from(userPreferences)
      .where(
        and(
          eq(userPreferences.tenantId, tenantId),
          inArray(userPreferences.userId, [...userIdSet]),
        ),
      );
    for (const pref of prefRows) {
      prefsCache.set(`${pref.tenantId}:${pref.userId}`, pref);
    }
  }

  if (ruleIds.size > 0) {
    const ruleRows = await db
      .select({
        ruleId: notificationRules.id,
        tenantId: notificationRules.tenantId,
        tmplTenantId: templates.tenantId,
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
          inArray(notificationRules.id, [...ruleIds]),
          inArray(notificationRules.tenantId, [...tenantIds]),
        ),
      );
    for (const row of ruleRows) {
      if (row.tmplTenantId === row.tenantId) {
        ruleTmplCache.set(`${row.tenantId}:${row.ruleId}`, {
          subject: row.subject,
          body: row.body,
          bodyText: row.bodyText,
          replyTo: row.replyTo,
          fromDomainOverride: row.fromDomainOverride,
        });
      }
    }
  }

  let released = 0;

  for (const notif of held) {
    // 2. Look up user's quiet hours (from sweep prefetch)
    const prefs = prefsCache.get(`${notif.tenantId}:${notif.recipient}`);

    // If still in quiet hours, skip
    if (prefs && isWithinQuietHours(prefs.quietHours)) {
      continue;
    }

    // 3. Look up rule's template to re-render (tenant-scoped, from sweep prefetch)
    if (!notif.ruleId || !notif.payload) {
      await db
        .update(notifications)
        .set({ status: 'failed', errorMessage: 'missing rule or payload for re-render' })
        .where(eq(notifications.id, notif.id));
      continue;
    }

    const ruleTmpl = ruleTmplCache.get(`${notif.tenantId}:${notif.ruleId}`) ?? null;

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

    // 6. Load tenant config from sweep prefetch (honoring sandbox: true, per-tenant keys, fromDomains, telegram)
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
