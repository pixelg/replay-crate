import { schema, type Db } from '@replay-crate/db'
import { and, count, eq, gte, inArray, lt, sql } from 'drizzle-orm'
import { overview } from './overview.ts'
import { heardIn, podcastOverview, podcastTop, type PodcastTopMetric, type PodcastTopType } from './podcasts.ts'
import { addDays, comparedSpan, type Compare, type Span } from './ranges.ts'
import { bucketDates, spanDays } from './span.ts'
import { top, type TopMetric, type TopType } from './top.ts'

const { plays, trackArtists, tracks } = schema

/** Rankings this long cover anything a top list could hold. */
const EVERYTHING = 100_000

/** The other span's days for a response: its first and its last. */
const daysOf = (span: { days: { from: string; to: string } }) => ({ from: span.days.from, until: addDays(span.days.to, -1) })

/**
 * The music overview's counterpart for the span it's compared with: its totals, and per bucket the
 * plays and time of `artistIds` (the compared span's chart groups, so the line sits on their stack).
 * Its buckets line up with the span's by position. Null for all time.
 */
export async function comparedOverview(
  db: Db,
  userId: string,
  { span, how, tz, now, artistIds }: { span: Span; how: Compare; tz: string; now: Date; artistIds: string[] },
) {
  const other = comparedSpan(span, how, now, tz)
  if (!other) return null
  const { totals } = await overview(db, userId, { span: other, tz, now })
  const days = await spanDays(db, userId, { span: other, tz, now })
  const midnight = (day: string) => sql`(${day}::timestamp at time zone ${tz})`
  const byBucket = new Map<string, { plays: number; ms: number }>()
  if (artistIds.length) {
    const rows = await db
      .select({
        bucket: sql<string>`to_char(date_trunc(${days.bucket}, ${plays.playedAt} at time zone ${tz}), 'YYYY-MM-DD')`,
        plays: count(),
        ms: sql<number>`coalesce(sum(coalesce(${plays.msPlayed}, ${tracks.durationMs})), 0)`.mapWith(Number),
      })
      .from(plays)
      .innerJoin(tracks, eq(tracks.id, plays.trackId))
      .innerJoin(trackArtists, and(eq(trackArtists.trackId, plays.trackId), eq(trackArtists.position, 0)))
      .where(
        and(
          eq(plays.userId, userId),
          gte(plays.playedAt, midnight(other.days.from)),
          lt(plays.playedAt, midnight(other.days.to)),
          inArray(trackArtists.artistId, artistIds),
        ),
      )
      .groupBy(sql`1`)
    for (const row of rows) byBucket.set(row.bucket, row)
  }
  return {
    ...daysOf(other),
    totals,
    series: bucketDates({ ...days, startDay: other.days.from }).map((date) => ({
      date,
      plays: byBucket.get(date)?.plays ?? 0,
      minutes: Math.round((byBucket.get(date)?.ms ?? 0) / 60_000),
    })),
  }
}

/** The podcast counterpart: totals, and per bucket the listens and time of `showIds`. */
export async function comparedPodcastOverview(
  db: Db,
  userId: string,
  { span, how, tz, now, showIds }: { span: Span; how: Compare; tz: string; now: Date; showIds: string[] },
) {
  const other = comparedSpan(span, how, now, tz)
  if (!other) return null
  const { totals, series } = await podcastOverview(db, userId, { span: other, tz, now })
  const byBucket = new Map<string, { listens: number; ms: number }>()
  if (showIds.length) {
    const result = (await db.execute(
      sql`select to_char(date_trunc(${other.bucket ?? 'day'}, h.at at time zone ${tz}), 'YYYY-MM-DD') as bucket,
          (count(*) filter (where h.whole))::int as listens, coalesce(sum(h.ms), 0)::float8 as ms
        from ${heardIn(userId, other, tz, now)}
        join episodes e on e.id = h.episode_id
        where e.show_id in (${sql.join(
          showIds.map((id) => sql`${id}`),
          sql`, `,
        )})
        group by 1`,
    )) as unknown as { rows: Array<{ bucket: string; listens: number; ms: number }> }
    for (const row of result.rows) byBucket.set(row.bucket, { listens: row.listens, ms: Number(row.ms) })
  }
  return {
    ...daysOf(other),
    totals,
    series: series.map(({ date }) => ({
      date,
      listens: byBucket.get(date)?.listens ?? 0,
      minutes: Math.round((byBucket.get(date)?.ms ?? 0) / 60_000),
    })),
  }
}

/** Each item's rank in the compared span's own ranking, by id; missing when it wasn't played then. */
export async function comparedRanks(
  db: Db,
  userId: string,
  { type, metric, span, how, tz, now }: { type: TopType; metric: TopMetric; span: Span; how: Compare; tz: string; now: Date },
): Promise<Map<string, number> | null> {
  const other = comparedSpan(span, how, now, tz)
  if (!other) return null
  const ranked = await top(db, userId, { type, metric, span: other, tz, now, limit: EVERYTHING, bare: true })
  return new Map(ranked.map((item) => [item.id, item.rank]))
}

export async function comparedPodcastRanks(
  db: Db,
  userId: string,
  { type, metric, span, how, tz, now }: { type: PodcastTopType; metric: PodcastTopMetric; span: Span; how: Compare; tz: string; now: Date },
): Promise<Map<string, number> | null> {
  const other = comparedSpan(span, how, now, tz)
  if (!other) return null
  const ranked = await podcastTop(db, userId, { type, metric, span: other, tz, now, limit: EVERYTHING })
  return new Map(ranked.map((item) => [item.id, item.rank]))
}
