import { createHash } from 'node:crypto';
import type { Feedback } from '@wildberries-ops/contracts';
import type { ReviewReplyContext } from './review-reply-generator.service.js';

export type ReviewDraftInputs = ReturnType<typeof toReviewDraftInputs>;

function normalizeText(value: string | null | undefined): string | null {
  return value?.trim() || null;
}

export function toReviewDraftInputs(feedback: Feedback) {
  const status = normalizeText(feedback.orderStatus);
  const orderStatus: ReviewReplyContext['orderStatus'] =
    status === 'buyout' || status === 'rejected' || status === 'returned'
      ? status
      : null;

  // Preserve the field order used by existing review input hashes.
  const inputs = {
    reviewText: normalizeText(feedback.text),
    pros: normalizeText(feedback.pros),
    cons: normalizeText(feedback.cons),
    rating: feedback.productValuation,
    reviewerName: normalizeText(feedback.userName),
    productNmId: feedback.productDetails?.nmId ?? null,
    productName: normalizeText(feedback.productDetails?.productName),
    productSize: normalizeText(feedback.productDetails?.size),
    orderStatus,
  };

  return {
    ...inputs,
    inputHash: createHash('sha256').update(JSON.stringify(inputs)).digest('hex'),
  };
}

export function toReviewReplyContext(
  inputs: ReviewDraftInputs,
): ReviewReplyContext {
  return {
    review: {
      text: inputs.reviewText,
      pros: inputs.pros,
      cons: inputs.cons,
      rating: inputs.rating,
      userName: inputs.reviewerName,
    },
    product:
      inputs.productNmId === null
        ? null
        : {
            nmId: inputs.productNmId,
            name: inputs.productName,
            size: inputs.productSize,
          },
    orderStatus: inputs.orderStatus,
  };
}
