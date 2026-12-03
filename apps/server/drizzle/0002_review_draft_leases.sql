ALTER TYPE "public"."review_draft_status" ADD VALUE 'skipped';--> statement-breakpoint
ALTER TABLE "reviews" ADD COLUMN "draft_lease_token" uuid;--> statement-breakpoint
ALTER TABLE "reviews" ADD COLUMN "draft_lease_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "reviews" ADD COLUMN "draft_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "reviews" ADD COLUMN "draft_next_attempt_at" timestamp with time zone;