import { randomUUID } from 'node:crypto';
import { and, eq, gt, notExists, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { WorkerFeedbackDraftResult } from '../feedback-drafts/feedback-drafts.service.js';
import { recordAnsweredReview } from './review-reply-state.js';
import { reviews, reviewReplyStates } from './schema.js';

type DraftDb = Pick<NodePgDatabase, 'execute' | 'transaction'>;

type DraftClaim = {
  sellerId: string;
  feedbackId: string;
  inputHash: string;
  leaseToken: string;
  attempts: number;
};

export async function claimReviewDraft(
  db: DraftDb,
  sellerId: string,
): Promise<DraftClaim | null> {
  const { rows } = await db.execute<DraftClaim>(sql`
    with candidate as (
      select seller_id, feedback_id
      from ${reviews}
      where seller_id = ${sellerId}
        and not exists (
          select 1 from ${reviewReplyStates}
          where ${reviewReplyStates.sellerId} = ${reviews.sellerId}
            and ${reviewReplyStates.feedbackId} = ${reviews.feedbackId}
            and ${reviewReplyStates.status} <> 'open'
        )
        and (
          (draft_status = 'pending' and (
            draft_next_attempt_at is null
            or draft_next_attempt_at <= statement_timestamp()
          ))
          or (draft_status = 'generating' and (
            draft_lease_expires_at is null
            or draft_lease_expires_at <= statement_timestamp()
          ))
        )
      order by created_at, feedback_id
      limit 1
      for update skip locked
    )
    update ${reviews} as review
    set draft_status = 'generating',
        draft_lease_token = ${randomUUID()},
        draft_lease_expires_at = clock_timestamp() + interval '60 seconds',
        draft_attempts = review.draft_attempts + 1,
        draft_next_attempt_at = null
    from candidate
    where review.seller_id = candidate.seller_id
      and review.feedback_id = candidate.feedback_id
    returning review.seller_id as "sellerId",
              review.feedback_id as "feedbackId",
              review.input_hash as "inputHash",
              review.draft_lease_token as "leaseToken",
              review.draft_attempts as "attempts"
  `);

  return rows[0] ?? null;
}

async function updateClaimedReview(
  db: DraftDb,
  claim: DraftClaim,
  values: PgUpdateSetSource<typeof reviews>,
): Promise<boolean> {
  const ownsClaim = and(
    eq(reviews.sellerId, claim.sellerId),
    eq(reviews.feedbackId, claim.feedbackId),
    eq(reviews.draftStatus, 'generating'),
    eq(reviews.inputHash, claim.inputHash),
    eq(reviews.draftLeaseToken, claim.leaseToken),
  );

  return db.transaction(async (tx) => {
    // Take the row lock before checking expiry, in case sync is writing it.
    const [owned] = await tx
      .select({ id: reviews.feedbackId })
      .from(reviews)
      .where(ownsClaim)
      .for('update');

    if (!owned) return false;

    const [updated] = await tx
      .update(reviews)
      .set({
        draftNextAttemptAt: null,
        ...values,
        draftLeaseToken: null,
        draftLeaseExpiresAt: null,
      })
      .where(
        and(
          ownsClaim,
          gt(reviews.draftLeaseExpiresAt, sql`clock_timestamp()`),
          notExists(
            tx
              .select({ id: reviewReplyStates.feedbackId })
              .from(reviewReplyStates)
              .where(
                and(
                  eq(reviewReplyStates.sellerId, claim.sellerId),
                  eq(reviewReplyStates.feedbackId, claim.feedbackId),
                  sql`${reviewReplyStates.status} <> 'open'`,
                ),
              ),
          ),
        ),
      )
      .returning({ id: reviews.feedbackId });

    if (updated && values.draftStatus === 'skipped') {
      await recordAnsweredReview(tx, claim.sellerId, claim.feedbackId);
    }
    return updated !== undefined;
  });
}

export async function finishReviewDraft(
  db: DraftDb,
  claim: DraftClaim,
  result: WorkerFeedbackDraftResult,
): Promise<boolean> {
  if (result.feedbackId !== claim.feedbackId) return false;

  switch (result.status) {
    case 'ready':
      if (result.inputHash !== claim.inputHash) return false;
      return updateClaimedReview(db, claim, {
        draftStatus: 'ready',
        draftText: result.text,
      });

    case 'review-changed':
      return updateClaimedReview(db, claim, {
        ...result.inputs,
        draftStatus: 'pending',
        draftText: null,
        draftAttempts: 0,
      });

    case 'already-answered':
      return updateClaimedReview(db, claim, {
        draftStatus: 'skipped',
        draftText: null,
      });
  }
}

export function releaseReviewDraft(
  db: DraftDb,
  claim: DraftClaim,
  retryAt: Date | null,
  { refundAttempt = false }: { refundAttempt?: boolean } = {},
): Promise<boolean> {
  return updateClaimedReview(db, claim, {
    draftStatus: retryAt === null ? 'failed' : 'pending',
    draftNextAttemptAt: retryAt,
    ...(refundAttempt && {
      draftAttempts: sql`${reviews.draftAttempts} - 1`,
    }),
  });
}
