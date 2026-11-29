import { createHash } from 'node:crypto';
import { isNotNull, lt, or, sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { reviewSyncState } from './schema.js';

const MAX_SYNC_WINDOW_S = 3 * 24 * 60 * 60;
const REVIEW_SYNC_OVERLAP_S = 10 * 60;

export type ReviewSyncWindow = {
  checkpointS: number;
  dateFrom: number;
  dateTo: number;
};

async function openReviewSyncWindow(
  db: Pick<NodePgDatabase, 'insert'>,
  sellerId: string,
  nowS = Math.floor(Date.now() / 1_000),
): Promise<ReviewSyncWindow | null> {
  const [row] = await db
    .insert(reviewSyncState)
    .values({
      sellerId,
      scannedThroughS: nowS - MAX_SYNC_WINDOW_S,
      activeWindowEndS: nowS,
    })
    .onConflictDoUpdate({
      target: reviewSyncState.sellerId,
      set: {
        activeWindowEndS: sql`coalesce(
          ${reviewSyncState.activeWindowEndS},
          least(
            excluded.active_window_end_s,
            ${reviewSyncState.scannedThroughS} +
              ${MAX_SYNC_WINDOW_S - REVIEW_SYNC_OVERLAP_S}
          )
        )`,
      },
      setWhere: or(
        isNotNull(reviewSyncState.activeWindowEndS),
        lt(reviewSyncState.scannedThroughS, nowS),
      ),
    })
    .returning({
      checkpointS: reviewSyncState.scannedThroughS,
      dateTo: reviewSyncState.activeWindowEndS,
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
  };
}

export async function withReviewSyncWindow<T>(
  pool: Pool,
  sellerId: string,
  run: (db: NodePgDatabase, window: ReviewSyncWindow) => Promise<T>,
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
      throw new Error('A review sync is already running for this seller.');
    }

    const db = drizzle({ client });
    const window = await openReviewSyncWindow(db, sellerId);
    if (connectionError) throw connectionError;
    if (!window) return null;

    const result = await run(db, window);
    if (connectionError) throw connectionError;

    return result;
  } finally {
    // Destroying the session releases its advisory lock.
    client.release(true);
  }
}
