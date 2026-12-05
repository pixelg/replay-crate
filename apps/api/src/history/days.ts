import { z } from '@hono/zod-openapi'
import { schema, type Db } from '@replay-crate/db'
import { and, countDistinct, eq, gte, lt, sql, sum, type AnyColumn, type SQL } from 'drizzle-orm'

const { episodeListens, plays, tracks } = schema

/** A day's totals as History heads it: every play the filters keep that day, not only the page's. */
export const PlayDay = z
  .object({
    date: z.string().openapi({ description: 'YYYY-MM-DD, in `tz`.', example: '2026-10-13' }),
    plays: z.number().int(),
    ms: z.number().int().openapi({ description: "Time played: an imported play's own, else the track's length." }),
  })
  .openapi('PlayDay')

/** A day's podcast totals as History heads it: every listen the filters keep that day. */
export const ListenDay = z
  .object({
    date: z.string().openapi({ description: 'YYYY-MM-DD, in `tz`.', example: '2026-10-13' }),
    episodes: z.number().int().openapi({ description: 'Episodes listened to: one row each in History.' }),
    ms: z.number().int().openapi({ description: 'Time heard, in episode time.' }),
    approximate: z.boolean().openapi({ description: 'Some of the time is estimated from resume points.' }),
  })
  .openapi('ListenDay')

/** The local date of `column` in `tz`, as YYYY-MM-DD. */
const dayOf = (column: AnyColumn, tz: string) => sql<string>`to_char(${column} at time zone ${tz}, 'YYYY-MM-DD')`

/**
 * `column` falls between the start of the oldest day (in `tz`) that `times` touch and the end of the
 * newest: a range, so the (user_id, time) index serves it. A page lists every play between its first
 * and last, so the days in the range are the page's days.
 */
function onDaysOf(column: AnyColumn, times: Date[], tz: string): SQL {
  const ms = times.map((time) => time.getTime())
  const oldest = new Date(Math.min(...ms)).toISOString()
  const newest = new Date(Math.max(...ms)).toISOString()
  return and(
    gte(column, sql`date_trunc('day', ${oldest}::timestamptz at time zone ${tz}) at time zone ${tz}`),
    lt(column, sql`(date_trunc('day', ${newest}::timestamptz at time zone ${tz}) + interval '1 day') at time zone ${tz}`),
  )!
}

/** Totals for each day (in `tz`) that `times` touch, over all the plays `mine` keeps; newest first. */
export async function playDays(db: Db, mine: SQL, times: Date[], tz: string): Promise<z.infer<typeof PlayDay>[]> {
  if (times.length === 0) return []
  const date = dayOf(plays.playedAt, tz)
  const rows = await db
    .select({
      date,
      plays: sql<number>`count(*)`.mapWith(Number),
      ms: sum(sql`coalesce(${plays.msPlayed}, ${tracks.durationMs})`).mapWith(Number),
    })
    .from(plays)
    .innerJoin(tracks, eq(plays.trackId, tracks.id))
    .where(and(mine, onDaysOf(plays.playedAt, times, tz)))
    // By position: the zone is a parameter, so the expression written twice wouldn't match.
    .groupBy(sql`1`)
    .orderBy(sql`1 desc`)
  return rows
}

/** Totals for each day (in `tz`) that `times` touch, over all the listens `mine` keeps; newest first. */
export async function listenDays(db: Db, mine: SQL, times: Date[], tz: string): Promise<z.infer<typeof ListenDay>[]> {
  if (times.length === 0) return []
  const date = dayOf(episodeListens.endedAt, tz)
  const rows = await db
    .select({
      date,
      episodes: countDistinct(episodeListens.episodeId),
      ms: sum(episodeListens.listenedMs).mapWith(Number),
      approximate: sql<boolean>`bool_or(${episodeListens.source} = 'estimate')`,
    })
    .from(episodeListens)
    .where(and(mine, onDaysOf(episodeListens.endedAt, times, tz)))
    // By position: the zone is a parameter, so the expression written twice wouldn't match.
    .groupBy(sql`1`)
    .orderBy(sql`1 desc`)
  return rows
}
