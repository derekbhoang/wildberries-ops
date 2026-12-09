import { randomUUID } from 'node:crypto';
import type {
  FeedbackAnswerStatus,
  FeedbackReplyApproval,
  TrackedFeedbackAnswerStatus,
} from '@wildberries-ops/contracts';
import { and, eq, gt, isNull, ne, notExists, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { reviewReplyDeliveries, reviewReplyStates, reviews } from './schema.js';
import {
  withWildberriesFeedbackCooldown,
  WildberriesFeedbackCooldownError,
} from './wildberries-feedback-cooldown.js';

type ReplyState = typeof reviewReplyStates.$inferSelect;
type ReplyDb = Pick<
  NodePgDatabase,
  'select' | 'insert' | 'update' | 'transaction' | 'execute'
>;
type ReviewKey = Pick<ReplyState, 'sellerId' | 'feedbackId'>;

type ReviewReplyDelivery = Pick<
  typeof reviewReplyDeliveries.$inferSelect,
  'sellerId' | 'approvalId' | 'feedbackId' | 'reviewVersion' | 'approvedText'
>;

const deliveryLeaseDeadline = sql`clock_timestamp() + interval '60 seconds'`;

const reviewKeyColumns = [
  reviewReplyStates.sellerId,
  reviewReplyStates.feedbackId,
] as const;
const replyCheckDelay = sql`clock_timestamp() + interval '60 seconds'`;
const now = sql`clock_timestamp()`;

function replyKey({ sellerId, feedbackId }: ReviewKey) {
  return and(
    eq(reviewReplyStates.sellerId, sellerId),
    eq(reviewReplyStates.feedbackId, feedbackId),
  );
}

async function lockReview(
  db: Pick<NodePgDatabase, 'select'>,
  { sellerId, feedbackId }: ReviewKey,
) {
  const [review] = await db
    .select({ inputHash: reviews.inputHash, draftStatus: reviews.draftStatus })
    .from(reviews)
    .where(
      and(eq(reviews.sellerId, sellerId), eq(reviews.feedbackId, feedbackId)),
    )
    .for('update');
  return review;
}

async function lockReviewForSend(
  db: Pick<ReplyDb, 'execute' | 'select'>,
  key: ReviewKey,
) {
  // A manual send can start before sync has inserted the review row.
  const lockKey = JSON.stringify([
    'review-reply',
    key.sellerId,
    key.feedbackId,
  ]);
  await db.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`,
  );
  return lockReview(db, key);
}

export async function recordAnsweredReview(
  db: Pick<NodePgDatabase, 'insert'>,
  sellerId: string,
  feedbackId: string,
) {
  const answered = {
    status: 'answered' as const,
    attemptToken: null,
    checkNotBefore: null,
    lastCheckedAt: now,
  };
  await db
    .insert(reviewReplyStates)
    .values({ sellerId, feedbackId, ...answered })
    .onConflictDoUpdate({ target: [...reviewKeyColumns], set: answered });
}

async function findReplyApproval(
  db: Pick<ReplyDb, 'select'>,
  sellerId: string,
  approvalId: string,
) {
  const [delivery] = await db
    .select()
    .from(reviewReplyDeliveries)
    .where(
      and(
        eq(reviewReplyDeliveries.sellerId, sellerId),
        eq(reviewReplyDeliveries.approvalId, approvalId),
      ),
    );
  return delivery;
}

function replayReplyApproval(
  existing: typeof reviewReplyDeliveries.$inferSelect,
  feedbackId: string,
  { text, reviewVersion }: FeedbackReplyApproval,
) {
  if (
    existing.feedbackId !== feedbackId ||
    existing.approvedText !== text ||
    existing.reviewVersion !== reviewVersion
  ) {
    return { outcome: 'approval_conflict' } as const;
  }
  return { outcome: 'accepted', deliveryId: existing.approvalId } as const;
}

export function queueReviewReply(
  db: Pick<ReplyDb, 'transaction'>,
  key: ReviewKey,
  approval: FeedbackReplyApproval,
) {
  return db.transaction(async (tx) => {
    // Serialize approval, manual send reservations, and review changes.
    const review = await lockReviewForSend(tx, key);
    const { approvalId, reviewVersion, text } = approval;
    const existing = await findReplyApproval(tx, key.sellerId, approvalId);
    if (existing)
      return replayReplyApproval(existing, key.feedbackId, approval);
    if (!review) return { outcome: 'missing_review' } as const;

    const [reply] = await tx
      .select({ status: reviewReplyStates.status })
      .from(reviewReplyStates)
      .where(replyKey(key));
    if (reply && reply.status !== 'open') {
      return { outcome: 'blocked', status: reply.status } as const;
    }
    if (review.draftStatus === 'skipped') {
      return { outcome: 'blocked', status: 'answered' } as const;
    }
    if (review.inputHash !== reviewVersion) {
      return { outcome: 'review_changed' } as const;
    }

    // The active delivery is also the reservation against another send.
    const [delivery] = await tx
      .insert(reviewReplyDeliveries)
      .values({ ...key, approvalId, reviewVersion, approvedText: text })
      .onConflictDoNothing()
      .returning({ deliveryId: reviewReplyDeliveries.approvalId });
    if (delivery) return { outcome: 'accepted', ...delivery } as const;

    // Another review uses a different row lock but can race on the approval ID.
    const raced = await findReplyApproval(tx, key.sellerId, approvalId);
    return raced
      ? replayReplyApproval(raced, key.feedbackId, approval)
      : ({ outcome: 'blocked', status: 'queued' } as const);
  });
}

export async function claimReviewReplyDelivery(
  db: Pick<ReplyDb, 'execute'>,
  sellerId: string,
) {
  const { rows } = await db.execute<
    ReviewReplyDelivery & { leaseToken: string }
  >(sql`
    with candidate as (
      select seller_id, approval_id
      from ${reviewReplyDeliveries}
      where seller_id = ${sellerId}
        and completed_at is null
        and post_started_at is null
        and (lease_expires_at is null or lease_expires_at <= clock_timestamp())
      order by approved_at, approval_id
      limit 1
      for update skip locked
    )
    update ${reviewReplyDeliveries} as delivery
    set lease_token = ${randomUUID()}, lease_expires_at = ${deliveryLeaseDeadline}
    from candidate
    where delivery.seller_id = candidate.seller_id
      and delivery.approval_id = candidate.approval_id
    returning delivery.seller_id as "sellerId",
              delivery.approval_id as "approvalId",
              delivery.feedback_id as "feedbackId",
              delivery.review_version as "reviewVersion",
              delivery.approved_text as "approvedText",
              delivery.lease_token as "leaseToken"
  `);

  return rows[0] ?? null;
}

/** Use the pool-backed database to commit the marker before the POST. */
export function markReviewReplyPostStarted(
  db: Pick<ReplyDb, 'transaction'>,
  approval: ReviewReplyDelivery,
  leaseToken: string,
): Promise<boolean> {
  const deliveryKey = and(
    eq(reviewReplyDeliveries.sellerId, approval.sellerId),
    eq(reviewReplyDeliveries.approvalId, approval.approvalId),
  );

  return db.transaction(async (tx) => {
    const review = await lockReviewForSend(tx, approval);
    if (
      !review ||
      review.draftStatus === 'skipped' ||
      review.inputHash !== approval.reviewVersion
    ) {
      return false;
    }

    // Check expiry after taking the delivery row lock.
    const [locked] = await tx
      .select({ id: reviewReplyDeliveries.approvalId })
      .from(reviewReplyDeliveries)
      .where(deliveryKey)
      .for('update');
    if (!locked) return false;

    const [started] = await tx
      .update(reviewReplyDeliveries)
      .set({ postStartedAt: now, leaseExpiresAt: deliveryLeaseDeadline })
      .where(
        and(
          deliveryKey,
          eq(reviewReplyDeliveries.feedbackId, approval.feedbackId),
          eq(reviewReplyDeliveries.approvedText, approval.approvedText),
          eq(reviewReplyDeliveries.reviewVersion, approval.reviewVersion),
          eq(reviewReplyDeliveries.leaseToken, leaseToken),
          gt(reviewReplyDeliveries.leaseExpiresAt, now),
          isNull(reviewReplyDeliveries.completedAt),
          isNull(reviewReplyDeliveries.postStartedAt),
          notExists(
            tx
              .select({ id: reviewReplyStates.feedbackId })
              .from(reviewReplyStates)
              .where(
                and(replyKey(approval), ne(reviewReplyStates.status, 'open')),
              ),
          ),
        ),
      )
      .returning({ id: reviewReplyDeliveries.approvalId });

    return started !== undefined;
  });
}

export async function reserveReviewReply(db: ReplyDb, key: ReviewKey) {
  return db.transaction(async (tx) => {
    // Share the locks used by approval and draft completion.
    await lockReviewForSend(tx, key);
    const [queued] = await tx
      .select({ approvalId: reviewReplyDeliveries.approvalId })
      .from(reviewReplyDeliveries)
      .where(
        and(
          eq(reviewReplyDeliveries.sellerId, key.sellerId),
          eq(reviewReplyDeliveries.feedbackId, key.feedbackId),
          isNull(reviewReplyDeliveries.completedAt),
        ),
      );
    if (queued) return { attemptToken: null, status: 'queued' as const };

    const attemptToken = randomUUID();
    const reservation = {
      status: 'needs_check' as const,
      attemptToken,
      checkNotBefore: replyCheckDelay,
    };
    const [reserved] = await tx
      .insert(reviewReplyStates)
      .values({ ...key, ...reservation })
      .onConflictDoUpdate({
        target: [...reviewKeyColumns],
        set: reservation,
        setWhere: eq(reviewReplyStates.status, 'open'),
      })
      .returning({ attemptToken: reviewReplyStates.attemptToken });
    if (reserved) return { attemptToken, status: 'needs_check' as const };

    const [current] = await tx
      .select({ status: reviewReplyStates.status })
      .from(reviewReplyStates)
      .where(replyKey(key));
    return { attemptToken: null, status: current?.status ?? 'needs_check' };
  });
}

export async function settleReviewReply(
  db: ReplyDb,
  key: ReviewKey,
  attemptToken: string,
  status: ReplyState['status'],
) {
  const needsCheck = status === 'needs_check';
  await db
    .update(reviewReplyStates)
    .set({
      status,
      attemptToken: needsCheck ? attemptToken : null,
      checkNotBefore: needsCheck ? replyCheckDelay : null,
      lastCheckedAt: now,
    })
    .where(
      and(
        replyKey(key),
        eq(reviewReplyStates.status, 'needs_check'),
        eq(reviewReplyStates.attemptToken, attemptToken),
      ),
    );
}

type AnswerLookup = (feedbackId: string) => Promise<FeedbackAnswerStatus>;

export async function checkReviewReply(
  db: ReplyDb,
  key: ReviewKey,
  lookup: AnswerLookup,
  { allowReopen = false } = {},
): Promise<TrackedFeedbackAnswerStatus> {
  const [before] = await db
    .select({
      status: reviewReplyStates.status,
      attemptToken: reviewReplyStates.attemptToken,
      checkDue: sql<boolean>`${reviewReplyStates.checkNotBefore} <= clock_timestamp()`,
    })
    .from(reviewReplyStates)
    .where(replyKey(key));

  const result = await lookup(key.feedbackId);
  if (result.answer) {
    await db.transaction(async (tx) => {
      await lockReview(tx, key);
      await recordAnsweredReview(tx, key.sellerId, key.feedbackId);
    });
    return { ...result, replyStatus: 'answered' };
  }

  if (before) {
    const reopen =
      allowReopen && before.status === 'needs_check' && before.checkDue;
    await db
      .update(reviewReplyStates)
      .set({
        lastCheckedAt: now,
        ...(reopen && {
          status: 'open',
          attemptToken: null,
          checkNotBefore: null,
        }),
      })
      .where(
        and(
          replyKey(key),
          eq(reviewReplyStates.status, before.status),
          before.attemptToken === null
            ? isNull(reviewReplyStates.attemptToken)
            : eq(reviewReplyStates.attemptToken, before.attemptToken),
          // A send may have extended its confirmation window during the lookup.
          reopen
            ? sql`${reviewReplyStates.checkNotBefore} <= clock_timestamp()`
            : undefined,
        ),
      );
  } else {
    await db
      .insert(reviewReplyStates)
      .values({ ...key, status: 'open', lastCheckedAt: now })
      .onConflictDoNothing();
  }

  const [current] = await db
    .select({ status: reviewReplyStates.status })
    .from(reviewReplyStates)
    .where(replyKey(key));
  return { ...result, replyStatus: current?.status ?? 'open' };
}

export async function reconcileReviewReplies(
  db: ReplyDb,
  sellerId: string,
  lookup: AnswerLookup,
) {
  const { rows } = await db.execute<{ feedbackId: string }>(sql`
    select candidate.feedback_id as "feedbackId"
    from (
      select feedback_id from ${reviews}
      where seller_id = ${sellerId} and draft_status <> 'skipped'
      union
      select feedback_id from ${reviewReplyStates}
      where seller_id = ${sellerId} and status in ('needs_check', 'submitted')
    ) as candidate
    left join ${reviewReplyStates} as reply
      on reply.seller_id = ${sellerId} and reply.feedback_id = candidate.feedback_id
    where reply.status is distinct from 'answered'
      and (reply.check_not_before is null or reply.check_not_before <= clock_timestamp())
    order by reply.last_checked_at nulls first, candidate.feedback_id
    limit 5
  `);

  for (const { feedbackId } of rows) {
    const key = { sellerId, feedbackId };
    try {
      await checkReviewReply(db, key, (id) =>
        withWildberriesFeedbackCooldown(db, sellerId, () => lookup(id)),
      );
    } catch (error) {
      if (error instanceof WildberriesFeedbackCooldownError) throw error;
      // Rotate past unreadable or archived reviews so other items still get checked.
      await db
        .insert(reviewReplyStates)
        .values({ ...key, status: 'open', lastCheckedAt: now })
        .onConflictDoUpdate({
          target: [...reviewKeyColumns],
          set: { lastCheckedAt: now },
        });
    }
  }
}
