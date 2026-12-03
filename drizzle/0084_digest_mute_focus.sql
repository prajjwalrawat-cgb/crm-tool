-- 0084_digest_mute_focus.sql
--
-- Today's Focus emails can be muted per user: allow digest = 'focus' in report_digest_mutes.
--
-- Idempotent and widening-safe: the constraint is rewritten only when it is missing
-- or lacks 'focus', so a replay on every deploy never narrows a list that a later
-- migration widened. A later migration widening this list must keep the same guard.
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'report_digest_mutes_digest_check' AND conrelid = '"report_digest_mutes"'::regclass
      AND pg_get_constraintdef(oid) LIKE '%''focus''%'
  ) THEN
    ALTER TABLE "report_digest_mutes" DROP CONSTRAINT IF EXISTS "report_digest_mutes_digest_check";
    ALTER TABLE "report_digest_mutes" ADD CONSTRAINT "report_digest_mutes_digest_check" CHECK ("digest" IN ('daily', 'weekly', 'all', 'focus'));
  END IF;
END $$;
