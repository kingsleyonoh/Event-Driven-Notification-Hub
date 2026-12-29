import fp from 'fastify-plugin';
import { eq, and } from 'drizzle-orm';
import { notificationRules, templates } from '../db/schema.js';
import { createRuleSchema, updateRuleSchema } from './schemas.js';
import { ValidationError, NotFoundError, ConflictError } from '../lib/errors.js';
import { assertUuid } from '../lib/validation.js';
import type { Database } from '../db/client.js';

interface RulesRoutesOptions {
  db: Database;
}

async function assertTemplateOwnedByTenant(
  db: Database,
  templateId: string,
  tenantId: string,
): Promise<void> {
  const [tmpl] = await db
    .select({ id: templates.id })
    .from(templates)
    .where(and(eq(templates.id, templateId), eq(templates.tenantId, tenantId)))
    .limit(1);

  if (!tmpl) {
    throw new NotFoundError(`Template ${templateId} not found`);
  }
}

export const rulesRoutes = fp<RulesRoutesOptions>(async (app, opts) => {
  const { db } = opts;

  // POST /api/rules
  app.post('/api/rules', async (request, reply) => {
    const parsed = createRuleSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ValidationError('Invalid rule data', parsed.error.issues.map((i) => i.message));
    }

    const {
      event_type, channel, template_id, recipient_type, recipient_value, urgency, enabled,
      from_domain_override,
    } = parsed.data;

    await assertTemplateOwnedByTenant(db, template_id, request.tenantId);

    try {
      const [rule] = await db
        .insert(notificationRules)
        .values({
          tenantId: request.tenantId,
          eventType: event_type,
          channel,
          templateId: template_id,
          recipientType: recipient_type,
          recipientValue: recipient_value,
          urgency,
          enabled,
          ...(from_domain_override !== undefined
            ? { fromDomainOverride: from_domain_override }
            : {}),
        })
        .returning();

      return reply.status(201).send({ rule });
    } catch (err: unknown) {
      const cause = (err as { cause?: { code?: string } }).cause;
      if (cause?.code === '23505') {
        throw new ConflictError('A rule with this event_type, channel, and recipient already exists');
      }
      throw err;
    }
  });

  // GET /api/rules
  app.get('/api/rules', async (request) => {
    const rules = await db
      .select()
      .from(notificationRules)
      .where(eq(notificationRules.tenantId, request.tenantId));

    return { rules };
  });

  // GET /api/rules/:id
  app.get<{ Params: { id: string } }>('/api/rules/:id', async (request) => {
    assertUuid(request.params.id, 'rule id');
    const [rule] = await db
      .select()
      .from(notificationRules)
      .where(
        and(
          eq(notificationRules.id, request.params.id),
          eq(notificationRules.tenantId, request.tenantId),
        ),
      );

    if (!rule) {
      throw new NotFoundError(`Rule ${request.params.id} not found`);
    }

    return { rule };
  });

  // PUT /api/rules/:id
  app.put<{ Params: { id: string } }>('/api/rules/:id', async (request) => {
    assertUuid(request.params.id, 'rule id');
    const parsed = updateRuleSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ValidationError('Invalid rule data', parsed.error.issues.map((i) => i.message));
    }

    const updates: Record<string, unknown> = {};
    const data = parsed.data;
    if (data.template_id !== undefined) {
      await assertTemplateOwnedByTenant(db, data.template_id, request.tenantId);
      updates.templateId = data.template_id;
    }
    if (data.event_type !== undefined) updates.eventType = data.event_type;
    if (data.channel !== undefined) updates.channel = data.channel;
    if (data.recipient_type !== undefined) updates.recipientType = data.recipient_type;
    if (data.recipient_value !== undefined) updates.recipientValue = data.recipient_value;
    if (data.urgency !== undefined) updates.urgency = data.urgency;
    if (data.enabled !== undefined) updates.enabled = data.enabled;
    if (data.from_domain_override !== undefined) {
      updates.fromDomainOverride = data.from_domain_override;
    }
    updates.updatedAt = new Date();

    let rule;
    try {
      [rule] = await db
        .update(notificationRules)
        .set(updates)
        .where(
          and(
            eq(notificationRules.id, request.params.id),
            eq(notificationRules.tenantId, request.tenantId),
          ),
        )
        .returning();
    } catch (err: unknown) {
      const cause = (err as { cause?: { code?: string } }).cause;
      if (cause?.code === '23505') {
        throw new ConflictError('A rule with this event_type, channel, and recipient already exists');
      }
      throw err;
    }

    if (!rule) {
      throw new NotFoundError(`Rule ${request.params.id} not found`);
    }

    return { rule };
  });

  // DELETE /api/rules/:id
  app.delete<{ Params: { id: string } }>('/api/rules/:id', async (request, reply) => {
    assertUuid(request.params.id, 'rule id');
    const [rule] = await db
      .delete(notificationRules)
      .where(
        and(
          eq(notificationRules.id, request.params.id),
          eq(notificationRules.tenantId, request.tenantId),
        ),
      )
      .returning();

    if (!rule) {
      throw new NotFoundError(`Rule ${request.params.id} not found`);
    }

    return reply.status(204).send();
  });
});
