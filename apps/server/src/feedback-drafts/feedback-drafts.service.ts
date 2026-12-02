import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  GatewayTimeoutException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { ResilienceTimeoutError, TimeoutPolicy } from '@nestjs/resilience';
import {
  feedbackAnswerSchema,
  feedbackIdSchema,
  type FeedbackDraft,
} from '@wildberries-ops/contracts';
import { WildberriesService } from '../wildberries/wildberries.service.js';
import {
  toReviewDraftInputs,
  toReviewReplyContext,
  type ReviewDraftInputs,
} from './review-draft-inputs.js';
import { ReviewReplyGeneratorService } from './review-reply-generator.service.js';

type ReadyFeedbackDraft = FeedbackDraft & {
  status: 'ready';
  inputHash: string;
};

type AlreadyAnsweredFeedback = {
  status: 'already-answered';
  feedbackId: string;
};

export type WorkerFeedbackDraftResult =
  | ReadyFeedbackDraft
  | AlreadyAnsweredFeedback
  | { status: 'review-changed'; feedbackId: string; inputs: ReviewDraftInputs };

@Injectable()
export class FeedbackDraftsService {
  private readonly logger = new Logger(FeedbackDraftsService.name);
  private readonly deadline = new TimeoutPolicy({
    timeout: '25s',
    name: 'feedback-draft',
  });

  constructor(
    private readonly wildberries: WildberriesService,
    private readonly generator: ReviewReplyGeneratorService,
  ) {}

  async generate(feedbackId: string): Promise<FeedbackDraft> {
    const result = await this.generateWithDeadline(feedbackId);
    if (result.status === 'already-answered') {
      throw new ConflictException({
        code: 'FEEDBACK_ALREADY_ANSWERED',
        message: 'A reply already exists for this review',
      });
    }

    return { feedbackId: result.feedbackId, text: result.text };
  }

  generateForWorker(
    feedbackId: string,
    expectedInputHash: string,
  ): Promise<WorkerFeedbackDraftResult> {
    return this.generateWithDeadline(feedbackId, expectedInputHash);
  }

  private generateWithDeadline(
    feedbackId: string,
  ): Promise<ReadyFeedbackDraft | AlreadyAnsweredFeedback>;
  private generateWithDeadline(
    feedbackId: string,
    expectedInputHash: string,
  ): Promise<WorkerFeedbackDraftResult>;
  private async generateWithDeadline(
    feedbackId: string,
    expectedInputHash?: string,
  ): Promise<WorkerFeedbackDraftResult> {
    try {
      return await this.deadline.execute(({ signal }) =>
        this.generateWithinDeadline(feedbackId, signal, expectedInputHash),
      );
    } catch (error) {
      // Preserve existing Wildberries and AI exceptions.
      if (!(error instanceof ResilienceTimeoutError)) throw error;

      this.logger.warn({
        operation: 'generateFeedbackDraft',
        code: 'DRAFT_TIMEOUT',
      });

      throw new GatewayTimeoutException({
        code: 'DRAFT_TIMEOUT',
        message: 'Generating a reply took too long. Try generating again.',
      });
    }
  }

  private async generateWithinDeadline(
    feedbackId: string,
    signal: AbortSignal,
    expectedInputHash?: string,
  ): Promise<WorkerFeedbackDraftResult> {
    const parsedId = feedbackIdSchema.safeParse(feedbackId);

    if (!parsedId.success) {
      throw new BadRequestException({
        code: 'INVALID_FEEDBACK_ID',
        message: 'The review ID is missing or invalid',
      });
    }

    const id = parsedId.data;
    const feedback = await this.wildberries.getFeedbackForDraft(id, signal);

    if (feedback.id !== id) {
      this.logger.warn({
        operation: 'generateFeedbackDraft',
        feedbackId,
        code: 'WB_INVALID_RESPONSE',
      });

      throw new BadGatewayException({
        code: 'WB_INVALID_RESPONSE',
        message: 'Could not verify the requested review',
      });
    }

    if (feedback.answer !== null) {
      return { status: 'already-answered', feedbackId: id };
    }

    const inputs = toReviewDraftInputs(feedback);
    if (
      expectedInputHash !== undefined &&
      inputs.inputHash !== expectedInputHash
    ) {
      return { status: 'review-changed', feedbackId: id, inputs };
    }

    const generated = await this.generator.generate(
      toReviewReplyContext(inputs),
      signal,
    );

    const parsedDraft = feedbackAnswerSchema.safeParse(generated);

    if (!parsedDraft.success) {
      this.logger.warn({
        operation: 'generateFeedbackDraft',
        feedbackId,
        code: 'AI_INVALID_RESPONSE',
      });

      throw new BadGatewayException({
        code: 'AI_INVALID_RESPONSE',
        message: 'AI returned an invalid reply draft. Try generating again.',
      });
    }

    return {
      status: 'ready',
      feedbackId: id,
      text: parsedDraft.data.text,
      inputHash: inputs.inputHash,
    };
  }
}
