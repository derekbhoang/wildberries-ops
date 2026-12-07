import { randomUUID } from 'node:crypto';
import { and, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { REVIEW_SYNC_INITIAL_TAKE } from './review-sync-window.js';
import {
  reviewRescanState,
  reviewSyncState,
  type ReviewRescanWindow,
  type ReviewSyncRange,
} from './schema.js';

const DAY_S = 86_400;

export async function openReviewRescanWindow(
  db: Pick<NodePgDatabase, 'select' | 'insert'>,
  sellerId: string,
  lookbackDays: number,
  requirePrimaryIdle = false,
): Promise<ReviewRescanWindow | null> {
  const [state] = await db
    .select({
      scannedThroughS: reviewSyncState.scannedThroughS,
      lastSuccessAt: reviewSyncState.lastSuccessAt,
      activeSweep: reviewRescanState.activeSweep,
    })
    .from(reviewSyncState)
    .leftJoin(
      reviewRescanState,
      eq(reviewRescanState.sellerId, reviewSyncState.sellerId),
    )
    .where(
      and(
        eq(reviewSyncState.sellerId, sellerId),
        or(
          isNull(reviewRescanState.nextRunAt),
          lte(reviewRescanState.nextRunAt, sql`statement_timestamp()`),
        ),
        requirePrimaryIdle
          ? and(
              isNull(reviewSyncState.activeWindowEndS),
              gt(reviewSyncState.nextRunAt, sql`statement_timestamp()`),
            )
          : undefined,
      ),
    );

  if (!state?.lastSuccessAt) return null;
  if (state.activeSweep) return state.activeSweep;

  const nowS = Math.floor(Date.now() / 1_000);
  const dateFrom = Math.max(0, nowS - lookbackDays * DAY_S);
  const dateTo = Math.min(nowS, state.scannedThroughS);
  if (dateTo <= dateFrom) return null;

  const pendingRanges: ReviewSyncRange[] = [];
  for (let start = dateFrom; start < dateTo; start += DAY_S) {
    pendingRanges.push({
      dateFrom: start,
      dateTo: Math.min(start + DAY_S, dateTo),
      take: REVIEW_SYNC_INITIAL_TAKE,
    });
  }

  const activeSweep = { id: randomUUID(), dateFrom, dateTo, pendingRanges };
  const [opened] = await db
    .insert(reviewRescanState)
    .values({ sellerId, activeSweep })
    .onConflictDoUpdate({
      target: reviewRescanState.sellerId,
      set: { activeSweep, nextRunAt: null },
      setWhere: and(
        isNull(reviewRescanState.activeSweep),
        or(
          isNull(reviewRescanState.nextRunAt),
          lte(reviewRescanState.nextRunAt, sql`statement_timestamp()`),
        ),
      ),
    })
    .returning({ activeSweep: reviewRescanState.activeSweep });

  if (opened) return opened.activeSweep;

  // Another connection may have opened the sweep while this one was preparing it.
  const [saved] = await db
    .select({ activeSweep: reviewRescanState.activeSweep })
    .from(reviewRescanState)
    .where(eq(reviewRescanState.sellerId, sellerId));
  return saved?.activeSweep ?? null;
}

export async function saveReviewRescanProgress(
  db: Pick<NodePgDatabase, 'update'>,
  sellerId: string,
  expected: ReviewRescanWindow,
  pendingRanges: ReviewSyncRange[],
  intervalMinutes: number,
): Promise<void> {
  const [saved] = await db
    .update(reviewRescanState)
    .set(
      pendingRanges.length > 0
        ? { activeSweep: { ...expected, pendingRanges } }
        : {
            activeSweep: null,
            lastSuccessAt: sql`statement_timestamp()`,
            nextRunAt: sql`greatest(
              ${reviewRescanState.nextRunAt},
              statement_timestamp() + make_interval(mins => ${intervalMinutes}::int)
            )`,
          },
    )
    .where(
      and(
        eq(reviewRescanState.sellerId, sellerId),
        // Match both the sweep ID and the exact progress the caller read.
        eq(reviewRescanState.activeSweep, expected),
      ),
    )
    .returning({ sellerId: reviewRescanState.sellerId });

  if (!saved) throw new Error('The review rescan checkpoint changed.');
}
