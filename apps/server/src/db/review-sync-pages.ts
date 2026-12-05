import { feedbackIdSchema, type Feedback } from '@wildberries-ops/contracts';
import { and, eq, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { toReviewDraftInputs } from '../feedback-drafts/review-draft-inputs.js';
import type { WildberriesService } from '../wildberries/wildberries.service.js';
import {
  withReviewSyncWindow,
  type ReviewSyncWindow,
} from './review-sync-window.js';
import { reviews, reviewSyncState } from './schema.js';
import { withWildberriesFeedbackCooldown } from './wildberries-feedback-cooldown.js';

const PAGE_SIZE = 100;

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

export async function commitReviewPage(
  db: Pick<NodePgDatabase, 'transaction'>,
  sellerId: string,
  window: ReviewSyncWindow,
  feedbacks: readonly Feedback[],
  isLastPage: boolean,
): Promise<void> {
  const rowsById = new Map<string, ReturnType<typeof toReviewRow>>();
  for (const feedback of feedbacks) {
    const row = toReviewRow(sellerId, feedback);
    rowsById.set(row.feedbackId, row);
  }

  await db.transaction(async (tx) => {
    if (rowsById.size > 0) {
      const inputsChanged =
        sql`${reviews.inputHash} is distinct from excluded.input_hash`;

      await tx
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
    }

    if (isLastPage) {
      const [updated] = await tx
        .update(reviewSyncState)
        .set({
          scannedThroughS: window.dateTo,
          activeWindowEndS: null,
          lastSuccessAt: sql`now()`,
        })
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
  });
}

export function syncReviewPages(
  pool: Pool,
  wildberries: Pick<WildberriesService, 'listUnansweredFeedbacksInWindow'>,
  sellerId: string,
  intervalMinutes?: number,
) {
  return withReviewSyncWindow(pool, sellerId, async (db, window) => {
    const { dateFrom, dateTo } = window;
    let reviewsFetched = 0;
    let pagesFetched = 0;

    for (let skip = 0; ; skip += PAGE_SIZE) {
      const { feedbacks } = await withWildberriesFeedbackCooldown(
        db,
        sellerId,
        () =>
          wildberries.listUnansweredFeedbacksInWindow({
            dateFrom,
            dateTo,
            take: PAGE_SIZE,
            skip,
          }),
      );

      if (feedbacks.length > PAGE_SIZE) {
        throw new Error('Wildberries returned more reviews than requested.');
      }

      const isLastPage = feedbacks.length < PAGE_SIZE;
      await commitReviewPage(db, sellerId, window, feedbacks, isLastPage);
      reviewsFetched += feedbacks.length;
      pagesFetched += 1;

      if (isLastPage) return { dateFrom, dateTo, reviewsFetched, pagesFetched };
    }
  }, intervalMinutes);
}
