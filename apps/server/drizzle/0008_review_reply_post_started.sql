ALTER TABLE "review_reply_deliveries" ADD COLUMN "lease_token" uuid;
--> statement-breakpoint
ALTER TABLE "review_reply_deliveries" ADD COLUMN "lease_expires_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "review_reply_deliveries" ADD COLUMN "post_started_at" timestamp with time zone;
