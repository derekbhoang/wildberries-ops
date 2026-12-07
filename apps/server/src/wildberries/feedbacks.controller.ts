import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  StandardSchemaValidationPipe,
  UsePipes,
} from '@nestjs/common';
import {
  feedbackAnswerSubmissionSchema,
  feedbackIdSchema,
  type FeedbackAnswerResult,
  type FeedbackAnswerSubmission,
  type FeedbacksPageWithDrafts,
  type TrackedFeedbackAnswerStatus,
} from '@wildberries-ops/contracts';
import {
  feedbacksQuerySchema,
  type FeedbacksQuery,
} from './feedbacks-query.schema.js';
import { WildberriesService } from './wildberries.service.js';
import { ReviewRepliesService } from './review-replies.service.js';

@Controller('feedbacks')
@UsePipes(new StandardSchemaValidationPipe())
export class FeedbacksController {
  constructor(
    private readonly wildberries: WildberriesService,
    private readonly replies: ReviewRepliesService,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(
    @Query({ schema: feedbacksQuerySchema }) query: FeedbacksQuery,
  ): Promise<FeedbacksPageWithDrafts> {
    return this.replies.list(query);
  }

  @Post(':id/answer')
  @HttpCode(HttpStatus.OK)
  answer(
    @Param('id', { schema: feedbackIdSchema }) id: string,
    @Body({ schema: feedbackAnswerSubmissionSchema })
    body: FeedbackAnswerSubmission,
  ): Promise<FeedbackAnswerResult> {
    return this.replies.send(id, body);
  }

  @Get(':id/answer')
  @Header('Cache-Control', 'no-store')
  answerStatus(
    @Param('id', { schema: feedbackIdSchema }) id: string,
  ): Promise<TrackedFeedbackAnswerStatus> {
    return this.replies.check(id);
  }
}
