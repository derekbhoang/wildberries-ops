import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { Pool } from 'pg';
import { z } from 'zod';
import { envSchema } from '../config/env.validation.js';
import { syncReviewPages } from '../db/review-sync-pages.js';
import { WildberriesFeedbackCooldownError } from '../db/wildberries-feedback-cooldown.js';
import { WildberriesModule } from '../wildberries/wildberries.module.js';
import { WildberriesService } from '../wildberries/wildberries.service.js';
import { DrizzleQueryError } from 'drizzle-orm/errors';

const required = z.string().trim().min(1, 'is required');
const syncEnvSchema = envSchema.pick({ WB_API_KEY: true }).extend({
  DATABASE_URL: required,
  WB_SELLER_ID: required,
});
type SyncEnv = z.infer<typeof syncEnvSchema>;

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
      skipProcessEnv: true,
      validationSchema: syncEnvSchema,
    }),
    WildberriesModule,
  ],
})
class ReviewSyncCliModule {}

async function main() {
  const app = await NestFactory.createApplicationContext(ReviewSyncCliModule, {
    abortOnError: false,
    logger: ['warn', 'error'],
  });

  try {
    const config = app.get<ConfigService<SyncEnv, true>>(ConfigService);
    const wildberries = app.get(WildberriesService);
    const sellerId = config.get('WB_SELLER_ID', { infer: true });
    const pool = new Pool({
      connectionString: config.get('DATABASE_URL', { infer: true }),
      connectionTimeoutMillis: 5_000,
    });

    try {
      const result = await syncReviewPages(pool, wildberries, sellerId);
      if (result === null) {
        console.info('Review sync is up to date.');
        return;
      }

      console.log(
        `Review sync complete (pages=${result.pagesFetched}, reviews=${result.reviewsFetched}, from=${result.dateFrom}, to=${result.dateTo}).`,
      );
    } finally {
      await pool.end();
    }
  } finally {
    await app.close();
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof WildberriesFeedbackCooldownError) {
    console.info(error.message);
  } else {
    if (error instanceof DrizzleQueryError) {
      console.error('Review sync failed while writing to PostgreSQL.');
    } else {
      const message = error instanceof Error ? error.message : 'Unexpected error.';
      console.error('Review sync failed.', message);
    }
    process.exitCode = 1;
  }
}
