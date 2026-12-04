import { schema, type Db } from '@replay-crate/db'
import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm'
import type { AppDeps } from '../deps.ts'
import { GENRE_KINDS } from '../genres/jobs.ts'
import { laneBreakers } from '../jobs/breaker.ts'
import { budgetStatus, DEFAULT_BUDGET, type Api, type PauseReason } from '../jobs/budget.ts'
import type { JobKind } from '../jobs/enqueue.ts'
import { PROCESS_ID } from '../jobs/lease.ts'
import { laneStats, LANES, listFailedJobs, type FailedJob } from '../jobs/queue.ts'
import { parseEditJobRef } from '../playlists/edits.ts'
import { outboxStatus } from '../search/indexer.ts'
import { lastSearchCheck } from '../search/reconcile.ts'

const { artists, episodes, jobs, playlistEdits, playlists, shows, trackArtists, tracks, workerLeases } = schema

/** Catalog lookups: shared by everyone, whoever's token they run with, so every user sees them. */
const CATALOG_KINDS: JobKind[] = ['track', 'artist', ...GENRE_KINDS]
/** Kinds whose ref starts with the user they belong to (`userId:…`). */
const USER_KINDS: JobKind[] = ['episode', 'show', 'playlist-edit']

/**
 * The jobs a user may see and retry: catalog lookups, and their own episode, show and playlist-edit
 * jobs (by the user at the head of the ref, not the token a job runs with). Never another user's.
 */
export const visibleJobs = (userId: string): SQL =>
  sql`(${inArray(jobs.kind, CATALOG_KINDS)} or (${inArray(jobs.kind, USER_KINDS)} and left(${jobs.ref}, ${userId.length + 1}) = ${`${userId}:`}))`

/** The part of a `userId:…:id` ref after its last colon. */
const lastPart = (ref: string) => ref.slice(ref.lastIndexOf(':') + 1)

/**
 * What each job is about, in words: a track "Title — Artist", an artist's name (genre lookups
 * too), an episode "Show — Episode", a show's or playlist's name. Missing from the map when the
 * catalog doesn't have it.
 */
async function labels(db: Db, failed: FailedJob[]): Promise<Map<number, string>> {
  const out = new Map<number, string>()
  const of = (kinds: string[]) => failed.filter((job) => kinds.includes(job.kind))
  const trackJobs = of(['track'])
  const artistJobs = of(['artist', ...GENRE_KINDS])
  const episodeJobs = of(['episode'])
  const showJobs = of(['show'])
  const editJobs = of(['playlist-edit'])

  if (trackJobs.length) {
    const rows = await db
      .select({ id: tracks.id, name: tracks.name, artist: artists.name })
      .from(tracks)
      .leftJoin(trackArtists, and(eq(trackArtists.trackId, tracks.id), eq(trackArtists.position, 0)))
      .leftJoin(artists, eq(artists.id, trackArtists.artistId))
      .where(inArray(tracks.id, trackJobs.map((job) => job.ref)))
    const byId = new Map(rows.map((row) => [row.id, row.artist ? `${row.name} — ${row.artist}` : row.name]))
    for (const job of trackJobs) if (byId.has(job.ref)) out.set(job.id, byId.get(job.ref)!)
  }
  if (artistJobs.length) {
    const rows = await db
      .select({ id: artists.id, name: artists.name })
      .from(artists)
      .where(inArray(artists.id, artistJobs.map((job) => job.ref)))
    const byId = new Map(rows.map((row) => [row.id, row.name]))
    for (const job of artistJobs) if (byId.has(job.ref)) out.set(job.id, byId.get(job.ref)!)
  }
  if (episodeJobs.length) {
    const rows = await db
      .select({ id: episodes.id, name: episodes.name, show: shows.name })
      .from(episodes)
      .leftJoin(shows, eq(shows.id, episodes.showId))
      .where(inArray(episodes.id, episodeJobs.map((job) => lastPart(job.ref))))
    const byId = new Map(rows.map((row) => [row.id, row.show ? `${row.show} — ${row.name}` : row.name]))
    for (const job of episodeJobs) if (byId.has(lastPart(job.ref))) out.set(job.id, byId.get(lastPart(job.ref))!)
  }
  if (showJobs.length) {
    const rows = await db
      .select({ id: shows.id, name: shows.name })
      .from(shows)
      .where(inArray(shows.id, showJobs.map((job) => lastPart(job.ref))))
    const byId = new Map(rows.map((row) => [row.id, row.name]))
    for (const job of showJobs) if (byId.has(lastPart(job.ref))) out.set(job.id, byId.get(lastPart(job.ref))!)
  }
  if (editJobs.length) {
    const playlistOf = (job: FailedJob) => parseEditJobRef(job.ref).playlistId
    const rows = await db
      .select({ id: playlists.id, name: playlists.name })
      .from(playlists)
      .where(inArray(playlists.id, editJobs.map(playlistOf)))
    const byId = new Map(rows.map((row) => [row.id, row.name]))
    for (const job of editJobs) if (byId.has(playlistOf(job))) out.set(job.id, byId.get(playlistOf(job))!)
  }
  return out
}

/** The user's dead-lettered jobs, most recent first, each with a label (the ref when the catalog has none). */
export async function failedJobsFor(db: Db, userId: string, limit: number) {
  const failed = await listFailedJobs(db, { where: visibleJobs(userId), limit })
  const named = await labels(db, failed)
  return failed.map((job) => ({
    id: job.id,
    kind: job.kind,
    lane: job.lane,
    label: named.get(job.id) ?? job.ref,
    attempts: job.attempts,
    lastError: job.lastError,
    failedAt: job.failedAt.toISOString(),
  }))
}

/** A lane's daily budget: Spotify's from settings, the metadata APIs' from `LANES`. */
const budgetOf = (deps: AppDeps, api: Api) => (api === 'spotify' ? (deps.jobBudget ?? DEFAULT_BUDGET) : LANES[api].budget)

/** Each API's pause right now: what the app-wide pill polls. */
export async function apiPauses(deps: AppDeps) {
  const now = deps.now?.() ?? new Date()
  const all = await Promise.all(
    (Object.keys(LANES) as Api[]).map(async (api) => ({ api, ...(await budgetStatus(deps.db, budgetOf(deps, api), now, api)) })),
  )
  return all.flatMap(({ api, pausedUntil, reason }) => (pausedUntil ? [{ api, until: pausedUntil.toISOString(), reason }] : []))
}

type LaneState = 'running' | 'paused' | 'breaker'
const stateOf = (reason: PauseReason | null): LaneState => (reason === 'breaker' ? 'breaker' : 'paused')

/** Everything the Background work page shows, as the user may see it. */
export async function backgroundStatus(deps: AppDeps, userId: string) {
  const { db } = deps
  const now = deps.now?.() ?? new Date()
  const enabled: Record<Api, boolean> = { spotify: true, lastfm: Boolean(deps.lastfm), musicbrainz: Boolean(deps.musicbrainz) }

  const stats = await laneStats(db, now)
  const lanes = await Promise.all(
    stats.map(async (lane) => {
      const budget = budgetOf(deps, lane.lane)
      const status = await budgetStatus(db, budget, now, lane.lane)
      const breaker = laneBreakers.get(lane.lane)
      return {
        api: lane.lane,
        enabled: enabled[lane.lane],
        state: status.pausedUntil ? stateOf(status.reason) : ('running' as LaneState),
        until: status.pausedUntil?.toISOString() ?? null,
        reason: status.reason,
        failures: breaker?.holding() ? breaker.breaker.failures : null,
        due: lane.due,
        waiting: lane.waiting,
        failed: lane.failed,
        oldestDue: lane.oldestDue?.toISOString() ?? null,
        callsAvailable: status.available,
        callsPerDay: budget.perDay,
      }
    }),
  )

  const outbox = await outboxStatus(db)

  const moves = await db
    .select({
      id: playlists.id,
      name: playlists.name,
      unsent: sql<number>`count(*) filter (where ${playlistEdits.failedAt} is null)`.mapWith(Number),
      failed: sql<number>`count(*) filter (where ${playlistEdits.failedAt} is not null)`.mapWith(Number),
      error: sql<string | null>`(array_agg(${playlistEdits.error} order by ${playlistEdits.id} desc) filter (where ${playlistEdits.error} is not null))[1]`,
    })
    .from(playlistEdits)
    .innerJoin(playlists, eq(playlists.id, playlistEdits.playlistId))
    .where(eq(playlistEdits.userId, userId))
    .groupBy(playlists.id, playlists.name)
    .orderBy(asc(playlists.name))

  const leases = await db.select().from(workerLeases).orderBy(asc(workerLeases.name))
  const check = await lastSearchCheck(db)

  return {
    lanes,
    search: {
      engine: deps.search.engine,
      ...outbox,
      oldestDue: outbox.oldestDue?.toISOString() ?? null,
      lastCheck: check && { at: check.checkedAt.toISOString(), missing: check.missing, extra: check.extra },
    },
    playlists: moves.map((row) => ({ ...row, error: row.error ?? null })),
    leases: leases.map((lease) => ({ name: lease.name, mine: lease.holder === PROCESS_ID, expiresAt: lease.expiresAt.toISOString() })),
  }
}
