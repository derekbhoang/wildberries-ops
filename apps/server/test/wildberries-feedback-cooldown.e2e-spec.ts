import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  BadGatewayException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { Feedback, ReviewReplyStatus } from '@wildberries-ops/contracts';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import request from 'supertest';
import type { Env } from '../src/config/env.validation.js';
import {
  claimReviewDraft,
  finishReviewDraft,
} from '../src/db/review-draft-lease.js';
import {
  claimReviewReplyDelivery,
  markReviewReplyPostStarted,
} from '../src/db/review-reply-state.js';
import {
  reviewReplyDeliveries,
  reviews,
  reviewSyncState,
} from '../src/db/schema.js';
import {
  rescanReviewPage,
  ReviewSyncRangeOverflowError,
  syncReviewPages,
  upsertReviewsInRange,
} from '../src/db/review-sync-pages.js';
import {
  withWildberriesFeedbackCooldown,
  WildberriesFeedbackCooldownError,
} from '../src/db/wildberries-feedback-cooldown.js';
import type { FeedbackDraftsService } from '../src/feedback-drafts/feedback-drafts.service.js';
import { toReviewDraftInputs } from '../src/feedback-drafts/review-draft-inputs.js';
import { ReviewDraftWorker } from '../src/feedback-drafts/review-draft-worker.js';
import { ReviewInboxController } from '../src/review-inbox/review-inbox.controller.js';
import { ReviewInboxService } from '../src/review-inbox/review-inbox.service.js';
import { ReviewSyncScheduler } from '../src/review-sync.scheduler.js';
import { FeedbacksController } from '../src/wildberries/feedbacks.controller.js';
import { ReviewRepliesService } from '../src/wildberries/review-replies.service.js';
import { WildberriesService } from '../src/wildberries/wildberries.service.js';

const testDatabaseUrl = process.env.WB_TEST_DATABASE_URL;
const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));

function rateLimited(retryAfterSeconds?: number) {
  return new ServiceUnavailableException({
    code: 'WB_RATE_LIMITED',
    retryAfterSeconds,
  });
}

describe.skipIf(!testDatabaseUrl)('Wildberries background review sync', () => {
  let pool: Pool;

  beforeAll(async () => {
    // WB_TEST_DATABASE_URL points to a disposable database for the migrations.
    pool = new Pool({ connectionString: testDatabaseUrl });
    await migrate(drizzle(pool), { migrationsFolder });
  }, 15_000);

  afterAll(async () => {
    await pool?.end();
  });

  it('waits for the first primary sync before opening a rescan', async () => {
    const { openReviewRescanWindow } =
      await import('../src/db/review-rescan-window.js');
    const sellerId = randomUUID();
    const db = drizzle(pool);
    await db.insert(reviewSyncState).values({
      sellerId,
      scannedThroughS: 1_795_000_000,
      activeWindowEndS: 1_795_000_100,
    });

    await expect(openReviewRescanWindow(db, sellerId, 7)).resolves.toBeNull();
  });

  it('waits for the primary checkpoint to enter the current lookback', async () => {
    const { openReviewRescanWindow } =
      await import('../src/db/review-rescan-window.js');
    const sellerId = randomUUID();
    const db = drizzle(pool);
    const nowS = Math.floor(Date.now() / 1_000);
    await db.insert(reviewSyncState).values({
      sellerId,
      scannedThroughS: nowS - 8 * 86_400,
      lastSuccessAt: new Date(),
    });

    await expect(openReviewRescanWindow(db, sellerId, 7)).resolves.toBeNull();
  });

  it('resumes the saved rescan across connections and schedules the next sweep on completion', async () => {
    const { openReviewRescanWindow, saveReviewRescanProgress } =
      await import('../src/db/review-rescan-window.js');
    const sellerId = randomUUID();
    const nowS = 1_795_000_000;
    const dateTo = nowS - 7_200;
    const dateFrom = nowS - 7 * 86_400;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(nowS * 1_000);
    onTestFinished(() => clock.mockRestore());
    const db = drizzle(pool);
    await db.insert(reviewSyncState).values({
      sellerId,
      scannedThroughS: dateTo,
      activeWindowEndS: dateTo + 100,
      lastSuccessAt: new Date(),
    });

    const [sweep, concurrentSweep] = await Promise.all([
      openReviewRescanWindow(db, sellerId, 7),
      openReviewRescanWindow(db, sellerId, 7),
    ]);
    if (!sweep) throw new Error('Expected a rescan to open.');
    expect(concurrentSweep).toEqual(sweep);
    expect(sweep).toMatchObject({ dateFrom, dateTo });
    expect(sweep.pendingRanges).toHaveLength(7);
    expect(sweep.pendingRanges[0]).toEqual({
      dateFrom,
      dateTo: dateFrom + 86_400,
      take: 100,
    });
    expect(sweep.pendingRanges.at(-1)).toEqual({
      dateFrom: nowS - 86_400,
      dateTo,
      take: 100,
    });

    const remaining = sweep.pendingRanges.slice(1);
    await saveReviewRescanProgress(db, sellerId, sweep, remaining, 360);
    const newDateTo = dateTo + 3_600;
    await pool.query(
      'update review_sync_state set scanned_through_s = $1, active_window_end_s = null where seller_id = $2',
      [newDateTo, sellerId],
    );

    const restarted = new Pool({ connectionString: testDatabaseUrl });
    try {
      const restartedDb = drizzle(restarted);
      const resumed = await openReviewRescanWindow(restartedDb, sellerId, 1);
      expect(resumed).toEqual({ ...sweep, pendingRanges: remaining });
      if (!resumed) throw new Error('Expected the saved sweep to resume.');
      await expect(
        saveReviewRescanProgress(db, sellerId, sweep, [], 360),
      ).rejects.toThrow(/checkpoint changed/);
      await saveReviewRescanProgress(restartedDb, sellerId, resumed, [], 360);
    } finally {
      await restarted.end();
    }

    const { rows } = await pool.query(
      `select active_sweep,
              extract(epoch from next_run_at - last_success_at)::integer as delay_seconds
       from review_rescan_state where seller_id = $1`,
      [sellerId],
    );
    expect(rows).toEqual([{ active_sweep: null, delay_seconds: 21_600 }]);
    await expect(openReviewRescanWindow(db, sellerId, 1)).resolves.toBeNull();
    const { rows: primary } = await pool.query(
      'select scanned_through_s from review_sync_state where seller_id = $1',
      [sellerId],
    );
    expect(primary).toEqual([{ scanned_through_s: String(newDateTo) }]);

    await pool.query(
      'update review_rescan_state set next_run_at = now() where seller_id = $1',
      [sellerId],
    );
    const next = await openReviewRescanWindow(db, sellerId, 1);
    expect(next).toMatchObject({ dateFrom: nowS - 86_400, dateTo: newDateTo });
    expect(next?.id).not.toBe(sweep.id);
  });

  it('shows a review recovered beyond the live window and preserves its draft across sweeps', async () => {
    const sellerId = randomUUID();
    const nowS = 1_795_000_000;
    const dayS = 86_400;
    const createdS = nowS - 4 * dayS + 3_600;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(nowS * 1_000);
    onTestFinished(() => clock.mockRestore());
    const review = {
      id: 'late-review',
      createdDate: new Date(createdS * 1_000).toISOString(),
      productValuation: 5,
    };
    const listUnansweredFeedbacksInWindow = vi.fn<
      WildberriesService['listUnansweredFeedbacksInWindow']
    >(async ({ dateFrom, dateTo }) => ({
      countUnanswered: 1,
      countArchive: 0,
      feedbacks: dateFrom < createdS && dateTo > createdS ? [review] : [],
    }));
    const wildberries = { listUnansweredFeedbacksInWindow };
    const db = drizzle(pool);
    await db.insert(reviewSyncState).values({
      sellerId,
      scannedThroughS: nowS - 60,
      lastSuccessAt: new Date(),
    });
    const fixture = await Test.createTestingModule({
      controllers: [ReviewInboxController],
      providers: [
        ReviewInboxService,
        {
          provide: ConfigService,
          useValue: new ConfigService<Env, true>({
            DATABASE_URL: testDatabaseUrl,
            WB_SELLER_ID: sellerId,
          }),
        },
      ],
    }).compile();
    const app = fixture.createNestApplication();
    onTestFinished(() => app.close());
    await app.init();
    const inbox = request(app.getHttpServer());

    await expect(
      syncReviewPages(pool, wildberries, sellerId),
    ).resolves.toMatchObject({ reviewsFetched: 0 });
    const beforeRescan = await inbox.get('/feedbacks/inbox').expect(200);
    expect(beforeRescan.body.feedbacks).toEqual([]);

    const options = { lookbackDays: 4, intervalMinutes: 360 };
    await expect(
      rescanReviewPage(pool, wildberries, sellerId, options),
    ).resolves.toMatchObject({ reviewsFetched: 1 });
    const afterRescan = await inbox.get('/feedbacks/inbox').expect(200);
    expect(afterRescan.body).toMatchObject({
      hasNext: false,
      feedbacks: [{ ...review, draft: { status: 'pending' } }],
    });

    const claim = await claimReviewDraft(db, sellerId);
    if (claim?.feedbackId !== review.id)
      throw new Error('Expected the recovered review to be claimed.');
    const draftText = 'Thanks for your review.';
    await expect(
      finishReviewDraft(db, claim, {
        status: 'ready',
        feedbackId: review.id,
        inputHash: claim.inputHash,
        text: draftText,
      }),
    ).resolves.toBe(true);

    for (let day = 1; day < options.lookbackDays; day++) {
      await rescanReviewPage(pool, wildberries, sellerId, options);
    }
    await pool.query(
      'update review_rescan_state set next_run_at = now() where seller_id = $1',
      [sellerId],
    );
    await expect(
      rescanReviewPage(pool, wildberries, sellerId, options),
    ).resolves.toMatchObject({ reviewsFetched: 1 });
    const afterRepeat = await inbox.get('/feedbacks/inbox').expect(200);
    expect(afterRepeat.body).toMatchObject({
      hasNext: false,
      feedbacks: [
        {
          ...review,
          reviewVersion: claim.inputHash,
          replyStatus: 'open',
          draft: { status: 'ready', text: draftText },
        },
      ],
    });
  });

  it('persists split ranges and resumes the same rescan request after a cooldown', async () => {
    const sellerId = randomUUID();
    const nowS = 1_795_000_000;
    const dateFrom = nowS - 86_400;
    const midpoint = nowS - 43_200;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(nowS * 1_000);
    onTestFinished(() => clock.mockRestore());
    await drizzle(pool).insert(reviewSyncState).values({
      sellerId,
      scannedThroughS: nowS,
      lastSuccessAt: new Date(),
    });
    const feedbacks = Array.from({ length: 100 }, (_, index) => ({
      id: `split-${index}`,
      productValuation: 5,
      createdDate: new Date(
        (midpoint + (index < 50 ? -1 : 0)) * 1_000,
      ).toISOString(),
    }));
    const page = (items: Feedback[]) => ({
      countUnanswered: 100,
      countArchive: 0,
      feedbacks: items,
    });
    const listUnansweredFeedbacksInWindow = vi
      .fn<WildberriesService['listUnansweredFeedbacksInWindow']>()
      .mockResolvedValueOnce(page(feedbacks))
      .mockRejectedValueOnce(rateLimited(90))
      .mockResolvedValueOnce(page(feedbacks.slice(0, 51)))
      .mockResolvedValueOnce(page(feedbacks.slice(49)));
    const wildberries = { listUnansweredFeedbacksInWindow };
    const options = { lookbackDays: 1, intervalMinutes: 360 };
    const loadSweep = async () => {
      const { rows } = await pool.query<{ active_sweep: unknown }>(
        'select active_sweep from review_rescan_state where seller_id = $1',
        [sellerId],
      );
      return rows[0]?.active_sweep;
    };

    await expect(
      rescanReviewPage(pool, wildberries, sellerId, options),
    ).resolves.toMatchObject({
      reviewsFetched: 0,
      sweepComplete: false,
    });
    expect(listUnansweredFeedbacksInWindow).toHaveBeenCalledTimes(1);
    const split = await loadSweep();
    expect(split).toMatchObject({
      pendingRanges: [
        { dateFrom, dateTo: midpoint, take: 100 },
        { dateFrom: midpoint, dateTo: nowS, take: 100 },
      ],
    });
    await expect(
      rescanReviewPage(pool, wildberries, sellerId, options),
    ).rejects.toBeInstanceOf(WildberriesFeedbackCooldownError);
    expect(await loadSweep()).toEqual(split);
    const restarted = new Pool({ connectionString: testDatabaseUrl });
    try {
      await expect(
        rescanReviewPage(restarted, wildberries, sellerId, options),
      ).rejects.toBeInstanceOf(WildberriesFeedbackCooldownError);
      expect(listUnansweredFeedbacksInWindow).toHaveBeenCalledTimes(2);
      await pool.query(
        'update wildberries_feedback_cooldowns set retry_not_before = now() where seller_id = $1',
        [sellerId],
      );
      await expect(
        rescanReviewPage(restarted, wildberries, sellerId, options),
      ).resolves.toMatchObject({
        reviewsFetched: 50,
        sweepComplete: false,
      });
      expect(listUnansweredFeedbacksInWindow.mock.calls[2]).toEqual(
        listUnansweredFeedbacksInWindow.mock.calls[1],
      );
      await expect(
        rescanReviewPage(restarted, wildberries, sellerId, options),
      ).resolves.toMatchObject({
        reviewsFetched: 50,
        sweepComplete: true,
      });
      expect(listUnansweredFeedbacksInWindow).toHaveBeenCalledTimes(4);
      expect(listUnansweredFeedbacksInWindow).toHaveBeenLastCalledWith({
        dateFrom: midpoint - 1,
        dateTo: nowS,
        take: 100,
        skip: 0,
      });
      expect(await loadSweep()).toBeNull();
    } finally {
      await restarted.end();
    }
  });

  it('uses idle scheduler ticks for one rescan request and prioritizes unfinished primary work', async () => {
    const sellerId = randomUUID();
    const nowS = 1_795_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(nowS * 1_000);
    onTestFinished(() => clock.mockRestore());
    await drizzle(pool)
      .insert(reviewSyncState)
      .values({
        sellerId,
        scannedThroughS: nowS - 60,
        lastSuccessAt: new Date(),
      });

    const listUnansweredFeedbacksInWindow = vi.fn<
      WildberriesService['listUnansweredFeedbacksInWindow']
    >(async () => ({ countUnanswered: 0, countArchive: 0, feedbacks: [] }));
    const reconcile = vi.fn(async () => {});
    const config = new ConfigService<Env, true>({
      DATABASE_URL: testDatabaseUrl,
      WB_SELLER_ID: sellerId,
      REVIEW_SYNC_INTERVAL_MINUTES: 15,
      REVIEW_RESCAN_LOOKBACK_DAYS: 2,
      REVIEW_RESCAN_INTERVAL_MINUTES: 1,
      REVIEW_RESCAN_REQUEST_INTERVAL_MINUTES: 3,
    });
    const moduleFixture = await Test.createTestingModule({
      providers: [
        {
          provide: WildberriesService,
          useValue: { listUnansweredFeedbacksInWindow },
        },
        { provide: ReviewRepliesService, useValue: { reconcile } },
      ],
    }).compile();
    onTestFinished(() => moduleFixture.close());
    const createScheduler = () =>
      new ReviewSyncScheduler(
        config,
        moduleFixture.get(WildberriesService),
        moduleFixture.get(ReviewRepliesService),
      );
    const scheduler = createScheduler();
    const restarted = createScheduler();
    onTestFinished(async () => {
      await Promise.all([
        scheduler.onApplicationShutdown(),
        restarted.onApplicationShutdown(),
      ]);
    });

    await scheduler.tick();
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(listUnansweredFeedbacksInWindow).toHaveBeenCalledExactlyOnceWith({
      dateFrom: nowS - 661,
      dateTo: nowS,
      take: 100,
      skip: 0,
    });

    await scheduler.tick();
    expect(listUnansweredFeedbacksInWindow).toHaveBeenCalledTimes(2);
    expect(listUnansweredFeedbacksInWindow).toHaveBeenLastCalledWith({
      dateFrom: nowS - 2 * 86_400 - 1,
      dateTo: nowS - 86_400,
      take: 100,
      skip: 0,
    });

    await restarted.tick();
    expect(listUnansweredFeedbacksInWindow).toHaveBeenCalledTimes(2);
    await pool.query(
      'update review_rescan_state set next_run_at = now() where seller_id = $1',
      [sellerId],
    );
    await pool.query(
      'update review_sync_state set active_window_end_s = $1 where seller_id = $2',
      [nowS + 60, sellerId],
    );
    await restarted.tick();
    expect(listUnansweredFeedbacksInWindow).toHaveBeenCalledTimes(2);

    await pool.query(
      'update review_sync_state set next_run_at = now() where seller_id = $1',
      [sellerId],
    );
    await restarted.tick();
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(listUnansweredFeedbacksInWindow).toHaveBeenCalledTimes(3);
    expect(listUnansweredFeedbacksInWindow).toHaveBeenLastCalledWith({
      dateFrom: nowS - 601,
      dateTo: nowS + 60,
      take: 100,
      skip: 0,
    });

    await restarted.tick();
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(listUnansweredFeedbacksInWindow).toHaveBeenCalledTimes(4);
    expect(listUnansweredFeedbacksInWindow).toHaveBeenLastCalledWith({
      dateFrom: nowS - 86_400 - 1,
      dateTo: nowS,
      take: 100,
      skip: 0,
    });
    const { rows } = await pool.query(
      `select next_run_at > last_success_at + interval '2 minutes' as request_spacing_preserved
       from review_rescan_state where seller_id = $1`,
      [sellerId],
    );
    expect(rows).toEqual([{ request_spacing_preserved: true }]);
  });

  it('defers a rescan while primary sync holds the seller lock', async () => {
    const sellerId = randomUUID();
    const nowS = Math.floor(Date.now() / 1_000);
    await drizzle(pool)
      .insert(reviewSyncState)
      .values({
        sellerId,
        scannedThroughS: nowS - 60,
        lastSuccessAt: new Date(),
      });
    const list = vi.fn<WildberriesService['listUnansweredFeedbacksInWindow']>();
    const rescanSource = { listUnansweredFeedbacksInWindow: list };
    const options = { lookbackDays: 1, intervalMinutes: 360 };
    await syncReviewPages(
      pool,
      {
        listUnansweredFeedbacksInWindow: async () => {
          await expect(
            rescanReviewPage(pool, rescanSource, sellerId, options),
          ).resolves.toBeNull();
          return { countUnanswered: 0, countArchive: 0, feedbacks: [] };
        },
      },
      sellerId,
    );
    expect(list).not.toHaveBeenCalled();
    const { rows } = await pool.query(
      'select seller_id from review_rescan_state where seller_id = $1',
      [sellerId],
    );
    expect(rows).toEqual([]);
  });

  it('waits for an existing seller cooldown before opening a rescan', async () => {
    const sellerId = randomUUID();
    await drizzle(pool)
      .insert(reviewSyncState)
      .values({
        sellerId,
        scannedThroughS: Math.floor(Date.now() / 1_000),
        lastSuccessAt: new Date(),
      });
    await pool.query(
      "insert into wildberries_feedback_cooldowns (seller_id, retry_not_before, fallback_seconds) values ($1, now() + interval '1 minute', 0)",
      [sellerId],
    );
    const list = vi.fn<WildberriesService['listUnansweredFeedbacksInWindow']>();
    await expect(
      rescanReviewPage(
        pool,
        { listUnansweredFeedbacksInWindow: list },
        sellerId,
        {
          lookbackDays: 1,
          intervalMinutes: 360,
        },
      ),
    ).rejects.toBeInstanceOf(WildberriesFeedbackCooldownError);
    expect(list).not.toHaveBeenCalled();
    const { rows } = await pool.query(
      'select seller_id from review_rescan_state where seller_id = $1',
      [sellerId],
    );
    expect(rows).toEqual([]);
  });

  it('rolls back review writes when the rescan checkpoint no longer matches', async () => {
    const sellerId = randomUUID();
    const nowS = Math.floor(Date.now() / 1_000);
    await drizzle(pool).insert(reviewSyncState).values({
      sellerId,
      scannedThroughS: nowS,
      lastSuccessAt: new Date(),
    });
    const listUnansweredFeedbacksInWindow = vi.fn<
      WildberriesService['listUnansweredFeedbacksInWindow']
    >(async () => {
      await pool.query(
        'update review_rescan_state set active_sweep = null where seller_id = $1',
        [sellerId],
      );
      return {
        countUnanswered: 1,
        countArchive: 0,
        feedbacks: [
          {
            id: 'late-review',
            createdDate: new Date((nowS - 3_600) * 1_000).toISOString(),
            productValuation: 5,
          },
        ],
      };
    });
    await expect(
      rescanReviewPage(pool, { listUnansweredFeedbacksInWindow }, sellerId, {
        lookbackDays: 1,
        intervalMinutes: 360,
      }),
    ).rejects.toThrow('The review rescan checkpoint changed.');
    const { rows } = await pool.query(
      'select feedback_id from reviews where seller_id = $1',
      [sellerId],
    );
    expect(rows).toEqual([]);
  });

  it('only attaches drafts matching the configured seller and current review inputs', async () => {
    const sellerId = randomUUID();
    const otherSellerId = randomUUID();
    const review = {
      id: 'matching-review',
      createdDate: '2026-11-01T10:00:00Z',
      productValuation: 5,
      text: 'Great fit',
    };
    const changed = { ...review, id: 'changed-review' };
    const foreign = { ...review, id: 'other-seller-review' };
    const range = { dateFrom: 0, dateTo: 2_000_000_000 };
    const db = drizzle(pool);
    await upsertReviewsInRange(db, sellerId, range, [review, changed]);
    await upsertReviewsInRange(db, otherSellerId, range, [review, foreign]);
    await pool.query(
      "update reviews set draft_status = 'ready', draft_text = $1 where seller_id = $2",
      ['Thank you for your feedback.', sellerId],
    );
    await pool.query(
      "update reviews set draft_status = 'ready', draft_text = $1 where seller_id = $2",
      ['A draft for another seller.', otherSellerId],
    );

    const editedReview = {
      ...changed,
      text: 'The fit was worse than expected.',
    };
    let signalSending!: () => void;
    let releaseSend!: () => void;
    const sending = new Promise<void>((resolve) => {
      signalSending = resolve;
    });
    const canFinishSend = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    const answerFeedback = vi.fn<WildberriesService['answerFeedback']>(
      async (id) => {
        if (id !== review.id) {
          throw new BadGatewayException({ code: 'WB_SUBMISSION_UNKNOWN' });
        }
        signalSending();
        await canFinishSend;
        return { status: 'submitted' };
      },
    );
    const config = new ConfigService<Env, true>({
      DATABASE_URL: testDatabaseUrl,
      WB_SELLER_ID: sellerId,
      REVIEW_SYNC_INTERVAL_MINUTES: 15,
      REVIEW_REPLY_APPROVALS_ENABLED: true,
    });
    const moduleFixture = await Test.createTestingModule({
      controllers: [FeedbacksController],
      providers: [
        ReviewInboxService,
        ReviewRepliesService,
        {
          provide: ConfigService,
          useValue: config,
        },
        {
          provide: WildberriesService,
          useValue: {
            listUnansweredFeedbacks: () =>
              Promise.resolve({
                countUnanswered: 3,
                countArchive: 0,
                feedbacks: [review, editedReview, foreign],
              }),
            listUnansweredFeedbacksInWindow: () =>
              Promise.resolve({
                countUnanswered: 0,
                countArchive: 0,
                feedbacks: [],
              }),
            answerFeedback,
            getFeedbackForDraft: (id: string) =>
              Promise.resolve({
                ...(id === review.id ? review : foreign),
                answer: null,
              }),
            getFeedbackAnswer: (id: string) =>
              Promise.resolve({
                id,
                answer:
                  id === foreign.id
                    ? null
                    : { text: 'A reply on Wildberries.', state: 'published' },
              }),
          },
        },
      ],
    }).compile();
    const app = moduleFixture.createNestApplication();
    try {
      await app.init();
      const view = await request(app.getHttpServer())
        .get('/feedbacks')
        .expect('Cache-Control', 'no-store')
        .expect(200);
      const version = view.body.feedbacks[0].reviewVersion as string;
      expect(view.body).toMatchObject({
        countUnanswered: 3,
        countArchive: 0,
        hasNext: false,
        feedbacks: [
          {
            ...review,
            reviewVersion: expect.stringMatching(/^[a-f0-9]{64}$/),
            savedDraft: 'Thank you for your feedback.',
          },
          editedReview,
          foreign,
        ],
      });
      await request(app.getHttpServer())
        .post(`/feedbacks/${review.id}/answer`)
        .send({ text: 'Thank you.', reviewVersion: '0'.repeat(64) })
        .expect(409)
        .expect(({ body }) => expect(body.code).toBe('WB_REVIEW_CHANGED'));
      expect(answerFeedback).not.toHaveBeenCalled();

      await pool.query(
        "update reviews set draft_status = 'pending', draft_text = null where seller_id = $1 and feedback_id = $2",
        [sellerId, review.id],
      );
      const claim = await claimReviewDraft(db, sellerId);
      expect(claim?.feedbackId).toBe(review.id);
      const firstSend = request(app.getHttpServer())
        .post(`/feedbacks/${review.id}/answer`)
        .send({ text: 'Thank you.', reviewVersion: version })
        .then((response) => response);
      await Promise.race([sending, firstSend]);
      try {
        await request(app.getHttpServer())
          .post(`/feedbacks/${review.id}/answer`)
          .send({ text: 'Duplicate concurrent reply.' })
          .expect(409);
        await request(app.getHttpServer())
          .post(`/feedbacks/${review.id}/answer/approve`)
          .send({
            approvalId: randomUUID(),
            text: 'Thank you.',
            reviewVersion: version,
          })
          .expect(409)
          .expect(({ body }) =>
            expect(body.code).toBe('WB_REPLY_CHECK_REQUIRED'),
          );
        expect(answerFeedback).toHaveBeenCalledTimes(1);
        await expect(
          finishReviewDraft(db, claim!, {
            status: 'ready',
            feedbackId: review.id,
            inputHash: claim!.inputHash,
            text: 'This draft completed after the send started.',
          }),
        ).resolves.toBe(false);
      } finally {
        releaseSend();
        const response = await firstSend;
        expect(response.status).toBe(200);
        expect(response.body).toEqual({ status: 'submitted' });
      }
      await request(app.getHttpServer())
        .post(`/feedbacks/${foreign.id}/answer`)
        .send({ text: 'Thank you.' })
        .expect(502);
      const afterSending = await request(app.getHttpServer())
        .get('/feedbacks')
        .expect(200);
      expect(afterSending.body).toMatchObject({
        feedbacks: [
          { id: editedReview.id },
          { id: foreign.id, replyStatus: 'needs_check' },
        ],
      });
      const firstPage = await request(app.getHttpServer())
        .get('/feedbacks?take=1')
        .expect(200);
      expect(firstPage.body).toMatchObject({
        feedbacks: [{ id: editedReview.id }],
        hasNext: true,
      });
      const secondPage = await request(app.getHttpServer())
        .get('/feedbacks?take=1&skip=1')
        .expect(200);
      expect(secondPage.body).toMatchObject({
        feedbacks: [{ id: foreign.id }],
        hasNext: false,
      });

      await request(app.getHttpServer())
        .post(`/feedbacks/${review.id}/answer`)
        .send({ text: 'A second reply.' })
        .expect(409);
      await request(app.getHttpServer())
        .post(`/feedbacks/${foreign.id}/answer`)
        .send({ text: 'A second reply.' })
        .expect(409);
      const earlyCheck = await request(app.getHttpServer())
        .get(`/feedbacks/${foreign.id}/answer`)
        .expect(200);
      expect(earlyCheck.body).toMatchObject({
        answer: null,
        replyStatus: 'needs_check',
      });
      await pool.query(
        'update review_reply_states set check_not_before = now() where seller_id = $1 and feedback_id = $2',
        [sellerId, foreign.id],
      );
      const checked = await request(app.getHttpServer())
        .get(`/feedbacks/${foreign.id}/answer`)
        .expect(200);
      expect(checked.body).toMatchObject({ answer: null, replyStatus: 'open' });

      const scheduler = new ReviewSyncScheduler(
        config,
        app.get(WildberriesService),
        app.get(ReviewRepliesService),
      );
      try {
        await scheduler.tick();
      } finally {
        await scheduler.onApplicationShutdown();
      }
      const reconciled = await request(app.getHttpServer())
        .get('/feedbacks')
        .expect(200);
      expect(reconciled.body).toMatchObject({
        feedbacks: [{ id: foreign.id, replyStatus: 'open' }],
      });
      const storedInbox = await app
        .get(ReviewInboxService)
        .list({ take: 50, skip: 0 });
      expect(storedInbox.feedbacks).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('persists seller-scoped approvals and prevents duplicate or concurrent sends', async () => {
    const sellerId = randomUUID();
    const db = drizzle(pool);
    const reviewVersion = 'a'.repeat(64);
    const approvalId = randomUUID();
    const text = 'Thank you for sharing your experience.';
    const review = {
      sellerId,
      rating: 5,
      createdAt: new Date(),
      inputHash: reviewVersion,
    };
    await db.insert(reviews).values([
      { ...review, feedbackId: 'approvable-review' },
      { ...review, feedbackId: 'manual-review' },
      { ...review, feedbackId: 'foreign-review', sellerId: randomUUID() },
    ]);
    const getFeedbackForDraft = vi.fn();
    const answerFeedback = vi.fn();
    const fixture = await Test.createTestingModule({
      controllers: [FeedbacksController, ReviewInboxController],
      providers: [
        ReviewInboxService,
        ReviewRepliesService,
        {
          provide: ConfigService,
          useValue: new ConfigService<Env, true>({
            DATABASE_URL: testDatabaseUrl,
            WB_SELLER_ID: sellerId,
            REVIEW_REPLY_APPROVALS_ENABLED: true,
          }),
        },
        {
          provide: WildberriesService,
          useValue: {
            getFeedbackForDraft,
            answerFeedback,
            listUnansweredFeedbacks: () =>
              Promise.resolve({
                countUnanswered: 1,
                countArchive: 0,
                feedbacks: [
                  {
                    id: 'approvable-review',
                    productValuation: review.rating,
                    createdDate: review.createdAt.toISOString(),
                  },
                ],
              }),
          },
        },
      ],
    }).compile();
    const app = fixture.createNestApplication();
    onTestFinished(() => app.close());
    await app.init();
    const api = request(app.getHttpServer());
    const approvedBody = { approvalId, reviewVersion, text };
    const approve = (feedbackId: string) =>
      api.post(`/feedbacks/${feedbackId}/answer/approve`);

    await approve('foreign-review').send(approvedBody).expect(404);
    await approve('approvable-review').send({ approvalId, text }).expect(400);
    const stale = await approve('approvable-review')
      .send({ ...approvedBody, reviewVersion: 'b'.repeat(64) })
      .expect(409);
    expect(stale.body.code).toBe('WB_REVIEW_CHANGED');

    await Promise.all([
      approve('approvable-review')
        .send(approvedBody)
        .expect(202, { deliveryId: approvalId }),
      approve('approvable-review')
        .send(approvedBody)
        .expect(202, { deliveryId: approvalId }),
    ]);
    const changed = await approve('approvable-review')
      .send({ ...approvedBody, text: 'Another reply.' })
      .expect(409);
    expect(changed.body.code).toBe('WB_REPLY_APPROVAL_CONFLICT');
    const duplicate = await approve('approvable-review')
      .send({ ...approvedBody, approvalId: randomUUID() })
      .expect(409);
    expect(duplicate.body.code).toBe('WB_REPLY_ALREADY_QUEUED');
    const manual = await api
      .post('/feedbacks/approvable-review/answer')
      .send({ text, reviewVersion })
      .expect(409);
    expect(manual.body.code).toBe('WB_REPLY_ALREADY_QUEUED');

    const reused = await approve('manual-review')
      .send(approvedBody)
      .expect(409);
    expect(reused.body.code).toBe('WB_REPLY_APPROVAL_CONFLICT');
    for (const path of ['/feedbacks/inbox', '/feedbacks']) {
      const { body } = await api.get(path).expect(200);
      expect(body.feedbacks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'approvable-review',
            replyStatus: 'queued',
          }),
        ]),
      );
    }

    await pool.query(
      'update reviews set input_hash = $1 where seller_id = $2 and feedback_id = $3',
      ['b'.repeat(64), sellerId, 'approvable-review'],
    );
    await approve('approvable-review')
      .send(approvedBody)
      .expect(202, { deliveryId: approvalId });

    const { rows } = await pool.query(
      'select * from review_reply_deliveries where seller_id = $1',
      [sellerId],
    );
    expect(rows).toEqual([
      {
        seller_id: sellerId,
        feedback_id: 'approvable-review',
        approval_id: approvalId,
        approved_text: text,
        review_version: reviewVersion,
        approved_at: expect.any(Date),
        completed_at: null,
        lease_token: null,
        lease_expires_at: null,
        post_started_at: null,
      },
    ]);
    await pool.query(
      'update review_reply_deliveries set completed_at = now() where seller_id = $1 and approval_id = $2',
      [sellerId, approvalId],
    );
    const inbox = await api.get('/feedbacks/inbox').expect(200);
    expect(inbox.body.feedbacks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'approvable-review',
          replyStatus: 'open',
        }),
      ]),
    );
    expect(getFeedbackForDraft).not.toHaveBeenCalled();
    expect(answerFeedback).not.toHaveBeenCalled();
  });

  it('reclaims only unstarted deliveries and commits one POST start before sending', async () => {
    const sellerId = randomUUID();
    const approvalId = randomUUID();
    const db = drizzle(pool);
    const liveReview = {
      id: 'approved-review',
      productValuation: 5,
      createdDate: new Date().toISOString(),
      answer: null,
    };
    const reviewVersion = toReviewDraftInputs(liveReview).inputHash;
    const text = 'Thank you for your review.';
    await db.insert(reviews).values({
      sellerId,
      feedbackId: liveReview.id,
      createdAt: new Date(liveReview.createdDate),
      rating: liveReview.productValuation,
      inputHash: reviewVersion,
    });

    const deliveryKey = and(
      eq(reviewReplyDeliveries.sellerId, sellerId),
      eq(reviewReplyDeliveries.approvalId, approvalId),
    );
    const expireLease = () =>
      db
        .update(reviewReplyDeliveries)
        .set({ leaseExpiresAt: sql`clock_timestamp() - interval '1 second'` })
        .where(deliveryKey);
    const answerFeedback = vi.fn<WildberriesService['answerFeedback']>(
      async () => {
        const [delivery] = await db
          .select()
          .from(reviewReplyDeliveries)
          .where(deliveryKey);
        if (!delivery?.postStartedAt || !delivery.leaseExpiresAt) {
          throw new Error(
            'Expected the POST start and renewed lease to be committed.',
          );
        }
        expect(
          delivery.leaseExpiresAt.getTime() - delivery.postStartedAt.getTime(),
        ).toBeGreaterThanOrEqual(59_000);
        return { status: 'submitted' };
      },
    );
    const fixture = await Test.createTestingModule({
      providers: [
        ReviewInboxService,
        ReviewRepliesService,
        {
          provide: ConfigService,
          useValue: new ConfigService<Env, true>({
            DATABASE_URL: testDatabaseUrl,
            WB_SELLER_ID: sellerId,
            REVIEW_REPLY_APPROVALS_ENABLED: true,
          }),
        },
        {
          provide: WildberriesService,
          useValue: {
            getFeedbackForDraft: async () => liveReview,
            answerFeedback,
          },
        },
      ],
    }).compile();
    const app = fixture.createNestApplication();
    onTestFinished(() => app.close());
    await app.init();
    const replies = app.get(ReviewRepliesService);
    await replies.approve(liveReview.id, { approvalId, reviewVersion, text });

    const inbox = app.get(ReviewInboxService);
    const expectInboxStatus = async (replyStatus: ReviewReplyStatus) => {
      const [stored, live] = await Promise.all([
        inbox.list({ take: 1, skip: 0 }),
        inbox.withInboxDetails([liveReview]),
      ]);
      const expected = [{ id: liveReview.id, replyStatus }];
      expect(stored.feedbacks).toMatchObject(expected);
      expect(live).toMatchObject(expected);
    };

    const claims = await Promise.all([
      claimReviewReplyDelivery(db, sellerId),
      claimReviewReplyDelivery(db, sellerId),
    ]);
    expect(claims.filter((claim) => claim !== null)).toHaveLength(1);
    const original = claims[0] ?? claims[1];
    if (!original) throw new Error('Expected a worker to claim the approval.');
    await expectInboxStatus('queued');

    await expireLease();
    await expect(
      markReviewReplyPostStarted(db, original, original.leaseToken),
    ).resolves.toBe(false);
    const claim = await claimReviewReplyDelivery(db, sellerId);
    if (!claim)
      throw new Error('Expected the expired delivery to be reclaimed.');
    expect(claim.approvalId).toBe(original.approvalId);
    expect(claim.leaseToken).not.toBe(original.leaseToken);
    await expect(
      markReviewReplyPostStarted(db, original, original.leaseToken),
    ).resolves.toBe(false);
    await expect(
      markReviewReplyPostStarted(
        db,
        { ...claim, approvedText: 'Unapproved text.' },
        claim.leaseToken,
      ),
    ).resolves.toBe(false);

    await db
      .update(reviewReplyDeliveries)
      .set({ leaseExpiresAt: sql`clock_timestamp() + interval '15 seconds'` })
      .where(deliveryKey);
    const send = () =>
      replies.sendApprovedReply(claim, (approval) =>
        markReviewReplyPostStarted(db, approval, claim.leaseToken),
      );
    const outcomes = await Promise.all([send(), send()]);
    expect(outcomes.map(({ status }) => status).sort()).toEqual([
      'claim_lost',
      'submitted',
    ]);
    expect(answerFeedback).toHaveBeenCalledExactlyOnceWith(liveReview.id, {
      text,
    });

    await expectInboxStatus('sending');
    await expireLease();
    await expect(claimReviewReplyDelivery(db, sellerId)).resolves.toBeNull();
    await expectInboxStatus('awaiting_confirmation');
  });

  it('backfills legacy skipped reviews as answered for their seller', async () => {
    const sellerId = randomUUID();
    const db = drizzle(pool);
    await db.insert(reviews).values([
      {
        sellerId,
        feedbackId: 'legacy-answered',
        createdAt: new Date(),
        rating: 5,
        inputHash: 'old-hash',
        draftStatus: 'skipped',
      },
      {
        sellerId,
        feedbackId: 'legacy-open',
        createdAt: new Date(),
        rating: 5,
        inputHash: 'new-hash',
      },
    ]);
    const migration = await readFile(
      new URL('../drizzle/0005_review_reply_states.sql', import.meta.url),
      'utf8',
    );
    await pool.query(migration.split('--> statement-breakpoint').at(-1)!);
    const { rows } = await pool.query(
      'select feedback_id, status from review_reply_states where seller_id = $1',
      [sellerId],
    );
    expect(rows).toEqual([
      { feedback_id: 'legacy-answered', status: 'answered' },
    ]);
  });

  it('returns paginated reviews and saved drafts scoped to the configured seller', async () => {
    const sellerId = randomUUID();
    const otherSellerId = randomUUID();
    const createdAt = new Date('2026-11-01T10:00:00Z');
    const older = new Date('2026-10-25T10:00:00Z');
    const lastSuccessAt = new Date('2026-11-20T10:00:00Z');
    const db = drizzle(pool);
    await db.insert(reviews).values([
      {
        sellerId,
        feedbackId: 'review-a',
        createdAt,
        inputHash: 'version-a',
        rating: 4,
        reviewText: 'Good fit',
        productNmId: 123,
        productName: 'Shirt',
        productSize: 'M',
        draftStatus: 'ready',
        draftText: 'Thank you for your review.',
      },
      {
        sellerId,
        feedbackId: 'review-z',
        createdAt,
        inputHash: 'version-z',
        rating: 5,
      },
      {
        sellerId,
        feedbackId: 'older-review',
        createdAt: older,
        inputHash: 'version-older',
        rating: 3,
      },
      {
        sellerId,
        feedbackId: 'answered-review',
        createdAt: lastSuccessAt,
        inputHash: 'version-answered',
        rating: 5,
        draftStatus: 'skipped',
      },
      {
        sellerId: otherSellerId,
        feedbackId: 'review-a',
        createdAt: lastSuccessAt,
        inputHash: 'version-other',
        rating: 5,
        draftStatus: 'ready',
        draftText: 'A draft belonging to another seller.',
      },
    ]);
    vi.stubEnv('WB_API_KEY', 'test-wb-api-key');
    vi.stubEnv('OPENAI_API_KEY', 'test-openai-api-key');
    vi.stubEnv('OPENAI_REPLY_MODEL', 'test-reply-model');
    vi.stubEnv('REVIEW_SYNC_INTERVAL_MINUTES', undefined);
    const { AppModule } = await import('../src/app.module.js');
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ConfigService)
      .useValue(
        new ConfigService<Env, true>({
          DATABASE_URL: testDatabaseUrl,
          WB_SELLER_ID: sellerId,
          REVIEW_DRAFT_WORKER_ENABLED: false,
        }),
      )
      .compile();
    const app = moduleFixture.createNestApplication();

    try {
      await app.init();
      const inbox = request(app.getHttpServer());
      const beforeSync = await inbox.get('/feedbacks/inbox?take=1').expect(200);
      expect(beforeSync.body).toMatchObject({ lastSuccessAt: null });

      await db.insert(reviewSyncState).values({
        sellerId,
        scannedThroughS: lastSuccessAt.getTime() / 1_000,
        lastSuccessAt,
      });
      const first = await inbox
        .get('/feedbacks/inbox?take=2')
        .expect('Cache-Control', 'no-store')
        .expect(200);
      expect(first.body).toMatchObject({
        lastSuccessAt: '2026-11-20T10:00:00.000Z',
        hasNext: true,
        feedbacks: [
          { id: 'review-z', draft: { status: 'pending' } },
          {
            id: 'review-a',
            createdDate: '2026-11-01T10:00:00.000Z',
            text: 'Good fit',
            productValuation: 4,
            productDetails: { nmId: 123, productName: 'Shirt', size: 'M' },
            reviewVersion: 'version-a',
            draft: { status: 'ready', text: 'Thank you for your review.' },
          },
        ],
      });
      const second = await inbox
        .get('/feedbacks/inbox?take=2&skip=2')
        .expect(200);
      expect(second.body).toMatchObject({
        hasNext: false,
        feedbacks: [{ id: 'older-review' }],
      });
      await inbox
        .get('/feedbacks/inbox')
        .query({ sellerId: otherSellerId })
        .expect(400);
    } finally {
      await app.close();
      vi.unstubAllEnvs();
    }
  });

  it('preserves reviews at the split boundary when an earlier review is answered', async () => {
    const sellerId = randomUUID();
    const from = 1_790_000_000;
    const to = from + 100;
    const midpoint = from + 50;
    await pool.query(
      'insert into review_sync_state (seller_id, scanned_through_s, active_window_end_s) values ($1, $2, $3)',
      [sellerId, from, to],
    );
    const review = (id: string, createdAtMs: number): Feedback => ({
      id,
      productValuation: 5,
      createdDate: new Date(createdAtMs).toISOString(),
    });
    const items = [
      review('older', (from + 1) * 1_000),
      review('boundary', midpoint * 1_000),
      ...Array.from({ length: 100 }, (_, index) =>
        review(
          `recent-${index}`,
          (midpoint + (index < 40 ? -1 : 1)) * 1_000 + index,
        ),
      ),
    ];
    let unanswered = items;
    const listUnansweredFeedbacksInWindow = vi.fn<
      WildberriesService['listUnansweredFeedbacksInWindow']
    >(async ({ dateFrom, dateTo, take = 50, skip = 0 }) => {
      const feedbacks = unanswered
        .filter(({ createdDate }) => {
          const seconds = Date.parse(createdDate) / 1_000;
          return seconds > dateFrom && seconds < dateTo;
        })
        .sort((a, b) => Date.parse(b.createdDate) - Date.parse(a.createdDate))
        .slice(skip, skip + take);
      unanswered = items.filter(({ id }) => id !== 'recent-99');
      return {
        countUnanswered: unanswered.length,
        countArchive: 1,
        feedbacks,
      };
    });

    await syncReviewPages(pool, { listUnansweredFeedbacksInWindow }, sellerId);

    const { rows } = await pool.query<{ feedback_id: string }>(
      'select feedback_id from reviews where seller_id = $1',
      [sellerId],
    );
    expect(rows.map(({ feedback_id }) => feedback_id).sort()).toEqual(
      unanswered.map(({ id }) => id).sort(),
    );
    expect(
      listUnansweredFeedbacksInWindow.mock.calls.map(([query]) => query.skip),
    ).toEqual([0, 0, 0]);
  });

  it.each([4_999, 5_000])(
    'handles a one-second range with %i reviews',
    async (count) => {
      const sellerId = randomUUID();
      const from = 1_790_000_000;
      await pool.query(
        'insert into review_sync_state (seller_id, scanned_through_s, active_window_end_s) values ($1, $2, $3)',
        [sellerId, from, from + 1],
      );
      const items = Array.from({ length: count }, (_, index) => ({
        id: `review-${index}`,
        productValuation: 5,
        createdDate: new Date(from * 1_000 + 10).toISOString(),
      }));
      const listUnansweredFeedbacksInWindow = vi.fn<
        WildberriesService['listUnansweredFeedbacksInWindow']
      >(async ({ take = 50 }) => ({
        countUnanswered: count,
        countArchive: 0,
        feedbacks: items.slice(0, take),
      }));
      const sync = syncReviewPages(
        pool,
        { listUnansweredFeedbacksInWindow },
        sellerId,
      );

      if (count < 5_000) {
        await expect(sync).resolves.toMatchObject({ reviewsFetched: count });
      } else {
        await expect(sync).rejects.toBeInstanceOf(ReviewSyncRangeOverflowError);
        const { rows } = await pool.query(
          'select scanned_through_s, active_window_end_s, pending_ranges from review_sync_state where seller_id = $1',
          [sellerId],
        );
        expect(rows[0]).toEqual({
          scanned_through_s: String(from),
          active_window_end_s: String(from + 1),
          pending_ranges: [{ dateFrom: from, dateTo: from + 1, take: 5_000 }],
        });
      }
      expect(listUnansweredFeedbacksInWindow.mock.calls).toEqual([
        [{ dateFrom: from - 1, dateTo: from + 1, skip: 0, take: 100 }],
        [{ dateFrom: from - 1, dateTo: from + 1, skip: 0, take: 5_000 }],
      ]);
    },
  );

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
        .mockResolvedValueOnce({
          countUnanswered: 0,
          countArchive: 0,
          feedbacks: [],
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
      3,
    );

    const readCheckpoint = async (client: Pool) => {
      const { rows } = await client.query<{
        scanned_through_s: string;
        active_window_end_s: string | null;
        pending_ranges: unknown[];
        last_success_at: Date | null;
        next_run_at: Date | null;
      }>(
        'select scanned_through_s, active_window_end_s, pending_ranges, last_success_at, next_run_at from review_sync_state where seller_id = $1',
        [sellerId],
      );
      return rows[0]!;
    };
    const checkpoint = await readCheckpoint(pool);
    expect(checkpoint.last_success_at).toBeNull();
    expect(checkpoint.active_window_end_s).not.toBeNull();
    expect(checkpoint.pending_ranges).toHaveLength(1);

    const newClient = new Pool({ connectionString: testDatabaseUrl });
    try {
      await expect(
        syncReviewPages(newClient, wildberries, sellerId),
      ).rejects.toMatchObject({
        name: 'WildberriesFeedbackCooldownError',
      });
      expect(wildberries.listUnansweredFeedbacksInWindow).toHaveBeenCalledTimes(
        3,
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
    expect(wildberries.listUnansweredFeedbacksInWindow).toHaveBeenCalledTimes(
      4,
    );
    expect(wildberries.listUnansweredFeedbacksInWindow.mock.calls[3]).toEqual(
      wildberries.listUnansweredFeedbacksInWindow.mock.calls[2],
    );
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
    await upsertReviewsInRange(
      drizzle(pool),
      sellerId,
      { dateFrom: 0, dateTo: Math.floor(Date.now() / 1_000) + 1 },
      [
        {
          id: 'review',
          createdDate: new Date().toISOString(),
          productValuation: 5,
        },
      ],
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
