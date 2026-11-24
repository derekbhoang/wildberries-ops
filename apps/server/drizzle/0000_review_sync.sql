CREATE TYPE "public"."review_draft_status" AS ENUM('pending', 'generating', 'ready', 'failed');--> statement-breakpoint
CREATE TABLE "review_sync_state" (
	"seller_id" text PRIMARY KEY NOT NULL,
	"scanned_through_s" bigint NOT NULL,
	"active_window_end_s" bigint,
	"last_success_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "reviews" (
	"seller_id" text NOT NULL,
	"feedback_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"review_text" text,
	"pros" text,
	"cons" text,
	"rating" smallint NOT NULL,
	"reviewer_name" text,
	"product_nm_id" bigint,
	"product_name" text,
	"product_size" text,
	"order_status" text,
	"input_hash" text NOT NULL,
	"draft_text" text,
	"draft_status" "review_draft_status" DEFAULT 'pending' NOT NULL,
	CONSTRAINT "reviews_seller_id_feedback_id_pk" PRIMARY KEY("seller_id","feedback_id")
);
