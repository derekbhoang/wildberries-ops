import {
  Injectable,
  Logger,
  ServiceUnavailableException,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  reviewInboxPageSchema,
  type ReviewInboxPage,
} from '@wildberries-ops/contracts';
import { and, desc, eq, ne } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import type { Env } from '../config/env.validation.js';
import { reviews, reviewSyncState } from '../db/schema.js';
import type { FeedbacksQuery } from '../wildberries/feedbacks-query.schema.js';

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
          .select()
          .from(reviews)
          .where(
            and(
              eq(reviews.sellerId, sellerId),
              ne(reviews.draftStatus, 'skipped'),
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
      feedbacks: rows.slice(0, take).map((row) => ({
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
