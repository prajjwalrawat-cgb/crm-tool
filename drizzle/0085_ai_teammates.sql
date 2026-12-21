-- 0085_ai_teammates.sql
--
-- AI Teammates PR 1: shared agent foundation. See
-- docs/superpowers/specs/2026-12-07-ai-teammates-design.md.
--
--   agent_settings   one row per (tenant, agent_key); per-agent config in a jsonb
--   agent_runs       one row per agent skill run (idempotency claim + cost trail)
--   research_cards   versioned Vedaa research output per prospect / company / contact
--   offerings        + offer-library columns (claims, personas, tone)
--   ai_suggestions   + agent review-queue columns; field / evidence_quote nullable
--
-- Tenant tables get ENABLE + FORCE RLS and the four standard policies, granted to app_user.
-- No down migration (project convention). Idempotent: safe to replay on every deploy.

CREATE TABLE IF NOT EXISTS "agent_settings" (
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "agent_key" text NOT NULL,
  "enabled" boolean NOT NULL DEFAULT false,
  "settings" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  "updated_by" text,
  PRIMARY KEY ("tenant_id", "agent_key"),
  CONSTRAINT "agent_settings_agent_key_check" CHECK ("agent_key" IN ('vedaa', 'diyaa'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "agent_runs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "agent_key" text NOT NULL,
  "skill" text NOT NULL,
  "trigger" text NOT NULL,
  "entity_type" text,
  "entity_id" uuid,
  "idempotency_key" text NOT NULL,
  "status" text NOT NULL DEFAULT 'queued',
  "skip_reason" text,
  "model" text,
  "prompt_version" text,
  "input_tokens" integer NOT NULL DEFAULT 0,
  "output_tokens" integer NOT NULL DEFAULT 0,
  "cache_read_tokens" integer NOT NULL DEFAULT 0,
  "web_search_uses" integer NOT NULL DEFAULT 0,
  "cost_usd" numeric(10, 6) NOT NULL DEFAULT 0,
  "latency_ms" integer,
  "error" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "claimed_at" timestamptz NOT NULL DEFAULT now(),
  "finished_at" timestamptz,
  CONSTRAINT "agent_runs_agent_key_check" CHECK ("agent_key" IN ('vedaa', 'diyaa')),
  CONSTRAINT "agent_runs_skill_check" CHECK ("skill" IN ('research', 'enrich', 'outreach_draft', 'followup_draft', 'meeting_brief', 'deal_update')),
  CONSTRAINT "agent_runs_trigger_check" CHECK ("trigger" IN ('manual', 'lead_created', 'csv_import', 'call_transcribed', 'email_received', 'whatsapp_received', 'meeting_scheduled', 'meeting_completed', 'deal_idle', 'scheduled_refresh')),
  CONSTRAINT "agent_runs_status_check" CHECK ("status" IN ('queued', 'running', 'succeeded', 'failed', 'skipped'))
);
--> statement-breakpoint
-- Databases that ran an earlier draft of this file lack claimed_at (no-op otherwise).
ALTER TABLE "agent_runs" ADD COLUMN IF NOT EXISTS "claimed_at" timestamptz NOT NULL DEFAULT now();
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "agent_runs_tenant_idem_unique" ON "agent_runs" ("tenant_id", "idempotency_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_runs_tenant_created_idx" ON "agent_runs" ("tenant_id", "created_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_runs_tenant_entity_idx" ON "agent_runs" ("tenant_id", "entity_type", "entity_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "research_cards" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "entity_type" text NOT NULL,
  "entity_id" uuid NOT NULL,
  "version" integer NOT NULL,
  "card" jsonb NOT NULL,
  "icp_score" integer,
  "confidence" real,
  "sources" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "stale_after" timestamptz,
  "created_by_run_id" uuid REFERENCES "agent_runs"("id") ON DELETE SET NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "research_cards_entity_type_check" CHECK ("entity_type" IN ('prospect', 'company', 'contact')),
  CONSTRAINT "research_cards_icp_score_check" CHECK ("icp_score" IS NULL OR ("icp_score" >= 0 AND "icp_score" <= 100)),
  CONSTRAINT "research_cards_confidence_check" CHECK ("confidence" IS NULL OR ("confidence" >= 0 AND "confidence" <= 1))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "research_cards_entity_version_unique" ON "research_cards" ("tenant_id", "entity_type", "entity_id", "version");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "research_cards_entity_latest_idx" ON "research_cards" ("tenant_id", "entity_type", "entity_id", "version" DESC);
--> statement-breakpoint
DO $$
DECLARE
  t text;
  r text;
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_settings', 'agent_runs', 'research_cards'] LOOP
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
--> statement-breakpoint
ALTER TABLE "offerings"
  ADD COLUMN IF NOT EXISTS "one_liner" text,
  ADD COLUMN IF NOT EXISTS "target_personas" text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS "pain_points" text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS "approved_claims" jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "case_studies" jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "banned_claims" text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS "tone_rules" text;
--> statement-breakpoint
ALTER TABLE "ai_suggestions"
  ADD COLUMN IF NOT EXISTS "agent_key" text,
  ADD COLUMN IF NOT EXISTS "suggestion_type" text NOT NULL DEFAULT 'field_update',
  ADD COLUMN IF NOT EXISTS "target_entity_type" text,
  ADD COLUMN IF NOT EXISTS "target_entity_id" uuid,
  ADD COLUMN IF NOT EXISTS "payload" jsonb,
  ADD COLUMN IF NOT EXISTS "evidence" jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "edited_payload" jsonb,
  ADD COLUMN IF NOT EXISTS "review_reason_code" text,
  ADD COLUMN IF NOT EXISTS "agent_run_id" uuid REFERENCES "agent_runs"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "ai_suggestions" ALTER COLUMN "field" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "ai_suggestions" ALTER COLUMN "evidence_quote" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "ai_suggestions" ALTER COLUMN "suggested_value" DROP NOT NULL;
--> statement-breakpoint
-- Widened / new CHECKs, guarded exactly like 0079 (REPLAY TRAP): every build
-- replays all migrations, so a plain DROP + ADD would re-add this list after a
-- later migration widened it and the validation scan would fail on rows holding
-- the newer values (and it would lock + scan ai_suggestions on every deploy).
-- Each block rewrites only when the constraint is missing or lacks this
-- migration's marker value; the constraints new in 0085 are guarded by name.
-- A later migration that widens one of these must keep the same guard.
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ai_suggestions_entity_type_check' AND conrelid = '"ai_suggestions"'::regclass
      AND pg_get_constraintdef(oid) LIKE '%''meeting''%'
  ) THEN
    ALTER TABLE "ai_suggestions" DROP CONSTRAINT IF EXISTS "ai_suggestions_entity_type_check";
    ALTER TABLE "ai_suggestions" ADD CONSTRAINT "ai_suggestions_entity_type_check" CHECK ("entity_type" IN ('deal', 'contact', 'lead', 'prospect', 'company', 'meeting'));
  END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ai_suggestions_field_check' AND conrelid = '"ai_suggestions"'::regclass
      AND pg_get_constraintdef(oid) LIKE '%''company_domain''%'
  ) THEN
    ALTER TABLE "ai_suggestions" DROP CONSTRAINT IF EXISTS "ai_suggestions_field_check";
    ALTER TABLE "ai_suggestions" ADD CONSTRAINT "ai_suggestions_field_check" CHECK ("field" IS NULL OR "field" IN (
      'stage', 'amount', 'close_date', 'next_step',
      'contact_name', 'contact_email', 'contact_phone', 'contact_designation',
      'follow_up_task',
      'industry', 'size_band', 'product_fit', 'icp_score',
      'company_industry', 'company_domain', 'competitor', 'lost_reason', 'deal_contact_role', 'contact_create'));
  END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ai_suggestions_source_type_check' AND conrelid = '"ai_suggestions"'::regclass
      AND pg_get_constraintdef(oid) LIKE '%''agent''%'
  ) THEN
    ALTER TABLE "ai_suggestions" DROP CONSTRAINT IF EXISTS "ai_suggestions_source_type_check";
    ALTER TABLE "ai_suggestions" ADD CONSTRAINT "ai_suggestions_source_type_check" CHECK ("source_type" IN ('call', 'email', 'enrichment', 'agent'));
  END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ai_suggestion_sources_type_check' AND conrelid = '"ai_suggestion_sources"'::regclass
      AND pg_get_constraintdef(oid) LIKE '%''agent''%'
  ) THEN
    ALTER TABLE "ai_suggestion_sources" DROP CONSTRAINT IF EXISTS "ai_suggestion_sources_type_check";
    ALTER TABLE "ai_suggestion_sources" ADD CONSTRAINT "ai_suggestion_sources_type_check" CHECK ("source_type" IN ('call', 'email', 'enrichment', 'agent'));
  END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ai_suggestions_suggestion_type_check' AND conrelid = '"ai_suggestions"'::regclass
  ) THEN
    ALTER TABLE "ai_suggestions" DROP CONSTRAINT IF EXISTS "ai_suggestions_suggestion_type_check";
    ALTER TABLE "ai_suggestions" ADD CONSTRAINT "ai_suggestions_suggestion_type_check" CHECK ("suggestion_type" IN ('field_update', 'stage_change', 'next_step', 'email_draft', 'whatsapp_draft', 'task', 'contact_create'));
  END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ai_suggestions_review_reason_code_check' AND conrelid = '"ai_suggestions"'::regclass
  ) THEN
    ALTER TABLE "ai_suggestions" DROP CONSTRAINT IF EXISTS "ai_suggestions_review_reason_code_check";
    ALTER TABLE "ai_suggestions" ADD CONSTRAINT "ai_suggestions_review_reason_code_check" CHECK ("review_reason_code" IS NULL OR "review_reason_code" IN ('wrong_fact', 'wrong_tone', 'not_relevant', 'duplicate', 'other'));
  END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ai_suggestions_field_update_has_field' AND conrelid = '"ai_suggestions"'::regclass
  ) THEN
    ALTER TABLE "ai_suggestions" DROP CONSTRAINT IF EXISTS "ai_suggestions_field_update_has_field";
    ALTER TABLE "ai_suggestions" ADD CONSTRAINT "ai_suggestions_field_update_has_field" CHECK ("suggestion_type" <> 'field_update' OR ("field" IS NOT NULL AND "evidence_quote" IS NOT NULL AND "suggested_value" IS NOT NULL));
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ai_suggestions_tenant_agent_status_idx" ON "ai_suggestions" ("tenant_id", "agent_key", "status");
