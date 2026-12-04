import { schema } from '@replay-crate/db'
import { MetadataApiError } from '@replay-crate/metadata'
import { SpotifyApiError } from '@replay-crate/spotify'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { enqueueGenreLookups } from '../genres/jobs.ts'
import { upsertCatalog } from '../sync/catalog.ts'
import { createTestContext, track } from '../testing.ts'
import { Breaker, TRIP_AFTER } from './breaker.ts'
import { pausedUntil } from './budget.ts'
import { enqueue, FAIL_AFTER, laneStats, listFailedJobs, retryJobs, runJobs } from './queue.ts'

const MINUTE = 60_000
const noPause = { intervalMs: 0 }
const { jobs } = schema

describe('dead-lettered jobs', () => {
  let ctx: Awaited<ReturnType<typeof createTestContext>>
  const trackJob = (ref: string) => ({ kind: 'track' as const, ref, userId: 'pixelg' })
  const queued = () => ctx.db.select().from(jobs)
  /** The job one failure short of being dead-lettered, and due. */
  const nearlyDead = () => ctx.db.update(jobs).set({ attempts: FAIL_AFTER - 1, runAfter: ctx.deps.now!() })

  beforeEach(async () => {
    ctx = await createTestContext()
    await ctx.login()
  })
  afterEach(() => ctx.close())

  it('marks a job failed after too many tries, and no runner takes it again', async () => {
    ctx.spotify.getTrack.mockRejectedValue(new SpotifyApiError(502, 'Bad gateway'))
    await enqueue(ctx.db, [trackJob('bad')], ctx.deps.now!())
    expect(await runJobs(ctx.deps, noPause)).toMatchObject({ retrying: 1, failed: 0 })
    expect(await queued()).toMatchObject([{ attempts: 1, lastError: '502 Bad gateway', failedAt: null }])

    await nearlyDead()
    expect(await runJobs(ctx.deps, noPause)).toMatchObject({ retrying: 0, failed: 1, remaining: 0 })
    expect(await queued()).toMatchObject([{ attempts: FAIL_AFTER, lastError: '502 Bad gateway', failedAt: ctx.deps.now!() }])

    ctx.advance(7 * 24 * 60 * MINUTE)
    expect(await runJobs(ctx.deps, noPause)).toMatchObject({ done: 0, retrying: 0, failed: 0 })
    expect(ctx.spotify.getTrack).toHaveBeenCalledTimes(2)
  })

  it('leaves a failed job dead when it is asked for again, without a second copy', async () => {
    ctx.spotify.getTrack.mockRejectedValue(new Error('network down'))
    await enqueue(ctx.db, [trackJob('bad')], ctx.deps.now!())
    await nearlyDead()
    await runJobs(ctx.deps, noPause)

    await enqueue(ctx.db, [trackJob('bad')], ctx.deps.now!())
    expect(await queued()).toMatchObject([{ ref: 'bad', failedAt: ctx.deps.now!() }])
    expect(await runJobs(ctx.deps, noPause)).toMatchObject({ done: 0, failed: 0 })
  })

  it('lists failed jobs and revives them by id or lane', async () => {
    ctx.spotify.getTrack.mockRejectedValue(new Error('network down'))
    await enqueue(ctx.db, [trackJob('a'), trackJob('b')], ctx.deps.now!())
    await nearlyDead()
    expect(await runJobs(ctx.deps, noPause)).toMatchObject({ failed: 2 })

    const failed = await listFailedJobs(ctx.db)
    expect(failed).toHaveLength(2)
    expect(failed[0]).toMatchObject({ kind: 'track', lane: 'spotify', userId: 'pixelg', attempts: FAIL_AFTER, lastError: 'network down' })
    expect(await listFailedJobs(ctx.db, { limit: 1, where: eq(jobs.ref, 'a') })).toMatchObject([{ ref: 'a' }])

    ctx.advance(MINUTE)
    expect(await retryJobs(ctx.db, [failed.find((job) => job.ref === 'a')!.id], { now: ctx.deps.now!() })).toBe(1)
    expect(await retryJobs(ctx.db, { lane: 'lastfm' })).toBe(0)
    const [revived] = await ctx.db.select().from(jobs).where(eq(jobs.ref, 'a'))
    expect(revived).toMatchObject({ failedAt: null, attempts: 0, runAfter: ctx.deps.now!() })

    ctx.spotify.getTrack.mockReset()
    ctx.library.remember([track('a'), track('b')])
    expect(await runJobs(ctx.deps, noPause)).toMatchObject({ done: 1, remaining: 0 })
    expect(await retryJobs(ctx.db, { lane: 'spotify' }, { now: ctx.deps.now!() })).toBe(1)
    expect(await runJobs(ctx.deps, noPause)).toMatchObject({ done: 1, remaining: 0 })
    expect(await queued()).toEqual([])
  })

  it('never dead-letters a job for a user who has to reconnect', async () => {
    await enqueue(ctx.db, [trackJob('waits')], ctx.deps.now!())
    await ctx.db.update(schema.users).set({ needsReauth: true })
    await nearlyDead()
    expect(await runJobs(ctx.deps, noPause)).toMatchObject({ retrying: 1, failed: 0 })
  })

  it('keeps giving up on a handler that says when (its `gone` cleans up, nothing is dead-lettered)', async () => {
    await upsertCatalog(ctx.db, [track('t', { artists: [['a', 'A']] })])
    ctx.lastfm.getArtistTopTags.mockRejectedValue(new MetadataApiError(503, 'Last.fm error 8: Operation failed'))
    await enqueue(ctx.db, [{ kind: 'genres-lastfm', ref: 'a' }], ctx.deps.now!())
    await ctx.db.update(jobs).set({ attempts: 9 })
    expect(await runJobs(ctx.deps, { api: 'lastfm', intervalMs: 0 })).toMatchObject({ dropped: 1, failed: 0 })
    expect(await ctx.db.select({ kind: jobs.kind, failedAt: jobs.failedAt }).from(jobs)).toEqual([{ kind: 'genres-mb-id', failedAt: null }])
  })

  it("doesn't let dead genre lookups hold up the sweep", async () => {
    await upsertCatalog(
      ctx.db,
      Array.from({ length: 30 }, (_, i) => track(`t${i}`, { artists: [[`a${i}`, `Artist ${i}`]] })),
    )
    expect(await enqueueGenreLookups(ctx.deps)).toBe(30)
    expect(await enqueueGenreLookups(ctx.deps)).toBe(0)
    // Thirty dead lookups (e.g. retried for a day while a reconnect was pending, then failed).
    await ctx.db.update(jobs).set({ failedAt: ctx.deps.now!(), attempts: FAIL_AFTER })
    await upsertCatalog(ctx.db, [track('new', { artists: [['fresh', 'Fresh']] })])
    expect(await enqueueGenreLookups(ctx.deps)).toBe(1)
  })

  it('counts each lane: due, waiting, failed and the oldest due', async () => {
    ctx.spotify.getTrack.mockRejectedValue(new Error('network down'))
    const start = ctx.deps.now!()
    await enqueue(ctx.db, [trackJob('dead')], start)
    await nearlyDead()
    await runJobs(ctx.deps, noPause)
    await enqueue(ctx.db, [trackJob('old'), { kind: 'genres-mb-id', ref: 'x' }], start)
    ctx.advance(MINUTE)
    await enqueue(ctx.db, [trackJob('new')], ctx.deps.now!())
    await enqueue(ctx.db, [trackJob('later')], new Date(ctx.deps.now!().getTime() + MINUTE))

    expect(await laneStats(ctx.db, ctx.deps.now!())).toEqual([
      { lane: 'spotify', due: 2, waiting: 1, failed: 1, oldestDue: start },
      { lane: 'lastfm', due: 0, waiting: 0, failed: 0, oldestDue: null },
      { lane: 'musicbrainz', due: 1, waiting: 0, failed: 0, oldestDue: start },
    ])
  })
})

describe('circuit breaker', () => {
  let ctx: Awaited<ReturnType<typeof createTestContext>>
  const trackJobs = (n: number) => Array.from({ length: n }, (_, i) => ({ kind: 'track' as const, ref: `t${i}`, userId: 'pixelg' }))

  beforeEach(async () => {
    ctx = await createTestContext()
    await ctx.login()
  })
  afterEach(() => ctx.close())

  it(`pauses a lane after ${TRIP_AFTER} failures in a row, longer each trip`, async () => {
    ctx.spotify.getTrack.mockRejectedValue(new SpotifyApiError(503, 'Service unavailable'))
    await enqueue(ctx.db, trackJobs(8), ctx.deps.now!())
    const breaker = new Breaker()

    const first = await runJobs(ctx.deps, { ...noPause, breaker })
    const until = new Date(ctx.deps.now!().getTime() + 5 * MINUTE)
    expect(first).toMatchObject({ retrying: TRIP_AFTER, trippedUntil: until, rateLimitedUntil: until })
    expect(ctx.spotify.getTrack).toHaveBeenCalledTimes(TRIP_AFTER)
    expect(await pausedUntil(ctx.db, ctx.deps.now!())).toEqual(until)
    // The rest wait out the pause, untried.
    expect(await runJobs(ctx.deps, { ...noPause, breaker })).toMatchObject({ done: 0, retrying: 0, rateLimitedUntil: until })

    // Still failing after the pause: twice as long.
    ctx.advance(5 * MINUTE + 1)
    await ctx.db.update(schema.jobs).set({ runAfter: ctx.deps.now!() })
    const second = await runJobs(ctx.deps, { ...noPause, breaker })
    expect(second.trippedUntil).toEqual(new Date(ctx.deps.now!().getTime() + 10 * MINUTE))
  })

  it('starts counting again after a success', async () => {
    ctx.library.remember([track('t2'), track('t5')])
    ctx.spotify.getTrack.mockImplementation(async (_token, id) => {
      if (id === 't2' || id === 't5') return track(id)
      throw new SpotifyApiError(500, 'Server error')
    })
    await enqueue(ctx.db, trackJobs(8), ctx.deps.now!())
    // Two failures, a success, two, a success, two: never five in a row.
    expect(await runJobs(ctx.deps, noPause)).toMatchObject({ done: 2, retrying: 6, trippedUntil: null })
  })

  it("isn't tripped by things the API doesn't have", async () => {
    ctx.spotify.getTrack.mockRejectedValue(new SpotifyApiError(404, 'Not found'))
    await enqueue(ctx.db, trackJobs(8), ctx.deps.now!())
    expect(await runJobs(ctx.deps, noPause)).toMatchObject({ dropped: 8, trippedUntil: null })
  })

  it('pauses each lane on its own', async () => {
    await upsertCatalog(ctx.db, [track('t', { artists: Array.from({ length: 6 }, (_, i): [string, string] => [`a${i}`, `A${i}`]) })])
    ctx.lastfm.getArtistTopTags.mockRejectedValue(new MetadataApiError(503, 'Last.fm error 11: Service offline'))
    await enqueue(ctx.db, Array.from({ length: 6 }, (_, i) => ({ kind: 'genres-lastfm' as const, ref: `a${i}` })), ctx.deps.now!())
    expect(await runJobs(ctx.deps, { api: 'lastfm', intervalMs: 0 })).toMatchObject({ retrying: TRIP_AFTER })
    expect(await pausedUntil(ctx.db, ctx.deps.now!(), 'lastfm')).not.toBeNull()
    expect(await pausedUntil(ctx.db, ctx.deps.now!(), 'spotify')).toBeNull()
  })
})

describe('Breaker', () => {
  it('doubles its pause each trip up to an hour, and resets on success', () => {
    const breaker = new Breaker(1)
    expect([1, 2, 3, 4, 5].map(() => breaker.failure())).toEqual([5, 10, 20, 40, 60].map((m) => m * MINUTE))
    breaker.success()
    expect(breaker.failure()).toBe(5 * MINUTE)
  })
})
