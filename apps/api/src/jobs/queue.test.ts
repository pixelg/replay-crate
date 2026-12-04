import { schema } from '@replay-crate/db'
import { SpotifyApiError, SpotifyAuthError } from '@replay-crate/spotify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestContext, episode, track } from '../testing.ts'
import { pausedUntil } from './budget.ts'
import { enqueue, jobStatus, runJobs } from './queue.ts'

const MINUTE = 60_000
const noPause = { intervalMs: 0 }

describe('job queue', () => {
  let ctx: Awaited<ReturnType<typeof createTestContext>>
  const trackJob = (ref: string) => ({ kind: 'track' as const, ref, userId: 'pixelg' })
  const queued = () => ctx.db.select().from(schema.jobs)

  beforeEach(async () => {
    ctx = await createTestContext()
    await ctx.login()
  })
  afterEach(() => ctx.close())

  it('fetches a track into the catalog and removes the job', async () => {
    ctx.library.remember([track('abc', { name: 'Imported Song', album: ['alb', 'Some Album'], artists: [['ar', 'Artist']] })])
    await enqueue(ctx.db, [trackJob('abc')], ctx.deps.now!())

    expect(await runJobs(ctx.deps, noPause)).toMatchObject({ done: 1, remaining: 0 })
    expect(ctx.spotify.getTrack).toHaveBeenCalledWith('access-1', 'abc')
    expect(await ctx.db.select({ id: schema.tracks.id, name: schema.tracks.name }).from(schema.tracks)).toEqual([
      { id: 'abc', name: 'Imported Song' },
    ])
    expect(await queued()).toEqual([])
  })

  it('ignores a job that is already queued', async () => {
    await enqueue(ctx.db, [trackJob('a'), trackJob('a'), trackJob('b')], ctx.deps.now!())
    await enqueue(ctx.db, [trackJob('a')], ctx.deps.now!())
    expect(await queued()).toHaveLength(2)
  })

  it('runs other jobs before a backfill of tracks, however long it has waited', async () => {
    ctx.library.addEpisodes(episode('ep1'))
    await enqueue(ctx.db, [trackJob('a'), trackJob('b')], ctx.deps.now!())
    ctx.advance(60_000)
    await enqueue(ctx.db, [{ kind: 'episode', ref: 'pixelg:ep1', userId: 'pixelg' }], ctx.deps.now!())

    expect(await runJobs(ctx.deps, { ...noPause, limit: 1 })).toMatchObject({ done: 1, remaining: 2 })
    expect(ctx.spotify.getEpisode).toHaveBeenCalledWith('access-1', 'ep1')
    expect(ctx.spotify.getTrack).not.toHaveBeenCalled()
  })

  it('keeps backfill last within a batch that mixes kinds', async () => {
    ctx.library.addEpisodes(episode('ep1'))
    ctx.library.remember([track('a'), track('b')])
    await enqueue(ctx.db, [trackJob('a'), trackJob('b')], ctx.deps.now!())
    ctx.advance(60_000)
    await enqueue(ctx.db, [{ kind: 'episode', ref: 'pixelg:ep1', userId: 'pixelg' }], ctx.deps.now!())

    // One batch holds all three, the tracks with the older ids; the budget allows one call.
    expect(await runJobs(ctx.deps, { ...noPause, budget: { perDay: 2_400, burst: 1 } })).toMatchObject({ done: 1, remaining: 2 })
    expect(ctx.spotify.getEpisode).toHaveBeenCalledOnce()
    expect(ctx.spotify.getTrack).not.toHaveBeenCalled()
  })

  it('drops jobs for things Spotify no longer has', async () => {
    ctx.spotify.getTrack.mockRejectedValueOnce(new SpotifyApiError(404, 'gone'))
    await enqueue(ctx.db, [trackJob('gone'), trackJob('fine')], ctx.deps.now!())
    expect(await runJobs(ctx.deps, noPause)).toMatchObject({ done: 1, dropped: 1, remaining: 0 })
  })

  it('stops the batch and waits when rate limited', async () => {
    ctx.spotify.getTrack.mockRejectedValueOnce(new SpotifyApiError(429, 'slow down', 30))
    await enqueue(ctx.db, [trackJob('first'), trackJob('second')], ctx.deps.now!())

    const result = await runJobs(ctx.deps, noPause)
    expect(result).toMatchObject({ done: 0, remaining: 2, rateLimitedUntil: new Date('2026-09-21T12:00:30Z') })
    expect(ctx.spotify.getTrack).toHaveBeenCalledOnce()

    // Neither is due until Retry-After has passed: "second" wasn't tried, and doesn't jump the wait.
    expect(await runJobs(ctx.deps, noPause)).toMatchObject({ done: 0, remaining: 2 })
    ctx.advance(31_000)
    expect(await runJobs(ctx.deps, noPause)).toMatchObject({ done: 2, remaining: 0 })
    expect(ctx.spotify.getTrack).toHaveBeenCalledTimes(3)
  })

  it('never gives the same job to two runners', async () => {
    const refs = Array.from({ length: 30 }, (_, i) => `t${i}`)
    ctx.library.remember(refs.map((ref) => track(ref)))
    await enqueue(ctx.db, refs.map(trackJob), ctx.deps.now!())

    const [a, b] = await Promise.all([runJobs(ctx.deps, noPause), runJobs(ctx.deps, noPause)])
    expect(a.done + b.done).toBe(30)
    // Each track fetched exactly once between them.
    const fetched = ctx.spotify.getTrack.mock.calls.map(([, id]) => id)
    expect(fetched.toSorted()).toEqual(refs.toSorted())
  })

  it('keeps a steady pace between Spotify calls', async () => {
    ctx.library.remember(['a', 'b', 'c'].map((ref) => track(ref)))
    await enqueue(ctx.db, ['a', 'b', 'c'].map(trackJob), ctx.deps.now!())
    const waits: number[] = []
    // The runner paces by the real clock; held still, no time passes between calls however busy the machine is.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    try {
      await runJobs(ctx.deps, { intervalMs: 300, sleep: async (ms) => void waits.push(ms) })
    } finally {
      clock.mockRestore()
    }
    // No wait before the first call; the whole 300ms before each of the others.
    expect(waits).toEqual([300, 300])
  })

  it('hands back jobs it reserved but ran out of time for', async () => {
    ctx.library.remember(['a', 'b', 'c'].map((ref) => track(ref)))
    await enqueue(ctx.db, ['a', 'b', 'c'].map(trackJob), ctx.deps.now!())
    // The first call outlasts the budget.
    ctx.spotify.getTrack.mockImplementationOnce(async (_token, id) => {
      await new Promise((resolve) => setTimeout(resolve, 60))
      return track(id)
    })
    expect(await runJobs(ctx.deps, { budgetMs: 30, intervalMs: 0 })).toMatchObject({ done: 1, remaining: 2 })
    // The other two are due again now, not held for the reservation's five minutes.
    const left = await queued()
    expect(left.map((job) => job.runAfter)).toEqual([ctx.deps.now!(), ctx.deps.now!()])
  })

  it("records Spotify's Retry-After, so no process calls before it passes", async () => {
    ctx.spotify.getTrack.mockRejectedValueOnce(new SpotifyApiError(429, 'slow down', 23 * 60 * 60))
    ctx.library.remember(['a', 'b'].map((ref) => track(ref)))
    await enqueue(ctx.db, [trackJob('a'), trackJob('b')], ctx.deps.now!())
    const until = new Date(ctx.deps.now!().getTime() + 23 * 60 * MINUTE)
    expect(await runJobs(ctx.deps, noPause)).toMatchObject({ done: 0, rateLimitedUntil: until })
    expect(await pausedUntil(ctx.db, ctx.deps.now!())).toEqual(until)

    // Another process, or this one restarted, with jobs that are due: still no call.
    await ctx.db.update(schema.jobs).set({ runAfter: ctx.deps.now!() })
    expect(await runJobs(ctx.deps, noPause)).toMatchObject({ done: 0, rateLimitedUntil: until })
    expect(ctx.spotify.getTrack).toHaveBeenCalledOnce()

    ctx.advance(23 * 60 * MINUTE + 1)
    expect(await runJobs(ctx.deps, noPause)).toMatchObject({ done: 2, rateLimitedUntil: null })
  })

  it('stops when the daily budget is spent, handing the rest back', async () => {
    const refs = ['a', 'b', 'c', 'd']
    ctx.library.remember(refs.map((ref) => track(ref)))
    await enqueue(ctx.db, refs.map(trackJob), ctx.deps.now!())
    const budget = { perDay: 2_400, burst: 2 }
    const result = await runJobs(ctx.deps, { ...noPause, budget })
    expect(result).toMatchObject({ done: 2, remaining: 2, budgetUntil: new Date(ctx.deps.now!().getTime() + 36_000) })
    expect((await queued()).every((job) => job.runAfter <= ctx.deps.now!())).toBe(true)

    ctx.advance(72_000)
    expect(await runJobs(ctx.deps, { ...noPause, budget })).toMatchObject({ done: 2, remaining: 0 })
  })

  it("hands a shared job to the next user who asks when its owner has to reconnect", async () => {
    ctx.library.remember([track('abc', { name: 'Imported Song', album: ['alb', 'Some Album'], artists: [['ar', 'Artist']] })])
    await enqueue(ctx.db, [trackJob('abc')], ctx.deps.now!())
    await ctx.db.update(schema.users).set({ needsReauth: true })
    expect(await runJobs(ctx.deps, noPause)).toMatchObject({ retrying: 1 })

    // Another user's import needs the same track.
    const [owner] = await ctx.db.select().from(schema.users)
    await ctx.db.insert(schema.users).values({ ...owner!, id: 'friend', needsReauth: false })
    await enqueue(ctx.db, [{ kind: 'track', ref: 'abc', userId: 'friend' }], ctx.deps.now!())
    expect(await queued()).toMatchObject([{ ref: 'abc', userId: 'friend', runAfter: ctx.deps.now!() }])
    expect(await runJobs(ctx.deps, noPause)).toMatchObject({ done: 1, remaining: 0 })

    // A connected owner keeps its job.
    await ctx.db.update(schema.users).set({ needsReauth: false })
    await enqueue(ctx.db, [trackJob('def')], ctx.deps.now!())
    await enqueue(ctx.db, [{ kind: 'track', ref: 'def', userId: 'friend' }], ctx.deps.now!())
    expect(await queued()).toMatchObject([{ ref: 'def', userId: 'pixelg' }])
  })

  it('retries other failures with growing backoff', async () => {
    ctx.spotify.getTrack.mockRejectedValue(new Error('network down'))
    await enqueue(ctx.db, [trackJob('flaky')], ctx.deps.now!())

    expect(await runJobs(ctx.deps, noPause)).toMatchObject({ retrying: 1, remaining: 1 })
    let [job] = await queued()
    expect(job).toMatchObject({ attempts: 1, lastError: 'network down', runAfter: new Date('2026-09-21T12:01:00Z') })

    ctx.advance(MINUTE)
    await runJobs(ctx.deps, noPause)
    ;[job] = await queued()
    expect(job).toMatchObject({ attempts: 2, runAfter: new Date('2026-09-21T12:03:00Z') })

    ctx.spotify.getTrack.mockReset()
    ctx.advance(2 * MINUTE)
    expect(await runJobs(ctx.deps, noPause)).toMatchObject({ done: 1, remaining: 0 })
  })

  it('holds a user’s jobs while they need to reconnect', async () => {
    ctx.spotify.refreshAccessToken.mockRejectedValueOnce(new SpotifyAuthError(400, 'invalid_grant'))
    ctx.advance(2 * 60 * MINUTE) // token expired
    await enqueue(ctx.db, [trackJob('waits')], ctx.deps.now!())
    expect(await runJobs(ctx.deps, noPause)).toMatchObject({ retrying: 1 })
    const [job] = await queued()
    expect(job!.runAfter.getTime()).toBe(new Date('2026-09-21T14:00:00Z').getTime() + 6 * 60 * MINUTE)
  })

  it('respects the time budget', async () => {
    await enqueue(ctx.db, ['a', 'b', 'c'].map(trackJob), ctx.deps.now!())
    expect(await runJobs(ctx.deps, { budgetMs: -1, intervalMs: 0 })).toMatchObject({ done: 0, remaining: 3 })
  })

  it('reports queue status per user', async () => {
    ctx.spotify.getTrack.mockRejectedValueOnce(new Error('nope'))
    await enqueue(ctx.db, ['a', 'b'].map(trackJob), ctx.deps.now!())
    await runJobs(ctx.deps, { ...noPause, limit: 1 })
    expect(await jobStatus(ctx.db, 'pixelg')).toEqual({ pending: 2, failing: 1 })
  })
})
