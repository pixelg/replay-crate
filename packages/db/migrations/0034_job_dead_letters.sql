-- A job that keeps failing is dead-lettered instead of retried every six hours forever (#389):
-- runners skip it until it's retried. Additive; `last_error` already exists.
ALTER TABLE "jobs" ADD COLUMN "failed_at" timestamp with time zone;
