import { eq, and, lte, inArray, sql } from 'drizzle-orm';
import {
  digestQueue,
  notifications,
  templates,
  tenants,
  notificationRules,
  userPreferences,
} from '../db/schema.js';
import { renderSubjectAndBody, renderTemplate } from '../templates/renderer.js';
import { sendEmail, type EmailConfig } from '../channels/email.js';
import { sendTelegram, type TelegramConfig } from '../channels/telegram.js';
import { resolveTenantChannelConfig } from '../lib/channel-config.js';
import { isSuppressed } from '../processor/suppression.js';
import { createLogger } from '../lib/logger.js';
import type { Database } from '../db/client.js';

const logger = createLogger('digest');
const MAX_PER_DIGEST = 50;

interface DigestItem {
  queueId: string;
  tenantId: string;
  userId: string;
  notificationId: string;
  ruleId: string | null;
  eventType: string;
  channel: string;
  payload: Record<string, unknown> | null;
}

/**
 * Phase 7 7b — extended digest options. `telegramConfig` enables per-channel
 * telegram digests when the tenant does not configure its own telegram channel.
 * Locale is derived from each batch's first notification's `payload.locale`
 * field with `'en'` fallback.
 */
export interface DigestOptions {
  telegramConfig?: TelegramConfig;
}

export async function processDigestQueue(
  db: Database,
  emailConfig: EmailConfig,
  options: DigestOptions = {},
): Promise<number> {
  // 1. Query due items joined with notifications
  const rows = await db
    .select({
      queueId: digestQueue.id,
      tenantId: digestQueue.tenantId,
      userId: digestQueue.userId,
      notificationId: digestQueue.notificationId,
      ruleId: notifications.ruleId,
      eventType: notifications.eventType,
      channel: notifications.channel,
      payload: notifications.payload,
    })
    .from(digestQueue)
    .innerJoin(notifications, eq(digestQueue.notificationId, notifications.id))
    .where(
      and(
        lte(digestQueue.scheduledFor, sql`now()`),
        eq(digestQueue.sent, false),
      ),
    );

  if (rows.length === 0) return 0;

  // 2. Group by tenantId + userId + channel (Phase 7 7b — per-channel digests)
  const groups = new Map<string, DigestItem[]>();
  for (const row of rows) {
    const key = `${row.tenantId}:${row.userId}:${row.channel}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }

  // Cache tenant configs across groups in this sweep
  const tenantConfigCache = new Map<string, Record<string, unknown> | null>();

  let digestsSent = 0;

  for (const [, items] of groups) {
    const { tenantId, userId, channel } = items[0];
    const channelEnum = channel as ChannelEnum;

    // 3. Derive locale from the first notification's payload (Phase 7 7b — locale variants).
    const locale = pickLocale(items[0].payload);

    // 4. Look up __digest template for this channel + locale. Fall back to 'en'
    // variant if the locale-specific one is missing (matches H9 pipeline lookup chain).
    const digestTmpl = await lookupDigestTemplate(db, tenantId, channelEnum, locale);

    if (!digestTmpl) {
      logger.warn(
        { tenantId, channel, locale },
        'no __digest template for channel/locale — skipping batch',
      );
      await markQueueSent(db, items.map((i) => i.queueId));
      continue;
    }

    // 5. Look up user delivery address for this channel
    const [prefs] = await db
      .select()
      .from(userPreferences)
      .where(and(eq(userPreferences.tenantId, tenantId), eq(userPreferences.userId, userId)));

    const recipient = pickRecipient(prefs, channel);
    if (!recipient) {
      logger.warn({ tenantId, userId, channel }, 'no recipient address for digest user — skipping');
      await markQueueSent(db, items.map((i) => i.queueId));
      continue;
    }

    // 5.5 Enforce tenant_suppressions before sending digest (non-in_app channels)
    if (channel !== 'in_app' && (await isSuppressed(db, tenantId, recipient))) {
      logger.info(
        { tenantId, userId, channel, recipient },
        'digest skipped — recipient is suppressed',
      );
      await markNotificationsSkipped(
        db,
        items.map((i) => i.notificationId),
        'suppressed',
      );
      await markQueueSent(db, items.map((i) => i.queueId));
      continue;
    }

    // 5.6 Load tenant config so sandbox: true and per-tenant channel credentials apply
    if (!tenantConfigCache.has(tenantId)) {
      const [tenant] = await db
        .select({ config: tenants.config })
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .limit(1);
      tenantConfigCache.set(
        tenantId,
        (tenant?.config as Record<string, unknown> | null) ?? null,
      );
    }
    const tenantConfig = tenantConfigCache.get(tenantId) ?? null;

    // 6. Render each child notification (best-effort — per-item failures soft-fall)
    const rendered = await renderChildren(db, items.slice(0, MAX_PER_DIGEST), channel);

    // 7. Compose digest context + render outer template
    const truncated = items.length > MAX_PER_DIGEST;
    const context = {
      notifications: rendered,
      count: items.length,
      truncated,
      remaining_count: truncated ? items.length - MAX_PER_DIGEST : 0,
      locale,
    };

    const digestSubject = digestTmpl.subject
      ? renderTemplate(digestTmpl.subject, context)
      : `Your digest (${items.length} notifications)`;
    const digestBody = renderTemplate(digestTmpl.body, context);

    // 8. Dispatch via the channel-appropriate handler, honoring tenant config (including sandbox: true)
    const effectiveEmailConfig = resolveDigestEmailConfig(tenantConfig, emailConfig);
    const effectiveTelegramConfig = resolveDigestTelegramConfig(tenantConfig, options.telegramConfig);

    const result = await dispatchDigest(
      channel,
      recipient,
      digestSubject,
      digestBody,
      effectiveEmailConfig,
      { telegramConfig: effectiveTelegramConfig },
    );

    if (result.success) {
      digestsSent++;
      const notifStatus: 'sent' | 'sent_sandbox' =
        result.sandbox === true ? 'sent_sandbox' : 'sent';
      await markNotificationsStatus(
        db,
        items.map((i) => i.notificationId),
        notifStatus,
      );
      logger.info(
        { tenantId, userId, channel, locale, count: items.length, sandbox: result.sandbox === true },
        result.sandbox === true ? 'digest sandboxed' : 'digest sent',
      );
    } else if (result.skipped) {
      logger.info({ tenantId, userId, channel, reason: result.error }, 'digest skipped (channel unsupported)');
    } else {
      logger.error({ tenantId, userId, channel, error: result.error }, 'digest send failed');
    }

    // 9. Mark queue entries as sent (even on failure — prevents pile-up)
    await markQueueSent(db, items.map((i) => i.queueId));
  }

  return digestsSent;
}

function resolveDigestEmailConfig(
  tenantConfig: Record<string, unknown> | null,
  fallbackEmailConfig: EmailConfig,
): EmailConfig {
  if (tenantConfig) {
    const tenantEmail = resolveTenantChannelConfig(tenantConfig, 'email');
    if (tenantEmail) {
      const { fromDomains: _fromDomains, ...rest } = tenantEmail as unknown as EmailConfig & {
        fromDomains?: unknown;
      };
      void _fromDomains;
      return rest;
    }
  }
  return fallbackEmailConfig;
}

function resolveDigestTelegramConfig(
  tenantConfig: Record<string, unknown> | null,
  fallbackTelegramConfig?: TelegramConfig,
): TelegramConfig | undefined {
  if (tenantConfig) {
    const tenantTelegram = resolveTenantChannelConfig(tenantConfig, 'telegram');
    if (tenantTelegram) {
      return tenantTelegram as unknown as TelegramConfig;
    }
  }
  return fallbackTelegramConfig;
}

function pickLocale(payload: Record<string, unknown> | null): string {
  const raw = payload?.locale;
  if (typeof raw === 'string' && raw.length > 0) return raw;
  return 'en';
}

type ChannelEnum = 'email' | 'sms' | 'in_app' | 'telegram';

async function lookupDigestTemplate(
  db: Database,
  tenantId: string,
  channel: ChannelEnum,
  locale: string,
): Promise<{ subject: string | null; body: string } | null> {
  // Try locale-specific first
  const [exact] = await db
    .select({ subject: templates.subject, body: templates.body })
    .from(templates)
    .where(
      and(
        eq(templates.tenantId, tenantId),
        eq(templates.name, '__digest'),
        eq(templates.channel, channel),
        eq(templates.locale, locale),
      ),
    );
  if (exact) return exact;

  // Fall back to 'en' variant for the same channel
  if (locale !== 'en') {
    const [enFallback] = await db
      .select({ subject: templates.subject, body: templates.body })
      .from(templates)
      .where(
        and(
          eq(templates.tenantId, tenantId),
          eq(templates.name, '__digest'),
          eq(templates.channel, channel),
          eq(templates.locale, 'en'),
        ),
      );
    if (enFallback) return enFallback;
  }

  return null;
}

function pickRecipient(
  prefs: typeof userPreferences.$inferSelect | undefined,
  channel: string,
): string | null {
  if (!prefs) return null;
  switch (channel) {
    case 'email':
      return prefs.email ?? null;
    case 'telegram':
      return prefs.telegramChatId ?? null;
    default:
      return null;
  }
}

async function renderChildren(
  db: Database,
  items: DigestItem[],
  digestChannel: string,
): Promise<{ subject: string | null; body: string; event_type: string; channel: string; created_at: string }[]> {
  const out: { subject: string | null; body: string; event_type: string; channel: string; created_at: string }[] = [];
  const ruleTmplCache = new Map<string, { subject: string | null; body: string } | null>();

  for (const item of items) {
    if (!item.ruleId || !item.payload) {
      out.push({ subject: null, body: '(no content)', event_type: item.eventType, channel: digestChannel, created_at: new Date().toISOString() });
      continue;
    }

    const cacheKey = `${item.tenantId}:${item.ruleId}`;
    let ruleTmpl = ruleTmplCache.get(cacheKey);
    if (ruleTmpl === undefined) {
      const [row] = await db
        .select({ subject: templates.subject, body: templates.body })
        .from(notificationRules)
        .innerJoin(templates, eq(notificationRules.templateId, templates.id))
        .where(
          and(
            eq(notificationRules.id, item.ruleId),
            eq(notificationRules.tenantId, item.tenantId),
            eq(templates.tenantId, item.tenantId),
          ),
        );
      ruleTmpl = row ?? null;
      ruleTmplCache.set(cacheKey, ruleTmpl);
    }

    if (!ruleTmpl) {
      out.push({ subject: null, body: '(template missing)', event_type: item.eventType, channel: digestChannel, created_at: new Date().toISOString() });
      continue;
    }

    const { renderedSubject, renderedBody } = renderSubjectAndBody(
      ruleTmpl.subject, ruleTmpl.body, item.payload,
    );
    out.push({
      subject: renderedSubject,
      body: renderedBody,
      event_type: item.eventType,
      channel: digestChannel,
      created_at: new Date().toISOString(),
    });
  }
  return out;
}

async function dispatchDigest(
  channel: string,
  recipient: string,
  subject: string,
  body: string,
  emailConfig: EmailConfig,
  options: DigestOptions,
): Promise<{ success: boolean; sandbox?: boolean; skipped?: boolean; error?: string }> {
  if (channel === 'email') {
    const result = await sendEmail(recipient, subject, body, emailConfig);
    return { success: result.success, sandbox: result.sandbox, error: result.error };
  }
  if (channel === 'telegram') {
    if (!options.telegramConfig) {
      return { success: false, skipped: true, error: 'no telegramConfig provided to processDigestQueue' };
    }
    const result = await sendTelegram(recipient, subject, body, options.telegramConfig);
    return { success: result.success, error: result.error };
  }
  return { success: false, skipped: true, error: `digest channel "${channel}" unsupported` };
}

async function markQueueSent(db: Database, queueIds: string[]): Promise<void> {
  if (queueIds.length === 0) return;
  await db
    .update(digestQueue)
    .set({ sent: true })
    .where(inArray(digestQueue.id, queueIds));
}

async function markNotificationsSkipped(
  db: Database,
  notificationIds: string[],
  skipReason: string,
): Promise<void> {
  if (notificationIds.length === 0) return;
  await db
    .update(notifications)
    .set({ status: 'skipped', skipReason })
    .where(inArray(notifications.id, notificationIds));
}

async function markNotificationsStatus(
  db: Database,
  notificationIds: string[],
  status: 'sent' | 'sent_sandbox',
): Promise<void> {
  if (notificationIds.length === 0) return;
  const now = new Date();
  await db
    .update(notifications)
    .set({ status, deliveredAt: now })
    .where(inArray(notifications.id, notificationIds));
}
