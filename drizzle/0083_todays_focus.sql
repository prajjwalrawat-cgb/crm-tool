-- 0083_todays_focus.sql
--
-- Today's Focus Phase 1 (rule-based reminders + daily panel). See
-- docs/superpowers/specs/2026-11-27-todays-focus-phase1-design.md.
--
--   user_reminders     one row per (user, deal, type) episode
--   reminder_settings  one row per tenant (missing row = defaults)
--   focus_events       analytics trail of panel interactions
--   user_focus_state   first-visit-of-day + refresh throttle, per user
--   quotes.reply_*     "Client replied" without Gmail sync
--
-- All four new tables are tenant tables with ENABLE + FORCE RLS and the four
-- standard tenant policies (same pattern as 0081), granted to app_user.
--
-- Idempotent: safe to replay on every deploy.

DO $$ BEGIN
  CREATE TYPE "reminder_type" AS ENUM ('overdue_followup', 'closing_soon', 'warm_stale', 'quote_unanswered', 'no_next_step');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  CREATE TYPE "reminder_status" AS ENUM ('open', 'snoozed', 'done', 'dismissed', 'resolved');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  CREATE TYPE "focus_event" AS ENUM ('shown', 'opened', 'actioned', 'snoozed', 'dismissed', 'done');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint

-- Production got an earlier draft of these four tables (text type/status with
-- CHECKs, reminder_settings.digest_hour/other_stale_days, user_reminders.detail),
-- so CREATE TABLE IF NOT EXISTS below would keep the wrong shape. Drop the
-- draft tables, but only when the draft marker column is present AND every
-- table is empty, so this can never delete real data. On a correct schema the
-- marker is absent and this is a no-op.
DO $$
DECLARE
  t text;
  has_rows boolean := false;
  r boolean;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'reminder_settings' AND column_name = 'other_stale_days'
  ) OR EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'user_reminders' AND column_name = 'detail'
  ) THEN
    FOREACH t IN ARRAY ARRAY['user_reminders', 'reminder_settings', 'focus_events', 'user_focus_state'] LOOP
      IF to_regclass(quote_ident(t)) IS NOT NULL THEN
        EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I)', t) INTO r;
        has_rows := has_rows OR r;
      END IF;
    END LOOP;
    IF has_rows THEN
      RAISE EXCEPTION '0083: draft Today''s Focus tables contain rows; refusing to drop them. Migrate by hand.';
    END IF;
    DROP TABLE IF EXISTS "focus_events", "user_reminders", "reminder_settings", "user_focus_state";
  END IF;
END $$;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "user_reminders" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL,
  "deal_id" uuid NOT NULL REFERENCES "deals"("id") ON DELETE CASCADE,
  "type" "reminder_type" NOT NULL,
  "due_at" timestamptz,
  "status" "reminder_status" NOT NULL DEFAULT 'open',
  "snoozed_until" timestamptz,
  "dismiss_reason" text,
  "details" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  "resolved_at" timestamptz
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "user_reminders_tenant_user_status_idx"
  ON "user_reminders" ("tenant_id", "user_id", "status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "user_reminders_tenant_deal_idx"
  ON "user_reminders" ("tenant_id", "deal_id");
--> statement-breakpoint
-- One live reminder per (user, deal, type).
CREATE UNIQUE INDEX IF NOT EXISTS "user_reminders_live_unique"
  ON "user_reminders" ("tenant_id", "user_id", "deal_id", "type")
  WHERE "status" IN ('open', 'snoozed');
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "reminder_settings" (
  "tenant_id" uuid PRIMARY KEY NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "include_leads" boolean NOT NULL DEFAULT false,
  "warm_stages" text[] NOT NULL DEFAULT '{proposal,negotiation}',
  "warm_prob_min" integer NOT NULL DEFAULT 40,
  "warm_prob_max" integer NOT NULL DEFAULT 80,
  "warm_stale_days" integer NOT NULL DEFAULT 7,
  "closing_soon_days" integer NOT NULL DEFAULT 7,
  "quote_unanswered_days" integer NOT NULL DEFAULT 5,
  "no_next_step_grace_days" integer NOT NULL DEFAULT 2,
  "digest_time" time NOT NULL DEFAULT '08:30',
  "digest_enabled" boolean NOT NULL DEFAULT true,
  "manager_rollup_enabled" boolean NOT NULL DEFAULT true,
  -- stored now, enforced in Phase 4
  "quiet_start" time,
  "quiet_end" time,
  "channels" text[] NOT NULL DEFAULT '{in_app,email}',
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "focus_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL,
  "reminder_id" uuid REFERENCES "user_reminders"("id") ON DELETE SET NULL,
  "deal_id" uuid,
  "event" "focus_event" NOT NULL,
  "dismiss_reason" text,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "focus_events_tenant_user_created_idx"
  ON "focus_events" ("tenant_id", "user_id", "created_at");
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "user_focus_state" (
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL,
  "panel_last_shown_on" date,
  "last_refreshed_at" timestamptz,
  PRIMARY KEY ("tenant_id", "user_id")
);
--> statement-breakpoint

-- Client replied (no Gmail sync). A new sent revision starts a new wait with
-- its own empty reply fields.
ALTER TABLE "quotes"
  ADD COLUMN IF NOT EXISTS "reply_recorded_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "reply_recorded_by" text,
  ADD COLUMN IF NOT EXISTS "reply_note" text;
--> statement-breakpoint

-- Sanity bounds on reminder_settings; each added only when missing by name.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'reminder_settings_warm_prob_check' AND conrelid = '"reminder_settings"'::regclass) THEN
    ALTER TABLE "reminder_settings" ADD CONSTRAINT "reminder_settings_warm_prob_check"
      CHECK ("warm_prob_min" BETWEEN 0 AND 100 AND "warm_prob_max" BETWEEN 0 AND 100 AND "warm_prob_min" < "warm_prob_max");
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'reminder_settings_warm_stale_days_check' AND conrelid = '"reminder_settings"'::regclass) THEN
    ALTER TABLE "reminder_settings" ADD CONSTRAINT "reminder_settings_warm_stale_days_check" CHECK ("warm_stale_days" BETWEEN 1 AND 90);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'reminder_settings_closing_soon_days_check' AND conrelid = '"reminder_settings"'::regclass) THEN
    ALTER TABLE "reminder_settings" ADD CONSTRAINT "reminder_settings_closing_soon_days_check" CHECK ("closing_soon_days" BETWEEN 1 AND 90);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'reminder_settings_quote_unanswered_days_check' AND conrelid = '"reminder_settings"'::regclass) THEN
    ALTER TABLE "reminder_settings" ADD CONSTRAINT "reminder_settings_quote_unanswered_days_check" CHECK ("quote_unanswered_days" BETWEEN 1 AND 90);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'reminder_settings_no_next_step_grace_check' AND conrelid = '"reminder_settings"'::regclass) THEN
    ALTER TABLE "reminder_settings" ADD CONSTRAINT "reminder_settings_no_next_step_grace_check" CHECK ("no_next_step_grace_days" BETWEEN 0 AND 30);
  END IF;
END $$;
--> statement-breakpoint

DO $$
DECLARE
  t text;
  r text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'user_reminders', 'reminder_settings', 'focus_events', 'user_focus_state'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_select', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (tenant_id::text = current_setting(''app.tenant_id'', true))', t || '_tenant_select', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (tenant_id::text = current_setting(''app.tenant_id'', true))', t || '_tenant_insert', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_update', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (tenant_id::text = current_setting(''app.tenant_id'', true)) WITH CHECK (tenant_id::text = current_setting(''app.tenant_id'', true))', t || '_tenant_update', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_delete', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR DELETE USING (tenant_id::text = current_setting(''app.tenant_id'', true))', t || '_tenant_delete', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO app_user', t);
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END IF;
    END LOOP;
  END LOOP;
END $$;
