import {
  Injectable,
  Logger,
  ServiceUnavailableException,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  feedbackAnswerSchema,
  reviewInboxPageSchema,
  type Feedback,
  type FeedbackWithSavedDraft,
  type ReviewInboxPage,
  type ReviewReplyStatus,
} from '@wildberries-ops/contracts';
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import type { Env } from '../config/env.validation.js';
import {
  reviewReplyDeliveries,
  reviewReplyStates,
  reviews,
  reviewSyncState,
} from '../db/schema.js';
import { toReviewDraftInputs } from '../feedback-drafts/review-draft-inputs.js';
import type { FeedbacksQuery } from '../wildberries/feedbacks-query.schema.js';

const activeDeliveryForReview = and(
  eq(reviewReplyDeliveries.sellerId, reviews.sellerId),
  eq(reviewReplyDeliveries.feedbackId, reviews.feedbackId),
  isNull(reviewReplyDeliveries.completedAt),
);

type ActiveDeliveryStatus = 'queued' | 'sending' | 'awaiting_confirmation';

const activeDeliveryStatus = sql<ActiveDeliveryStatus | null>`
  case
    when ${reviewReplyDeliveries.approvalId} is null then null
    when ${reviewReplyDeliveries.postStartedAt} is null then 'queued'
    when ${reviewReplyDeliveries.leaseExpiresAt} > statement_timestamp() then 'sending'
    else 'awaiting_confirmation'
  end
`;

function inboxReplyStatus(
  status: typeof reviewReplyStates.$inferSelect.status | null | undefined,
  deliveryStatus: ActiveDeliveryStatus | null | undefined,
): ReviewReplyStatus | undefined {
  if (status === 'submitted' || status === 'answered') return status;
  return deliveryStatus ?? status ?? undefined;
}

@Injectable()
export class ReviewInboxService implements OnApplicationShutdown {
  private readonly logger = new Logger(ReviewInboxService.name);
  private readonly settings?: {
    sellerId: string;
    pool: Pool;
    db: NodePgDatabase;
  };

  constructor(config: ConfigService<Env, true>) {
    const connectionString = config.get('DATABASE_URL', { infer: true });
    const sellerId = config.get('WB_SELLER_ID', { infer: true });
    if (!connectionString || !sellerId) return;

    const pool = new Pool({ connectionString, connectionTimeoutMillis: 5_000 });
    pool.on('error', (error) => {
      this.logger.error({
        operation: 'reviewInboxDbPool',
        errorType: error.name,
      });
    });
    this.settings = { sellerId, pool, db: drizzle(pool) };
  }

  get database():
    Readonly<{ sellerId: string; db: NodePgDatabase }> | undefined {
    return this.settings;
  }

  async withInboxDetails(
    feedbacks: Feedback[],
  ): Promise<FeedbackWithSavedDraft[]> {
    const versionedFeedbacks = feedbacks.map((feedback) => ({
      ...feedback,
      reviewVersion: toReviewDraftInputs(feedback).inputHash,
    }));
    if (!this.settings || versionedFeedbacks.length === 0)
      return versionedFeedbacks;

    const { db, sellerId } = this.settings;
    try {
      const ids = feedbacks.map(({ id }) => id.trim());
      const [rows, statuses] = await Promise.all([
        db
          .select({
            feedbackId: reviews.feedbackId,
            inputHash: reviews.inputHash,
            draftText: reviews.draftText,
            draftStatus: reviews.draftStatus,
            deliveryStatus: activeDeliveryStatus,
          })
          .from(reviews)
          .leftJoin(reviewReplyDeliveries, activeDeliveryForReview)
          .where(
            and(
              eq(reviews.sellerId, sellerId),
              or(
                eq(reviews.draftStatus, 'ready'),
                isNotNull(reviewReplyDeliveries.approvalId),
              ),
              inArray(reviews.feedbackId, ids),
            ),
          ),
        db
          .select({
            feedbackId: reviewReplyStates.feedbackId,
            status: reviewReplyStates.status,
          })
          .from(reviewReplyStates)
          .where(
            and(
              eq(reviewReplyStates.sellerId, sellerId),
              inArray(reviewReplyStates.feedbackId, ids),
            ),
          ),
      ]);

      const inboxRows = new Map(rows.map((row) => [row.feedbackId, row]));
      const replyStatuses = new Map(
        statuses.map(({ feedbackId, status }) => [feedbackId, status]),
      );
      return versionedFeedbacks.map((feedback) => {
        const id = feedback.id.trim();
        const saved = inboxRows.get(id);
        const replyStatus = inboxReplyStatus(
          replyStatuses.get(id),
          saved?.deliveryStatus,
        );
        const item = replyStatus ? { ...feedback, replyStatus } : feedback;
        if (
          saved?.draftStatus !== 'ready' ||
          (replyStatus && replyStatus !== 'open') ||
          saved.inputHash !== feedback.reviewVersion
        ) {
          return item;
        }

        const text = feedbackAnswerSchema.shape.text.safeParse(saved.draftText);
        return text.success ? { ...item, savedDraft: text.data } : item;
      });
    } catch (error) {
      this.logger.warn({
        operation: 'loadReviewInboxDetails',
        errorType: error instanceof Error ? error.name : 'UnknownError',
      });
      return versionedFeedbacks;
    }
  }

  async list({ take, skip }: FeedbacksQuery): Promise<ReviewInboxPage> {
    if (!this.settings) {
      throw new ServiceUnavailableException({
        code: 'REVIEW_INBOX_NOT_CONFIGURED',
        message: 'Configure the review database and seller to use the inbox.',
      });
    }

    const { db, sellerId } = this.settings;
    const { rows, lastSuccessAt } = await db.transaction(
      async (tx) => {
        const rows = await tx
          .select({
            review: reviews,
            replyStatus: reviewReplyStates.status,
            deliveryStatus: activeDeliveryStatus,
          })
          .from(reviews)
          .leftJoin(
            reviewReplyStates,
            and(
              eq(reviewReplyStates.sellerId, reviews.sellerId),
              eq(reviewReplyStates.feedbackId, reviews.feedbackId),
            ),
          )
          .leftJoin(reviewReplyDeliveries, activeDeliveryForReview)
          .where(
            and(
              eq(reviews.sellerId, sellerId),
              ne(reviews.draftStatus, 'skipped'),
              or(
                isNull(reviewReplyStates.status),
                inArray(reviewReplyStates.status, ['open', 'needs_check']),
              ),
            ),
          )
          .orderBy(desc(reviews.createdAt), desc(reviews.feedbackId))
          .limit(take + 1)
          .offset(skip);
        const [syncState] = await tx
          .select({ lastSuccessAt: reviewSyncState.lastSuccessAt })
          .from(reviewSyncState)
          .where(eq(reviewSyncState.sellerId, sellerId));
        return { rows, lastSuccessAt: syncState?.lastSuccessAt ?? null };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );

    return reviewInboxPageSchema.parse({
      feedbacks: rows
        .slice(0, take)
        .map(({ review: row, replyStatus, deliveryStatus }) => ({
          id: row.feedbackId,
          text: row.reviewText,
          pros: row.pros,
          cons: row.cons,
          productValuation: row.rating,
          userName: row.reviewerName,
          orderStatus: row.orderStatus,
          createdDate: row.createdAt.toISOString(),
          productDetails:
            row.productNmId === null
              ? null
              : {
                  nmId: row.productNmId,
                  productName: row.productName,
                  size: row.productSize,
                },
          reviewVersion: row.inputHash,
          replyStatus: inboxReplyStatus(replyStatus, deliveryStatus) ?? 'open',
          draft:
            row.draftStatus === 'ready'
              ? { status: 'ready', text: row.draftText }
              : { status: row.draftStatus },
        })),
      hasNext: rows.length > take,
      lastSuccessAt: lastSuccessAt?.toISOString() ?? null,
    });
  }

  async onApplicationShutdown(): Promise<void> {
    await this.settings?.pool.end();
  }
}
