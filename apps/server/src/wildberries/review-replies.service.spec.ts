import { GatewayTimeoutException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { WildberriesFeedbackCooldownError } from '../db/wildberries-feedback-cooldown.js';
import { toReviewDraftInputs } from '../feedback-drafts/review-draft-inputs.js';
import { ReviewInboxService } from '../review-inbox/review-inbox.service.js';
import { ReviewRepliesService } from './review-replies.service.js';
import type { FeedbackForDraft } from './wildberries.schemas.js';
import { WildberriesService } from './wildberries.service.js';

describe('ReviewRepliesService.sendApprovedReply', () => {
  const review: FeedbackForDraft = {
    id: 'review-1',
    text: 'Great product',
    productValuation: 5,
    createdDate: '2026-11-12T00:00:00Z',
    answer: null,
  };
  const approval = {
    sellerId: 'seller-1',
    approvalId: 'b70de2da-9df2-4829-8a6b-8a060d320931',
    feedbackId: review.id,
    reviewVersion: toReviewDraftInputs(review).inputHash,
    approvedText: 'Thank you for your review.',
  };
  const readCooldown = vi.fn<() => Promise<{ retryNotBefore: Date }[]>>();
  const getFeedbackForDraft =
    vi.fn<WildberriesService['getFeedbackForDraft']>();
  const answerFeedback = vi.fn<WildberriesService['answerFeedback']>();
  const markSending =
    vi.fn<Parameters<ReviewRepliesService['sendApprovedReply']>[1]>();
  let moduleRef: TestingModule;
  let service: ReviewRepliesService;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      providers: [
        ReviewRepliesService,
        {
          provide: ConfigService,
          useValue: new ConfigService({ REVIEW_REPLY_APPROVALS_ENABLED: true }),
        },
        {
          provide: ReviewInboxService,
          useValue: {
            database: {
              sellerId: approval.sellerId,
              db: { select: () => ({ from: () => ({ where: readCooldown }) }) },
            },
          },
        },
        {
          provide: WildberriesService,
          useValue: { getFeedbackForDraft, answerFeedback },
        },
      ],
    }).compile();
    service = moduleRef.get(ReviewRepliesService);
  });

  beforeEach(() => {
    readCooldown.mockReset().mockResolvedValue([]);
    getFeedbackForDraft.mockReset().mockResolvedValue(review);
    markSending.mockReset().mockResolvedValue(true);
    answerFeedback.mockReset().mockResolvedValue({ status: 'submitted' });
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  it('checks the live review and records the send attempt before posting the approved text', async () => {
    await expect(
      service.sendApprovedReply(approval, markSending),
    ).resolves.toEqual({
      status: 'submitted',
    });
    expect(getFeedbackForDraft).toHaveBeenCalledExactlyOnceWith(review.id);
    expect(getFeedbackForDraft).toHaveBeenCalledBefore(markSending);
    expect(markSending).toHaveBeenCalledExactlyOnceWith(approval);
    expect(markSending).toHaveBeenCalledBefore(answerFeedback);
    expect(answerFeedback).toHaveBeenCalledExactlyOnceWith(review.id, {
      text: approval.approvedText,
    });
  });

  it.each([
    {
      status: 'review_changed',
      liveReview: { ...review, text: 'Edited review' },
    },
    {
      status: 'already_answered',
      liveReview: {
        ...review,
        answer: { text: 'Existing reply', state: 'published' },
      },
    },
  ])(
    'skips the send when verification returns $status',
    async ({ status, liveReview }) => {
      getFeedbackForDraft.mockResolvedValue(liveReview);

      await expect(
        service.sendApprovedReply(approval, markSending),
      ).resolves.toEqual({ status });
      expect(markSending).not.toHaveBeenCalled();
      expect(answerFeedback).not.toHaveBeenCalled();
    },
  );

  it('skips the POST when the worker loses its claim', async () => {
    markSending.mockResolvedValue(false);

    await expect(
      service.sendApprovedReply(approval, markSending),
    ).resolves.toEqual({
      status: 'claim_lost',
    });
    expect(answerFeedback).not.toHaveBeenCalled();
  });

  it('leaves the send unmarked when the live review lookup fails', async () => {
    getFeedbackForDraft.mockRejectedValue(new GatewayTimeoutException());

    await expect(
      service.sendApprovedReply(approval, markSending),
    ).rejects.toMatchObject({
      response: { code: 'WB_REPLY_VERIFICATION_FAILED' },
    });
    expect(markSending).not.toHaveBeenCalled();
    expect(answerFeedback).not.toHaveBeenCalled();
  });

  it('defers verification and sending during the shared cooldown', async () => {
    readCooldown.mockResolvedValue([{ retryNotBefore: new Date() }]);

    await expect(
      service.sendApprovedReply(approval, markSending),
    ).rejects.toBeInstanceOf(WildberriesFeedbackCooldownError);
    expect(getFeedbackForDraft).not.toHaveBeenCalled();
    expect(markSending).not.toHaveBeenCalled();
    expect(answerFeedback).not.toHaveBeenCalled();
  });
});
