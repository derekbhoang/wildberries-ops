import { z } from "zod";

export const feedbackProductDetailsSchema = z.object({
  nmId: z.number(),
  productName: z.string().nullish(),
  size: z.string().nullish(),
});

export const feedbackSchema = z.object({
  id: z.string(),
  text: z.string().nullish(),
  pros: z.string().nullish(),
  cons: z.string().nullish(),
  productValuation: z.number().int(),
  createdDate: z.string(),
  productDetails: feedbackProductDetailsSchema.nullish(),
  userName: z.string().nullish(),
  orderStatus: z.string().nullish(),
});

export const feedbacksPageSchema = z.object({
  countUnanswered: z.number().int().nonnegative(),
  countArchive: z.number().int().nonnegative(),
  feedbacks: z.array(feedbackSchema),
});

export type FeedbackProductDetails = z.infer<
  typeof feedbackProductDetailsSchema
>;
export type Feedback = z.infer<typeof feedbackSchema>;
export type FeedbacksPage = z.infer<typeof feedbacksPageSchema>;

export const feedbackIdSchema = z.string().trim().min(1);

export const feedbackAnswerSchema = z.strictObject({
  text: z.string().trim().min(2).max(5000),
});

export type FeedbackAnswer = z.infer<typeof feedbackAnswerSchema>;

const reviewVersionSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const feedbackAnswerSubmissionSchema = feedbackAnswerSchema.extend({
  reviewVersion: reviewVersionSchema.optional(),
});

export type FeedbackAnswerSubmission = z.infer<typeof feedbackAnswerSubmissionSchema>;

export const feedbackReplyApprovalSchema = feedbackAnswerSchema.extend({
  approvalId: z.uuid(),
  reviewVersion: reviewVersionSchema,
});

export type FeedbackReplyApproval = z.infer<typeof feedbackReplyApprovalSchema>;
export type FeedbackReplyApprovalResult = { deliveryId: string };

export const reviewReplyStatusSchema = z.enum([
  "open",
  "queued",
  "sending",
  "awaiting_confirmation",
  "needs_check",
  "submitted",
  "answered",
]);
export type ReviewReplyStatus = z.infer<typeof reviewReplyStatusSchema>;

const feedbackWithSavedDraftSchema = feedbackSchema.extend({
  reviewVersion: reviewVersionSchema.optional(),
  savedDraft: feedbackAnswerSchema.shape.text.optional(),
  replyStatus: reviewReplyStatusSchema.optional(),
});

// Public response returned by GET /feedbacks.
export const feedbacksPageWithDraftsSchema = feedbacksPageSchema.extend({
  feedbacks: z.array(feedbackWithSavedDraftSchema),
  hasNext: z.boolean().optional(),
});

export type FeedbackWithSavedDraft = z.infer<typeof feedbackWithSavedDraftSchema>;
export type FeedbacksPageWithDrafts = z.infer<typeof feedbacksPageWithDraftsSchema>;

export const reviewInboxPageSchema = z.strictObject({
  feedbacks: z.array(
    feedbackSchema.extend({
      reviewVersion: z.string().min(1),
      replyStatus: reviewReplyStatusSchema.optional(),
      draft: z.discriminatedUnion("status", [
        z.object({
          status: z.literal("ready"),
          text: feedbackAnswerSchema.shape.text,
        }),
        z.object({ status: z.enum(["pending", "generating", "failed"]) }),
      ]),
    }),
  ),
  hasNext: z.boolean(),
  lastSuccessAt: z.iso.datetime().nullable(),
});

export type ReviewInboxPage = z.infer<typeof reviewInboxPageSchema>;

export const feedbackDraftSchema = z.strictObject({
  feedbackId: feedbackIdSchema,
  text: feedbackAnswerSchema.shape.text,
});

export type FeedbackDraft = z.infer<typeof feedbackDraftSchema>;

export type FeedbackAnswerResult = {
  status: "submitted";
};

export const feedbackAnswerStatusSchema = z.object({
  id: z.string(),
  answer: z.object({
    text: z.string(),
    state: z.string(),
  }).nullable(),
});

export type FeedbackAnswerStatus = z.infer<typeof feedbackAnswerStatusSchema>;

export const trackedFeedbackAnswerStatusSchema = feedbackAnswerStatusSchema.extend({
  replyStatus: reviewReplyStatusSchema.optional(),
});

export type TrackedFeedbackAnswerStatus = z.infer<typeof trackedFeedbackAnswerStatusSchema>;
