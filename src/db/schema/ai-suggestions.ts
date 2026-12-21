import { index, integer, jsonb, pgTable, primaryKey, real, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

import { agentRuns } from './ai-teammates';
import { tenants } from './tenants';

/**
 * AI-proposed changes to deals / contacts (0077) and prospects (0079). AI never writes those
 * fields: a row here is applied only when a user accepts it, through the
 * same server actions as a manual edit. See src/lib/ai/suggestions/.
 */

export const SUGGESTION_ENTITY_TYPES = ['deal', 'contact', 'lead', 'prospect', 'company', 'meeting'] as const;
export type SuggestionEntityType = (typeof SUGGESTION_ENTITY_TYPES)[number];

export const SUGGESTION_FIELDS = [
  'stage',
  'amount',
  'close_date',
  'next_step',
  'contact_name',
  'contact_email',
  'contact_phone',
  'contact_designation',
  'follow_up_task',
  // Prospect Board enrichment (0079)
  'industry',
  'size_band',
  'product_fit',
  'icp_score',
  // AI Teammates (0085)
  'company_industry',
  'company_domain',
  'competitor',
  'lost_reason',
  'deal_contact_role',
  'contact_create',
] as const;
export type SuggestionField = (typeof SUGGESTION_FIELDS)[number];

export const SUGGESTION_SOURCE_TYPES = ['call', 'email', 'enrichment', 'agent'] as const;
export type SuggestionSourceType = (typeof SUGGESTION_SOURCE_TYPES)[number];

export const SUGGESTION_TYPES = [
  'field_update',
  'stage_change',
  'next_step',
  'email_draft',
  'whatsapp_draft',
  'task',
  'contact_create',
] as const;
export type SuggestionType = (typeof SUGGESTION_TYPES)[number];

export const REVIEW_REASON_CODES = ['wrong_fact', 'wrong_tone', 'not_relevant', 'duplicate', 'other'] as const;
export type ReviewReasonCode = (typeof REVIEW_REASON_CODES)[number];

export const SUGGESTION_STATUSES = ['pending', 'accepted', 'rejected', 'superseded', 'stale'] as const;
export type SuggestionStatus = (typeof SUGGESTION_STATUSES)[number];

/** follow_up_task value. Every other field's value is a JSON scalar (string | number | null). */
export type FollowUpValue = { title: string; due_date: string };
export type SuggestionValue = string | number | null | FollowUpValue;

export const aiSuggestions = pgTable(
  'ai_suggestions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    entityType: text('entity_type').$type<SuggestionEntityType>().notNull(),
    entityId: uuid('entity_id').notNull(),
    /** Null for non-field_update suggestion types (CHECK ai_suggestions_field_update_has_field). */
    field: text('field').$type<SuggestionField>(),
    currentValueAtSuggestion: jsonb('current_value_at_suggestion').$type<SuggestionValue>(),
    /** Null for non-field_update types (CHECK ai_suggestions_field_update_has_field). */
    suggestedValue: jsonb('suggested_value').$type<SuggestionValue>(),
    evidenceQuote: text('evidence_quote'),
    sourceType: text('source_type').$type<SuggestionSourceType>().notNull(),
    sourceId: text('source_id').notNull(),
    confidence: real('confidence').notNull(),
    status: text('status').$type<SuggestionStatus>().notNull().default('pending'),
    model: text('model').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    decidedBy: text('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decisionNote: text('decision_note'),
    appliedValue: jsonb('applied_value').$type<SuggestionValue>(),
    liveValueAtDecision: jsonb('live_value_at_decision').$type<SuggestionValue>(),
    // AI Teammates (0085)
    agentKey: text('agent_key'),
    suggestionType: text('suggestion_type').$type<SuggestionType>().notNull().default('field_update'),
    targetEntityType: text('target_entity_type'),
    targetEntityId: uuid('target_entity_id'),
    payload: jsonb('payload').$type<unknown>(),
    evidence: jsonb('evidence').$type<unknown[]>().notNull().default([]),
    editedPayload: jsonb('edited_payload').$type<unknown>(),
    reviewReasonCode: text('review_reason_code').$type<ReviewReasonCode>(),
    agentRunId: uuid('agent_run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
  },
  (t) => [
    uniqueIndex('ai_suggestions_source_field_unique').on(t.tenantId, t.sourceType, t.sourceId, t.entityType, t.entityId, t.field),
    index('ai_suggestions_tenant_created_idx').on(t.tenantId, t.createdAt),
    index('ai_suggestions_tenant_agent_status_idx').on(t.tenantId, t.agentKey, t.status),
  ],
);

export type AiSuggestion = typeof aiSuggestions.$inferSelect;
export type NewAiSuggestion = typeof aiSuggestions.$inferInsert;

export const aiSuggestionSources = pgTable(
  'ai_suggestion_sources',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    sourceType: text('source_type').$type<SuggestionSourceType>().notNull(),
    sourceId: text('source_id').notNull(),
    status: text('status').$type<'running' | 'done' | 'failed' | 'skipped'>().notNull().default('running'),
    model: text('model'),
    suggestionsCount: integer('suggestions_count').notNull().default(0),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.sourceType, t.sourceId] })],
);
