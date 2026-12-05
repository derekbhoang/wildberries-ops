import { HttpException } from '@nestjs/common';
import { and, eq, gt, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { wildberriesFeedbackCooldowns as cooldowns } from './schema.js';

const INITIAL_FALLBACK_SECONDS = 60;
const MAX_FALLBACK_SECONDS = 15 * 60;
const MAX_RETRY_AFTER_SECONDS = 2_147_483_647;

type CooldownDatabase = Pick<NodePgDatabase, 'select' | 'insert'>;

export class WildberriesFeedbackCooldownError extends Error {
  constructor(readonly retryNotBefore: Date) {
    super(
      `Wildberries feedback requests deferred until ${retryNotBefore.toISOString()}.`,
    );
    this.name = 'WildberriesFeedbackCooldownError';
  }
}

export async function checkWildberriesFeedbackCooldown(
  db: CooldownDatabase,
  sellerId: string,
): Promise<void> {
  const [cooldown] = await db
    .select({ retryNotBefore: cooldowns.retryNotBefore })
    .from(cooldowns)
    .where(
      and(
        eq(cooldowns.sellerId, sellerId),
        gt(cooldowns.retryNotBefore, sql`statement_timestamp()`),
      ),
    );

  if (cooldown) {
    throw new WildberriesFeedbackCooldownError(cooldown.retryNotBefore);
  }
}

function deadlineAfter(seconds: number | SQL<number>) {
  return sql`statement_timestamp() + make_interval(secs => ${seconds}::double precision)`;
}

async function recordCooldown(
  db: CooldownDatabase,
  sellerId: string,
  retryAfterSeconds: number | undefined,
): Promise<Date> {
  const nextFallback = sql<number>`
    case
      when ${cooldowns.retryNotBefore} < statement_timestamp()
        - make_interval(secs => ${MAX_FALLBACK_SECONDS}::double precision)
      then ${INITIAL_FALLBACK_SECONDS}
      else least(
        ${MAX_FALLBACK_SECONDS},
        greatest(${INITIAL_FALLBACK_SECONDS}, ${cooldowns.fallbackSeconds} * 2)
      )
    end
  `;
  const [cooldown] = await db
    .insert(cooldowns)
    .values({
      sellerId,
      retryNotBefore: deadlineAfter(
        retryAfterSeconds ?? INITIAL_FALLBACK_SECONDS,
      ),
      fallbackSeconds:
        retryAfterSeconds === undefined ? INITIAL_FALLBACK_SECONDS : 0,
    })
    .onConflictDoUpdate({
      target: cooldowns.sellerId,
      set: {
        retryNotBefore: sql`greatest(
          ${cooldowns.retryNotBefore},
          ${deadlineAfter(retryAfterSeconds ?? nextFallback)}
        )`,
        fallbackSeconds: retryAfterSeconds === undefined ? nextFallback : 0,
      },
    })
    .returning({ retryNotBefore: cooldowns.retryNotBefore });

  if (!cooldown) {
    throw new Error('Could not record the Wildberries feedback cooldown.');
  }
  return cooldown.retryNotBefore;
}

export async function withWildberriesFeedbackCooldown<T>(
  db: CooldownDatabase,
  sellerId: string,
  operation: () => Promise<T>,
): Promise<T> {
  await checkWildberriesFeedbackCooldown(db, sellerId);

  try {
    return await operation();
  } catch (error) {
    const response =
      error instanceof HttpException ? error.getResponse() : null;
    if (
      typeof response !== 'object' ||
      response === null ||
      !('code' in response) ||
      response.code !== 'WB_RATE_LIMITED'
    ) {
      throw error;
    }

    const retryAfterSeconds =
      'retryAfterSeconds' in response ? response.retryAfterSeconds : undefined;
    const validRetryAfterSeconds =
      typeof retryAfterSeconds === 'number' &&
      Number.isSafeInteger(retryAfterSeconds) &&
      retryAfterSeconds >= 0 &&
      retryAfterSeconds <= MAX_RETRY_AFTER_SECONDS
        ? retryAfterSeconds
        : undefined;

    const retryNotBefore = await recordCooldown(
      db,
      sellerId,
      validRetryAfterSeconds,
    );
    throw new WildberriesFeedbackCooldownError(retryNotBefore);
  }
}
