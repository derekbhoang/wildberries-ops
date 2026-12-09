import { sql } from 'drizzle-orm';
import {
  bigint,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const reviewDraftStatus = pgEnum('review_draft_status', [
  'pending',
  'generating',
  'ready',
  'failed',
  'skipped',
]);

export const reviews = pgTable(
  'reviews',
  {
    sellerId: text('seller_id').notNull(),
    feedbackId: text('feedback_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true })
      .notNull()
      .defaultNow(),

    reviewText: text('review_text'),
    pros: text('pros'),
    cons: text('cons'),
    rating: smallint('rating').notNull(),
    reviewerName: text('reviewer_name'),
    productNmId: bigint('product_nm_id', { mode: 'number' }),
    productName: text('product_name'),
    productSize: text('product_size'),
    orderStatus: text('order_status'),

    inputHash: text('input_hash').notNull(),
    draftText: text('draft_text'),
    draftStatus: reviewDraftStatus('draft_status').notNull().default('pending'),
    draftLeaseToken: uuid('draft_lease_token'),
    draftLeaseExpiresAt: timestamp('draft_lease_expires_at', {
      withTimezone: true,
    }),
    draftAttempts: integer('draft_attempts').notNull().default(0),
    draftNextAttemptAt: timestamp('draft_next_attempt_at', {
      withTimezone: true,
    }),
  },
  (table) => [
    primaryKey({ columns: [table.sellerId, table.feedbackId] }),
  ],
);

export const reviewReplyStatus = pgEnum('review_reply_status', [
  'open',
  'needs_check',
  'submitted',
  'answered',
]);

export const reviewReplyStates = pgTable(
  'review_reply_states',
  {
    sellerId: text('seller_id').notNull(),
    feedbackId: text('feedback_id').notNull(),
    status: reviewReplyStatus('status').notNull(),
    attemptToken: uuid('attempt_token'),
    checkNotBefore: timestamp('check_not_before', { withTimezone: true }),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.sellerId, table.feedbackId] }),
    index('review_reply_states_check_idx').on(
      table.sellerId,
      table.lastCheckedAt,
    ),
  ],
);

export const reviewReplyDeliveries = pgTable(
  'review_reply_deliveries',
  {
    sellerId: text('seller_id').notNull(),
    feedbackId: text('feedback_id').notNull(),
    approvalId: uuid('approval_id').notNull(),
    approvedText: text('approved_text').notNull(),
    reviewVersion: text('review_version').notNull(),
    approvedAt: timestamp('approved_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    leaseToken: uuid('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    postStartedAt: timestamp('post_started_at', { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.sellerId, table.approvalId] }),
    foreignKey({
      name: 'review_reply_deliveries_review_fk',
      columns: [table.sellerId, table.feedbackId],
      foreignColumns: [reviews.sellerId, reviews.feedbackId],
    }),
    uniqueIndex('review_reply_deliveries_active_idx')
      .on(table.sellerId, table.feedbackId)
      .where(sql`${table.completedAt} is null`),
  ],
);

export type ReviewSyncRange = {
  dateFrom: number;
  dateTo: number;
  take: number;
};

export type ReviewRescanWindow = {
  id: string;
  dateFrom: number;
  dateTo: number;
  pendingRanges: ReviewSyncRange[];
};

export const reviewRescanState = pgTable('review_rescan_state', {
  sellerId: text('seller_id').primaryKey(),
  activeSweep: jsonb('active_sweep').$type<ReviewRescanWindow>(),
  nextRunAt: timestamp('next_run_at', { withTimezone: true }),
  lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
});

export const reviewSyncState = pgTable(
  'review_sync_state',
  {
    sellerId: text('seller_id').primaryKey(),
    scannedThroughS: bigint('scanned_through_s', { mode: 'number' }).notNull(),
    activeWindowEndS: bigint('active_window_end_s', { mode: 'number' }),
    pendingRanges: jsonb('pending_ranges').$type<ReviewSyncRange[]>(),
    lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }),
  },
);

export const wildberriesFeedbackCooldowns = pgTable(
  'wildberries_feedback_cooldowns',
  {
    sellerId: text('seller_id').primaryKey(),
    retryNotBefore: timestamp('retry_not_before', {
      withTimezone: true,
    }).notNull(),
    fallbackSeconds: integer('fallback_seconds').notNull().default(0),
  },
);
