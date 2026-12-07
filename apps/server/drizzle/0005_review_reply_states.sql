CREATE TYPE "public"."review_reply_status" AS ENUM('open', 'needs_check', 'submitted', 'answered');--> statement-breakpoint
CREATE TABLE "review_reply_states" (
	"seller_id" text NOT NULL,
	"feedback_id" text NOT NULL,
	"status" "review_reply_status" NOT NULL,
	"attempt_token" uuid,
	"check_not_before" timestamp with time zone,
	"last_checked_at" timestamp with time zone,
	CONSTRAINT "review_reply_states_seller_id_feedback_id_pk" PRIMARY KEY("seller_id","feedback_id")
);
--> statement-breakpoint
CREATE INDEX "review_reply_states_check_idx" ON "review_reply_states" USING btree ("seller_id","last_checked_at");--> statement-breakpoint
INSERT INTO "review_reply_states" ("seller_id", "feedback_id", "status")
SELECT "seller_id", "feedback_id", 'answered' FROM "reviews" WHERE "draft_status" = 'skipped'
ON CONFLICT DO NOTHING;
