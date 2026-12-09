CREATE TABLE "review_reply_deliveries" (
	"seller_id" text NOT NULL,
	"feedback_id" text NOT NULL,
	"approval_id" uuid NOT NULL,
	"approved_text" text NOT NULL,
	"review_version" text NOT NULL,
	"approved_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "review_reply_deliveries_seller_id_approval_id_pk" PRIMARY KEY("seller_id","approval_id")
);
--> statement-breakpoint
ALTER TABLE "review_reply_deliveries" ADD CONSTRAINT "review_reply_deliveries_review_fk" FOREIGN KEY ("seller_id","feedback_id") REFERENCES "public"."reviews"("seller_id","feedback_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "review_reply_deliveries_active_idx" ON "review_reply_deliveries" USING btree ("seller_id","feedback_id") WHERE "review_reply_deliveries"."completed_at" is null;
