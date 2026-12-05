
import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import type { Env } from '../config/env.validation.js';
import {
  claimReviewDraft,
  finishReviewDraft,
  releaseReviewDraft,
} from '../db/review-draft-lease.js';
import {
  checkWildberriesFeedbackCooldown,
  WildberriesFeedbackCooldownError,
  withWildberriesFeedbackCooldown,
} from '../db/wildberries-feedback-cooldown.js';
import {
  FeedbackDraftsService,
  type WorkerFeedbackDraftResult,
} from './feedback-drafts.service.js';

const MAX_ATTEMPTS = 3;
const INITIAL_RETRY_DELAY_MS = 60_000;

type DraftClaim = NonNullable<Awaited<ReturnType<typeof claimReviewDraft>>>;

@Injectable()
export class ReviewDraftWorker implements OnApplicationShutdown {
  private readonly logger = new Logger(ReviewDraftWorker.name);
  private readonly settings?: {
    pool: Pool;
    db: NodePgDatabase;
    sellerId: string;
  };
  private paused = false;

  constructor(
    config: ConfigService<Env, true>,
    private readonly drafts: FeedbackDraftsService,
  ) {
    if (!config.get('REVIEW_DRAFT_WORKER_ENABLED', { infer: true })) return;

    const connectionString = config.get('DATABASE_URL', { infer: true });
    const sellerId = config.get('WB_SELLER_ID', { infer: true });

    if (!connectionString || !sellerId) {
      throw new Error(
        'DATABASE_URL and WB_SELLER_ID are required when REVIEW_DRAFT_WORKER_ENABLED is true.',
      );
    }

    const pool = new Pool({
      connectionString,
      max: 1,
      connectionTimeoutMillis: 5_000,
    });

    pool.on('error', (error) => {
      this.logger.error({
        operation: 'reviewDraftDbPool',
        errorType: error.name,
      });
    });

    this.settings = { pool, db: drizzle(pool), sellerId };
  }

  @Cron(CronExpression.EVERY_30_SECONDS, {
    name: 'review-draft-worker',
    waitForCompletion: true,
  })
  async tick(): Promise<void> {
    if (!this.settings || this.paused) return;
    const { db, sellerId } = this.settings;

    try {
      await checkWildberriesFeedbackCooldown(db, sellerId);
      const claim = await claimReviewDraft(db, sellerId);
      if (!claim) return;

      // Reclaiming an expired lease also counts as a claim.
      // Do not generate another draft after exhausting the attempt limit.
      if (claim.attempts > MAX_ATTEMPTS) {
        await releaseReviewDraft(db, claim, null, { refundAttempt: true });
        return;
      }

      let result: WorkerFeedbackDraftResult;
      try {
        result = await withWildberriesFeedbackCooldown(db, sellerId, () =>
          this.drafts.generateForWorker(claim.feedbackId, claim.inputHash),
        );
      } catch (error) {
        await this.handleGenerationFailure(db, claim, error);
        return;
      }

      await finishReviewDraft(db, claim, result);
    } catch (error) {
      if (error instanceof WildberriesFeedbackCooldownError) return;

      // If a database operation fails, let the lease expire for recovery.
      this.logger.error({
        code: 'DRAFT_WORKER_TICK_FAILED',
        errorType: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }

  private async handleGenerationFailure(
    db: NodePgDatabase,
    claim: DraftClaim,
    error: unknown,
  ): Promise<void> {
    if (error instanceof DrizzleQueryError) {
      // A cooldown read failure or rejected cooldown write did not use a draft attempt.
      await releaseReviewDraft(
        db,
        claim,
        new Date(Date.now() + INITIAL_RETRY_DELAY_MS),
        { refundAttempt: true },
      );
      throw error;
    }

    if (error instanceof WildberriesFeedbackCooldownError) {
      await releaseReviewDraft(db, claim, error.retryNotBefore, {
        refundAttempt: true,
      });
      return;
    }

    const status =
      error instanceof HttpException ? error.getStatus() : undefined;
    const response =
      error instanceof HttpException ? error.getResponse() : undefined;
    const details =
      typeof response === 'object' && response !== null ? response : {};
    const code = 'code' in details ? details.code : undefined;
    const now = Date.now();

    if (code === 'WB_ACCESS_DENIED') {
      this.paused = true;

      this.logger.error({
        code,
        sellerId: claim.sellerId,
        message:
          'Draft worker paused until restart. Check the Wildberries API key and permissions.',
      });

      await releaseReviewDraft(db, claim, new Date(now), {
        refundAttempt: true,
      });
      return;
    }

    const retryable =
      status !== undefined &&
      (status === HttpStatus.REQUEST_TIMEOUT ||
        status === HttpStatus.TOO_MANY_REQUESTS ||
        status >= HttpStatus.INTERNAL_SERVER_ERROR);

    const delay = INITIAL_RETRY_DELAY_MS * 2 ** (claim.attempts - 1);
    const retryAt =
      retryable && claim.attempts < MAX_ATTEMPTS
        ? new Date(now + delay + Math.floor(Math.random() * delay * 0.2))
        : null;

    if (await releaseReviewDraft(db, claim, retryAt)) {
      this.logger.warn({
        code: 'REVIEW_DRAFT_FAILED',
        feedbackId: claim.feedbackId,
        attempt: claim.attempts,
        status,
        retryAt,
      });
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.settings?.pool.end();
  }
}
