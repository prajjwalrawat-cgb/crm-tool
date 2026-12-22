import { index, pgTable, real, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

import { agentRuns } from './ai-teammates';
import { tenants } from './tenants';

/**
 * Diyaa (0086). SQL (drizzle/0086_diyaa.sql) is the source of truth: CHECK constraints and RLS
 * live there. See docs/superpowers/specs/2026-12-22-ai-teammates-pr2-diyaa-design.md.
 */

export const SUPPRESSION_REASONS = ['unsubscribe', 'manual'] as const;
export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number];

export const SUPPRESSION_SOURCES = ['link', 'one_click', 'reply', 'manual'] as const;
export type SuppressionSource = (typeof SUPPRESSION_SOURCES)[number];

export const REPLY_LABELS = ['interested', 'meeting_request', 'not_now', 'wrong_person', 'objection', 'unsubscribe', 'ooo', 'other'] as const;
export type ReplyLabel = (typeof REPLY_LABELS)[number];

export const CLASSIFICATION_BODY_SOURCES = ['gmail', 'snippet'] as const;
export type ClassificationBodySource = (typeof CLASSIFICATION_BODY_SOURCES)[number];

/** Do-not-email list. `email` is stored trimmed + lower-cased by the writer. */
export const emailSuppressions = pgTable(
  'email_suppressions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    reason: text('reason').$type<SuppressionReason>().notNull(),
    source: text('source').$type<SuppressionSource>().notNull(),
    sourceRef: text('source_ref'),
    createdBy: text('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('email_suppressions_tenant_email_unique').on(t.tenantId, t.email)],
);

export type EmailSuppression = typeof emailSuppressions.$inferSelect;
export type NewEmailSuppression = typeof emailSuppressions.$inferInsert;

/** One reply label per inbound email. The body is never stored. */
export const emailClassifications = pgTable(
  'email_classifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    emailId: uuid('email_id').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: uuid('entity_id').notNull(),
    label: text('label').$type<ReplyLabel>().notNull(),
    confidence: real('confidence').notNull(),
    bodySource: text('body_source').$type<ClassificationBodySource>().notNull(),
    runId: uuid('run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('email_classifications_tenant_email_unique').on(t.tenantId, t.emailId),
    index('email_classifications_tenant_entity_idx').on(t.tenantId, t.entityId, t.createdAt),
  ],
);

export type EmailClassification = typeof emailClassifications.$inferSelect;
export type NewEmailClassification = typeof emailClassifications.$inferInsert;
