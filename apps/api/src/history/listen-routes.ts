import { createRoute, z } from '@hono/zod-openapi'
import { schema, type Db } from '@replay-crate/db'
import { SpotifyApiError } from '@replay-crate/spotify'
import { and, count, desc, eq, gte, lt, max, sql, type SQL } from 'drizzle-orm'
import { requireUser } from '../auth/middleware.ts'
import type { AppDeps } from '../deps.ts'
import { createRouter, errorResponses, invalidRequest, signedIn } from '../lib/openapi.ts'
import { IsoDateTime, jsonResponse } from '../lib/schemas.ts'
import { pausedUntil, pauseSpotify } from '../jobs/budget.ts'
import { ListenItem, loadEpisodeSummaries, ShowRef } from '../podcasts/present.ts'
import { refreshFollowedShows } from '../podcasts/shows.ts'
import { spotifyErrorResponse } from '../spotify/errors.ts'
import { listenMonths } from '../stats/podcasts.ts'
import { timeZone } from '../stats/ranges.ts'
import { ListenDay, listenDays } from './days.ts'

const { episodeListens, episodes, shows } = schema

/**
 * Where a page of listens ends: the last one's end time and id, as `<ISO time>~<id>`, matching the
 * order (several estimates from one show refresh end at the same moment). A bare time also works,
 * for jumping into the past.
 */
const ListenCursor = z
  .string()
  .regex(/^[^~]+(~\d+)?$/)
  .refine((value) => !Number.isNaN(Date.parse(value.split('~')[0]!)), 'Not a time or a cursor')
  .openapi({ example: '2026-09-21T12:00:00.000Z~1234' })

const listenCursor = (row: { endedAt: Date; id: number }) => `${row.endedAt.toISOString()}~${row.id}`

function olderThan(cursor: string) {
  const [time, id] = cursor.split('~')
  const at = new Date(time!)
  return id === undefined
    ? lt(episodeListens.endedAt, at)
    : sql`(${episodeListens.endedAt}, ${episodeListens.id}) < (${at.toISOString()}::timestamptz, ${Number(id)})`
}

const rowsOf = async <T>(db: Db, query: SQL) => ((await db.execute(query)) as unknown as { rows: T[] }).rows

/** The day a listen ended on, in `tz`. */
const listenDay = (tz: string) => sql`(ended_at at time zone ${tz})::date`

type ListenSource = (typeof schema.listenSource.enumValues)[number]

/**
 * History's rows: each episode's listens on one day in `tz` (the player records a listen every
 * time it's paused and picked up again), as the newest of them with the time heard in all of them.
 * Paged and cut at the cursor as rows, so a page holds as many rows as asked for.
 */
async function dayRows(db: Db, mine: SQL, tz: string, before: string | undefined, limit: number, offset: number) {
  let after = sql`true`
  if (before) {
    const [time, id] = before.split('~')
    const at = new Date(time!).toISOString()
    after = id === undefined ? sql`ended_at < ${at}::timestamptz` : sql`(ended_at, id) < (${at}::timestamptz, ${Number(id)})`
  }
  const rows = await rowsOf<{
    id: string | number
    started_at: string | Date
    ended_at: string | Date
    listened_ms: string | number
    start_position_ms: number | null
    end_position_ms: number | null
    source: ListenSource
    episode_id: string
    approximate: boolean
  }>(
    db,
    sql`
      with mine as (select *, ${listenDay(tz)} as day from episode_listens where ${mine}),
      rows as (
        select distinct on (day, episode_id)
          id, started_at, ended_at, start_position_ms, end_position_ms, source, episode_id,
          sum(listened_ms) over listens as listened_ms,
          bool_or(source = 'estimate') over listens as approximate
        from mine
        window listens as (partition by day, episode_id)
        order by day, episode_id, ended_at desc, id desc
      )
      select * from rows where ${after}
      order by ended_at desc, id desc
      limit ${limit} offset ${offset}`,
  )
  return rows.map((row) => ({
    id: Number(row.id),
    startedAt: new Date(row.started_at),
    endedAt: new Date(row.ended_at),
    listenedMs: Number(row.listened_ms),
    startPositionMs: row.start_position_ms,
    endPositionMs: row.end_position_ms,
    source: row.source,
    episodeId: row.episode_id,
    approximate: row.approximate,
  }))
}

const listListens = createRoute({
  method: 'get',
  path: '/history/listens',
  tags: ['History'],
  operationId: 'listListens',
  summary: 'Podcast listening history',
  description:
    'Episode listens, the most recently ended first. Pass `nextCursor` back as `before` for older ones, or `offset` ' +
    'for numbered pages (which also returns `total`), not both. `show` keeps only listens of that show, and ' +
    '`since` / `until` only listens that ended in that stretch of time. With `tz`, each item is a row of History: ' +
    "an episode's listens on one day in that zone, joined (the newest, with the time heard in all of them), and " +
    'paging and `total` count rows.',
  security: signedIn,
  request: {
    query: z.object({
      before: ListenCursor.optional().openapi({
        description: 'A `nextCursor`, for the listens after it; or a time, for listens that ended strictly before it.',
      }),
      limit: z.coerce.number().int().min(1).max(100).default(50),
      offset: z.coerce.number().int().min(0).optional().openapi({ description: 'Listens to skip, for numbered pages.' }),
      show: z.string().min(1).optional().openapi({ description: 'Only listens of this show (Spotify show id).' }),
      since: IsoDateTime.optional().openapi({ description: 'Only listens that ended at or after this time.' }),
      until: IsoDateTime.optional().openapi({ description: 'Only listens that ended strictly before this time.' }),
      tz: timeZone.optional().openapi({
        description: "Join each episode's listens per day in this IANA zone, as History shows them.",
        example: 'Europe/Berlin',
      }),
    }),
  },
  responses: {
    200: jsonResponse(
      z.object({
        items: z.array(ListenItem),
        nextCursor: z.string().nullable().openapi({ description: 'Where the next page starts; null on the last page.' }),
        total: z
          .number()
          .int()
          .optional()
          .openapi({ description: 'All listens (rows, with `tz`) matching the filters. With `offset` only.' }),
        days: z.array(ListenDay).optional().openapi({
          description:
            'Each day (in `tz`) that the page lists listens on, newest first, with every listen the filters keep that ' +
            'day, on this page or not. With `tz` only.',
        }),
      }),
      'A page of listens.',
    ),
    ...errorResponses('invalid_request', 'unauthorized'),
  },
})

const listListenedShows = createRoute({
  method: 'get',
  path: '/history/listens/shows',
  tags: ['History'],
  operationId: 'listListenedShows',
  summary: 'Shows in the listening history',
  description: 'Every show the user has listened to, with how many listens it has, most listened first: the choices for `show`.',
  security: signedIn,
  responses: {
    200: jsonResponse(
      z.object({ shows: z.array(ShowRef.extend({ listens: z.number().int() }).openapi('ListenedShow')) }),
      'Listened shows.',
    ),
    ...errorResponses('unauthorized'),
  },
})

const getListensTimeline = createRoute({
  method: 'get',
  path: '/history/listens/timeline',
  tags: ['History'],
  operationId: 'getListensTimeline',
  summary: 'Podcast listens per month',
  description: 'How many listens ended in each calendar month of `tz`, newest first; months without listens are left out.',
  security: signedIn,
  request: {
    query: z.object({ tz: timeZone.default('UTC').openapi({ description: 'IANA time zone for month boundaries.', example: 'Europe/Berlin' }) }),
  },
  responses: {
    200: jsonResponse(
      z.object({ months: z.array(z.object({ month: z.string().openapi({ example: '2019-03' }), listens: z.number().int() })) }),
      'Months with listens.',
    ),
    ...errorResponses('invalid_request', 'unauthorized'),
  },
})

const syncListens = createRoute({
  method: 'post',
  path: '/history/listens/sync',
  tags: ['History'],
  operationId: 'syncListens',
  summary: 'Catch up on podcast listening',
  description:
    "Spotify's recently-played never lists episodes, so this reads the shows you follow and refreshes each one's " +
    'latest episodes now (skipping shows refreshed in the last 10 minutes). Where a resume point moved on while the ' +
    "app wasn't watching the player, the difference is recorded as an `estimate` listen spanning the window it " +
    'happened in. Needs the `user-library-read` scope.',
  security: signedIn,
  responses: {
    200: jsonResponse(
      z.object({
        total: z.number().int().openapi({ description: 'Shows followed.' }),
        refreshed: z.number().int().openapi({ description: 'Shows whose latest episodes were fetched.' }),
        estimated: z.number().int().openapi({ description: 'Estimated listens recorded.' }),
      }),
      'Caught up.',
    ),
    ...errorResponses('unauthorized', 'forbidden', 'not_found', 'reauth_required', 'rate_limited'),
  },
})

export function listenRoutes(deps: AppDeps) {
  const { db } = deps
  const auth = requireUser(deps)
  const now = () => deps.now?.() ?? new Date()

  return createRouter()
    .openapi({ ...syncListens, middleware: auth }, async (c) => {
      // While Spotify's Retry-After runs, say so without asking it again.
      const paused = await pausedUntil(db, now())
      if (paused) {
        return c.json({ error: 'rate_limited' as const, retryAfter: Math.ceil((paused.getTime() - now().getTime()) / 1000) }, 503)
      }
      try {
        return c.json(await refreshFollowedShows(deps, c.var.user.id), 200)
      } catch (error) {
        if (error instanceof SpotifyApiError && error.status === 429) {
          await pauseSpotify(db, new Date(now().getTime() + (error.retryAfter ?? 60) * 1000), now())
        }
        const response = spotifyErrorResponse(c, error)
        if (response) return response
        throw error
      }
    })

    .openapi({ ...getListensTimeline, middleware: auth }, async (c) =>
      c.json({ months: await listenMonths(db, c.var.user.id, c.req.valid('query').tz) }, 200),
    )

    .openapi({ ...listListenedShows, middleware: auth }, async (c) => {
      const rows = await db
        .select({ id: shows.id, name: shows.name, thumbUrl: shows.thumbUrl, listens: count(), last: max(episodeListens.endedAt) })
        .from(episodeListens)
        .innerJoin(episodes, eq(episodes.id, episodeListens.episodeId))
        .innerJoin(shows, eq(shows.id, episodes.showId))
        .where(eq(episodeListens.userId, c.var.user.id))
        .groupBy(shows.id)
        .orderBy(desc(count()), desc(max(episodeListens.endedAt)))
      return c.json({ shows: rows.map(({ id, name, thumbUrl, listens }) => ({ id, name, thumbUrl, listens })) }, 200)
    })

    .openapi({ ...listListens, middleware: auth }, async (c) => {
      const userId = c.var.user.id
      const { before, limit, offset, show, since, until, tz } = c.req.valid('query')
      if (before !== undefined && offset !== undefined) {
        return c.json(invalidRequest({ issues: [{ path: ['offset'], message: 'Pass either before or offset, not both' }] }), 400)
      }
      const mine = and(
        eq(episodeListens.userId, userId),
        show
          ? sql`${episodeListens.episodeId} in (select ${episodes.id} from ${episodes} where ${episodes.showId} = ${show})`
          : undefined,
        since ? gte(episodeListens.endedAt, new Date(since)) : undefined,
        until ? lt(episodeListens.endedAt, new Date(until)) : undefined,
      )
      const rows = tz
        ? await dayRows(db, mine!, tz, before, limit + 1, offset ?? 0)
        : await db
            .select()
            .from(episodeListens)
            .where(and(mine, before ? olderThan(before) : undefined))
            .orderBy(desc(episodeListens.endedAt), desc(episodeListens.id))
            .limit(limit + 1)
            .offset(offset ?? 0)
      const page = rows.slice(0, limit)
      const summaries = await loadEpisodeSummaries(
        db,
        userId,
        page.map((row) => row.episodeId),
      )
      const total = async () =>
        tz
          ? Number(
              (
                await rowsOf<{ n: string | number }>(
                  db,
                  sql`select count(*) as n from (select distinct ${listenDay(tz)}, episode_id from episode_listens where ${mine}) d`,
                )
              )[0]?.n ?? 0,
            )
          : ((await db.select({ n: count() }).from(episodeListens).where(mine))[0]?.n ?? 0)
      return c.json(
        {
          items: page.map((row) => ({
            id: row.id,
            startedAt: row.startedAt.toISOString(),
            endedAt: row.endedAt.toISOString(),
            listenedMs: row.listenedMs,
            startPositionMs: row.startPositionMs,
            endPositionMs: row.endPositionMs,
            source: row.source,
            ...('approximate' in row && { approximate: row.approximate }),
            // episode_id is a foreign key, so every listen's episode is there.
            episode: summaries.get(row.episodeId)!,
          })),
          nextCursor: rows.length > limit ? listenCursor(page.at(-1)!) : null,
          ...(offset !== undefined && { total: await total() }),
          ...(tz && {
            days: await listenDays(
              db,
              mine!,
              page.map((row) => row.endedAt),
              tz,
            ),
          }),
        },
        200,
      )
    })
}
