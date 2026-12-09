import {
  BadGatewayException,
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type {
  FeedbackAnswerSubmission,
  FeedbacksPageWithDrafts,
  FeedbackReplyApproval,
  FeedbackReplyApprovalResult,
  ReviewReplyStatus,
} from '@wildberries-ops/contracts';
import type { Env } from '../config/env.validation.js';
import {
  checkReviewReply,
  queueReviewReply,
  reconcileReviewReplies,
  reserveReviewReply,
  settleReviewReply,
} from '../db/review-reply-state.js';
import type { reviewReplyDeliveries } from '../db/schema.js';
import { withWildberriesFeedbackCooldown } from '../db/wildberries-feedback-cooldown.js';
import { toReviewDraftInputs } from '../feedback-drafts/review-draft-inputs.js';
import { ReviewInboxService } from '../review-inbox/review-inbox.service.js';
import type { FeedbacksQuery } from './feedbacks-query.schema.js';
import { WildberriesService } from './wildberries.service.js';

type ApprovedReply = Pick<
  typeof reviewReplyDeliveries.$inferSelect,
  'sellerId' | 'approvalId' | 'feedbackId' | 'reviewVersion' | 'approvedText'
>;

const definiteRejections = new Set([
  'WB_ACCESS_DENIED',
  'WB_RATE_LIMITED',
  'WB_REPLY_REJECTED',
]);

function errorCode(error: unknown) {
  const response = error instanceof HttpException ? error.getResponse() : null;
  return response &&
    typeof response === 'object' &&
    'code' in response &&
    typeof response.code === 'string'
    ? response.code
    : undefined;
}

function blockedReply(status: ReviewReplyStatus) {
  if (status === 'queued') {
    return new ConflictException({
      code: 'WB_REPLY_ALREADY_QUEUED',
      message: 'An approved reply is already queued for this review.',
    });
  }
  if (status === 'needs_check') {
    return new ConflictException({
      code: 'WB_REPLY_CHECK_REQUIRED',
      message: 'Check the status of the previous reply before sending again.',
    });
  }
  return new ConflictException({
    code: 'WB_REPLY_ALREADY_RECORDED',
    message: 'A reply is already recorded for this review.',
  });
}

@Injectable()
export class ReviewRepliesService {
  constructor(
    private readonly inbox: ReviewInboxService,
    private readonly wildberries: WildberriesService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async list({ take, skip }: FeedbacksQuery): Promise<FeedbacksPageWithDrafts> {
    if (!this.inbox.database) {
      const page = await this.wildberries.listUnansweredFeedbacks({
        take,
        skip,
      });
      return {
        ...page,
        feedbacks: await this.inbox.withInboxDetails(page.feedbacks),
      };
    }

    const dateTo = Math.floor(Date.now() / 1_000);
    const feedbacks: FeedbacksPageWithDrafts['feedbacks'] = [];
    let visibleOffset = 0;
    let rawOffset = 0;
    const batch = 100;
    let page;
    do {
      page = await this.wildberries.listUnansweredFeedbacks({
        take: batch,
        skip: rawOffset,
        dateTo,
      });
      const items = await this.inbox.withInboxDetails(page.feedbacks);
      for (const item of items) {
        if (item.replyStatus === 'submitted' || item.replyStatus === 'answered')
          continue;
        if (visibleOffset++ < skip) continue;
        feedbacks.push(item);
        if (feedbacks.length > take) {
          return {
            ...page,
            feedbacks: feedbacks.slice(0, take),
            hasNext: true,
          };
        }
      }
      rawOffset += batch;
    } while (page.feedbacks.length === batch && rawOffset <= 199_990);

    return { ...page, feedbacks, hasNext: false };
  }

  async approve(
    feedbackId: string,
    approval: FeedbackReplyApproval,
  ): Promise<FeedbackReplyApprovalResult> {
    const database = this.inbox.database;
    if (
      !this.config.get('REVIEW_REPLY_APPROVALS_ENABLED', { infer: true }) ||
      !database
    ) {
      throw new ServiceUnavailableException({
        code: 'REVIEW_REPLY_APPROVALS_UNAVAILABLE',
        message: 'Reply approvals are unavailable for this seller.',
      });
    }

    const { db, sellerId } = database;
    const result = await queueReviewReply(
      db,
      { sellerId, feedbackId },
      approval,
    );
    switch (result.outcome) {
      case 'accepted':
        return { deliveryId: result.deliveryId };
      case 'approval_conflict':
        throw new ConflictException({
          code: 'WB_REPLY_APPROVAL_CONFLICT',
          message: 'This approval ID was used for a different reply.',
        });
      case 'missing_review':
        throw new NotFoundException({
          code: 'WB_REVIEW_NOT_IN_INBOX',
          message: 'This review is unavailable in the seller inbox.',
        });
      case 'review_changed':
        throw new ConflictException({
          code: 'WB_REVIEW_CHANGED',
          message:
            'The review changed. Read it again before approving a reply.',
        });
      case 'blocked':
        throw blockedReply(result.status);
    }
  }

  async send(
    feedbackId: string,
    { text, reviewVersion }: FeedbackAnswerSubmission,
  ) {
    const database = this.inbox.database;
    if (!database) {
      await this.verifyReviewForReply(feedbackId, reviewVersion);
      return this.wildberries.answerFeedback(feedbackId, { text });
    }

    const { db, sellerId } = database;
    const key = { sellerId, feedbackId };
    const { attemptToken, status } = await reserveReviewReply(db, key);
    if (!attemptToken) throw blockedReply(status);

    try {
      await this.verifyReviewForReply(feedbackId, reviewVersion);
    } catch (error) {
      const status =
        errorCode(error) === 'WB_REPLY_ALREADY_RECORDED' ? 'answered' : 'open';
      await settleReviewReply(db, key, attemptToken, status);
      throw error;
    }

    let result;
    try {
      result = await this.wildberries.answerFeedback(feedbackId, { text });
    } catch (error) {
      const code = errorCode(error);
      const rejected = code !== undefined && definiteRejections.has(code);
      await settleReviewReply(
        db,
        key,
        attemptToken,
        rejected ? 'open' : 'needs_check',
      );
      throw error;
    }

    await settleReviewReply(db, key, attemptToken, 'submitted');
    return result;
  }

  async sendApprovedReply(
    approval: ApprovedReply,
    markSending: (approval: ApprovedReply) => Promise<boolean>,
  ) {
    const database = this.inbox.database;
    if (
      !database ||
      database.sellerId !== approval.sellerId ||
      !this.config.get('REVIEW_REPLY_APPROVALS_ENABLED', { infer: true })
    ) {
      throw new ServiceUnavailableException({
        code: 'REVIEW_REPLY_APPROVALS_UNAVAILABLE',
        message: 'Reply approvals are unavailable for this seller.',
      });
    }

    return withWildberriesFeedbackCooldown(
      database.db,
      approval.sellerId,
      async () => {
        try {
          await this.verifyReviewForReply(
            approval.feedbackId,
            approval.reviewVersion,
          );
        } catch (error) {
          switch (errorCode(error)) {
            case 'WB_REPLY_ALREADY_RECORDED':
              return { status: 'already_answered' } as const;
            case 'WB_REVIEW_CHANGED':
              return { status: 'review_changed' } as const;
            default:
              throw error;
          }
        }

        if (!(await markSending(approval))) {
          return { status: 'claim_lost' } as const;
        }
        return this.wildberries.answerFeedback(approval.feedbackId, {
          text: approval.approvedText,
        });
      },
    );
  }

  private async verifyReviewForReply(
    feedbackId: string,
    reviewVersion: string | undefined,
  ) {
    let review;
    try {
      review = await this.wildberries.getFeedbackForDraft(feedbackId);
    } catch (error) {
      const code = errorCode(error);
      if (code === 'WB_ACCESS_DENIED' || code === 'WB_RATE_LIMITED')
        throw error;
      throw new BadGatewayException({
        code: 'WB_REPLY_VERIFICATION_FAILED',
        message: 'Could not verify the current review on Wildberries.',
      });
    }

    if (review.answer !== null) {
      throw new ConflictException({
        code: 'WB_REPLY_ALREADY_RECORDED',
        message: 'A reply already exists on Wildberries.',
      });
    }
    if (
      reviewVersion !== undefined &&
      toReviewDraftInputs(review).inputHash !== reviewVersion
    ) {
      throw new ConflictException({
        code: 'WB_REVIEW_CHANGED',
        message:
          'The review changed on Wildberries. Review it before sending again.',
      });
    }
  }

  check(feedbackId: string) {
    const database = this.inbox.database;
    if (!database) return this.wildberries.getFeedbackAnswer(feedbackId);

    return checkReviewReply(
      database.db,
      { sellerId: database.sellerId, feedbackId },
      (id) => this.wildberries.getFeedbackAnswer(id),
      { allowReopen: true },
    );
  }

  async reconcile() {
    const database = this.inbox.database;
    if (!database) return;
    await reconcileReviewReplies(database.db, database.sellerId, (id) =>
      this.wildberries.getFeedbackAnswer(id),
    );
  }
}
