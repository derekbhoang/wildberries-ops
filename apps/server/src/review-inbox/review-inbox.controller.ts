import {
  Controller,
  Get,
  Header,
  Query,
  StandardSchemaValidationPipe,
  UsePipes,
} from '@nestjs/common';
import type { ReviewInboxPage } from '@wildberries-ops/contracts';
import {
  feedbacksQuerySchema,
  type FeedbacksQuery,
} from '../wildberries/feedbacks-query.schema.js';
import { ReviewInboxService } from './review-inbox.service.js';

@Controller('feedbacks/inbox')
@UsePipes(new StandardSchemaValidationPipe())
export class ReviewInboxController {
  constructor(private readonly inbox: ReviewInboxService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(
    @Query({ schema: feedbacksQuerySchema }) query: FeedbacksQuery,
  ): Promise<ReviewInboxPage> {
    return this.inbox.list(query);
  }
}
