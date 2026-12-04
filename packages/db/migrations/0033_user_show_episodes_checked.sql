-- A show's episodes are refreshed per user (resume points are), so when they were last fetched is
-- too (#387): with it on `shows`, one user's refresh held off another's for 12 hours and moved the
-- start of their estimates' windows. `shows.episodes_checked_at` stays (additive); nothing reads it.
ALTER TABLE "user_shows" ADD COLUMN "episodes_checked_at" timestamp with time zone;--> statement-breakpoint
UPDATE "user_shows" SET "episodes_checked_at" = "shows"."episodes_checked_at"
FROM "shows" WHERE "shows"."id" = "user_shows"."show_id" AND "user_shows"."episodes_checked_at" IS NULL;
