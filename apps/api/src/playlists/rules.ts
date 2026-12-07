import { schema, type Db } from '@replay-crate/db'
import { and, count, desc, eq, gte, inArray, lt, max, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { loadTrackArtists } from '../history/queries.ts'
import { clampName, combine, MAX_STEPS, opSigns, stepOp, type StepOp } from './combine.ts'

const { albums, artistGenres, genres, plays, trackArtists, trackRatings, tracks } = schema

const DAY_MS = 24 * 60 * 60 * 1000
/** A limit no user's history reaches: every match. */
const ALL = 1_000_000

export const RANGES = { '7d': 7, '30d': 30, '90d': 90, '1y': 365, all: null } as const
const rangeLabels: Record<keyof typeof RANGES, string> = {
  '7d': 'last 7 days',
  '30d': 'last 30 days',
  '90d': 'last 90 days',
  '1y': 'last year',
  all: 'all time',
}

const range = z.enum(['7d', '30d', '90d', '1y', 'all'])
const limit = z.number().int().min(5).max(200).default(50)
/** Only tracks with an artist of this genre (a `GenreRef` id), as History's genre filter counts them. */
const genre = z.number().int().positive().optional().openapi({ description: 'Only tracks with an artist of this genre (a `GenreRef` id).' })

/** Ways to pick tracks from the user's history for a new playlist. */
export const playlistRule = z.discriminatedUnion('kind', [
  /** Most played in a time range. */
  z.object({ kind: z.literal('top'), range: range.default('30d'), genre, limit }),
  /** Everything played recently, newest first. */
  z.object({ kind: z.literal('recent'), range: range.default('7d'), genre, limit }),
  /** Played 3+ times in the last two weeks. */
  z.object({ kind: z.literal('on_repeat'), genre, limit }),
  /** Played a lot once, but not lately. */
  z.object({
    kind: z.literal('forgotten'),
    minPlays: z.number().int().min(2).max(500).default(5),
    idleDays: z.number().int().min(7).max(3650).default(90),
    genre,
    limit,
  }),
  /** Rated at least `minRating` stars, best first. */
  z.object({ kind: z.literal('top_rated'), minRating: z.number().int().min(1).max(5).default(4), genre, limit }),
])
export type PlaylistRule = z.infer<typeof playlistRule>

/** Further rules combined with the first, in order (see `combine`). */
export const playlistSteps = z.array(z.object({ op: stepOp, rule: playlistRule })).max(MAX_STEPS).default([])
export type PlaylistStep = { op: StepOp; rule: PlaylistRule }

/** The most tracks a new playlist may have (as many as creating one takes). */
const MAX_TRACKS = 500

/** The tracks a rule, combined with any further steps, picks, in playlist order, and a name to suggest. */
export async function evaluateRule(db: Db, userId: string, rule: PlaylistRule, now: Date, steps: PlaylistStep[] = []) {
  const picked = await combine(
    rule,
    steps,
    async (each, limit) => (await pickTracks(db, userId, each, now, limit)).map((row) => ({ ...row, id: row.trackId })),
    (each) => each.limit,
    MAX_TRACKS,
  )

  const ids = picked.map((row) => row.trackId)
  const details = ids.length
    ? await db
        .select({ id: tracks.id, name: tracks.name, durationMs: tracks.durationMs, albumName: albums.name, thumbUrl: albums.thumbUrl })
        .from(tracks)
        .innerJoin(albums, eq(albums.id, tracks.albumId))
        .where(inArray(tracks.id, ids))
    : []
  const byId = new Map(details.map((row) => [row.id, row]))
  const artists = await loadTrackArtists(db, ids)

  const [named] =
    rule.genre === undefined ? [] : await db.select({ name: genres.name }).from(genres).where(eq(genres.id, rule.genre))
  const name = [suggestName(rule), ...steps.map((step) => `${opSigns[step.op]} ${suggestName(step.rule, step.op === 'add')}`)].join(' ')
  return {
    suggestedName: clampName(named ? `${name} · ${named.name}` : name),
    tracks: picked.flatMap((row) => {
      const track = byId.get(row.trackId)
      if (!track) return []
      return [
        {
          id: track.id,
          name: track.name,
          durationMs: track.durationMs,
          album: { name: track.albumName, thumbUrl: track.thumbUrl },
          artists: artists.get(track.id) ?? [],
          playCount: row.playCount,
          lastPlayedAt: toIso(row.lastPlayedAt),
          step: row.step,
        },
      ]
    }),
  }
}

/** A rule's tracks in its own order: its `limit` of them, another number, or every match (`null`). */
async function pickTracks(db: Db, userId: string, rule: PlaylistRule, now: Date, limit: number | null = rule.limit) {
  const cap = limit ?? ALL
  // A track of the genre: any of its artists has it.
  const ofGenre = (trackId: typeof plays.trackId | typeof trackRatings.trackId) =>
    rule.genre === undefined
      ? undefined
      : inArray(
          trackId,
          db
            .select({ trackId: trackArtists.trackId })
            .from(trackArtists)
            .innerJoin(artistGenres, eq(artistGenres.artistId, trackArtists.artistId))
            .where(eq(artistGenres.genreId, rule.genre)),
        )
  const mine = and(eq(plays.userId, userId), ofGenre(plays.trackId))
  const since = (days: number | null) => (days === null ? undefined : gte(plays.playedAt, new Date(now.getTime() - days * DAY_MS)))
  const playCount = count()
  const lastPlayedAt = max(plays.playedAt)

  const base = db.select({ trackId: plays.trackId, playCount, lastPlayedAt }).from(plays)

  const picked = await (() => {
    switch (rule.kind) {
      case 'top':
        return base
          .where(and(mine, since(RANGES[rule.range])))
          .groupBy(plays.trackId)
          .orderBy(desc(playCount), desc(lastPlayedAt))
          .limit(cap)
      case 'recent':
        return base
          .where(and(mine, since(RANGES[rule.range])))
          .groupBy(plays.trackId)
          .orderBy(desc(lastPlayedAt))
          .limit(cap)
      case 'on_repeat':
        return base
          .where(and(mine, since(14)))
          .groupBy(plays.trackId)
          .having(gte(playCount, 3))
          .orderBy(desc(playCount), desc(lastPlayedAt))
          .limit(cap)
      case 'forgotten':
        return base
          .where(mine)
          .groupBy(plays.trackId)
          .having(
            and(
              gte(playCount, rule.minPlays),
              lt(lastPlayedAt, sql`${new Date(now.getTime() - rule.idleDays * DAY_MS)}`),
            ),
          )
          .orderBy(desc(playCount))
          .limit(cap)
      case 'top_rated': {
        // From the ratings, so a track rated while it played for the first time counts too.
        const ratedPlays = count(plays.trackId)
        const ratedLast = max(plays.playedAt)
        return db
          .select({ trackId: trackRatings.trackId, playCount: ratedPlays, lastPlayedAt: ratedLast })
          .from(trackRatings)
          .leftJoin(plays, and(eq(plays.trackId, trackRatings.trackId), eq(plays.userId, userId)))
          .where(and(eq(trackRatings.userId, userId), gte(trackRatings.rating, rule.minRating), ofGenre(trackRatings.trackId)))
          .groupBy(trackRatings.trackId, trackRatings.rating)
          .orderBy(desc(trackRatings.rating), desc(ratedPlays), desc(ratedLast))
          .limit(cap)
      }
    }
  })()

  return picked
}

/** `counted`: the rule picks its `limit` of tracks; a step that only leaves tracks out (or in) takes every match. */
function suggestName(rule: PlaylistRule, counted = true): string {
  switch (rule.kind) {
    case 'top':
      return counted ? `Top ${rule.limit} · ${rangeLabels[rule.range]}` : `Most played · ${rangeLabels[rule.range]}`
    case 'recent':
      return `Recently played · ${rangeLabels[rule.range]}`
    case 'on_repeat':
      return 'On repeat'
    case 'forgotten':
      return 'Forgotten favourites'
    case 'top_rated':
      return rule.minRating === 5 ? 'Rated 5 stars' : `Rated ${rule.minRating} stars and up`
  }
}

function toIso(value: Date | string | null | undefined): string | null {
  if (value == null) return null
  return (value instanceof Date ? value : new Date(value)).toISOString()
}
