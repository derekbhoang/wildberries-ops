import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Pool } from 'pg';
import type { Env } from './config/env.validation.js';
import { WildberriesService } from './wildberries/wildberries.service.js';
import { ReviewRepliesService } from './wildberries/review-replies.service.js';
import {
  rescanReviewPage,
  ReviewSyncRangeOverflowError,
  syncReviewPages,
} from './db/review-sync-pages.js';
import { WildberriesFeedbackCooldownError } from './db/wildberries-feedback-cooldown.js';

@Injectable()
export class ReviewSyncScheduler implements OnApplicationShutdown {
  private readonly logger = new Logger(ReviewSyncScheduler.name);
  private readonly settings?: {
    pool: Pool;
    sellerId: string;
    intervalMinutes: number;
    rescan: {
      lookbackDays: number;
      intervalMinutes: number;
      requestIntervalMinutes: number;
    };
  };

  constructor(
    config: ConfigService<Env, true>,
    private readonly wildberries: WildberriesService,
    private readonly replies: ReviewRepliesService,
  ) {
    const intervalMinutes = config.get('REVIEW_SYNC_INTERVAL_MINUTES', {
      infer: true,
    });
    if (intervalMinutes === undefined) return;

    const connectionString = config.get('DATABASE_URL', { infer: true });
    const sellerId = config.get('WB_SELLER_ID', { infer: true });
    if (!connectionString || !sellerId) {
      throw new Error(
        'DATABASE_URL and WB_SELLER_ID are required when REVIEW_SYNC_INTERVAL_MINUTES is set.',
      );
    }

    this.settings = {
      pool: new Pool({ connectionString, connectionTimeoutMillis: 5_000 }),
      sellerId,
      intervalMinutes,
      rescan: {
        lookbackDays: config.get('REVIEW_RESCAN_LOOKBACK_DAYS', {
          infer: true,
        }),
        intervalMinutes: config.get('REVIEW_RESCAN_INTERVAL_MINUTES', {
          infer: true,
        }),
        requestIntervalMinutes: config.get(
          'REVIEW_RESCAN_REQUEST_INTERVAL_MINUTES',
          { infer: true },
        ),
      },
    };
  }

  @Cron(CronExpression.EVERY_MINUTE, {
    name: 'review-sync',
    waitForCompletion: true,
  })
  async tick(): Promise<void> {
    if (!this.settings) return;
    const { pool, sellerId, intervalMinutes, rescan } = this.settings;
    let operation = 'scheduledReviewSync';

    try {
      const result = await syncReviewPages(
        pool,
        this.wildberries,
        sellerId,
        intervalMinutes,
      );
      if (result) {
        this.logger.log({ operation, ...result });
        await this.replies.reconcile();
        return;
      }

      operation = 'scheduledReviewRescan';
      const rescanned = await rescanReviewPage(
        pool,
        this.wildberries,
        sellerId,
        {
          ...rescan,
          // Recheck priority under the seller lock after attempting primary sync.
          requirePrimaryIdle: true,
        },
      );
      if (rescanned) this.logger.log({ operation, ...rescanned });
    } catch (error) {
      if (error instanceof WildberriesFeedbackCooldownError) {
        this.logger.debug({
          operation: `${operation}Deferred`,
          retryNotBefore: error.retryNotBefore,
        });
        return;
      }
      if (error instanceof ReviewSyncRangeOverflowError) {
        this.logger.error({
          operation,
          code: 'REVIEW_SYNC_RANGE_OVERFLOW',
          message: error.message,
          ...error.range,
        });
        return;
      }

      this.logger.error({
        operation,
        errorType: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.settings?.pool.end();
  }
}
