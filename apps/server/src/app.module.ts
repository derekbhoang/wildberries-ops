import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { envSchema } from './config/env.validation.js';
import { FeedbackDraftsModule } from './feedback-drafts/feedback-drafts.module.js';
import { ReviewInboxModule } from './review-inbox/review-inbox.module.js';
import { ReviewSyncScheduler } from './review-sync.scheduler.js';
import { WildberriesModule } from './wildberries/wildberries.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
      skipProcessEnv: true,
      validationSchema: envSchema,
    }),
    ScheduleModule.forRoot(),
    WildberriesModule,
    FeedbackDraftsModule,
    ReviewInboxModule,
  ],
  controllers: [AppController],
  providers: [AppService, ReviewSyncScheduler],
})
export class AppModule {}
