import { schema, type Db } from '@replay-crate/db'
import { and, count, eq, inArray, isNotNull, isNull, lte, max, not, or, type SQL } from 'drizzle-orm'
import { budgetStatus, safeBudget, type CallBudget } from '../jobs/budget.ts'
import { inLane, isBackfillKind, LANES } from '../jobs/queue.ts'

const { jobs } = schema
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * When `lookups` Spotify calls will have been made: the calls on hand go at the lane's pace, the
 * rest as the budget refills (`perDay` spread over the day), starting once any pause ends. The
 * bucket keeps refilling through a pause, up to its burst. Assumes the API keeps running, and
 * that every call succeeds.
 */
export function estimateFinish({
  lookups,
  available,
  budget: requested,
  intervalMs,
  pausedUntil,
  now,
}: {
  lookups: number
  available: number
  budget: CallBudget
  intervalMs: number
  pausedUntil: Date | null
  now: Date
}): Date {
  const budget = safeBudget(requested)
  const start = pausedUntil && pausedUntil > now ? pausedUntil : now
  const perMs = budget.perDay / DAY_MS
  const onHand = Math.floor(Math.min(budget.burst, available + (start.getTime() - now.getTime()) * perMs))
  const fast = Math.min(lookups, Math.max(0, onHand))
  const rest = lookups - fast
  const ms = fast * intervalMs + (rest > 0 ? Math.max(rest / perMs, rest * intervalMs) : 0)
  return new Date(start.getTime() + Math.ceil(ms))
}

export type ImportEstimate = {
  /** Spotify lookups to make before the import's last one is done, that one included. */
  lookups: number
  finishAt: Date
  /** When Spotify's lane resumes, if it's paused now. */
  pausedUntil: Date | null
  /** The budget's daily calls, what the estimate mostly turns on. */
  perDay: number
}

/**
 * How long until the user's queued track and episode lookups are done. Track lookups are
 * backfill, so they run after every other Spotify job, oldest due first among backfill: what's
 * ahead of the last one is every other queued Spotify job, and each backfill job due no later.
 * Failed jobs don't run, so they don't count. Null when nothing of the user's is queued.
 */
export async function importEstimate(
  db: Db,
  userId: string,
  requested: CallBudget | undefined,
  now: Date,
): Promise<ImportEstimate | null> {
  const queued = and(isNull(jobs.failedAt), inLane('spotify'))
  const [last] = await db
    .select({ track: max(jobs.runAfter) })
    .from(jobs)
    .where(and(queued, eq(jobs.userId, userId), eq(jobs.kind, 'track')))
  const [lastEpisode] = await db
    .select({ at: max(jobs.runAfter) })
    .from(jobs)
    .where(and(queued, eq(jobs.userId, userId), eq(jobs.kind, 'episode')))
  if (!last?.track && !lastEpisode?.at) return null

  // Without track lookups, only what's due before the last episode lookup runs ahead of it.
  const ahead: SQL | undefined = last?.track
    ? or(not(isBackfillKind()), lte(jobs.runAfter, last.track))
    : and(not(isBackfillKind()), lte(jobs.runAfter, lastEpisode!.at!))
  const [row] = await db.select({ n: count() }).from(jobs).where(and(queued, ahead))
  const lookups = row?.n ?? 0

  const budget = safeBudget(requested ?? LANES.spotify.budget)
  const status = await budgetStatus(db, budget, now, 'spotify')
  return {
    lookups,
    finishAt: estimateFinish({
      lookups,
      available: status.available,
      budget,
      intervalMs: LANES.spotify.intervalMs,
      pausedUntil: status.pausedUntil,
      now,
    }),
    pausedUntil: status.pausedUntil,
    perDay: budget.perDay,
  }
}

/** The user's track and episode lookups that gave up (#389): their plays and listens wait until retried. */
export async function failedLookups(db: Db, userId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(jobs)
    .where(and(eq(jobs.userId, userId), inArray(jobs.kind, ['track', 'episode']), isNotNull(jobs.failedAt)))
  return row?.n ?? 0
}
