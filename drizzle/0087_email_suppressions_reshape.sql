-- 0087_email_suppressions_reshape.sql
--
-- Production already had an older "email_suppressions" table (from a bounce-handling
-- experiment that never landed in this repo): PRIMARY KEY (tenant_id, email), no "id",
-- no "source_ref". 0086's CREATE TABLE IF NOT EXISTS skipped it, so Diyaa's queries
-- failed with: column "id" does not exist.
--
-- This reshapes that table into 0086's shape. On a database where 0086 created the table
-- itself, every step is a no-op. Idempotent: safe to replay on every deploy.
--
-- Existing rows are kept. The reason/source CHECKs are added NOT VALID, so old rows with
-- other values (e.g. reason 'bounced', source 'dsn') stay, while new rows are checked.

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'email_suppressions' AND column_name = 'id'
  ) THEN
    ALTER TABLE "email_suppressions" ADD COLUMN "id" uuid NOT NULL DEFAULT gen_random_uuid();
    ALTER TABLE "email_suppressions" DROP CONSTRAINT IF EXISTS "email_suppressions_pkey";
    ALTER TABLE "email_suppressions" ADD CONSTRAINT "email_suppressions_pkey" PRIMARY KEY ("id");
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "email_suppressions" ADD COLUMN IF NOT EXISTS "source_ref" text;
--> statement-breakpoint
ALTER TABLE "email_suppressions" ALTER COLUMN "created_by" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "email_suppressions" ALTER COLUMN "created_at" SET DEFAULT now();
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "email_suppressions_tenant_email_unique" ON "email_suppressions" ("tenant_id", "email");
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'email_suppressions_reason_check' AND conrelid = '"email_suppressions"'::regclass
  ) THEN
    ALTER TABLE "email_suppressions" ADD CONSTRAINT "email_suppressions_reason_check" CHECK ("reason" IN ('unsubscribe', 'manual')) NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'email_suppressions_source_check' AND conrelid = '"email_suppressions"'::regclass
  ) THEN
    ALTER TABLE "email_suppressions" ADD CONSTRAINT "email_suppressions_source_check" CHECK ("source" IN ('link', 'one_click', 'reply', 'manual')) NOT VALID;
  END IF;
END $$;
