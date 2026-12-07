import { createHash } from 'node:crypto';
import { and, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { reviewSyncState, type ReviewSyncRange } from './schema.js';
import { checkWildberriesFeedbackCooldown } from './wildberries-feedback-cooldown.js';

const MAX_SYNC_WINDOW_S = 3 * 24 * 60 * 60;
const REVIEW_SYNC_OVERLAP_S = 10 * 60;
export const REVIEW_SYNC_INITIAL_TAKE = 100;

export type ReviewSyncWindow = {
  checkpointS: number;
  dateFrom: number;
  dateTo: number;
  pendingRanges: ReviewSyncRange[] | null;
};

async function openReviewSyncWindow(
  db: Pick<NodePgDatabase, 'insert'>,
  sellerId: string,
  intervalMinutes?: number,
): Promise<ReviewSyncWindow | null> {
  const nowS = Math.floor(Date.now() / 1_000);
  const nextRunAt =
    intervalMinutes === undefined
      ? undefined
      : sql`now() + make_interval(mins => ${intervalMinutes}::int)`;

  const [row] = await db
    .insert(reviewSyncState)
    .values({
      sellerId,
      scannedThroughS: nowS - MAX_SYNC_WINDOW_S,
      activeWindowEndS: nowS,
      nextRunAt,
    })
    .onConflictDoUpdate({
      target: reviewSyncState.sellerId,
      set: {
        nextRunAt,
        activeWindowEndS: sql`coalesce(
          ${reviewSyncState.activeWindowEndS},
          least(
            excluded.active_window_end_s,
            ${reviewSyncState.scannedThroughS} +
              ${MAX_SYNC_WINDOW_S - REVIEW_SYNC_OVERLAP_S}
          )
        )`,
      },
      setWhere: and(
        or(
          isNotNull(reviewSyncState.activeWindowEndS),
          lt(reviewSyncState.scannedThroughS, nowS),
        ),
        intervalMinutes === undefined
          ? undefined
          : or(
              isNull(reviewSyncState.nextRunAt),
              lte(reviewSyncState.nextRunAt, sql`now()`),
            ),
      ),
    })
    .returning({
      checkpointS: reviewSyncState.scannedThroughS,
      dateTo: reviewSyncState.activeWindowEndS,
      pendingRanges: reviewSyncState.pendingRanges,
      lastSuccessAt: reviewSyncState.lastSuccessAt,
    });

  if (!row) return null;

  if (row.dateTo === null) {
    throw new Error('The review sync window has no end time.');
  }

  const dateFrom =
    row.lastSuccessAt === null
      ? row.checkpointS
      : Math.min(
          row.checkpointS,
          Math.max(
            0,
            row.checkpointS - REVIEW_SYNC_OVERLAP_S,
            row.dateTo - MAX_SYNC_WINDOW_S,
          ),
        );

  return {
    checkpointS: row.checkpointS,
    dateFrom,
    dateTo: row.dateTo,
    // Match the active window in case an older worker completed a previous one.
    pendingRanges:
      row.pendingRanges?.at(-1)?.dateTo === row.dateTo
        ? row.pendingRanges
        : null,
  };
}

export async function withReviewSyncLock<T>(
  pool: Pool,
  sellerId: string,
  run: (db: NodePgDatabase) => Promise<T>,
  { skipLocked }: { skipLocked: boolean },
): Promise<T | null> {
  const lockKey = createHash('sha256')
    .update('wildberries-ops:review-sync\0')
    .update(sellerId)
    .digest()
    .readBigInt64BE()
    .toString();

  const client = await pool.connect();
  let connectionError: Error | undefined;
  client.on('error', (error: Error) => {
    connectionError ??= error;
  });

  try {
    const { rows } = await client.query<{ acquired: boolean }>(
      'select pg_try_advisory_lock($1::bigint) as acquired',
      [lockKey],
    );

    if (!rows[0]?.acquired) {
      if (skipLocked) return null;
      throw new Error('A review sync is already running for this seller.');
    }

    const db = drizzle({ client });
    await checkWildberriesFeedbackCooldown(db, sellerId);
    if (connectionError) throw connectionError;
    const result = await run(db);
    if (connectionError) throw connectionError;

    return result;
  } finally {
    // Destroying the session releases its advisory lock.
    client.release(true);
  }
}

export function withReviewSyncWindow<T>(
  pool: Pool,
  sellerId: string,
  run: (db: NodePgDatabase, window: ReviewSyncWindow) => Promise<T>,
  intervalMinutes?: number,
): Promise<T | null> {
  return withReviewSyncLock(
    pool,
    sellerId,
    async (db) => {
      const window = await openReviewSyncWindow(db, sellerId, intervalMinutes);
      return window ? run(db, window) : null;
    },
    { skipLocked: intervalMinutes !== undefined },
  );
}
