import { index, integer, jsonb, numeric, pgTable, primaryKey, real, text, timestamp, uniqueIndex, uuid, boolean } from 'drizzle-orm/pg-core';

import { tenants } from './tenants';

/**
 * AI Teammates foundation (0085). SQL (drizzle/0085_ai_teammates.sql) is the source of truth:
 * CHECK constraints and RLS live there. See docs/superpowers/specs/2026-12-07-ai-teammates-design.md.
 */

export const AGENT_KEYS = ['vedaa', 'diyaa'] as const;
export type AgentKey = (typeof AGENT_KEYS)[number];

export const AGENT_SKILLS = ['research', 'enrich', 'outreach_draft', 'followup_draft', 'meeting_brief', 'deal_update', 'classify_reply'] as const;
export type AgentSkill = (typeof AGENT_SKILLS)[number];

export const AGENT_TRIGGERS = [
  'manual',
  'lead_created',
  'csv_import',
  'call_transcribed',
  'email_received',
  'whatsapp_received',
  'meeting_scheduled',
  'meeting_completed',
  'deal_idle',
  'scheduled_refresh',
] as const;
export type AgentTrigger = (typeof AGENT_TRIGGERS)[number];

export const AGENT_RUN_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'skipped'] as const;
export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number];

export const RESEARCH_ENTITY_TYPES = ['prospect', 'company', 'contact'] as const;
export type ResearchEntityType = (typeof RESEARCH_ENTITY_TYPES)[number];

export const agentSettings = pgTable(
  'agent_settings',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    agentKey: text('agent_key').$type<AgentKey>().notNull(),
    enabled: boolean('enabled').notNull().default(false),
    settings: jsonb('settings').$type<Record<string, unknown>>().notNull().default({}),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    updatedBy: text('updated_by'),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.agentKey] })],
);

export const agentRuns = pgTable(
  'agent_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    agentKey: text('agent_key').$type<AgentKey>().notNull(),
    skill: text('skill').$type<AgentSkill>().notNull(),
    trigger: text('trigger').$type<AgentTrigger>().notNull(),
    entityType: text('entity_type'),
    entityId: uuid('entity_id'),
    idempotencyKey: text('idempotency_key').notNull(),
    status: text('status').$type<AgentRunStatus>().notNull().default('queued'),
    skipReason: text('skip_reason'),
    model: text('model'),
    promptVersion: text('prompt_version'),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
    webSearchUses: integer('web_search_uses').notNull().default(0),
    /** numeric -> string in the driver. */
    costUsd: numeric('cost_usd', { precision: 10, scale: 6 }).notNull().default('0'),
    latencyMs: integer('latency_ms'),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** When the current attempt claimed the row (insert or re-claim); drives the stale-running check. */
    claimedAt: timestamp('claimed_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('agent_runs_tenant_idem_unique').on(t.tenantId, t.idempotencyKey),
    index('agent_runs_tenant_created_idx').on(t.tenantId, t.createdAt.desc()),
    index('agent_runs_tenant_entity_idx').on(t.tenantId, t.entityType, t.entityId),
  ],
);

export type AgentRun = typeof agentRuns.$inferSelect;
export type NewAgentRun = typeof agentRuns.$inferInsert;

export const researchCards = pgTable(
  'research_cards',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    entityType: text('entity_type').$type<ResearchEntityType>().notNull(),
    entityId: uuid('entity_id').notNull(),
    version: integer('version').notNull(),
    card: jsonb('card').$type<unknown>().notNull(),
    icpScore: integer('icp_score'),
    confidence: real('confidence'),
    sources: jsonb('sources').$type<unknown[]>().notNull().default([]),
    staleAfter: timestamp('stale_after', { withTimezone: true }),
    createdByRunId: uuid('created_by_run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('research_cards_entity_version_unique').on(t.tenantId, t.entityType, t.entityId, t.version),
    index('research_cards_entity_latest_idx').on(t.tenantId, t.entityType, t.entityId, t.version.desc()),
  ],
);

export type ResearchCardRow = typeof researchCards.$inferSelect;
export type NewResearchCardRow = typeof researchCards.$inferInsert;
