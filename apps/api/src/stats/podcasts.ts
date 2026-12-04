import { schema, type Db } from '@replay-crate/db'
import { count, eq, min, sql, type SQL } from 'drizzle-orm'
import { addDays, echoOf, localDay, spanBounds, spanBucket, weekStart, type Span } from './ranges.ts'

// Podcast stats: the music ones' counterparts over episode listens, measured in time heard
// (`listened_ms`, the episode's own time) and listens, by show rather than artist.

const { episodeListens } = schema

/** Shows given their own area in the chart; the rest are "everything else". */
export const TOP_SHOWS = 5

const minutes = (value: number) => Math.round(value / 60_000)

async function rows<T>(db: Db, query: SQL): Promise<T[]> {
  return ((await db.execute(query)) as unknown as { rows: T[] }).rows
}

/**
 * The user's listening as stats count it, one row per piece: `at` is when it counts, `ms` the time
 * heard then, and `whole` marks the piece that counts as the listen. A listen the app saw is one
 * piece, at its end. An estimated one (from a resume point, `source = 'estimate'`) happened some time
 * in its window, so its time is spread evenly over the window's local days in `tz`; it counts as a
 * listen once, on its last day.
 */
export function heard(userId: string, tz: string): SQL {
  const local = (column: SQL) => sql`(${column} at time zone ${tz})::date`
  const dayStart = (day: SQL) => sql`((${day})::timestamp at time zone ${tz})`
  return sql`(
    select l.id, l.episode_id, l.ended_at as at, l.listened_ms::float8 as ms, true as whole
    from episode_listens l
    where l.user_id = ${userId} and l.source <> 'estimate'
    union all
    select l.id, l.episode_id,
      case when d.day = ${local(sql`l.ended_at`)} then l.ended_at else greatest(l.started_at, ${dayStart(sql`d.day`)}) end as at,
      case when l.ended_at <= l.started_at then l.listened_ms::float8
        else l.listened_ms * extract(epoch from least(l.ended_at, ${dayStart(sql`d.day + 1`)}) - greatest(l.started_at, ${dayStart(sql`d.day`)}))
          / extract(epoch from l.ended_at - l.started_at) end as ms,
      d.day = ${local(sql`l.ended_at`)} as whole
    from episode_listens l
    cross join lateral generate_series(${local(sql`l.started_at`)}, ${local(sql`l.ended_at`)}, interval '1 day') as g(ts)
    cross join lateral (select g.ts::date as day) as d
    where l.user_id = ${userId} and l.source = 'estimate'
  )`
}

/** Pieces of listening in a span's local days of `tz`, as `h`. */
export function heardIn(userId: string, span: Span, tz: string, now: Date, startDay?: string | null): SQL {
  const bounds = spanBounds(span, now, tz)
  const from = startDay === undefined ? bounds.from : startDay
  return sql`(select * from ${heard(userId, tz)} as pieces
    where true
    ${from === null ? sql`` : sql`and pieces.at >= (${from}::timestamp at time zone ${tz})`}
    ${bounds.to === null ? sql`` : sql`and pieces.at < (${bounds.to}::timestamp at time zone ${tz})`}) as h`
}

export type ShowListening = { listens: number; minutes: number }

/**
 * Totals and listening over time for a rolling range or a calendar year or month, like the music
 * overview: time heard per day (or week, past 90 days), split by the span's top shows by time,
 * with the rest as `others`. `finished` counts the span's episodes now played to the end.
 * Estimated listens count their time across their window's days (see `heard`).
 */
export async function podcastOverview(db: Db, userId: string, { span, tz, now }: { span: Span; tz: string; now: Date }) {
  const today = localDay(now, tz)
  const echo = echoOf(span)
  const bucket = spanBucket(span)
  const bounds = spanBounds(span, now, tz)
  let startDay = bounds.from
  const endDay = bounds.to
  if (startDay === null) {
    const [first] = await db.select({ at: min(episodeListens.startedAt) }).from(episodeListens).where(eq(episodeListens.userId, userId))
    startDay = first?.at ? localDay(new Date(first.at), tz) : null
  }
  const empty = { listens: 0, minutes: 0, episodes: 0, shows: 0, finished: 0 }
  if (startDay === null) return { ...echo, tz, bucket, totals: empty, shows: [], series: [] }

  const inSpan = heardIn(userId, span, tz, now, startDay)
  const bucketOf = sql`to_char(date_trunc(${bucket}, h.at at time zone ${tz}), 'YYYY-MM-DD')`
  type Sums = { listens: number; ms: number }
  const byBucket = new Map(
    (
      await rows<{ bucket: string } & Sums>(
        db,
        sql`select ${bucketOf} as bucket, (count(*) filter (where h.whole))::int as listens, coalesce(sum(h.ms), 0)::float8 as ms
          from ${inSpan} group by 1`,
      )
    ).map((row) => [row.bucket, row]),
  )
  const top = await rows<{ id: string; name: string; thumb_url: string | null } & Sums>(
    db,
    sql`select s.id, s.name, s.thumb_url, (count(*) filter (where h.whole))::int as listens, coalesce(sum(h.ms), 0)::float8 as ms
      from ${inSpan}
      join episodes e on e.id = h.episode_id
      join shows s on s.id = e.show_id
      group by s.id order by ms desc, s.name limit ${TOP_SHOWS}`,
  )
  const topIndex = new Map(top.map((show, index) => [show.id, index]))
  const perShow = top.length
    ? await rows<{ bucket: string; show_id: string } & Sums>(
        db,
        sql`select ${bucketOf} as bucket, e.show_id, (count(*) filter (where h.whole))::int as listens, coalesce(sum(h.ms), 0)::float8 as ms
          from ${inSpan}
          join episodes e on e.id = h.episode_id
          where e.show_id in (${sql.join([...topIndex.keys()].map((id) => sql`${id}`), sql`, `)})
          group by 1, 2`,
      )
    : []
  const [totals] = await rows<Sums & { episodes: number; shows: number; finished: number }>(
    db,
    sql`select (count(*) filter (where h.whole))::int as listens, coalesce(sum(h.ms), 0)::float8 as ms,
        count(distinct h.episode_id)::int as episodes, count(distinct e.show_id)::int as shows,
        count(distinct h.episode_id) filter (where p.fully_played)::int as finished
      from ${inSpan}
      join episodes e on e.id = h.episode_id
      left join episode_progress p on p.user_id = ${userId} and p.episode_id = h.episode_id`,
  )

  const showBuckets = new Map<string, ShowListening[]>()
  for (const row of perShow) {
    const listening = showBuckets.get(row.bucket) ?? top.map(() => ({ listens: 0, minutes: 0 }))
    listening[topIndex.get(row.show_id)!] = { listens: row.listens, minutes: Number(row.ms) / 60_000 }
    showBuckets.set(row.bucket, listening)
  }
  const step = bucket === 'week' ? 7 : 1
  const lastDay = endDay === null || addDays(endDay, -1) > today ? today : addDays(endDay, -1)
  const last = bucket === 'week' ? weekStart(lastDay) : lastDay
  const series = []
  for (let date = bucket === 'week' ? weekStart(startDay) : startDay; date <= last; date = addDays(date, step)) {
    const row = byBucket.get(date)
    const byShow = showBuckets.get(date) ?? top.map(() => ({ listens: 0, minutes: 0 }))
    const known = byShow.reduce((sum, show) => ({ listens: sum.listens + show.listens, minutes: sum.minutes + show.minutes }), {
      listens: 0,
      minutes: 0,
    })
    const allMinutes = Number(row?.ms ?? 0) / 60_000
    series.push({
      date,
      listens: row?.listens ?? 0,
      minutes: Math.round(allMinutes),
      byShow: byShow.map((show) => ({ listens: show.listens, minutes: Math.round(show.minutes) })),
      others: { listens: (row?.listens ?? 0) - known.listens, minutes: Math.max(0, Math.round(allMinutes - known.minutes)) },
    })
  }

  return {
    ...echo,
    tz,
    bucket,
    totals: {
      listens: totals?.listens ?? 0,
      minutes: minutes(Number(totals?.ms ?? 0)),
      episodes: totals?.episodes ?? 0,
      shows: totals?.shows ?? 0,
      finished: totals?.finished ?? 0,
    },
    shows: top.map((show) => ({ id: show.id, name: show.name, thumbUrl: show.thumb_url, listens: show.listens, minutes: minutes(Number(show.ms)) })),
    series,
  }
}

export type PodcastTopType = 'shows' | 'episodes'
export type PodcastTopMetric = 'minutes' | 'listens'

/** Most listened shows or episodes in a span, by time heard or listens. */
export async function podcastTop(
  db: Db,
  userId: string,
  { type, metric, span, tz, limit, now }: { type: PodcastTopType; metric: PodcastTopMetric; span: Span; tz: string; limit: number; now: Date },
) {
  const inSpan = heardIn(userId, span, tz, now)
  const order = metric === 'minutes' ? sql`ms desc, listens desc` : sql`listens desc, ms desc`
  type Row = { id: string; name: string; image_url: string | null; subtitle: string | number | null; listens: number; ms: number }
  const ranked =
    type === 'shows'
      ? await rows<Row>(
          db,
          sql`select s.id, s.name, s.thumb_url as image_url, count(distinct h.episode_id)::int as subtitle,
              (count(*) filter (where h.whole))::int as listens, coalesce(sum(h.ms), 0)::float8 as ms
            from ${inSpan}
            join episodes e on e.id = h.episode_id
            join shows s on s.id = e.show_id
            group by s.id order by ${order}, s.name limit ${limit}`,
        )
      : await rows<Row>(
          db,
          sql`select e.id, e.name, coalesce(e.thumb_url, s.thumb_url) as image_url, s.name as subtitle,
              (count(*) filter (where h.whole))::int as listens, coalesce(sum(h.ms), 0)::float8 as ms
            from ${inSpan}
            join episodes e on e.id = h.episode_id
            join shows s on s.id = e.show_id
            group by e.id, s.id order by ${order}, e.name limit ${limit}`,
        )
  return ranked.map((row, index) => ({
    rank: index + 1,
    id: row.id,
    name: row.name,
    subtitle:
      typeof row.subtitle === 'number' ? `${row.subtitle} ${row.subtitle === 1 ? 'episode' : 'episodes'}` : (row.subtitle ?? null),
    imageUrl: row.image_url,
    listens: row.listens,
    minutes: minutes(Number(row.ms)),
  }))
}

/** Time heard and listens per local day of `year` in `tz`, oldest first; days without listens left out. */
export async function podcastCalendarDays(db: Db, userId: string, { year, tz }: { year: number; tz: string }) {
  const days = await rows<{ date: string; listens: number; ms: number }>(
    db,
    sql`select to_char(h.at at time zone ${tz}, 'YYYY-MM-DD') as date, (count(*) filter (where h.whole))::int as listens,
        coalesce(sum(h.ms), 0)::float8 as ms
      from ${heard(userId, tz)} as h
      where h.at >= (${`${year}-01-01`}::timestamp at time zone ${tz}) and h.at < (${`${year + 1}-01-01`}::timestamp at time zone ${tz})
      group by 1 order by 1`,
  )
  return days.map((day) => ({ date: day.date, listens: day.listens, minutes: minutes(Number(day.ms)) }))
}

/** The local years (in `tz`) with listens, oldest first. */
export async function yearsWithListens(db: Db, userId: string, tz: string): Promise<number[]> {
  const rows = await db
    .selectDistinct({ year: sql<number>`extract(year from ${episodeListens.endedAt} at time zone ${tz})::int`.mapWith(Number) })
    .from(episodeListens)
    .where(eq(episodeListens.userId, userId))
  return rows.map((row) => row.year).toSorted((a, b) => a - b)
}

/** Listens per calendar month in `tz`, newest first: the podcast timeline the stats' period picker reads. */
export async function listenMonths(db: Db, userId: string, tz: string) {
  const rows = await db
    .select({ month: sql<string>`to_char(${episodeListens.endedAt} at time zone ${tz}, 'YYYY-MM')`, listens: count() })
    .from(episodeListens)
    .where(eq(episodeListens.userId, userId))
    .groupBy(sql`1`)
  return rows.toSorted((a, b) => b.month.localeCompare(a.month))
}
