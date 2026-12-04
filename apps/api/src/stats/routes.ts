import { createRoute, z } from '@hono/zod-openapi'
import { requireUser } from '../auth/middleware.ts'
import type { AppDeps } from '../deps.ts'
import { createRouter, errorResponses, invalidRequest, signedIn } from '../lib/openapi.ts'
import { GenreRef, IsoDateTime, jsonResponse, Rating } from '../lib/schemas.ts'
import { spotifyErrorResponse } from '../spotify/errors.ts'
import { calendarDays, yearsWithPlays } from './calendar.ts'
import { genreStats } from './genres.ts'
import { overview } from './overview.ts'
import { podcastCalendarDays, podcastOverview, podcastTop, yearsWithListens } from './podcasts.ts'
import { compare, localDay, period, range, timeZone, type Range, type Span } from './ranges.ts'
import { comparedOverview, comparedPodcastOverview, comparedPodcastRanks, comparedRanks } from './compare.ts'
import { spotifyTop } from './spotify-top.ts'
import { top } from './top.ts'

const Range = range.openapi('StatsRange', { description: 'A rolling window ending now. `30d` unless `period` is given.' })
const Period = period.openapi('StatsPeriod', {
  description: 'A calendar year (`2019`) or month (`2019-03`), in local days of `tz`. Not with `range`.',
  example: '2019-03',
})
const Tz = timeZone.default('UTC').openapi({ description: 'IANA time zone for day boundaries.', example: 'America/Los_Angeles' })
/** Echoes what the numbers cover: the query's `range` (or the default) or its `period`. */
const Scope = { range: Range.optional(), period: Period.optional() }

const Listening = z.object({ plays: z.number().int(), minutes: z.number().int() }).openapi('Listening')

const Compare = compare.optional().openapi('StatsCompare', {
  description:
    "Compare with the span just before (`previous`: the 30 days before, the month or year before) or the same days a year " +
    'earlier (`year`). A period still going is compared with as many days of the other. Not for `all`.',
})
const Day = z.string().openapi({ description: 'YYYY-MM-DD.' })
/** The compared span's days, first and last. */
const ComparedDays = { from: Day, until: Day }
const PreviousRank = z
  .number()
  .int()
  .nullable()
  .optional()
  .openapi({ description: "With `compare`: its rank in the compared span's own ranking, or null when it wasn't played then." })

const OverviewTotals = z.object({
  plays: z.number().int(),
  minutes: z.number().int(),
  tracks: z.number().int(),
  artists: z.number().int(),
  newTracks: z.number().int(),
})

const getOverview = createRoute({
  method: 'get',
  path: '/stats/overview',
  tags: ['Stats'],
  operationId: 'getStatsOverview',
  summary: 'Totals and listening over time',
  description:
    "Each point splits plays into new tracks (a track's first-ever play) and replays, and by artist: the " +
    "span's top 5 artists by plays (first-credited artist) and everyone else, in plays and minutes. Spans over 90 days " +
    "(a year, all time) are bucketed by week, shorter ones (a month) by day, in the user's time zone; empty buckets are " +
    'zeros. A period still going ends at today.',
  security: signedIn,
  request: {
    query: z.object({ ...Scope, tz: Tz, compare: Compare }),
  },
  responses: {
    200: jsonResponse(
      z.object({
        ...Scope,
        tz: z.string(),
        bucket: z.enum(['day', 'week']),
        totals: OverviewTotals,
        artists: z
          .array(z.object({ id: z.string(), name: z.string(), ...Listening.shape }))
          .openapi({ description: "The span's top artists by plays (not time), most first." }),
        series: z.array(
          z.object({
            date: z.string().openapi({ description: 'Bucket start, YYYY-MM-DD.' }),
            newTracks: z.number().int(),
            replays: z.number().int(),
            minutes: z.number().int(),
            byArtist: z.array(Listening).openapi({ description: 'Per artist in `artists`, same order.' }),
            others: Listening.openapi({ description: 'Everyone else.' }),
          }),
        ),
        openGaps: z.number().int().openapi({ description: 'Unfilled history gaps reaching into the span.' }),
        compared: z
          .object({
            ...ComparedDays,
            totals: OverviewTotals,
            series: z
              .array(z.object({ date: Day, ...Listening.shape }))
              .openapi({ description: "Plays and minutes of this span's top `artists` together, per bucket; lines up with `series` by position." }),
          })
          .nullable()
          .optional()
          .openapi({ description: 'With `compare`: the span it is compared with. Null for `all`.' }),
      }),
      'The overview.',
    ),
    ...errorResponses('invalid_request', 'unauthorized'),
  },
})

const TopQuery = z.object({
  type: z.enum(['tracks', 'artists', 'albums', 'genres']).default('tracks'),
  ...Scope,
  tz: Tz,
  metric: z.enum(['plays', 'minutes']).default('plays'),
  limit: z.coerce.number().int().min(1).max(50).default(10),
  compare: Compare,
})

const getTop = createRoute({
  method: 'get',
  path: '/stats/top',
  tags: ['Stats'],
  operationId: 'getStatsTop',
  summary: 'Most played tracks, artists, albums or genres',
  description:
    'Ranked by play count or listening time, over a rolling `range` or a calendar `period`. Plays without a known ' +
    "duration count the track length. A play counts for every genre its track's artists have, once each; a genre's " +
    '`id` is a `GenreRef` id (the `genre` filter on `/history/plays`).',
  security: signedIn,
  request: { query: TopQuery },
  responses: {
    200: jsonResponse(
      TopQuery.extend({
        items: z.array(
          z
            .object({
              rank: z.number().int(),
              id: z.string(),
              name: z.string(),
              subtitle: z
                .string()
                .nullable()
                .openapi({ description: "Artists, for tracks and albums; a track count for artists, an artist count for genres." }),
              imageUrl: z.string().nullable(),
              plays: z.number().int(),
              minutes: z.number().int(),
              rating: Rating.openapi({ description: 'For tracks; always null for artists and albums.' }),
              previousRank: PreviousRank,
            })
            .openapi('TopItem'),
        ),
      }),
      'The ranking, echoing the query.',
    ),
    ...errorResponses('invalid_request', 'unauthorized'),
  },
})

const getGenres = createRoute({
  method: 'get',
  path: '/stats/genres',
  tags: ['Stats'],
  operationId: 'getStatsGenres',
  summary: 'Genres over time, and genres new to you',
  description:
    "The span's top 5 genres by plays with their plays and minutes per bucket (bucketed like `/stats/overview`), how " +
    'many genres were heard and how many of the plays have a genre at all, and the genres heard for the first time ' +
    "in the span (for `all`, every genre). A play counts for every genre its track's artists have, once each, so " +
    "genres overlap and their plays add up to more than the span's.",
  security: signedIn,
  request: { query: z.object({ ...Scope, tz: Tz }) },
  responses: {
    200: jsonResponse(
      z
        .object({
          ...Scope,
          tz: z.string(),
          bucket: z.enum(['day', 'week']),
          totals: z.object({
            genres: z.number().int().openapi({ description: 'Genres heard in the span.' }),
            newGenres: z.number().int().openapi({ description: 'Of those, heard for the first time.' }),
            plays: z.number().int().openapi({ description: 'Every play in the span.' }),
            taggedPlays: z.number().int().openapi({ description: 'Plays of a track with at least one genre.' }),
          }),
          genres: z.array(GenreRef.extend(Listening.shape)).openapi({ description: "The span's top genres by plays, most first." }),
          series: z.array(
            z.object({
              date: z.string().openapi({ description: 'Bucket start, YYYY-MM-DD.' }),
              byGenre: z.array(Listening).openapi({ description: 'Per genre in `genres`, same order.' }),
            }),
          ),
          newGenres: z
            .array(GenreRef.extend({ plays: z.number().int(), firstPlayedAt: IsoDateTime }))
            .openapi({ description: 'Genres first heard in the span, most played first; at most 12.' }),
        })
        .openapi('StatsGenres'),
      'Genre stats.',
    ),
    ...errorResponses('invalid_request', 'unauthorized'),
  },
})

const getCalendar = createRoute({
  method: 'get',
  path: '/stats/calendar',
  tags: ['Stats'],
  operationId: 'getStatsCalendar',
  summary: 'Plays per day for a year',
  description: "For a calendar heatmap: the year's days that have plays, in the user's time zone, and every year that has plays.",
  security: signedIn,
  request: {
    query: z.object({
      year: z.coerce.number().int().min(1900).max(9999).optional().openapi({ description: 'Defaults to the current year.', example: 2023 }),
      tz: timeZone.default('UTC').openapi({ description: 'IANA time zone for day boundaries.', example: 'America/Los_Angeles' }),
    }),
  },
  responses: {
    200: jsonResponse(
      z.object({
        year: z.number().int(),
        tz: z.string(),
        years: z.array(z.number().int()).openapi({ description: 'Every year with plays, oldest first.' }),
        days: z
          .array(z.object({ date: z.string().openapi({ description: 'YYYY-MM-DD.' }), plays: z.number().int() }))
          .openapi({ description: 'Days with plays, oldest first; the rest had none.' }),
      }),
      'Daily play counts.',
    ),
    ...errorResponses('invalid_request', 'unauthorized'),
  },
})

const SpotifyTopQuery = z.object({
  type: z.enum(['tracks', 'artists']).default('tracks'),
  timeRange: z.enum(['short_term', 'medium_term', 'long_term']).default('short_term').openapi({
    description: "Spotify's windows: about 4 weeks, 6 months, or a year.",
  }),
})

const getSpotifyTop = createRoute({
  method: 'get',
  path: '/stats/spotify-top',
  tags: ['Stats'],
  operationId: 'getSpotifyTop',
  summary: "Spotify's own top tracks or artists",
  description:
    "Spotify's ranking, next to the plays Replay Crate has recorded for each (all time), for comparison. Spotify only " +
    'offers its own fixed windows: there is no range or period here.',
  security: signedIn,
  request: { query: SpotifyTopQuery },
  responses: {
    200: jsonResponse(
      SpotifyTopQuery.extend({
        items: z.array(
          z
            .object({
              rank: z.number().int(),
              id: z.string(),
              name: z.string(),
              subtitle: z.string().nullable(),
              imageUrl: z.string().nullable(),
              plays: z.number().int().openapi({ description: 'Plays Replay Crate has recorded.' }),
            })
            .openapi('SpotifyTopItem'),
        ),
      }),
      "Spotify's ranking, echoing the query.",
    ),
    ...errorResponses('invalid_request', 'unauthorized', 'forbidden', 'not_found', 'reauth_required', 'rate_limited'),
  },
})

const ShowListening = z.object({ listens: z.number().int(), minutes: z.number().int() }).openapi('ShowListening')

const PodcastTotals = z.object({
  listens: z.number().int(),
  minutes: z.number().int(),
  episodes: z.number().int(),
  shows: z.number().int(),
  finished: z.number().int().openapi({ description: 'Episodes listened to in the span that are now played to the end.' }),
})

const getPodcastOverview = createRoute({
  method: 'get',
  path: '/stats/podcasts/overview',
  tags: ['Stats'],
  operationId: 'getPodcastStatsOverview',
  summary: 'Podcast totals and listening over time',
  description:
    "The podcast counterpart of `/stats/overview`: time heard (the episodes' own time, so 2× counts the time " +
    "heard, not the time it took) and listens per bucket, split by the span's top 5 shows by time and everything " +
    'else. Bucketed by week past 90 days, else by day, in local days of `tz`. A listen counts where it ended; an ' +
    "estimated one (from a resume point) spreads its time evenly over its window's days, and counts as a listen on its last.",
  security: signedIn,
  request: { query: z.object({ ...Scope, tz: Tz, compare: Compare }) },
  responses: {
    200: jsonResponse(
      z
        .object({
          ...Scope,
          tz: z.string(),
          bucket: z.enum(['day', 'week']),
          totals: PodcastTotals,
          shows: z
            .array(z.object({ id: z.string(), name: z.string(), thumbUrl: z.string().nullable(), ...ShowListening.shape }))
            .openapi({ description: "The span's top shows by time heard, most first." }),
          series: z.array(
            z.object({
              date: z.string().openapi({ description: 'Bucket start, YYYY-MM-DD.' }),
              listens: z.number().int(),
              minutes: z.number().int(),
              byShow: z.array(ShowListening).openapi({ description: 'Per show in `shows`, same order.' }),
              others: ShowListening.openapi({ description: 'Every other show.' }),
            }),
          ),
          compared: z
            .object({
              ...ComparedDays,
              totals: PodcastTotals,
              series: z
                .array(z.object({ date: Day, ...ShowListening.shape }))
                .openapi({ description: "Listens and minutes of this span's top `shows` together, per bucket; lines up with `series` by position." }),
            })
            .nullable()
            .optional()
            .openapi({ description: 'With `compare`: the span it is compared with. Null for `all`.' }),
        })
        .openapi('PodcastStatsOverview'),
      'The overview.',
    ),
    ...errorResponses('invalid_request', 'unauthorized'),
  },
})

const PodcastTopQuery = z.object({
  type: z.enum(['shows', 'episodes']).default('shows'),
  ...Scope,
  tz: Tz,
  metric: z.enum(['minutes', 'listens']).default('minutes'),
  limit: z.coerce.number().int().min(1).max(50).default(10),
  compare: Compare,
})

const getPodcastTop = createRoute({
  method: 'get',
  path: '/stats/podcasts/top',
  tags: ['Stats'],
  operationId: 'getPodcastStatsTop',
  summary: 'Most listened shows or episodes',
  description: 'Ranked by time heard or by listens, over a rolling `range` or a calendar `period`.',
  security: signedIn,
  request: { query: PodcastTopQuery },
  responses: {
    200: jsonResponse(
      PodcastTopQuery.extend({
        items: z.array(
          z
            .object({
              rank: z.number().int(),
              id: z.string(),
              name: z.string(),
              subtitle: z.string().nullable().openapi({ description: "The show, for episodes; an episode count for shows." }),
              imageUrl: z.string().nullable(),
              listens: z.number().int(),
              minutes: z.number().int(),
              previousRank: PreviousRank,
            })
            .openapi('PodcastTopItem'),
        ),
      }),
      'The ranking, echoing the query.',
    ),
    ...errorResponses('invalid_request', 'unauthorized'),
  },
})

const getPodcastCalendar = createRoute({
  method: 'get',
  path: '/stats/podcasts/calendar',
  tags: ['Stats'],
  operationId: 'getPodcastStatsCalendar',
  summary: 'Podcast time per day for a year',
  description: "For a calendar heatmap: the year's days with listens and the time heard on each, in local days of `tz`, and every year with listens.",
  security: signedIn,
  request: {
    query: z.object({
      year: z.coerce.number().int().min(1900).max(9999).optional().openapi({ description: 'Defaults to the current year.', example: 2023 }),
      tz: Tz,
    }),
  },
  responses: {
    200: jsonResponse(
      z.object({
        year: z.number().int(),
        tz: z.string(),
        years: z.array(z.number().int()).openapi({ description: 'Every year with listens, oldest first.' }),
        days: z
          .array(z.object({ date: z.string().openapi({ description: 'YYYY-MM-DD.' }), listens: z.number().int(), minutes: z.number().int() }))
          .openapi({ description: 'Days with listens, oldest first; the rest had none.' }),
      }),
      'Daily listening.',
    ),
    ...errorResponses('invalid_request', 'unauthorized'),
  },
})

/** What a query covers: its period, or its rolling range (30 days by default). Null when it names both. */
function spanOf({ range, period }: { range?: Range; period?: string }): Span | null {
  if (range !== undefined && period !== undefined) return null
  return period === undefined ? { range: range ?? '30d' } : { period }
}
const bothGiven = () => invalidRequest({ issues: [{ path: ['period'], message: 'Pass either range or period, not both' }] })

export function statsRoutes(deps: AppDeps) {
  const auth = requireUser(deps)
  const now = deps.now ?? (() => new Date())

  return createRouter()
    .openapi({ ...getOverview, middleware: auth }, async (c) => {
      const query = c.req.valid('query')
      const span = spanOf(query)
      if (!span) return c.json(bothGiven(), 400)
      const at = now()
      const result = await overview(deps.db, c.var.user.id, { span, tz: query.tz, now: at })
      if (!query.compare) return c.json(result, 200)
      const artistIds = result.artists.map((artist) => artist.id)
      const compared = await comparedOverview(deps.db, c.var.user.id, { span, how: query.compare, tz: query.tz, now: at, artistIds })
      return c.json({ ...result, compared }, 200)
    })

    .openapi({ ...getTop, middleware: auth }, async (c) => {
      const { type, range, period, tz, metric, limit, compare: how } = c.req.valid('query')
      const span = spanOf({ range, period })
      if (!span) return c.json(bothGiven(), 400)
      const at = now()
      const items = await top(deps.db, c.var.user.id, { type, span, tz, metric, limit, now: at })
      const ranks = how ? await comparedRanks(deps.db, c.var.user.id, { type, metric, span, how, tz, now: at }) : null
      const ranked = ranks ? items.map((item) => ({ ...item, previousRank: ranks.get(item.id) ?? null })) : items
      return c.json({ type, ...span, tz, metric, limit, ...(how && { compare: how }), items: ranked }, 200)
    })

    .openapi({ ...getGenres, middleware: auth }, async (c) => {
      const query = c.req.valid('query')
      const span = spanOf(query)
      if (!span) return c.json(bothGiven(), 400)
      return c.json(await genreStats(deps.db, c.var.user.id, { span, tz: query.tz, now: now() }), 200)
    })

    .openapi({ ...getCalendar, middleware: auth }, async (c) => {
      const { tz, ...query } = c.req.valid('query')
      const userId = c.var.user.id
      const year = query.year ?? Number(localDay(now(), tz).slice(0, 4))
      const [days, years] = await Promise.all([calendarDays(deps.db, userId, { year, tz }), yearsWithPlays(deps.db, userId, tz)])
      return c.json({ year, tz, years, days }, 200)
    })

    .openapi({ ...getPodcastOverview, middleware: auth }, async (c) => {
      const query = c.req.valid('query')
      const span = spanOf(query)
      if (!span) return c.json(bothGiven(), 400)
      const at = now()
      const result = await podcastOverview(deps.db, c.var.user.id, { span, tz: query.tz, now: at })
      if (!query.compare) return c.json(result, 200)
      const showIds = result.shows.map((show) => show.id)
      const compared = await comparedPodcastOverview(deps.db, c.var.user.id, { span, how: query.compare, tz: query.tz, now: at, showIds })
      return c.json({ ...result, compared }, 200)
    })

    .openapi({ ...getPodcastTop, middleware: auth }, async (c) => {
      const { type, range, period, tz, metric, limit, compare: how } = c.req.valid('query')
      const span = spanOf({ range, period })
      if (!span) return c.json(bothGiven(), 400)
      const at = now()
      const items = await podcastTop(deps.db, c.var.user.id, { type, metric, span, tz, limit, now: at })
      const ranks = how ? await comparedPodcastRanks(deps.db, c.var.user.id, { type, metric, span, how, tz, now: at }) : null
      const ranked = ranks ? items.map((item) => ({ ...item, previousRank: ranks.get(item.id) ?? null })) : items
      return c.json({ type, ...span, tz, metric, limit, ...(how && { compare: how }), items: ranked }, 200)
    })

    .openapi({ ...getPodcastCalendar, middleware: auth }, async (c) => {
      const { tz, ...query } = c.req.valid('query')
      const userId = c.var.user.id
      const year = query.year ?? Number(localDay(now(), tz).slice(0, 4))
      const [days, years] = await Promise.all([podcastCalendarDays(deps.db, userId, { year, tz }), yearsWithListens(deps.db, userId, tz)])
      return c.json({ year, tz, years, days }, 200)
    })

    .openapi({ ...getSpotifyTop, middleware: auth }, async (c) => {
      const query = c.req.valid('query')
      try {
        return c.json({ ...query, items: await spotifyTop(deps, c.var.user.id, query) }, 200)
      } catch (error) {
        const response = spotifyErrorResponse(c, error)
        if (response) return response
        throw error
      }
    })
}
