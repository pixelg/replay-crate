import { schema } from '@replay-crate/db'
import { SpotifyApiError } from '@replay-crate/spotify'
import { asc, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runJobs } from '../jobs/queue.ts'
import { syncPlaylistItems } from '../sync/playlists.ts'
import { createTestContext, play, track } from '../testing.ts'

const ORIGIN = 'http://127.0.0.1:5173'
const DAY = 24 * 60 * 60 * 1000

describe('playlist management', () => {
  let ctx: Awaited<ReturnType<typeof createTestContext>>
  let cookie: string

  beforeEach(async () => {
    ctx = await createTestContext()
    const { token } = await ctx.login()
    cookie = `rc_session=${token}`
  })
  afterEach(() => ctx.close())

  // oxlint-disable-next-line typescript/no-explicit-any
  const json = (res: Response): Promise<any> => res.json()
  const send = (method: string, path: string, body?: unknown) =>
    ctx.app.request(path, {
      method,
      headers: { Cookie: cookie, Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const syncLibrary = () => send('POST', '/api/v1/playlists/sync')
  const runSpotifyJobs = () => runJobs(ctx.deps, { intervalMs: 0 })
  const unsent = async (id: string) => (await json(await send('GET', `/api/v1/playlists/${id}`))).playlist.unsentMoves
  const storedOrder = async (playlistId: string) =>
    (
      await ctx.db
        .select({ trackId: schema.playlistItems.trackId })
        .from(schema.playlistItems)
        .where(eq(schema.playlistItems.playlistId, playlistId))
        .orderBy(asc(schema.playlistItems.position))
    ).map((row) => row.trackId)

  describe('changing tracks', () => {
    beforeEach(async () => {
      ctx.library.add('road', [track('a'), track('b'), track('c'), track('d')])
      await syncLibrary()
    })

    it('adds tracks at a position and stores what Spotify now has', async () => {
      const res = await send('POST', '/api/v1/playlists/road/items', { trackIds: ['x', 'y'], position: 1 })
      expect(res.status).toBe(200)
      expect(ctx.library.trackIds('road')).toEqual(['a', 'x', 'y', 'b', 'c', 'd'])
      expect(await storedOrder('road')).toEqual(['a', 'x', 'y', 'b', 'c', 'd'])
      const [playlist] = await ctx.db.select().from(schema.playlists).where(eq(schema.playlists.id, 'road'))
      // Items are recorded at the version the write returned; `snapshotId` is the listing's
      // view and only moves when the next library sync sees the new version.
      expect(playlist).toMatchObject({ itemCount: 6, itemsSnapshotId: 'road-v2', snapshotId: 'road-v1' })
    })

    it('adds the rest in place when a track is no longer on Spotify', async () => {
      ctx.library.withdraw('spotify:track:gone')
      const res = await send('POST', '/api/v1/playlists/road/items', { trackIds: ['x', 'gone', 'y'], position: 1 })
      expect(res.status).toBe(200)
      expect(await json(res)).toEqual({ ok: true, unavailable: { trackIds: ['gone'], episodeIds: [] } })
      expect(ctx.library.trackIds('road')).toEqual(['a', 'x', 'y', 'b', 'c', 'd'])
      expect(await storedOrder('road')).toEqual(['a', 'x', 'y', 'b', 'c', 'd'])
    })

    it('still fails when Spotify refuses a track it has', async () => {
      ctx.spotify.addPlaylistItems.mockRejectedValue(new SpotifyApiError(502, 'Bad gateway'))
      const res = await send('POST', '/api/v1/playlists/road/items', { trackIds: ['x', 'y'] })
      expect(res.status).toBe(500)
      expect(ctx.spotify.addPlaylistItems).toHaveBeenCalledTimes(2)
      expect(ctx.library.trackIds('road')).toEqual(['a', 'b', 'c', 'd'])
    })

    it('removes every copy of a track', async () => {
      await send('POST', '/api/v1/playlists/road/items', { trackIds: ['a'] })
      const res = await send('DELETE', '/api/v1/playlists/road/items', { trackIds: ['a'] })
      expect(res.status).toBe(200)
      expect(await storedOrder('road')).toEqual(['b', 'c', 'd'])
    })

    it.each([
      { from: 0, to: 2, expected: ['b', 'c', 'a', 'd'] }, // down
      { from: 3, to: 0, expected: ['d', 'a', 'b', 'c'] }, // to the top
      { from: 1, to: 3, expected: ['a', 'c', 'd', 'b'] }, // to the bottom
      { from: 2, to: 1, expected: ['a', 'c', 'b', 'd'] }, // up one
    ])('moves $from → $to: stored at once, Spotify after', async ({ from, to, expected }) => {
      const res = await send('PUT', '/api/v1/playlists/road/items/move', { from, to })
      expect(res.status).toBe(200)
      expect(await storedOrder('road')).toEqual(expected)
      expect(ctx.library.trackIds('road')).toEqual(['a', 'b', 'c', 'd'])
      expect(await unsent('road')).toEqual({ moves: 1, failed: false, error: null })

      expect(await runSpotifyJobs()).toMatchObject({ done: 1 })
      expect(ctx.library.trackIds('road')).toEqual(expected)
      expect(await unsent('road')).toBeNull()
    })

    it('sends several moves in the order they were made, each on the version before it', async () => {
      await send('PUT', '/api/v1/playlists/road/items/move', { from: 3, to: 0 }) // d a b c
      await send('PUT', '/api/v1/playlists/road/items/move', { from: 1, to: 3 }) // d b c a
      expect(await storedOrder('road')).toEqual(['d', 'b', 'c', 'a'])
      // A library sync meanwhile must not put Spotify's old order back.
      await syncLibrary()
      expect(await storedOrder('road')).toEqual(['d', 'b', 'c', 'a'])

      await runSpotifyJobs()
      expect(ctx.library.trackIds('road')).toEqual(['d', 'b', 'c', 'a'])
      expect(await unsent('road')).toBeNull()
      await syncLibrary()
      expect(await storedOrder('road')).toEqual(['d', 'b', 'c', 'a'])
    })

    it('guards moves with the version its positions came from, even while the listing lags', async () => {
      ctx.library.freezeListing() // GET /me/playlists keeps reporting road-v1
      await send('POST', '/api/v1/playlists/road/items', { trackIds: ['x'] }) // road is now v2
      await syncLibrary() // must not replace the guard with the stale v1

      const res = await send('PUT', '/api/v1/playlists/road/items/move', { from: 4, to: 0 })
      expect(res.status).toBe(200)
      await runSpotifyJobs()
      expect(ctx.spotify.reorderPlaylistItems).toHaveBeenLastCalledWith('access-1', 'road', {
        rangeStart: 4,
        insertBefore: 0,
        snapshotId: 'road-v2',
      })
      expect(await storedOrder('road')).toEqual(['x', 'a', 'b', 'c', 'd'])
    })

    it('keeps the playlist whole when two re-reads of it overlap', async () => {
      await ctx.spotify.reorderPlaylistItems('access-1', 'road', { rangeStart: 3, insertBefore: 0 })
      const [first, second] = await Promise.all([
        syncPlaylistItems(ctx.deps, 'access-1', 'road'),
        syncPlaylistItems(ctx.deps, 'access-1', 'road'),
      ])
      expect([first, second]).toEqual([4, 4])
      expect(await storedOrder('road')).toEqual(['d', 'a', 'b', 'c'])
    })

    it('reads the playlist again once its moves are sent, picking up changes made in Spotify', async () => {
      // Reordered in Spotify (on a phone, say) since the last sync: d a b c there, a b c d here.
      await ctx.spotify.reorderPlaylistItems('access-1', 'road', { rangeStart: 3, insertBefore: 0 })
      // Spotify applies a move made on an older version to its current list.
      const reorder = ctx.spotify.reorderPlaylistItems.getMockImplementation()!
      ctx.spotify.reorderPlaylistItems.mockImplementationOnce((token, id, move) => reorder(token, id, { ...move, snapshotId: undefined }))

      await send('PUT', '/api/v1/playlists/road/items/move', { from: 0, to: 1 })
      await runSpotifyJobs()
      expect(ctx.library.trackIds('road')).toEqual(['a', 'd', 'b', 'c'])
      expect(await storedOrder('road')).toEqual(['a', 'd', 'b', 'c'])
    })

    it('keeps a move Spotify refused marked, until retried or discarded', async () => {
      ctx.spotify.reorderPlaylistItems.mockRejectedValueOnce(new SpotifyApiError(400, 'snapshot mismatch'))
      await send('PUT', '/api/v1/playlists/road/items/move', { from: 0, to: 3 })
      expect(await runSpotifyJobs()).toMatchObject({ dropped: 1 })
      expect(await unsent('road')).toMatchObject({ moves: 1, failed: true })
      expect(await storedOrder('road')).toEqual(['b', 'c', 'd', 'a'])

      // Other changes wait on the user's choice.
      const add = await send('POST', '/api/v1/playlists/road/items', { trackIds: ['x'] })
      expect(add.status).toBe(409)
      expect(await json(add)).toEqual({ error: 'unsaved_moves' })

      expect((await send('POST', '/api/v1/playlists/road/moves/retry')).status).toBe(200)
      expect(await unsent('road')).toMatchObject({ moves: 1, failed: false })
      await runSpotifyJobs()
      expect(ctx.library.trackIds('road')).toEqual(['b', 'c', 'd', 'a'])
      expect(await unsent('road')).toBeNull()
    })

    it("marks a move Spotify won't let the user make, instead of retrying it forever", async () => {
      ctx.spotify.reorderPlaylistItems.mockRejectedValueOnce(new SpotifyApiError(403, 'not a collaborator'))
      await send('PUT', '/api/v1/playlists/road/items/move', { from: 0, to: 3 })
      expect(await runSpotifyJobs()).toMatchObject({ done: 1, retrying: 0 })
      expect(await unsent('road')).toMatchObject({ moves: 1, failed: true, error: expect.stringContaining("won't let you change") })

      // Retry and Spotify's order both still work.
      expect((await send('DELETE', '/api/v1/playlists/road/moves')).status).toBe(200)
      expect(await storedOrder('road')).toEqual(['a', 'b', 'c', 'd'])
    })

    it('gives up on a move after several failed tries, and leaves it to the user', async () => {
      ctx.spotify.reorderPlaylistItems.mockRejectedValue(new SpotifyApiError(502, 'bad gateway'))
      await send('PUT', '/api/v1/playlists/road/items/move', { from: 0, to: 3 })
      for (let i = 0; i < 7; i++) {
        expect(await runSpotifyJobs()).toMatchObject({ retrying: 1 })
        expect(await unsent('road')).toMatchObject({ failed: false })
        ctx.advance(7 * 60 * 60 * 1000)
      }
      expect(await runSpotifyJobs()).toMatchObject({ dropped: 1 })
      expect(await unsent('road')).toMatchObject({ moves: 1, failed: true, error: expect.stringContaining('several tries') })
    })

    it("goes back to Spotify's order", async () => {
      ctx.spotify.reorderPlaylistItems.mockRejectedValueOnce(new SpotifyApiError(400, 'snapshot mismatch'))
      await send('PUT', '/api/v1/playlists/road/items/move', { from: 0, to: 3 })
      await runSpotifyJobs()
      expect((await send('DELETE', '/api/v1/playlists/road/moves')).status).toBe(200)
      expect(await storedOrder('road')).toEqual(['a', 'b', 'c', 'd'])
      expect(await unsent('road')).toBeNull()
    })

    it('sends unsent moves before adding, so positions line up', async () => {
      await send('PUT', '/api/v1/playlists/road/items/move', { from: 3, to: 0 })
      await send('POST', '/api/v1/playlists/road/items', { trackIds: ['x'], position: 1 })
      expect(ctx.library.trackIds('road')).toEqual(['d', 'x', 'a', 'b', 'c'])
      expect(await storedOrder('road')).toEqual(['d', 'x', 'a', 'b', 'c'])
      expect(await unsent('road')).toBeNull()
    })

    it('refuses a move past the end', async () => {
      const res = await send('PUT', '/api/v1/playlists/road/items/move', { from: 0, to: 9 })
      expect(res.status).toBe(400)
      expect(await storedOrder('road')).toEqual(['a', 'b', 'c', 'd'])
    })

    it('refuses playlists outside the library', async () => {
      const res = await send('POST', '/api/v1/playlists/not-mine/items', { trackIds: ['a'] })
      expect(res.status).toBe(404)
      expect(await json(res)).toEqual({ error: 'not_found' })
    })

    it("refuses moves in someone else's playlist the user only follows, unless it's collaborative (#387)", async () => {
      await ctx.db.update(schema.playlists).set({ ownerId: 'someone-else' }).where(eq(schema.playlists.id, 'road'))
      for (const res of [
        await send('PUT', '/api/v1/playlists/road/items/move', { from: 0, to: 2 }),
        await send('POST', '/api/v1/playlists/road/moves/retry'),
      ]) {
        expect(res.status).toBe(403)
        expect(await json(res)).toMatchObject({ error: 'forbidden' })
      }
      expect(await storedOrder('road')).toEqual(['a', 'b', 'c', 'd'])
      expect(await unsent('road')).toBeNull()

      await ctx.db.update(schema.playlists).set({ collaborative: true }).where(eq(schema.playlists.id, 'road'))
      expect((await send('PUT', '/api/v1/playlists/road/items/move', { from: 0, to: 2 })).status).toBe(200)
      expect(await storedOrder('road')).toEqual(['b', 'c', 'a', 'd'])
    })

    it('reports Spotify refusing the change as forbidden', async () => {
      ctx.spotify.addPlaylistItems.mockRejectedValueOnce(new SpotifyApiError(403, 'not a collaborator'))
      const res = await send('POST', '/api/v1/playlists/road/items', { trackIds: ['x'] })
      expect(res.status).toBe(403)
      expect(await json(res)).toEqual({ error: 'forbidden' })
    })

    it('validates the body', async () => {
      const res = await send('PUT', '/api/v1/playlists/road/items/move', { from: -1, to: 'top' })
      expect(res.status).toBe(400)
      expect((await json(res)).error).toBe('invalid_request')
    })
  })

  describe('creating', () => {
    it('creates a playlist with tracks, in batches of 100, and adds it to the library', async () => {
      const trackIds = Array.from({ length: 150 }, (_, i) => `t${i}`)
      const res = await send('POST', '/api/v1/playlists', { name: 'Big one', trackIds })
      expect(res.status).toBe(201)
      const { id } = await json(res)

      expect(ctx.spotify.addPlaylistItems).toHaveBeenCalledTimes(2)
      expect(ctx.spotify.createPlaylist).toHaveBeenCalledWith('access-1', {
        name: 'Big one',
        description: 'Made with Replay Crate from your listening history.',
        public: false,
      })
      expect(await storedOrder(id)).toEqual(trackIds)

      const list = await json(await send('GET', '/api/v1/playlists'))
      expect(list.playlists[0]).toMatchObject({ id, name: 'Big one', itemCount: 150, owned: true })
    })
  })

  describe('rules', () => {
    const now = new Date('2026-09-21T12:00:00Z')
    const at = (daysAgo: number, minutes = 0) => new Date(now.getTime() - daysAgo * DAY - minutes * 60_000).toISOString()

    beforeEach(async () => {
      // a: 4 plays this week; b: 2 plays long ago + 1 this month; c: 6 plays 200 days ago; d: 1 play today
      ctx.spotify.getRecentlyPlayed.mockResolvedValue({
        items: [
          play(track('d', { name: 'Fresh' }), at(0, 5)),
          ...[1, 2, 3, 4].map((i) => play(track('a', { name: 'Loop' }), at(i))),
          play(track('b'), at(20)),
          play(track('b'), at(120)),
          play(track('b'), at(121)),
          ...[1, 2, 3, 4, 5, 6].map((i) => play(track('c', { name: 'Old flame' }), at(200, i))),
        ],
        cursors: null,
      })
      await send('POST', '/api/v1/history/sync')
    })

    const preview = async (rule: Record<string, unknown>) => json(await send('POST', '/api/v1/playlists/preview', { rule }))

    it('top: most played in the range', async () => {
      const body = await preview({ kind: 'top', range: '30d', limit: 5 })
      expect(body.suggestedName).toBe('Top 5 · last 30 days')
      expect(body.tracks.map((t: { id: string; playCount: number }) => [t.id, t.playCount])).toEqual([
        ['a', 4],
        ['d', 1],
        ['b', 1],
      ])
      expect(body.tracks[0]).toMatchObject({ name: 'Loop', artists: [{ id: 'artist-1', name: 'Artist One' }] })
    })

    it('recent: newest first', async () => {
      const body = await preview({ kind: 'recent', range: '7d' })
      expect(body.tracks.map((t: { id: string }) => t.id)).toEqual(['d', 'a'])
    })

    it('on repeat: 3+ plays in two weeks', async () => {
      const body = await preview({ kind: 'on_repeat' })
      expect(body.tracks.map((t: { id: string }) => t.id)).toEqual(['a'])
    })

    it('forgotten: played a lot, not lately', async () => {
      const body = await preview({ kind: 'forgotten', minPlays: 3, idleDays: 90 })
      expect(body.suggestedName).toBe('Forgotten favourites')
      expect(body.tracks.map((t: { id: string }) => t.id)).toEqual(['c'])
    })

    it('top rated: rated at least minRating, best then most played first', async () => {
      const rate = (id: string, rating: number) =>
        ctx.app.request(`/api/v1/tracks/${id}/rating`, {
          method: 'PUT',
          headers: { Cookie: cookie, Origin: ORIGIN, 'Content-Type': 'application/json' },
          body: JSON.stringify({ rating }),
        })
      await rate('a', 4)
      await rate('c', 5)
      await rate('d', 4)
      await rate('b', 2)
      // Rated while playing for the first time: no play recorded yet, still picked.
      await rate('never-played', 5)

      const body = await preview({ kind: 'top_rated', minRating: 4 })
      expect(body.suggestedName).toBe('Rated 4 stars and up')
      expect(body.tracks.map((t: { id: string; playCount: number }) => [t.id, t.playCount])).toEqual([
        ['c', 6],
        ['never-played', 0],
        ['a', 4],
        ['d', 1],
      ])
      expect((await preview({ kind: 'top_rated', minRating: 5 })).suggestedName).toBe('Rated 5 stars')
      // 4 stars and up is the default.
      expect((await preview({ kind: 'top_rated' })).tracks).toHaveLength(4)
    })

    it('combines rules: + adds, − leaves out, & keeps only, and adding parts fill up to their size', async () => {
      const combined = async (rule: Record<string, unknown>, steps: Array<{ op: string; rule: Record<string, unknown> }>) => {
        const body = await json(await send('POST', '/api/v1/playlists/preview', { rule, steps }))
        return { name: body.suggestedName, picks: body.tracks.map((t: { id: string; step: number }) => [t.id, t.step]) }
      }
      const top30 = { kind: 'top', range: '30d', limit: 5 }

      expect(await combined(top30, [{ op: 'add', rule: { kind: 'forgotten', minPlays: 3, idleDays: 90 } }])).toEqual({
        name: 'Top 5 · last 30 days + Forgotten favourites',
        picks: [['a', 0], ['d', 0], ['b', 0], ['c', 1]],
      })
      // An added part brings only tracks the playlist doesn't have yet.
      expect((await combined({ kind: 'recent', range: '7d' }, [{ op: 'add', rule: { kind: 'on_repeat' } }])).picks).toEqual([['d', 0], ['a', 0]])

      // Subtracting leaves out every match, not just its first `limit`.
      expect(await combined(top30, [{ op: 'subtract', rule: { kind: 'recent', range: '7d', limit: 5 } }])).toEqual({
        name: 'Top 5 · last 30 days − Recently played · last 7 days',
        picks: [['b', 0]],
      })
      expect((await combined({ kind: 'top', range: 'all', limit: 5 }, [{ op: 'subtract', rule: { kind: 'on_repeat' } }])).picks).toEqual([
        ['c', 0],
        ['b', 0],
        ['d', 0],
      ])
      // A subtracted "top" names no count: it takes them all.
      expect((await combined({ kind: 'on_repeat' }, [{ op: 'subtract', rule: { kind: 'top', range: '7d', limit: 5 } }])).name).toBe(
        'On repeat − Most played · last 7 days',
      )

      for (const id of ['a', 'd']) {
        await ctx.app.request(`/api/v1/tracks/${id}/rating`, {
          method: 'PUT',
          headers: { Cookie: cookie, Origin: ORIGIN, 'Content-Type': 'application/json' },
          body: JSON.stringify({ rating: 4 }),
        })
      }
      expect(await combined({ kind: 'top', range: 'all', limit: 5 }, [{ op: 'only', rule: { kind: 'top_rated', minRating: 4 } }])).toEqual({
        name: 'Top 5 · all time & Rated 4 stars and up',
        picks: [['a', 0], ['d', 0]],
      })

      // Leaving the steps out is a single rule, as before.
      expect((await preview(top30)).tracks.map((t: { step: number }) => t.step)).toEqual([0, 0, 0])
    })

    it("narrows any rule to a genre: a track counts when any of its artists has it", async () => {
      // e: three plays this week, its second artist hip hop.
      ctx.advance(60_000)
      ctx.spotify.getRecentlyPlayed.mockResolvedValueOnce({
        items: [1, 2, 3].map((i) => play(track('e', { name: 'Feature', artists: [['main', 'Main Act'], ['feat', 'The Feature']] }), at(i, 30))),
        cursors: null,
      })
      await send('POST', '/api/v1/history/sync')
      await ctx.giveGenres('feat', ['hip hop'])
      const [hipHop] = await ctx.db.select({ id: schema.genres.id }).from(schema.genres).where(eq(schema.genres.name, 'hip hop'))
      const genre = hipHop!.id

      const onRepeat = await preview({ kind: 'on_repeat', genre })
      expect(onRepeat.suggestedName).toBe('On repeat · hip hop')
      expect(onRepeat.tracks.map((t: { id: string }) => t.id)).toEqual(['e'])
      expect((await preview({ kind: 'on_repeat' })).tracks.map((t: { id: string }) => t.id)).toEqual(['a', 'e'])
      expect((await preview({ kind: 'top', range: '30d', genre })).tracks.map((t: { id: string }) => t.id)).toEqual(['e'])
      expect((await preview({ kind: 'recent', range: '7d', genre })).tracks.map((t: { id: string }) => t.id)).toEqual(['e'])
      expect((await preview({ kind: 'forgotten', minPlays: 3, idleDays: 90, genre })).tracks).toEqual([])
      await ctx.giveGenres('artist-1', ['hip hop'])
      expect((await preview({ kind: 'forgotten', minPlays: 3, idleDays: 90, genre })).tracks.map((t: { id: string }) => t.id)).toEqual(['c'])

      const rate = (id: string, rating: number) =>
        ctx.app.request(`/api/v1/tracks/${id}/rating`, {
          method: 'PUT',
          headers: { Cookie: cookie, Origin: ORIGIN, 'Content-Type': 'application/json' },
          body: JSON.stringify({ rating }),
        })
      await rate('e', 5)
      await rate('never-played', 5)
      await rate('b', 4)
      // Artist One is hip hop now too, so its unplayed rated track counts; b was rated too low.
      expect((await preview({ kind: 'top_rated', minRating: 5, genre })).tracks.map((t: { id: string; playCount: number }) => [t.id, t.playCount])).toEqual([
        ['e', 3],
        ['never-played', 0],
      ])
    })

    it('rejects unknown rules', async () => {
      const res = await send('POST', '/api/v1/playlists/preview', { rule: { kind: 'vibes' } })
      expect(res.status).toBe(400)
    })
  })
})
