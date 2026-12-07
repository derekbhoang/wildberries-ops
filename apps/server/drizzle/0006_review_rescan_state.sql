CREATE TABLE "review_rescan_state" (
	"seller_id" text PRIMARY KEY NOT NULL,
	"active_sweep" jsonb,
	"next_run_at" timestamp with time zone,
	"last_success_at" timestamp with time zone
);
