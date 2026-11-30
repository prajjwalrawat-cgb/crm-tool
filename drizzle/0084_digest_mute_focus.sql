-- 0084_digest_mute_focus.sql
--
-- Today's Focus emails can be muted per user: allow digest = 'focus' in report_digest_mutes.
-- Idempotent: safe to replay on every deploy.

ALTER TABLE "report_digest_mutes" DROP CONSTRAINT IF EXISTS "report_digest_mutes_digest_check";
--> statement-breakpoint
ALTER TABLE "report_digest_mutes" ADD CONSTRAINT "report_digest_mutes_digest_check" CHECK ("digest" IN ('daily', 'weekly', 'all', 'focus'));
