import { schema } from '@replay-crate/db'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { holdLease } from '../jobs/lease.ts'
import { createTestContext, play, track } from '../testing.ts'
import { lastSearchCheck, reconcileSearch, startSearchReconcile } from './reconcile.ts'

const ORIGIN = 'http://127.0.0.1:5173'
const DAY = 24 * 60 * 60 * 1000

describe('search check', () => {
  let ctx: Awaited<ReturnType<typeof createTestContext>>

  const troy = track('troy', { name: 'They Reminisce Over You', album: ['mecca', 'Mecca'], artists: [['pete', 'Pete Rock']] })
  const brass = track('brass', { name: 'Brass Monkey Business', album: ['dusty', 'Dusty Grooves'], artists: [['loop', 'The Loop Collective']] })
  const docIds = async (type: string) =>
    (await ctx.db.select({ id: schema.searchDocs.id }).from(schema.searchDocs).where(eq(schema.searchDocs.type, type))).map((row) => row.id).sort()

  beforeEach(async () => {
    ctx = await createTestContext()
    const { token } = await ctx.login()
    ctx.spotify.getRecentlyPlayed.mockResolvedValueOnce({
      items: [play(troy, '2026-09-20T10:00:00.000Z'), play(brass, '2026-09-20T10:05:00.000Z')],
      cursors: null,
    })
    await ctx.app.request('/api/v1/history/sync', { method: 'POST', headers: { Cookie: `rc_session=${token}`, Origin: ORIGIN } })
    await ctx.indexSearch()
  })
  afterEach(() => ctx.close())

  it('finds nothing to do when the index matches', async () => {
    expect(await reconcileSearch(ctx.deps, ctx.deps.now!())).toEqual({ missing: {}, extra: {} })
    expect(await ctx.db.select().from(schema.searchOutbox)).toEqual([])
    expect(await lastSearchCheck(ctx.db)).toMatchObject({ checkedAt: ctx.deps.now!(), missing: 0, extra: 0 })
  })

  it('queues documents the index lost and ones it kept by mistake, which the indexer then puts right', async () => {
    // A lost document, and one for a track that isn't in the library: neither went through the outbox.
    await ctx.db.delete(schema.searchDocs).where(and(eq(schema.searchDocs.type, 'track'), eq(schema.searchDocs.id, 'brass')))
    await ctx.deps.search.upsert([
      {
        userId: 'pixelg',
        type: 'artist',
        id: 'ghost',
        name: 'Ghost',
        artists: [],
        album: null,
        playlists: [],
        contexts: [],
        genres: [],
        year: null,
        playCount: 0,
        rating: null,
        lastPlayedAt: null,
        playedAt: null,
        playTimes: [],
        imageUrl: null,
        trackId: null,
      },
    ])

    expect(await reconcileSearch(ctx.deps, ctx.deps.now!())).toEqual({ missing: { track: 1 }, extra: { artist: 1 } })
    expect(await lastSearchCheck(ctx.db)).toMatchObject({ missing: 1, extra: 1 })
    await ctx.indexSearch()
    expect(await docIds('track')).toEqual(['brass', 'troy'])
    expect(await docIds('artist')).toEqual(['loop', 'pete'])
    expect(await reconcileSearch(ctx.deps, ctx.deps.now!())).toEqual({ missing: {}, extra: {} })
  })

  describe('once a day', () => {
    const log = { info: vi.fn<(message: string) => void>(), error: vi.fn<(message: string, error?: unknown) => void>() }
    /** Starts it, waits for its check, and stops it. */
    const run = async () => {
      const stop = startSearchReconcile(ctx.deps, { firstAfterMs: 0, log })
      await vi.waitFor(() => expect(log.info.mock.calls.length + log.error.mock.calls.length).toBeGreaterThan(0))
      await stop()
    }
    const checks = async () => (await ctx.db.select().from(schema.searchChecks)).length
    beforeEach(() => {
      log.info.mockClear()
      log.error.mockClear()
    })

    it('checks when none is recorded, then waits a day', async () => {
      await run()
      expect(log.info).toHaveBeenCalledWith('[search] checked against Postgres: everything matches')
      expect(await checks()).toBe(1)

      ctx.advance(DAY - 60_000)
      const stop = startSearchReconcile(ctx.deps, { firstAfterMs: 0, log })
      await new Promise((resolve) => setTimeout(resolve, 200))
      await stop()
      expect(await checks()).toBe(1)

      ctx.advance(60_000)
      log.info.mockClear()
      await run()
      expect(await checks()).toBe(2)
    })

    it('leaves it to the process holding the check', async () => {
      await holdLease(ctx.db, 'search-check', 'another process', 60 * 60_000, ctx.deps.now!())
      const stop = startSearchReconcile(ctx.deps, { firstAfterMs: 0, log })
      await new Promise((resolve) => setTimeout(resolve, 200))
      await stop()
      expect(await checks()).toBe(0)
      expect(log.error).not.toHaveBeenCalled()
    })
  })
})
