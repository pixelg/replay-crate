import { schema } from '@replay-crate/db'
import { SpotifyApiError } from '@replay-crate/spotify'
import { asc, eq, ne } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { pauseSpotify } from '../jobs/budget.ts'
import { runJobs } from '../jobs/queue.ts'
import { createTestContext, play, track } from '../testing.ts'

const ORIGIN = 'http://127.0.0.1:5173'
// 22-character Spotify ids.
const KNOWN = 'Known0000000000000000A'
const NEW = 'NewTrack00000000000000'
const GONE = 'Gone000000000000000000'
const HOUR = 60 * 60 * 1000

describe('streaming history import', () => {
  let ctx: Awaited<ReturnType<typeof createTestContext>>
  let cookie: string
  // oxlint-disable-next-line typescript/no-explicit-any
  const json = (res: Response): Promise<any> => res.json()
  const send = (method: string, path: string, body?: unknown) =>
    ctx.app.request(path, {
      method,
      headers: { Cookie: cookie, Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })

  /** Runs a whole import: create, upload in the given chunks, finish. */
  async function importPlays(...chunks: Array<Array<{ ts: string; ms?: number; trackId: string }>>) {
    const { id } = await json(await send('POST', '/api/v1/imports'))
    for (const chunk of chunks) {
      const res = await send('POST', `/api/v1/imports/${id}/plays`, { plays: chunk.map((p) => ({ ms: 200_000, ...p })) })
      expect(res.status).toBe(200)
    }
    const finished = await json(await send('POST', `/api/v1/imports/${id}/finish`))
    return { id, finished }
  }
  const storedPlays = () =>
    ctx.db
      .select({ trackId: schema.plays.trackId, playedAt: schema.plays.playedAt, source: schema.plays.source, ms: schema.plays.msPlayed })
      .from(schema.plays)
      .orderBy(asc(schema.plays.playedAt))

  beforeEach(async () => {
    ctx = await createTestContext()
    const { token } = await ctx.login()
    cookie = `rc_session=${token}`
    // One play recorded live, so KNOWN is in the catalog.
    ctx.library.remember([track(NEW, { name: 'Imported Song' })])
    ctx.spotify.getRecentlyPlayed.mockResolvedValueOnce({
      items: [play(track(KNOWN, { name: 'Known Song' }), '2026-09-20T10:00:00.000Z')],
      cursors: null,
    })
    await send('POST', '/api/v1/history/sync')
  })
  afterEach(() => ctx.close())

  it('adds plays of known tracks straight away, skipping ones already recorded', async () => {
    const { finished } = await importPlays([
      { ts: '2026-09-20T10:00:40Z', trackId: KNOWN }, // the play we recorded live, 40s off: duplicate
      { ts: '2026-09-19T08:00:00Z', trackId: KNOWN, ms: 123_456 }, // an older play: new
    ])
    expect(finished).toEqual({ tracksToFetch: 0, episodesToFetch: 0 })
    expect(await storedPlays()).toEqual([
      { trackId: KNOWN, playedAt: new Date('2026-09-19T08:00:00Z'), source: 'import', ms: 123_456 },
      { trackId: KNOWN, playedAt: new Date('2026-09-20T10:00:00Z'), source: 'poll', ms: null },
    ])
  })

  it('is safe to import the same file twice', async () => {
    const plays = [{ ts: '2026-09-19T08:00:00Z', trackId: KNOWN }]
    await importPlays(plays)
    await importPlays(plays)
    expect((await storedPlays()).filter((p) => p.source === 'import')).toHaveLength(1)
  })

  it("doesn't record a polled play again when an import brought it in first (#385)", async () => {
    await importPlays([{ ts: '2026-09-21T09:00:00Z', trackId: KNOWN }])
    // The poll sees the same play, its time a little off the export's.
    const poll = async () => {
      ctx.spotify.getRecentlyPlayed.mockResolvedValueOnce({
        items: [play(track(KNOWN, { name: 'Known Song' }), '2026-09-21T09:00:20.000Z')],
        cursors: null,
      })
      ctx.advance(60_000) // past the sync's minimum interval
      return json(await send('POST', '/api/v1/history/sync'))
    }
    expect(await poll()).toMatchObject({ status: 'synced', inserted: 0 })
    expect(await poll()).toMatchObject({ status: 'synced', inserted: 0 })
    expect((await storedPlays()).filter((p) => p.playedAt >= new Date('2026-09-21T00:00:00Z'))).toEqual([
      { trackId: KNOWN, playedAt: new Date('2026-09-21T09:00:00Z'), source: 'import', ms: 200_000 },
    ])
  })

  it('still records a play of a short track right after the one an import brought in', async () => {
    await importPlays([{ ts: '2026-09-21T09:00:00Z', trackId: KNOWN, ms: 40_000 }])
    // Played twice back to back; the import only had the first, the poll has both (40s apart).
    const poll = async () => {
      ctx.spotify.getRecentlyPlayed.mockResolvedValueOnce({
        items: [
          play(track(KNOWN, { name: 'Known Song' }), '2026-09-21T09:00:45.000Z'),
          play(track(KNOWN, { name: 'Known Song' }), '2026-09-21T09:00:05.000Z'),
        ],
        cursors: null,
      })
      ctx.advance(60_000) // past the sync's minimum interval
      return json(await send('POST', '/api/v1/history/sync'))
    }
    expect(await poll()).toMatchObject({ status: 'synced', inserted: 1 })
    expect(await poll()).toMatchObject({ status: 'synced', inserted: 0 })
    expect(
      (await storedPlays()).filter((p) => p.playedAt >= new Date('2026-09-21T00:00:00Z')).map((p) => [p.playedAt.toISOString(), p.source]),
    ).toEqual([
      ['2026-09-21T09:00:00.000Z', 'import'],
      ['2026-09-21T09:00:45.000Z', 'poll'],
    ])
  })

  it('takes the file again while the first import still waits on lookups, without starting over', async () => {
    const plays = [
      { ts: '2025-01-01T12:00:00Z', trackId: NEW },
      { ts: '2026-09-19T08:00:00Z', trackId: KNOWN },
    ]
    await importPlays(plays)
    // The same file again, now with a podcast listen the first upload couldn't send.
    const { id } = await json(await send('POST', '/api/v1/imports'))
    await send('POST', `/api/v1/imports/${id}/plays`, {
      plays: plays.map((p) => ({ ms: 200_000, ...p })),
      listens: [{ ts: '2026-09-18T08:00:00Z', ms: 600_000, episodeId: 'Episode000000000000000' }],
    })
    expect(await json(await send('POST', `/api/v1/imports/${id}/finish`))).toEqual({ tracksToFetch: 1, episodesToFetch: 1 })
    // The track lookup already queued is the one both imports wait on.
    expect(await ctx.db.select().from(schema.jobs).where(eq(schema.jobs.kind, 'track'))).toHaveLength(1)

    await runJobs(ctx.deps, { intervalMs: 0 })
    expect(ctx.spotify.getTrack).toHaveBeenCalledOnce()
    expect((await storedPlays()).filter((p) => p.source === 'import')).toEqual([
      { trackId: NEW, playedAt: new Date('2025-01-01T12:00:00Z'), source: 'import', ms: 200_000 },
      { trackId: KNOWN, playedAt: new Date('2026-09-19T08:00:00Z'), source: 'import', ms: 200_000 },
    ])
  })

  it('fetches unknown tracks in the background, then moves their plays over', async () => {
    const { id, finished } = await importPlays([
      { ts: '2025-01-01T12:00:00Z', trackId: NEW },
      { ts: '2025-01-02T12:00:00Z', trackId: NEW },
    ])
    expect(finished).toEqual({ tracksToFetch: 1, episodesToFetch: 0 })

    let status = (await json(await send('GET', '/api/v1/imports/latest'))).import
    expect(status).toMatchObject({ id, playCount: 2, waitingPlays: 2, tracksToFetch: 1, done: false })

    await runJobs(ctx.deps, { intervalMs: 0 })
    expect(ctx.spotify.getTrack).toHaveBeenCalledWith('access-1', NEW)
    const [song] = await ctx.db.select().from(schema.tracks).where(eq(schema.tracks.id, NEW))
    expect(song!.name).toBe('Imported Song')
    expect((await storedPlays()).filter((p) => p.trackId === NEW)).toHaveLength(2)

    status = (await json(await send('GET', '/api/v1/imports/latest'))).import
    expect(status).toMatchObject({
      waitingPlays: 0,
      tracksToFetch: 0,
      done: true,
      earliest: '2025-01-01T12:00:00.000Z',
      latest: '2025-01-02T12:00:00.000Z',
    })
  })

  it('estimates when the lookups ahead of its last one are done', async () => {
    const now = ctx.deps.now!()
    const later = (ms: number) => new Date(now.getTime() + ms)
    await importPlays([{ ts: '2025-01-01T12:00:00Z', trackId: NEW }])
    let status = (await json(await send('GET', '/api/v1/imports/latest'))).import
    // One lookup, on a full budget: it goes at once.
    expect(status).toMatchObject({
      failedLookups: 0,
      estimate: { lookups: 1, finishAt: later(300).toISOString(), pausedUntil: null, perDay: 2_500 },
    })

    await ctx.db.insert(schema.jobs).values([
      // Runs first: other Spotify work goes before backfill, whenever it's due.
      { kind: 'show', ref: 'someone:show', runAfter: later(HOUR) },
      // An older backfill job goes first too; a later one goes after, so doesn't count.
      { kind: 'artist', ref: 'older', runAfter: later(-HOUR) },
      { kind: 'artist', ref: 'newer', runAfter: later(HOUR) },
      // Other lanes and failed jobs never hold it up.
      { kind: 'genres-lastfm', ref: 'someone' },
      { kind: 'track', ref: 'Failed0000000000000000', userId: 'pixelg', failedAt: now },
    ])
    await pauseSpotify(ctx.db, later(HOUR), now)
    status = (await json(await send('GET', '/api/v1/imports/latest'))).import
    expect(status).toMatchObject({
      tracksToFetch: 1,
      failedLookups: 1,
      estimate: { lookups: 3, finishAt: later(HOUR + 900).toISOString(), pausedUntil: later(HOUR).toISOString() },
    })

    // The pause over and the rest done, the import's lookup runs.
    await ctx.db.delete(schema.jobs).where(ne(schema.jobs.kind, 'track'))
    await ctx.db.delete(schema.callBudgets)
    await runJobs(ctx.deps, { intervalMs: 0 })
    status = (await json(await send('GET', '/api/v1/imports/latest'))).import
    expect(status).toMatchObject({ done: true, estimate: null, failedLookups: 0 })
  })

  it('counts plays of tracks Spotify no longer has', async () => {
    ctx.spotify.getTrack.mockRejectedValueOnce(new SpotifyApiError(404, 'no such track'))
    await importPlays([
      { ts: '2025-01-01T12:00:00Z', trackId: GONE },
      { ts: '2025-01-03T12:00:00Z', trackId: GONE },
    ])
    await runJobs(ctx.deps, { intervalMs: 0 })
    const status = (await json(await send('GET', '/api/v1/imports/latest'))).import
    expect(status).toMatchObject({ unavailable: 2, waitingPlays: 0, done: true })
  })

  it('fills history gaps the import covers', async () => {
    await ctx.db.insert(schema.syncGaps).values([
      { userId: 'pixelg', after: new Date('2026-09-10T00:00:00Z'), before: new Date('2026-09-12T00:00:00Z') },
      { userId: 'pixelg', after: new Date('2026-09-15T00:00:00Z'), before: new Date('2026-09-25T00:00:00Z') },
    ])
    await importPlays([
      { ts: '2026-09-01T00:00:00Z', trackId: KNOWN },
      { ts: '2026-09-18T00:00:00Z', trackId: KNOWN },
    ])
    const { gaps } = await json(await send('GET', '/api/v1/history/gaps'))
    // The first is inside the import's range; the second runs past its end.
    expect(gaps.map((g: { after: string }) => g.after)).toEqual(['2026-09-15T00:00:00.000Z'])
  })

  it('keeps imports private and validates plays', async () => {
    const { id } = await json(await send('POST', '/api/v1/imports'))
    const bad = await send('POST', `/api/v1/imports/${id}/plays`, { plays: [{ ts: 'yesterday', ms: -1, trackId: 'x' }] })
    expect(bad.status).toBe(400)
    expect((await json(bad)).issues.map((i: { path: string }) => i.path).sort()).toEqual([
      'plays.0.ms',
      'plays.0.trackId',
      'plays.0.ts',
    ])

    ctx.spotify.getCurrentUser.mockResolvedValueOnce({ id: 'someone-else', display_name: null, images: [] })
    const { token } = await ctx.login()
    const other = await ctx.app.request(`/api/v1/imports/${id}/finish`, {
      method: 'POST',
      headers: { Cookie: `rc_session=${token}`, Origin: ORIGIN },
    })
    expect(other.status).toBe(404)
  })

  it('reports no import before the first one', async () => {
    expect(await json(await send('GET', '/api/v1/imports/latest'))).toEqual({ import: null })
  })
})
