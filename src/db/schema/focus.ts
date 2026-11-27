import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  time,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { deals } from './deals';
import { focusEvent, reminderStatus, reminderType } from './enums';
import { tenants } from './tenants';

/**
 * Today's Focus (0083). See
 * docs/superpowers/specs/2026-11-27-todays-focus-phase1-design.md.
 * All tables are tenant tables with RLS; drizzle/0083_todays_focus.sql is the
 * source of truth.
 */

export const userReminders = pgTable(
  'user_reminders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    dealId: uuid('deal_id')
      .notNull()
      .references(() => deals.id, { onDelete: 'cascade' }),
    type: reminderType('type').notNull(),
    dueAt: timestamp('due_at', { withTimezone: true }),
    status: reminderStatus('status').notNull().default('open'),
    snoozedUntil: timestamp('snoozed_until', { withTimezone: true }),
    dismissReason: text('dismiss_reason'),
    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (t) => [
    index('user_reminders_tenant_user_status_idx').on(t.tenantId, t.userId, t.status),
    index('user_reminders_tenant_deal_idx').on(t.tenantId, t.dealId),
    uniqueIndex('user_reminders_live_unique')
      .on(t.tenantId, t.userId, t.dealId, t.type)
      .where(sql`${t.status} IN ('open', 'snoozed')`),
  ],
);

export const reminderSettings = pgTable(
  'reminder_settings',
  {
    tenantId: uuid('tenant_id')
      .primaryKey()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    includeLeads: boolean('include_leads').notNull().default(false),
    warmStages: text('warm_stages')
      .array()
      .notNull()
      .default(sql`'{proposal,negotiation}'`),
    warmProbMin: integer('warm_prob_min').notNull().default(40),
    warmProbMax: integer('warm_prob_max').notNull().default(80),
    warmStaleDays: integer('warm_stale_days').notNull().default(7),
    closingSoonDays: integer('closing_soon_days').notNull().default(7),
    quoteUnansweredDays: integer('quote_unanswered_days').notNull().default(5),
    noNextStepGraceDays: integer('no_next_step_grace_days').notNull().default(2),
    digestTime: time('digest_time').notNull().default('08:30'),
    digestEnabled: boolean('digest_enabled').notNull().default(true),
    managerRollupEnabled: boolean('manager_rollup_enabled').notNull().default(true),
    /** Stored now, enforced in Phase 4. */
    quietStart: time('quiet_start'),
    quietEnd: time('quiet_end'),
    channels: text('channels')
      .array()
      .notNull()
      .default(sql`'{in_app,email}'`),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    check(
      'reminder_settings_warm_prob_check',
      sql`${t.warmProbMin} BETWEEN 0 AND 100 AND ${t.warmProbMax} BETWEEN 0 AND 100 AND ${t.warmProbMin} < ${t.warmProbMax}`,
    ),
    check('reminder_settings_warm_stale_days_check', sql`${t.warmStaleDays} BETWEEN 1 AND 90`),
    check('reminder_settings_closing_soon_days_check', sql`${t.closingSoonDays} BETWEEN 1 AND 90`),
    check('reminder_settings_quote_unanswered_days_check', sql`${t.quoteUnansweredDays} BETWEEN 1 AND 90`),
    check('reminder_settings_no_next_step_grace_check', sql`${t.noNextStepGraceDays} BETWEEN 0 AND 30`),
  ],
);

export const focusEvents = pgTable(
  'focus_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    reminderId: uuid('reminder_id').references(() => userReminders.id, {
      onDelete: 'set null',
    }),
    dealId: uuid('deal_id'),
    event: focusEvent('event').notNull(),
    dismissReason: text('dismiss_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('focus_events_tenant_user_created_idx').on(t.tenantId, t.userId, t.createdAt),
  ],
);

export const userFocusState = pgTable(
  'user_focus_state',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    /** Tenant-local date the panel last auto-opened. */
    panelLastShownOn: date('panel_last_shown_on'),
    lastRefreshedAt: timestamp('last_refreshed_at', { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.userId] })],
);

export type UserReminder = typeof userReminders.$inferSelect;
export type NewUserReminder = typeof userReminders.$inferInsert;
export type ReminderSettingsRow = typeof reminderSettings.$inferSelect;
