import { feedbackIdSchema, type Feedback } from '@wildberries-ops/contracts';
import { and, eq, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { toReviewDraftInputs } from '../feedback-drafts/review-draft-inputs.js';
import {
  WILDBERRIES_FEEDBACK_MAX_TAKE,
  type WildberriesService,
} from '../wildberries/wildberries.service.js';
import {
  openReviewRescanWindow,
  saveReviewRescanProgress,
} from './review-rescan-window.js';
import {
  REVIEW_SYNC_INITIAL_TAKE,
  withReviewSyncLock,
  withReviewSyncWindow,
  type ReviewSyncWindow,
} from './review-sync-window.js';
import {
  reviewRescanState,
  reviews,
  reviewSyncState,
  type ReviewSyncRange,
} from './schema.js';
import { withWildberriesFeedbackCooldown } from './wildberries-feedback-cooldown.js';

type ReviewSource = Pick<WildberriesService, 'listUnansweredFeedbacksInWindow'>;

export class ReviewSyncRangeOverflowError extends Error {
  constructor(readonly range: ReviewSyncRange) {
    super(
      `The padded Wildberries query for review range [${range.dateFrom}, ${range.dateTo}) filled the ${range.take}-review limit.`,
    );
    this.name = 'ReviewSyncRangeOverflowError';
  }
}

function toReviewRow(sellerId: string, feedback: Feedback) {
  const feedbackId = feedbackIdSchema.parse(feedback.id);
  const createdAt = new Date(feedback.createdDate);
  if (Number.isNaN(createdAt.getTime())) {
    throw new Error(`Invalid creation date for review ${feedbackId}.`);
  }

  return {
    sellerId,
    feedbackId,
    createdAt,
    ...toReviewDraftInputs(feedback),
  };
}

export async function upsertReviewsInRange(
  db: Pick<NodePgDatabase, 'insert'>,
  sellerId: string,
  range: Pick<ReviewSyncRange, 'dateFrom' | 'dateTo'>,
  feedbacks: readonly Feedback[],
): Promise<number> {
  const rowsById = new Map<string, ReturnType<typeof toReviewRow>>();
  for (const feedback of feedbacks) {
    const row = toReviewRow(sellerId, feedback);
    const createdAtMs = row.createdAt.getTime();
    if (
      createdAtMs >= range.dateFrom * 1_000 &&
      createdAtMs < range.dateTo * 1_000
    ) {
      rowsById.set(row.feedbackId, row);
    }
  }

  if (rowsById.size === 0) return 0;
  const inputsChanged = sql`${reviews.inputHash} is distinct from excluded.input_hash`;

  await db
    .insert(reviews)
    .values([...rowsById.values()])
    .onConflictDoUpdate({
      target: [reviews.sellerId, reviews.feedbackId],
      set: {
        createdAt: sql`excluded.created_at`,
        lastSeenAt: sql`excluded.last_seen_at`,
        reviewText: sql`excluded.review_text`,
        pros: sql`excluded.pros`,
        cons: sql`excluded.cons`,
        rating: sql`excluded.rating`,
        reviewerName: sql`excluded.reviewer_name`,
        productNmId: sql`excluded.product_nm_id`,
        productName: sql`excluded.product_name`,
        productSize: sql`excluded.product_size`,
        orderStatus: sql`excluded.order_status`,
        inputHash: sql`excluded.input_hash`,
        draftText: sql`
              case when ${inputsChanged} then null else ${reviews.draftText} end
            `,
        draftStatus: sql`
              case when ${inputsChanged} then 'pending' else ${reviews.draftStatus} end
            `,
        draftLeaseToken: sql`
              case when ${inputsChanged} then null else ${reviews.draftLeaseToken} end
            `,
        draftLeaseExpiresAt: sql`
              case when ${inputsChanged} then null else ${reviews.draftLeaseExpiresAt} end
            `,
        draftAttempts: sql`
              case when ${inputsChanged} then 0 else ${reviews.draftAttempts} end
            `,
        draftNextAttemptAt: sql`
              case when ${inputsChanged} then null else ${reviews.draftNextAttemptAt} end
            `,
      },
    });
  return rowsById.size;
}

async function saveRangeProgress(
  db: Pick<NodePgDatabase, 'update'>,
  sellerId: string,
  window: ReviewSyncWindow,
  pendingRanges: ReviewSyncRange[],
): Promise<void> {
  const [updated] = await db
    .update(reviewSyncState)
    .set(
      pendingRanges.length > 0
        ? { pendingRanges }
        : {
            pendingRanges: null,
            scannedThroughS: window.dateTo,
            activeWindowEndS: null,
            lastSuccessAt: sql`now()`,
          },
    )
    .where(
      and(
        eq(reviewSyncState.sellerId, sellerId),
        eq(reviewSyncState.scannedThroughS, window.checkpointS),
        eq(reviewSyncState.activeWindowEndS, window.dateTo),
      ),
    )
    .returning({ sellerId: reviewSyncState.sellerId });

  if (!updated) {
    throw new Error('The review sync window changed during the run.');
  }
}

function narrowFullRange(range: ReviewSyncRange): ReviewSyncRange[] {
  const width = range.dateTo - range.dateFrom;
  if (width > 1) {
    const midpoint = range.dateFrom + Math.floor(width / 2);
    return [
      { ...range, dateTo: midpoint },
      { ...range, dateFrom: midpoint },
    ];
  }

  if (range.take < WILDBERRIES_FEEDBACK_MAX_TAKE) {
    return [{ ...range, take: WILDBERRIES_FEEDBACK_MAX_TAKE }];
  }
  throw new ReviewSyncRangeOverflowError(range);
}

async function scanReviewRange(
  db: NodePgDatabase,
  wildberries: ReviewSource,
  sellerId: string,
  range: ReviewSyncRange,
  remaining: ReviewSyncRange[],
  saveProgress: (
    db: Pick<NodePgDatabase, 'update'>,
    pendingRanges: ReviewSyncRange[],
  ) => Promise<void>,
) {
  const { feedbacks } = await withWildberriesFeedbackCooldown(
    db,
    sellerId,
    () =>
      wildberries.listUnansweredFeedbacksInWindow({
        // Fetch one extra second on the left so either interpretation of
        // dateFrom includes the boundary. Upserts use the half-open range.
        dateFrom: Math.max(0, range.dateFrom - 1),
        dateTo: range.dateTo,
        take: range.take,
        skip: 0,
      }),
  );

  if (feedbacks.length > range.take) {
    throw new Error('Wildberries returned more reviews than requested.');
  }

  if (feedbacks.length === range.take) {
    const pendingRanges = [...narrowFullRange(range), ...remaining];
    await saveProgress(db, pendingRanges);
    return { pendingRanges, reviewsFetched: 0 };
  }

  const reviewsFetched = await db.transaction(async (tx) => {
    const saved = await upsertReviewsInRange(tx, sellerId, range, feedbacks);
    await saveProgress(tx, remaining);
    return saved;
  });
  return { pendingRanges: remaining, reviewsFetched };
}

export function syncReviewPages(
  pool: Pool,
  wildberries: ReviewSource,
  sellerId: string,
  intervalMinutes?: number,
) {
  return withReviewSyncWindow(
    pool,
    sellerId,
    async (db, window) => {
      const { dateFrom, dateTo } = window;
      let pendingRanges = window.pendingRanges ?? [
        { dateFrom, dateTo, take: REVIEW_SYNC_INITIAL_TAKE },
      ];
      let reviewsFetched = 0;
      let pagesFetched = 0;

      while (pendingRanges[0]) {
        const result = await scanReviewRange(
          db,
          wildberries,
          sellerId,
          pendingRanges[0],
          pendingRanges.slice(1),
          (tx, remaining) => saveRangeProgress(tx, sellerId, window, remaining),
        );
        pendingRanges = result.pendingRanges;
        reviewsFetched += result.reviewsFetched;
        pagesFetched += 1;
      }
      return { dateFrom, dateTo, reviewsFetched, pagesFetched };
    },
    intervalMinutes,
  );
}

export function rescanReviewPage(
  pool: Pool,
  wildberries: ReviewSource,
  sellerId: string,
  {
    lookbackDays,
    intervalMinutes,
    requestIntervalMinutes,
    requirePrimaryIdle,
  }: {
    lookbackDays: number;
    intervalMinutes: number;
    requestIntervalMinutes?: number;
    requirePrimaryIdle?: boolean;
  },
) {
  return withReviewSyncLock(
    pool,
    sellerId,
    async (db) => {
      const sweep = await openReviewRescanWindow(
        db,
        sellerId,
        lookbackDays,
        requirePrimaryIdle,
      );
      if (!sweep) return null;

      const [range, ...remaining] = sweep.pendingRanges;
      if (!range)
        throw new Error('The active review rescan has no pending ranges.');

      if (requestIntervalMinutes !== undefined) {
        // Reserve the request before calling Wildberries so failed attempts
        // count toward the budget and other workers observe the same delay.
        await db
          .update(reviewRescanState)
          .set({
            nextRunAt: sql`statement_timestamp() + make_interval(mins => ${requestIntervalMinutes}::int)`,
          })
          .where(eq(reviewRescanState.sellerId, sellerId));
      }

      const result = await scanReviewRange(
        db,
        wildberries,
        sellerId,
        range,
        remaining,
        (tx, pendingRanges) =>
          saveReviewRescanProgress(
            tx,
            sellerId,
            sweep,
            pendingRanges,
            intervalMinutes,
          ),
      );
      return {
        dateFrom: range.dateFrom,
        dateTo: range.dateTo,
        reviewsFetched: result.reviewsFetched,
        sweepComplete: result.pendingRanges.length === 0,
      };
    },
    { skipLocked: true },
  );
}
