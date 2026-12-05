CREATE TABLE "wildberries_feedback_cooldowns" (
	"seller_id" text PRIMARY KEY NOT NULL,
	"retry_not_before" timestamp with time zone NOT NULL,
	"fallback_seconds" integer DEFAULT 0 NOT NULL
);
