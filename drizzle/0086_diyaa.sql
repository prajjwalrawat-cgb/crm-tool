-- 0086_diyaa.sql
--
-- AI Teammates PR 2: Diyaa (sales-assistant agent). See
-- docs/superpowers/specs/2026-12-22-ai-teammates-pr2-diyaa-design.md.
--
--   reminder_type          + 'hot_reply' (Focus row for an interested inbound reply)
--   email_suppressions     do-not-email list, unique per (tenant, normalised email)
--   email_classifications  one reply label per inbound email (agent_runs has no output column)
--   agent_runs             skill CHECK widened with 'classify_reply'
--
-- Tenant tables get ENABLE + FORCE RLS and the four standard policies, granted to app_user.
-- No down migration (project convention). Idempotent: safe to replay on every deploy.

-- Enum additions run in their own statement (no other statement in this file uses the value).
ALTER TYPE "reminder_type" ADD VALUE IF NOT EXISTS 'hot_reply';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "email_suppressions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "email" text NOT NULL,
  "reason" text NOT NULL,
  "source" text NOT NULL,
  "source_ref" text,
  "created_by" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "email_suppressions_reason_check" CHECK ("reason" IN ('unsubscribe', 'manual')),
  CONSTRAINT "email_suppressions_source_check" CHECK ("source" IN ('link', 'one_click', 'reply', 'manual'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "email_suppressions_tenant_email_unique" ON "email_suppressions" ("tenant_id", "email");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "email_classifications" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "email_id" uuid NOT NULL,
  "entity_type" text NOT NULL,
  "entity_id" uuid NOT NULL,
  "label" text NOT NULL,
  "confidence" real NOT NULL,
  "body_source" text NOT NULL,
  "run_id" uuid REFERENCES "agent_runs"("id") ON DELETE SET NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "email_classifications_label_check" CHECK ("label" IN ('interested', 'meeting_request', 'not_now', 'wrong_person', 'objection', 'unsubscribe', 'ooo', 'other')),
  CONSTRAINT "email_classifications_body_source_check" CHECK ("body_source" IN ('gmail', 'snippet')),
  CONSTRAINT "email_classifications_confidence_check" CHECK ("confidence" >= 0 AND "confidence" <= 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "email_classifications_tenant_email_unique" ON "email_classifications" ("tenant_id", "email_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "email_classifications_tenant_entity_idx" ON "email_classifications" ("tenant_id", "entity_id", "created_at");
--> statement-breakpoint
DO $$
DECLARE
  t text;
  r text;
BEGIN
  FOREACH t IN ARRAY ARRAY['email_suppressions', 'email_classifications'] LOOP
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
-- Widened CHECK, guarded like 0079 / 0085 (REPLAY TRAP): rewrite only when the constraint
-- lacks this migration's marker value, so a later widening is never narrowed on replay.
-- A later migration that widens agent_runs_skill_check must keep the same guard.
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'agent_runs_skill_check' AND conrelid = '"agent_runs"'::regclass
      AND pg_get_constraintdef(oid) LIKE '%''classify_reply''%'
  ) THEN
    ALTER TABLE "agent_runs" DROP CONSTRAINT IF EXISTS "agent_runs_skill_check";
    ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_skill_check" CHECK ("skill" IN ('research', 'enrich', 'outreach_draft', 'followup_draft', 'meeting_brief', 'deal_update', 'classify_reply'));
  END IF;
END $$;
