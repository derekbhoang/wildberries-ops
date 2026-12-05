import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import type { Env } from '../src/config/env.validation.js';
import {
  commitReviewPage,
  syncReviewPages,
} from '../src/db/review-sync-pages.js';
import {
  withWildberriesFeedbackCooldown,
  WildberriesFeedbackCooldownError,
} from '../src/db/wildberries-feedback-cooldown.js';
import type { FeedbackDraftsService } from '../src/feedback-drafts/feedback-drafts.service.js';
import { ReviewDraftWorker } from '../src/feedback-drafts/review-draft-worker.js';

const testDatabaseUrl = process.env.WB_TEST_DATABASE_URL;
const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));

function rateLimited(retryAfterSeconds?: number) {
  return new ServiceUnavailableException({
    code: 'WB_RATE_LIMITED',
    retryAfterSeconds,
  });
}

describe.skipIf(!testDatabaseUrl)('Wildberries feedback cooldown', () => {
  let pool: Pool;

  beforeAll(async () => {
    // WB_TEST_DATABASE_URL points to a disposable database for the migrations.
    pool = new Pool({ connectionString: testDatabaseUrl });
    await migrate(drizzle(pool), { migrationsFolder });
  }, 15_000);

  afterAll(async () => {
    await pool?.end();
  });

  it('keeps an interrupted window and defers a new client until the retry deadline', async () => {
    const sellerId = randomUUID();
    const feedbacks = Array.from({ length: 100 }, (_, index) => ({
      id: `review-${index}`,
      createdDate: new Date().toISOString(),
      productValuation: 5,
    }));
    const wildberries = {
      listUnansweredFeedbacksInWindow: vi
        .fn()
        .mockResolvedValueOnce({
          countUnanswered: 100,
          countArchive: 0,
          feedbacks,
        })
        .mockRejectedValueOnce(rateLimited(180)),
    };

    await expect(
      syncReviewPages(pool, wildberries, sellerId, 1),
    ).rejects.toMatchObject({
      name: 'WildberriesFeedbackCooldownError',
      retryNotBefore: expect.any(Date),
    });
    expect(wildberries.listUnansweredFeedbacksInWindow).toHaveBeenCalledTimes(
      2,
    );

    const readCheckpoint = async (client: Pool) => {
      const { rows } = await client.query<{
        scanned_through_s: string;
        active_window_end_s: string | null;
        last_success_at: Date | null;
        next_run_at: Date | null;
      }>(
        'select scanned_through_s, active_window_end_s, last_success_at, next_run_at from review_sync_state where seller_id = $1',
        [sellerId],
      );
      return rows[0]!;
    };
    const checkpoint = await readCheckpoint(pool);
    expect(checkpoint.last_success_at).toBeNull();
    expect(checkpoint.active_window_end_s).not.toBeNull();

    const newClient = new Pool({ connectionString: testDatabaseUrl });
    try {
      await expect(
        syncReviewPages(newClient, wildberries, sellerId),
      ).rejects.toMatchObject({
        name: 'WildberriesFeedbackCooldownError',
      });
      expect(wildberries.listUnansweredFeedbacksInWindow).toHaveBeenCalledTimes(
        2,
      );
      expect(await readCheckpoint(newClient)).toEqual(checkpoint);
    } finally {
      await newClient.end();
    }

    await pool.query(
      'update wildberries_feedback_cooldowns set retry_not_before = now() where seller_id = $1',
      [sellerId],
    );
    wildberries.listUnansweredFeedbacksInWindow.mockResolvedValue({
      countUnanswered: 0,
      countArchive: 0,
      feedbacks: [],
    });
    await expect(
      syncReviewPages(pool, wildberries, sellerId),
    ).resolves.toMatchObject({
      dateTo: Number(checkpoint.active_window_end_s),
    });
    expect(
      wildberries.listUnansweredFeedbacksInWindow,
    ).toHaveBeenLastCalledWith(expect.objectContaining({ skip: 0 }));
    expect((await readCheckpoint(pool)).active_window_end_s).toBeNull();
  });

  it('keeps the later deadline when a shorter in-flight retry hint arrives afterward', async () => {
    const sellerId = randomUUID();
    const db = drizzle(pool);
    const secondRequestStarted = Promise.withResolvers<void>();
    const longer = withWildberriesFeedbackCooldown(db, sellerId, async () => {
      await secondRequestStarted.promise;
      throw rateLimited(180);
    });
    const shorter = withWildberriesFeedbackCooldown(db, sellerId, async () => {
      secondRequestStarted.resolve();
      await longer.catch(() => undefined);
      throw rateLimited(20);
    });

    const [first, second] = await Promise.allSettled([longer, shorter]);
    expect(first.status).toBe('rejected');
    expect(second.status).toBe('rejected');
    if (first.status !== 'rejected' || second.status !== 'rejected') return;

    expect(first.reason).toBeInstanceOf(WildberriesFeedbackCooldownError);
    expect(second.reason).toMatchObject({
      retryNotBefore: (first.reason as WildberriesFeedbackCooldownError)
        .retryNotBefore,
    });
  });

  it('caps the fallback delay for repeated rate limits without a retry header', async () => {
    const sellerId = randomUUID();
    const db = drizzle(pool);

    for (const expectedDelay of [60, 120, 240, 480, 900, 900]) {
      await expect(
        withWildberriesFeedbackCooldown(db, sellerId, async () => {
          throw rateLimited();
        }),
      ).rejects.toBeInstanceOf(WildberriesFeedbackCooldownError);

      const { rows } = await pool.query<{ seconds_left: number }>(
        'select extract(epoch from retry_not_before - now())::integer as seconds_left from wildberries_feedback_cooldowns where seller_id = $1',
        [sellerId],
      );
      expect(rows[0]!.seconds_left).toBeGreaterThanOrEqual(expectedDelay - 1);
      expect(rows[0]!.seconds_left).toBeLessThanOrEqual(expectedDelay);
      await pool.query(
        'update wildberries_feedback_cooldowns set retry_not_before = now() where seller_id = $1',
        [sellerId],
      );
    }
  });

  async function createRateLimitedDraftWorker() {
    const sellerId = randomUUID();
    await commitReviewPage(
      drizzle(pool),
      sellerId,
      { checkpointS: 0, dateFrom: 0, dateTo: 1 },
      [
        {
          id: 'review',
          createdDate: new Date().toISOString(),
          productValuation: 5,
        },
      ],
      false,
    );
    const generateForWorker = vi.fn().mockRejectedValue(rateLimited(180));
    const config = new ConfigService<Env, true>({
      DATABASE_URL: testDatabaseUrl,
      REVIEW_DRAFT_WORKER_ENABLED: true,
      WB_SELLER_ID: sellerId,
    });
    return {
      sellerId,
      generateForWorker,
      worker: new ReviewDraftWorker(config, {
        generateForWorker,
      } as unknown as FeedbackDraftsService),
    };
  }

  it('shares a cooldown from the draft worker with sync and refunds the draft attempt', async () => {
    const { worker, sellerId, generateForWorker } =
      await createRateLimitedDraftWorker();

    try {
      await worker.tick();
      expect(generateForWorker).toHaveBeenCalledTimes(1);
      const { rows } = await pool.query(
        'select draft_status, draft_attempts, draft_next_attempt_at from reviews where seller_id = $1',
        [sellerId],
      );
      expect(rows[0]).toEqual({
        draft_status: 'pending',
        draft_attempts: 0,
        draft_next_attempt_at: expect.any(Date),
      });
      const listUnansweredFeedbacksInWindow = vi.fn();
      await expect(
        syncReviewPages(pool, { listUnansweredFeedbacksInWindow }, sellerId),
      ).rejects.toMatchObject({
        retryNotBefore: (rows[0] as { draft_next_attempt_at: Date })
          .draft_next_attempt_at,
      });
      expect(listUnansweredFeedbacksInWindow).not.toHaveBeenCalled();
    } finally {
      await worker.onApplicationShutdown();
    }
  });

  it('refunds the draft attempt when the database rejects the cooldown write', async () => {
    const { worker, sellerId } = await createRateLimitedDraftWorker();
    await pool.query(
      'alter table wildberries_feedback_cooldowns add constraint test_reject_cooldown_write check (fallback_seconds <> 0) not valid',
    );

    try {
      await worker.tick();
      const { rows } = await pool.query(
        'select draft_status, draft_attempts, draft_next_attempt_at from reviews where seller_id = $1',
        [sellerId],
      );
      expect(rows[0]).toEqual({
        draft_status: 'pending',
        draft_attempts: 0,
        draft_next_attempt_at: expect.any(Date),
      });
    } finally {
      await worker.onApplicationShutdown();
      await pool.query(
        'alter table wildberries_feedback_cooldowns drop constraint test_reject_cooldown_write',
      );
    }
  });
});
