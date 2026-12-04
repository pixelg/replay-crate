import { schema } from '@replay-crate/db'
import type { SpotifyPlaylist, SpotifyPlaylistItem } from '@replay-crate/spotify'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestContext, episode, paged, play, playlist, playlistContext, playlistEntry, track } from '../testing.ts'
import type { Analytics } from './analytics.ts'
import { drainSearchOutbox, enqueueEverything, startSearchIndexer } from './indexer.ts'

const ORIGIN = 'http://127.0.0.1:5173'

// The whole path: syncs write Postgres, triggers fill the outbox, the indexer builds documents,
// and /search finds them.
describe('search indexing', () => {
  let ctx: Awaited<ReturnType<typeof createTestContext>>
  let cookie: string

  // oxlint-disable-next-line typescript/no-explicit-any
  const json = (res: Response): Promise<any> => res.json()
  const post = (path: string, body?: unknown) =>
    ctx.app.request(`/api/v1${path}`, {
      method: body === undefined ? 'POST' : 'PUT',
      headers: { Cookie: cookie, Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  /** Matches as "type:id (playCount)". */
  async function search(q: string, extra = '') {
    const body = await json(
      await ctx.app.request(`/api/v1/search?q=${encodeURIComponent(q)}&limit=10${extra}`, { headers: { Cookie: cookie } }),
    )
    return body.groups.flatMap((group: { hits: { type: string; id: string; playCount: number }[] }) =>
      group.hits.map((hit) => `${hit.type}:${hit.id} (${hit.playCount})`),
    )
  }
  const syncPlays = (...items: ReturnType<typeof play>[]) => {
    ctx.spotify.getRecentlyPlayed.mockResolvedValueOnce({ items, cursors: null })
    // Manual syncs close together reuse the last result.
    ctx.advance(60_000)
    return post('/history/sync')
  }
  function servePlaylists(library: SpotifyPlaylist[], contents: Record<string, SpotifyPlaylistItem[]>) {
    ctx.spotify.getMyPlaylists.mockImplementation(async (_token, offset) => paged(library)(offset))
    ctx.spotify.getPlaylistItems.mockImplementation(async (_token, id, offset) => paged(contents[id] ?? [])(offset))
  }

  const troy = track('troy', {
    name: 'They Reminisce Over You',
    album: ['mecca', 'Mecca and the Soul Brother'],
    artists: [
      ['pete', 'Pete Rock'],
      ['cl', 'C.L. Smooth'],
    ],
  })
  const brass = track('brass', { name: 'Brass Monkey Business', album: ['dusty', 'Dusty Grooves'], artists: [['loop', 'The Loop Collective']] })

  beforeEach(async () => {
    ctx = await createTestContext()
    cookie = `rc_session=${(await ctx.login()).token}`
  })
  afterEach(() => ctx.close())

  it('indexes synced plays: tracks, artists, albums and the plays themselves', async () => {
    await syncPlays(
      play(troy, '2026-09-21T11:00:00.000Z', playlistContext('road')),
      play(troy, '2026-09-21T10:00:00.000Z'),
      play(brass, '2026-09-21T09:00:00.000Z'),
    )
    // Not searchable until the indexer has run.
    expect(await search('pete')).toEqual([])

    await ctx.indexSearch()
    expect(await search('pete rock', '&types=track,artist,album')).toEqual([
      'track:troy (2)',
      'artist:pete (2)',
      'album:mecca (2)',
    ])
    expect(await search('reminisce', '&types=play')).toHaveLength(2)
    // The playlist the play came from is named once the sync has resolved it.
    expect(await search('from:"playlist road"', '&types=play')).toHaveLength(1)
    // Each document knows when its plays were.
    expect(await search('pete rock played:2026-09-21', '&types=track,artist,album,play')).toEqual([
      'track:troy (2)',
      'artist:pete (2)',
      'album:mecca (2)',
      expect.stringMatching(/^play:/),
      expect.stringMatching(/^play:/),
    ])
    expect(await search('pete rock played:<2026-09-21')).toEqual([])
  })

  it('keeps play counts, ratings and names current', async () => {
    await syncPlays(play(troy, '2026-09-21T11:00:00.000Z'))
    await ctx.indexSearch()
    expect(await search('reminisce', '&types=track')).toEqual(['track:troy (1)'])

    await syncPlays(play(troy, '2026-09-21T11:30:00.000Z'))
    await post('/tracks/troy/rating', { rating: 5 })
    await ctx.indexSearch()
    expect(await search('rating:5', '&types=track')).toEqual(['track:troy (2)'])

    // Spotify renames the track: its document and its plays' follow.
    const renamed = { ...troy, name: 'T.R.O.Y. (They Reminisce Over You)' }
    await syncPlays(play(renamed, '2026-09-21T11:45:00.000Z'))
    await ctx.indexSearch()
    const plays = await json(
      await ctx.app.request('/api/v1/search?q=reminisce&types=play&limit=10', { headers: { Cookie: cookie } }),
    )
    expect(plays.groups[0].hits.map((hit: { name: string }) => hit.name)).toEqual(Array(3).fill('T.R.O.Y. (They Reminisce Over You)'))
  })

  it('indexes playlists and the tracks on them, and forgets tracks that leave', async () => {
    servePlaylists([playlist('road', { name: 'Road Trip', total: 2 })], {
      road: [playlistEntry(troy), playlistEntry(brass)],
    })
    await post('/playlists/sync')
    await ctx.indexSearch()
    expect(await search('road trip', '&types=playlist')).toEqual(['playlist:road (0)'])
    // On a playlist counts as in the library, played or not.
    expect(await search('in:"road trip"', '&types=track')).toEqual(['track:brass (0)', 'track:troy (0)'])

    servePlaylists([playlist('road', { name: 'Road Trip', total: 1, snapshot: 'road-v2' })], { road: [playlistEntry(troy)] })
    await post('/playlists/sync')
    await ctx.indexSearch()
    expect(await search('brass')).toEqual([])
    expect(await search('in:"road trip"', '&types=track')).toEqual(['track:troy (0)'])
  })

  it('removes documents for deleted plays', async () => {
    await syncPlays(play(brass, '2026-09-21T09:00:00.000Z'))
    await ctx.indexSearch()
    expect(await search('brass', '&types=track,play')).toHaveLength(2)

    await ctx.db.delete(schema.plays)
    await ctx.indexSearch()
    expect(await search('brass')).toEqual([])
  })

  /** An index that refuses any write holding a document for which `rejects` says so. */
  function rejectDocs(rejects: (doc: { type: string; id: string; name: string }) => boolean) {
    const upsert = ctx.deps.search.upsert.bind(ctx.deps.search)
    return vi.spyOn(ctx.deps.search, 'upsert').mockImplementation(async (docs) => {
      if (docs.some(rejects)) throw new Error('document rejected')
      return upsert(docs)
    })
  }
  const outbox = () => ctx.db.select().from(schema.searchOutbox)
  const quiet = { log: { info: vi.fn(), error: vi.fn() } }

  it('puts a failed batch back, to retry later, without a request per row while the index is down', async () => {
    await syncPlays(play(troy, '2026-09-21T10:00:00.000Z'), play(brass, '2026-09-21T09:00:00.000Z'))
    const waiting = (await outbox()).length
    // Even rows that have failed often aren't parked: nothing went through, so it's the index.
    await ctx.db.update(schema.searchOutbox).set({ attempts: 11 })
    const upsert = vi.spyOn(ctx.deps.search, 'upsert').mockRejectedValue(new Error('index down'))

    expect(await drainSearchOutbox(ctx.deps, quiet)).toMatchObject({ changes: waiting, failed: waiting, parked: 0, error: new Error('index down') })
    const retrying = await outbox()
    expect(retrying).toHaveLength(waiting)
    expect(retrying.every((row) => row.attempts === 12 && row.runAfter > new Date() && row.runAfter < new Date(Date.now() + 2 * 60 * 60_000))).toBe(true)
    expect(upsert.mock.calls.length).toBeLessThanOrEqual(2 * Math.ceil(Math.log2(waiting + 1)) + 2)
    expect(await ctx.db.select().from(schema.searchOutboxClaims)).toEqual([])
  })

  it('lets the rest of a batch through when the index rejects one document', async () => {
    await syncPlays(play(troy, '2026-09-21T10:00:00.000Z'), play(brass, '2026-09-21T09:00:00.000Z'))
    const waiting = (await outbox()).length
    rejectDocs((doc) => doc.type === 'artist' && doc.id === 'loop')

    const result = await drainSearchOutbox(ctx.deps, quiet)
    expect(result.failed).toBeGreaterThan(0)
    expect(result.failed).toBeLessThan(waiting)
    expect(result.parked).toBe(0)
    expect(await search('reminisce', '&types=track')).toEqual(['track:troy (1)'])
    // Only what builds The Loop Collective's document waits, once failed.
    const retrying = await outbox()
    expect(retrying).toHaveLength(result.failed)
    expect(retrying.every((row) => row.attempts === 1 && row.runAfter > new Date())).toBe(true)
    expect(await ctx.db.select().from(schema.searchOutboxClaims)).toEqual([])
  })

  it('parks a change that keeps failing on its own, for a week', async () => {
    await syncPlays(play(troy, '2026-09-21T10:00:00.000Z'), play(brass, '2026-09-21T09:00:00.000Z'))
    await ctx.db.update(schema.searchOutbox).set({ attempts: 11 })
    rejectDocs((doc) => doc.type === 'artist' && doc.id === 'loop')

    const result = await drainSearchOutbox(ctx.deps, quiet)
    expect(result.parked).toBeGreaterThan(0)
    expect(result.parked).toBe(result.failed)
    const sixDays = new Date(Date.now() + 6 * 24 * 60 * 60_000)
    expect((await outbox()).every((row) => row.attempts === 12 && row.runAfter > sixDays)).toBe(true)
    expect(await search('reminisce', '&types=track')).toEqual(['track:troy (1)'])

    // The running indexer says so when it parks them.
    const log = { info: vi.fn(), error: vi.fn() }
    await ctx.db.update(schema.searchOutbox).set({ attempts: 11, runAfter: new Date(Date.now() - 1_000) })
    await syncPlays(play(troy, '2026-09-21T11:00:00.000Z'))
    const stop = startSearchIndexer(ctx.deps, { busyPauseMs: 1, idleMs: 60_000, log })
    await vi.waitFor(() =>
      expect(log.error).toHaveBeenCalledWith(expect.stringMatching(/^\[search\] gave up on \d+ changes after 12 tries/), new Error('document rejected')),
    )
    stop()
  })

  it('keeps a batch claimed while indexing, and only lets go once it is written', async () => {
    await syncPlays(play(brass, '2026-09-21T09:00:00.000Z'))
    const waiting = (await ctx.db.select().from(schema.searchOutbox)).length
    const upsert = ctx.deps.search.upsert.bind(ctx.deps.search)
    let claimedMidway = 0
    vi.spyOn(ctx.deps.search, 'upsert').mockImplementation(async (docs) => {
      claimedMidway = (await ctx.db.select().from(schema.searchOutboxClaims)).length
      return upsert(docs)
    })

    await drainSearchOutbox(ctx.deps)
    expect(claimedMidway).toBe(waiting)
    expect(await ctx.db.select().from(schema.searchOutboxClaims)).toEqual([])
  })

  it("puts back a batch whose indexer died, once its claim runs out", async () => {
    await syncPlays(play(brass, '2026-09-21T09:00:00.000Z'))
    // What a process killed mid-batch leaves: its claims, and an empty outbox.
    const rows = await ctx.db.delete(schema.searchOutbox).returning()
    await ctx.db.insert(schema.searchOutboxClaims).values(
      rows.map(({ userId, kind, ref, attempts }) => ({ userId, kind, ref, attempts, claimedUntil: new Date(Date.now() + 60_000) })),
    )
    await ctx.indexSearch()
    expect(await search('brass')).toEqual([]) // still claimed

    await ctx.db.update(schema.searchOutboxClaims).set({ claimedUntil: new Date(Date.now() - 1_000) })
    await ctx.indexSearch()
    expect(await search('brass', '&types=track')).toEqual(['track:brass (1)'])
    expect(await ctx.db.select().from(schema.searchOutboxClaims)).toEqual([])
  })

  it('rebuilds everything on request', async () => {
    await syncPlays(play(brass, '2026-09-21T09:00:00.000Z'))
    await ctx.indexSearch()
    await ctx.db.delete(schema.searchDocs)
    expect(await search('brass')).toEqual([])

    expect(await enqueueEverything(ctx.deps)).toBeGreaterThan(0)
    await ctx.indexSearch()
    expect(await search('brass', '&types=track')).toEqual(['track:brass (1)'])
  })

  it('sends play events to analytics, and deleted plays away', async () => {
    const recordPlays = vi.fn<Analytics['recordPlays']>(async () => {})
    ctx.deps.analytics = { recordPlays, recordSearch: vi.fn<Analytics['recordSearch']>(async () => {}) }
    await syncPlays(play(troy, '2026-09-21T11:00:00.000Z', playlistContext('road')))
    await ctx.indexSearch()
    const [events, removed] = recordPlays.mock.calls[0]!
    expect(removed).toEqual([])
    const played = new Date('2026-09-21T11:00:00.000Z')
    expect(events).toEqual([
      {
        '@timestamp': '2026-09-21T11:00:00.000Z',
        userId: 'pixelg',
        playId: expect.any(String),
        trackId: 'troy',
        track: 'They Reminisce Over You',
        artists: ['Pete Rock', 'C.L. Smooth'],
        artist: 'Pete Rock',
        album: 'Mecca and the Soul Brother',
        context: 'Playlist road',
        contextType: 'playlist',
        source: 'poll',
        minutes: 3.33,
        hour: played.getHours(),
        weekday: ['7 Sun', '1 Mon', '2 Tue', '3 Wed', '4 Thu', '5 Fri', '6 Sat'][played.getDay()],
      },
    ])

    recordPlays.mockClear()
    await ctx.db.delete(schema.plays)
    await ctx.indexSearch()
    expect(recordPlays).toHaveBeenCalledWith([], [{ userId: 'pixelg', playId: events[0]!.playId }])
  })

  it('keeps search work that went through when analytics fails', async () => {
    const recordPlays = vi.fn<Analytics['recordPlays']>(async () => {
      throw new Error('analytics down')
    })
    ctx.deps.analytics = { recordPlays, recordSearch: vi.fn<Analytics['recordSearch']>(async () => {}) }
    await syncPlays(play(brass, '2026-09-21T09:00:00.000Z'))

    expect(await drainSearchOutbox(ctx.deps, quiet)).toMatchObject({ failed: 0 })
    expect(recordPlays).toHaveBeenCalledTimes(1)
    expect(quiet.log.error).toHaveBeenCalledWith(expect.stringContaining('play analytics failed'), new Error('analytics down'))
    expect(await outbox()).toEqual([])
    expect(await search('brass', '&types=track')).toEqual(['track:brass (1)'])
  })

  it('only indexes what is in each library', async () => {
    await syncPlays(play(brass, '2026-09-21T09:00:00.000Z'))
    ctx.spotify.getCurrentUser.mockResolvedValueOnce({ id: 'someone-else', display_name: null, images: [] })
    ctx.spotify.getRecentlyPlayed.mockResolvedValue({ items: [], cursors: null })
    const other = `rc_session=${(await ctx.login()).token}`
    await ctx.indexSearch()
    const theirs = await json(await ctx.app.request('/api/v1/search?q=brass', { headers: { Cookie: other } }))
    expect(theirs.total).toBe(0)
    const docs = await ctx.db.select().from(schema.searchDocs).where(eq(schema.searchDocs.userId, 'someone-else'))
    expect(docs).toEqual([])
  })

  it('indexes podcasts as they are listened to, rated and followed', async () => {
    const talk = episode('talk', { name: 'On Listening Well', show: ['pod', 'The Quiet Pod'], durationMs: 60 * 60_000 })
    ctx.library.addEpisodes(talk)
    ctx.player.nowPlaying(talk)
    const look = () => ctx.app.request('/api/v1/player', { headers: { Cookie: cookie } })
    await look()
    ctx.advance(2 * 60_000)
    await look()
    await drainSearchOutbox(ctx.deps)
    expect(await search('quiet', '&types=show,episode')).toEqual(['show:pod (1)', 'episode:talk (1)'])
    // Music searches leave podcasts out.
    expect(await search('quiet', '&types=track,artist,album,playlist,play')).toEqual([])

    await post('/episodes/talk/rating', { rating: 5 })
    await drainSearchOutbox(ctx.deps)
    expect(await search('type:episode rating:5')).toEqual(['episode:talk (1)'])

    // A followed show is in the library before any listen.
    ctx.library.followShow(episode('x', { show: ['news', 'Morning Newsroom'] }).show)
    await post('/shows/sync')
    await drainSearchOutbox(ctx.deps)
    expect(await search('newsroom')).toEqual(['show:news (0)'])
  })
})
