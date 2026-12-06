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
  feedbackAnswerSchema,
  feedbackIdSchema,
  type FeedbackAnswer,
  type FeedbackAnswerResult,
  type FeedbackAnswerStatus,
  type FeedbacksPageWithDrafts,
} from '@wildberries-ops/contracts';
import { ReviewInboxService } from '../review-inbox/review-inbox.service.js';
import {
  feedbacksQuerySchema,
  type FeedbacksQuery,
} from './feedbacks-query.schema.js';
import { WildberriesService } from './wildberries.service.js';

@Controller('feedbacks')
@UsePipes(new StandardSchemaValidationPipe())
export class FeedbacksController {
  constructor(
    private readonly wildberries: WildberriesService,
    private readonly inbox: ReviewInboxService,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async list(
    @Query({ schema: feedbacksQuerySchema }) query: FeedbacksQuery,
  ): Promise<FeedbacksPageWithDrafts> {
    const page = await this.wildberries.listUnansweredFeedbacks(query);
    return {
      ...page,
      feedbacks: await this.inbox.withSavedDrafts(page.feedbacks),
    };
  }

  @Post(':id/answer')
  @HttpCode(HttpStatus.OK)
  answer(
    @Param('id', { schema: feedbackIdSchema }) id: string,
    @Body({ schema: feedbackAnswerSchema }) body: FeedbackAnswer,
  ): Promise<FeedbackAnswerResult> {
    return this.wildberries.answerFeedback(id, body);
  }

  @Get(':id/answer')
  @Header('Cache-Control', 'no-store')
  answerStatus(
    @Param('id', { schema: feedbackIdSchema }) id: string,
  ): Promise<FeedbackAnswerStatus> {
    return this.wildberries.getFeedbackAnswer(id);
  }
}
