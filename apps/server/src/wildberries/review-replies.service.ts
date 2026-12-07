import { ConflictException, HttpException, Injectable } from '@nestjs/common';
import type {
  FeedbackAnswer,
  FeedbacksPageWithDrafts,
} from '@wildberries-ops/contracts';
import {
  checkReviewReply,
  reconcileReviewReplies,
  reserveReviewReply,
  settleReviewReply,
} from '../db/review-reply-state.js';
import { ReviewInboxService } from '../review-inbox/review-inbox.service.js';
import type { FeedbacksQuery } from './feedbacks-query.schema.js';
import { WildberriesService } from './wildberries.service.js';

const definiteRejections = new Set([
  'WB_ACCESS_DENIED',
  'WB_RATE_LIMITED',
  'WB_REPLY_REJECTED',
]);

@Injectable()
export class ReviewRepliesService {
  constructor(
    private readonly inbox: ReviewInboxService,
    private readonly wildberries: WildberriesService,
  ) {}

  async list({ take, skip }: FeedbacksQuery): Promise<FeedbacksPageWithDrafts> {
    if (!this.inbox.database)
      return this.wildberries.listUnansweredFeedbacks({ take, skip });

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

  async send(feedbackId: string, body: FeedbackAnswer) {
    const database = this.inbox.database;
    if (!database) return this.wildberries.answerFeedback(feedbackId, body);

    const { db, sellerId } = database;
    const key = { sellerId, feedbackId };
    const { attemptToken, status } = await reserveReviewReply(db, key);
    if (!attemptToken) {
      const needsCheck = status === 'needs_check';
      throw new ConflictException({
        code: needsCheck
          ? 'WB_REPLY_CHECK_REQUIRED'
          : 'WB_REPLY_ALREADY_RECORDED',
        message: needsCheck
          ? 'Check the status of the previous reply before sending again.'
          : 'A reply is already recorded for this review.',
      });
    }

    let result;
    try {
      result = await this.wildberries.answerFeedback(feedbackId, body);
    } catch (error) {
      const response =
        error instanceof HttpException ? error.getResponse() : null;
      const code =
        response && typeof response === 'object' && 'code' in response
          ? response.code
          : undefined;
      const rejected = typeof code === 'string' && definiteRejections.has(code);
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
