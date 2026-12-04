import { schema } from '@replay-crate/db'
import { SpotifyApiError } from '@replay-crate/spotify'
import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { pauseApi, pauseSpotify } from '../jobs/budget.ts'
import { PROCESS_ID } from '../jobs/lease.ts'
import { enqueue, runJobs } from '../jobs/queue.ts'
import { startJobRunner } from '../jobs/runner.ts'
import { upsertEpisodes } from '../podcasts/catalog.ts'
import { upsertCatalog } from '../sync/catalog.ts'
import { createTestContext, episode, track } from '../testing.ts'

const { jobs, playlistEdits, playlists, workerLeases } = schema
const MINUTE = 60_000

describe('background work', () => {
  let ctx: Awaited<ReturnType<typeof createTestContext>>
  let cookie: string
  // oxlint-disable-next-line typescript/no-explicit-any
  const get = async (path: string): Promise<any> => {
    const res = await ctx.app.request(`/api/v1${path}`, { headers: { Cookie: cookie } })
    expect(res.status).toBe(200)
    return res.json()
  }
  // oxlint-disable-next-line typescript/no-explicit-any
  const post = async (path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await ctx.app.request(`/api/v1${path}`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: 'http://127.0.0.1:5173', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: await res.json() }
  }
  const dead = (kind: string, ref: string, userId: string | null = null) =>
    ctx.db.insert(jobs).values({ kind, ref, userId, attempts: 12, failedAt: ctx.deps.now!(), lastError: '500 Server error' })

  beforeEach(async () => {
    ctx = await createTestContext()
    cookie = `rc_session=${(await ctx.login()).token}`
  })
  afterEach(() => ctx.close())

  it("lists the user's failed jobs and catalog ones, labelled from the catalog, never another user's", async () => {
    await upsertCatalog(ctx.db, [track('t1', { name: 'Karma Police', artists: [['rh', 'Radiohead']] })])
    await upsertEpisodes(ctx.db, [episode('ep1', { name: 'Pilot', show: ['sh1', 'The Show'] })])
    const [owner] = await ctx.db.select().from(schema.users)
    await ctx.db.insert(schema.users).values({ ...owner!, id: 'friend' })
    await dead('track', 't1', 'pixelg')
    await dead('genres-mb', 'rh')
    await dead('episode', 'pixelg:ep1', 'pixelg')
    await dead('episode', 'friend:ep1', 'friend')
    await dead('show', 'friend:sh1', 'friend')
    await dead('track', 'unknown-track', 'friend')

    const { jobs: listed } = await get('/system/jobs/failed')
    expect(listed.map((job: { label: string }) => job.label).toSorted()).toEqual(['Karma Police — Radiohead', 'Radiohead', 'The Show — Pilot', 'unknown-track'])
    expect(listed[0]).toMatchObject({ attempts: 12, lastError: '500 Server error', lane: expect.any(String) })

    // Retrying all only revives what the user can see.
    expect((await post('/system/jobs/retry', { all: true })).body).toEqual({ retried: 4 })
    const left = await ctx.db.select({ ref: jobs.ref }).from(jobs).where(sql`${jobs.failedAt} is not null`)
    expect(left.map((row) => row.ref).toSorted()).toEqual(['friend:ep1', 'friend:sh1'])
    // Nor by id.
    const [theirs] = await ctx.db.select({ id: jobs.id }).from(jobs).where(sql`${jobs.ref} = 'friend:ep1'`)
    expect((await post('/system/jobs/retry', { ids: [theirs!.id] })).body).toEqual({ retried: 0 })
    expect((await post('/system/jobs/retry', { ids: [] })).status).toBe(400)
  })

  it('reports each lane: running, paused, or held off by the breaker', async () => {
    const now = ctx.deps.now!()
    await pauseSpotify(ctx.db, new Date(now.getTime() + 30 * MINUTE), now)
    ctx.lastfm.getArtistTopTags.mockRejectedValue(new Error('fetch failed'))
    await upsertCatalog(ctx.db, [track('t', { artists: Array.from({ length: 5 }, (_, i): [string, string] => [`a${i}`, `A${i}`]) })])
    await enqueue(ctx.db, Array.from({ length: 5 }, (_, i) => ({ kind: 'genres-lastfm' as const, ref: `a${i}` })), now)
    await runJobs(ctx.deps, { api: 'lastfm', intervalMs: 0 })
    await dead('track', 'gone', 'pixelg')

    const { lanes } = await get('/system/status')
    expect(lanes).toEqual([
      expect.objectContaining({ api: 'spotify', enabled: true, state: 'paused', reason: 'retry_after', until: new Date(now.getTime() + 30 * MINUTE).toISOString(), failed: 1, callsPerDay: 2_500 }),
      expect.objectContaining({ api: 'lastfm', state: 'breaker', reason: 'breaker', until: new Date(now.getTime() + 5 * MINUTE).toISOString(), waiting: 5, due: 0 }),
      expect.objectContaining({ api: 'musicbrainz', state: 'running', until: null, reason: null, failures: null }),
    ])
    expect(await get('/system/pauses')).toEqual({
      pauses: [
        { api: 'spotify', until: new Date(now.getTime() + 30 * MINUTE).toISOString(), reason: 'retry_after' },
        { api: 'lastfm', until: new Date(now.getTime() + 5 * MINUTE).toISOString(), reason: 'breaker' },
      ],
    })

    // A later Retry-After takes over the reason; an earlier one doesn't.
    await pauseApi(ctx.db, 'lastfm', new Date(now.getTime() + MINUTE), now, 'refused')
    expect((await get('/system/pauses')).pauses[1].reason).toBe('breaker')
    await pauseApi(ctx.db, 'lastfm', new Date(now.getTime() + 60 * MINUTE), now, 'refused')
    expect((await get('/system/pauses')).pauses[1]).toMatchObject({ reason: 'refused' })
  })

  it("shows the breaker's count from the runner holding the lane", async () => {
    ctx.spotify.getTrack.mockRejectedValue(new SpotifyApiError(500, 'Server error'))
    await enqueue(ctx.db, [{ kind: 'track', ref: 'x', userId: 'pixelg' }], ctx.deps.now!())
    const log = { info() {}, error() {} }
    const stop = startJobRunner(ctx.deps, { holder: PROCESS_ID, idleMs: 20, busyPauseMs: 10, log })
    try {
      await expect.poll(async () => (await get('/system/status')).lanes[0].failures, { timeout: 5_000 }).toBe(1)
      expect((await get('/system/status')).leases).toEqual([{ name: 'jobs', mine: true, expiresAt: expect.any(String) }])
    } finally {
      await stop()
    }
  })

  it("lists the user's playlists with moves Spotify doesn't have", async () => {
    await ctx.db.insert(playlists).values({ id: 'p1', ownerId: 'pixelg', name: 'Road', snapshotId: 's' } as typeof playlists.$inferInsert)
    await ctx.db.insert(playlistEdits).values([
      { userId: 'pixelg', playlistId: 'p1', fromPosition: 0, toPosition: 2 },
      { userId: 'pixelg', playlistId: 'p1', fromPosition: 1, toPosition: 0, failedAt: ctx.deps.now!(), error: 'Spotify refused' },
    ])
    await ctx.db.insert(workerLeases).values({ name: 'sync', holder: 'other:1:abc', expiresAt: ctx.deps.now!() })
    const status = await get('/system/status')
    expect(status.playlists).toEqual([{ id: 'p1', name: 'Road', unsent: 1, failed: 1, error: 'Spotify refused' }])
    expect(status.leases).toEqual([{ name: 'sync', mine: false, expiresAt: ctx.deps.now!().toISOString() }])
    expect(status.search).toEqual({ engine: 'postgres', waiting: 0, oldestDue: null, parked: 0, lastCheck: null })
  })

  it('brings parked search changes back', async () => {
    await ctx.db.execute(sql`insert into search_outbox (user_id, kind, ref, attempts, run_after) values ('pixelg', 'track', 'a', 12, now() + interval '7 days')`)
    expect((await get('/system/status')).search).toMatchObject({ parked: 1 })
    expect((await post('/system/search/retry')).body).toEqual({ retried: 1 })
    expect((await get('/system/status')).search).toMatchObject({ parked: 0 })
  })
})
