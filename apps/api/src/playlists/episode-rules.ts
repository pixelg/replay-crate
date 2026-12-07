import { z } from '@hono/zod-openapi'
import { schema, type Db } from '@replay-crate/db'
import { and, desc, eq, gt, gte, inArray, isNotNull, max, or, sql } from 'drizzle-orm'
import { loadEpisodeSummaries } from '../podcasts/present.ts'
import { clampName, combine, MAX_STEPS, opSigns, stepOp, type StepOp } from './combine.ts'
import { RANGES } from './rules.ts'

// Ways to pick episodes for a new playlist, the podcast counterparts of `rules.ts`.

const { episodeListens, episodeProgress, episodeRatings, episodes, userShows } = schema

const DAY_MS = 24 * 60 * 60 * 1000
const range = z.enum(['7d', '30d', '90d', '1y', 'all'])
const limit = z.number().int().min(1).max(200).default(50)
const rangeLabels: Record<keyof typeof RANGES, string> = {
  '7d': 'the last 7 days',
  '30d': 'the last 30 days',
  '90d': 'the last 90 days',
  '1y': 'the last year',
  all: 'all time',
}

export const episodeRule = z
  .discriminatedUnion('kind', [
    /** Started but not finished, the most recently listened first: a queue to get back to. */
    z.object({
      kind: z.literal('unfinished'),
      followedOnly: z.boolean().default(false).openapi({ description: 'Only episodes of shows the user follows.' }),
      limit,
    }),
    /** The unfinished latest episodes of the shows the user follows, newest release first. */
    z.object({ kind: z.literal('newest_from_shows'), days: z.number().int().min(1).max(365).default(14), limit }),
    /** Listened to in a time range, the latest first. */
    z.object({ kind: z.literal('recently_played'), range: range.default('7d'), limit }),
    /** Rated at least `minRating` stars, best first. */
    z.object({ kind: z.literal('top_rated'), minRating: z.number().int().min(1).max(5).default(4), limit }),
  ])
  .openapi('EpisodePlaylistRule')
export type EpisodeRule = z.infer<typeof episodeRule>

/** Further rules combined with the first, in order (see `combine`). */
export const episodeSteps = z.array(z.object({ op: stepOp, rule: episodeRule })).max(MAX_STEPS).default([])
export type EpisodeStep = { op: StepOp; rule: EpisodeRule }

/** The most episodes a new playlist may have (as many as creating one takes). */
const MAX_EPISODES = 500
/** A limit no user's listening reaches: every match. */
const ALL = 1_000_000

/** The episodes a rule, combined with any further steps, picks, in playlist order, and a name to suggest. */
export async function evaluateEpisodeRule(db: Db, userId: string, rule: EpisodeRule, now: Date, steps: EpisodeStep[] = []) {
  const picked = await combine(
    rule,
    steps,
    async (each, limit) => (await pickEpisodes(db, userId, each, now, limit)).map((id) => ({ id })),
    (each) => each.limit,
    MAX_EPISODES,
  )
  const summaries = await loadEpisodeSummaries(db, userId, picked.map((item) => item.id))
  const name = [suggestName(rule), ...steps.map((step) => `${opSigns[step.op]} ${suggestName(step.rule)}`)].join(' ')
  return {
    suggestedName: clampName(name),
    episodes: picked.flatMap(({ id, step }) => {
      const summary = summaries.get(id)
      return summary ? [{ ...summary, step }] : []
    }),
  }
}

function suggestName(rule: EpisodeRule): string {
  switch (rule.kind) {
    case 'unfinished':
      return rule.followedOnly ? 'Unfinished from your shows' : 'Unfinished episodes'
    case 'newest_from_shows':
      return 'New from your shows'
    case 'recently_played':
      return `Podcasts from ${rangeLabels[rule.range]}`
    case 'top_rated':
      return rule.minRating === 5 ? 'Five-star episodes' : `Top rated episodes (${rule.minRating}★ and up)`
  }
}

/** A rule's episode ids in its own order: its `limit` of them, another number, or every match (`null`). */
async function pickEpisodes(db: Db, userId: string, rule: EpisodeRule, now: Date, limit: number | null): Promise<string[]> {
  const cap = limit ?? ALL
  const progressJoin = and(eq(episodeProgress.episodeId, episodes.id), eq(episodeProgress.userId, userId))
  const lastListen = max(episodeListens.endedAt)
  let ids: string[]
  switch (rule.kind) {
    case 'unfinished': {
      const rows = await db
        .select({ id: episodes.id })
        .from(episodes)
        .innerJoin(episodeProgress, progressJoin)
        .leftJoin(episodeListens, and(eq(episodeListens.episodeId, episodes.id), eq(episodeListens.userId, userId)))
        .where(
          and(
            eq(episodeProgress.fullyPlayed, false),
            gt(episodeProgress.resumePositionMs, 0),
            rule.followedOnly
              ? inArray(episodes.showId, db.select({ showId: userShows.showId }).from(userShows).where(eq(userShows.userId, userId)))
              : undefined,
          ),
        )
        .groupBy(episodes.id, episodeProgress.updatedAt)
        .orderBy(sql`${lastListen} desc nulls last`, desc(episodeProgress.updatedAt))
        .limit(cap)
      ids = rows.map((row) => row.id)
      break
    }
    case 'newest_from_shows': {
      const since = new Date(now.getTime() - rule.days * DAY_MS).toISOString().slice(0, 10)
      const rows = await db
        .select({ id: episodes.id })
        .from(episodes)
        .innerJoin(userShows, and(eq(userShows.showId, episodes.showId), eq(userShows.userId, userId)))
        .leftJoin(episodeProgress, progressJoin)
        .where(
          and(
            isNotNull(episodes.releaseDate),
            sql`${episodes.releaseDate} >= ${since}`,
            or(sql`${episodeProgress.fullyPlayed} is null`, eq(episodeProgress.fullyPlayed, false)),
          ),
        )
        .orderBy(desc(episodes.releaseDate), episodes.name)
        .limit(cap)
      ids = rows.map((row) => row.id)
      break
    }
    case 'recently_played': {
      const days = RANGES[rule.range]
      const rows = await db
        .select({ id: episodeListens.episodeId, last: lastListen })
        .from(episodeListens)
        .where(
          and(
            eq(episodeListens.userId, userId),
            days === null ? undefined : gte(episodeListens.endedAt, new Date(now.getTime() - days * DAY_MS)),
          ),
        )
        .groupBy(episodeListens.episodeId)
        .orderBy(desc(lastListen))
        .limit(cap)
      ids = rows.map((row) => row.id)
      break
    }
    case 'top_rated': {
      const rows = await db
        .select({ id: episodeRatings.episodeId })
        .from(episodeRatings)
        .where(and(eq(episodeRatings.userId, userId), gte(episodeRatings.rating, rule.minRating)))
        .orderBy(desc(episodeRatings.rating), desc(episodeRatings.updatedAt))
        .limit(cap)
      ids = rows.map((row) => row.id)
      break
    }
  }
  return ids
}
