import type { OpenAPIHono, RouteConfig } from '@hono/zod-openapi'
import type { ZodType } from 'zod'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { schema } from '@replay-crate/db'
import { API_BASE } from './app.ts'
import { pauseSpotify } from './jobs/budget.ts'
import { createTestContext, CRON_SECRET, episode, paged, REDIRECT_URI, play, playlist, playlistContext, playlistEntry, track } from './testing.ts'

/**
 * The spec's response schemas only check types at compile time. This calls the API with
 * real data and checks every body against the schema its route declares, including that
 * it has no fields the spec doesn't mention (mocks and clients are built from the spec).
 */
describe('responses match the spec', () => {
  let ctx: Awaited<ReturnType<typeof createTestContext>>
  let cookie: string
  const checked: string[] = []
  const mismatches: string[] = []

  /** Route definitions by `METHOD /path`, paths relative to the API base. */
  let routes: Map<string, RouteConfig>

  async function call(
    method: string,
    path: string,
    params: Record<string, string> = {},
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    const url = API_BASE + path.replaceAll(/\{(\w+)\}/g, (_, name: string) => params[name]!)
    const res = await ctx.app.request(url, {
      method,
      headers: { Cookie: cookie, Origin: 'http://127.0.0.1:5173', 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const key = `${method} ${path.split('?')[0]}`
    const response = routes.get(key)?.responses[res.status]
    const schema = (response as { content?: Record<string, { schema?: ZodType }> } | undefined)?.content?.[
      'application/json'
    ]?.schema
    // oxlint-disable-next-line typescript/no-explicit-any
    const json: any = res.status === 204 ? null : await res.json()
    checked.push(key)
    if (!response) {
      mismatches.push(`${key}: ${res.status} is not a declared response`)
    } else if (schema) {
      const parsed = schema.safeParse(json)
      if (!parsed.success) mismatches.push(`${key} ${res.status}: ${parsed.error.message}`)
      // Parsing drops unknown keys, so a difference means the body has undocumented fields.
      else if (JSON.stringify(parsed.data) !== JSON.stringify(json)) {
        mismatches.push(`${key} ${res.status}: body has fields the spec doesn't declare`)
      }
    }
    return json
  }

  beforeAll(async () => {
    ctx = await createTestContext()
    const app = ctx.app as unknown as OpenAPIHono
    routes = new Map(
      app.openAPIRegistry.definitions.flatMap((d) =>
        d.type === 'route' ? [[`${d.route.method.toUpperCase()} ${d.route.path}`, d.route as RouteConfig]] : [],
      ),
    )
    cookie = `rc_session=${(await ctx.login()).token}`

    // Some history, from a playlist the user owns, so every response has real content.
    const song = track('4uLU6hMCjMI75M1A2tKUQC', { name: 'Song' })
    ctx.spotify.getMyPlaylists.mockImplementation(async (_token, offset) => paged([playlist('road', { total: 1 })])(offset))
    ctx.spotify.getPlaylistItems.mockImplementation(async (_token, _id, offset) => paged([playlistEntry(song)])(offset))
    ctx.spotify.getRecentlyPlayed.mockResolvedValue({
      items: [play(song, '2026-09-21T11:00:00.000Z', playlistContext('road')), play(track('b'), '2026-09-21T11:30:00.000Z')],
      cursors: null,
    })
  })
  afterAll(() => ctx.close())

  it('for every endpoint', async () => {
    await call('GET', '/system/health')
    await call('POST', '/auth/callback', {}, { code: 'code-2', codeVerifier: 'v'.repeat(64), redirectUri: REDIRECT_URI })
    await call('POST', '/history/sync')
    await call('POST', '/playlists/sync')

    const { id } = await call('POST', '/imports')
    const imported = { id: String(id) }
    await call('POST', '/imports/{id}/plays', imported, {
      plays: [{ ts: '2026-01-02T10:00:00Z', ms: 200_000, trackId: '4uLU6hMCjMI75M1A2tKUQC' }],
      listens: [{ ts: '2026-01-02T11:00:00Z', ms: 600_000, episodeId: '5Xt5DXGzch68nYYamXrNxZ' }],
    })
    await call('POST', '/imports/{id}/plays', imported, {})
    await call('POST', '/imports/{id}/finish', imported)
    await call('GET', '/imports/latest')

    // Rated before the reads below, so their bodies carry a rating.
    await call('PUT', '/tracks/{id}/rating', { id: '4uLU6hMCjMI75M1A2tKUQC' }, { rating: 4 })
    await call('PUT', '/tracks/{id}/rating', { id: '4uLU6hMCjMI75M1A2tKUQC' }, { rating: 9 })
    await call('GET', '/system/jobs')
    // Background work with something in every part: a dead job, a pause, a refused move, a lease.
    const now = ctx.deps.now!()
    await ctx.db.insert(schema.jobs).values({ kind: 'track', ref: '4uLU6hMCjMI75M1A2tKUQC', attempts: 12, failedAt: now, lastError: '502 Bad gateway' })
    await pauseSpotify(ctx.db, new Date(now.getTime() + 60_000), now)
    await ctx.db.insert(schema.playlistEdits).values({ userId: 'pixelg', playlistId: 'road', fromPosition: 0, toPosition: 1, failedAt: now, error: 'refused' })
    await ctx.db.insert(schema.workerLeases).values({ name: 'jobs', holder: 'elsewhere', expiresAt: new Date(now.getTime() + 60_000) })
    await call('GET', '/system/status')
    await call('GET', '/system/pauses')
    const { jobs: failed } = await call('GET', '/system/jobs/failed?limit=10')
    await call('POST', '/system/jobs/retry', {}, { ids: [failed[0].id] })
    await call('POST', '/system/jobs/retry', {}, { all: true })
    await call('POST', '/system/search/retry')
    await call('GET', '/auth/me')
    const [rock] = await ctx.giveGenres('artist-1', ['rock', 'art rock'])
    await call('GET', '/genres')
    await call('GET', '/history/plays')
    await call('GET', `/history/plays?genre=${rock!.id}&offset=0`)
    await call('GET', '/history/plays?limit=1&offset=1')
    await call('GET', '/history/plays?limit=1&tz=Europe/Berlin')
    await call('GET', '/history/plays?offset=0&before=2026-01-01T00:00:00.000Z')
    await call('GET', '/history/plays?after=2026-01-01T00:00:00.000Z&limit=1')
    await call('GET', '/history/plays?after=2026-01-01T00:00:00.000Z&offset=0')
    await call('GET', '/history/plays?order=oldest&offset=0&rated=no&newSince=2026-01-01T00:00:00.000Z&context=spotify:playlist:pl-1')
    await call('GET', `/history/tracks?genre=${rock!.id}&since=2026-01-01T00:00:00.000Z`)
    await call('GET', '/history/contexts?rated=yes')
    await call('GET', '/history/timeline?tz=Europe/Berlin')
    await call('GET', '/history/timeline?tz=Mars/Olympus')
    await call('GET', '/history/gaps')
    await call('GET', '/history/on-this-day?date=2027-01-02&tz=Europe/Berlin')
    await call('GET', '/history/on-this-day?date=2027-02-30')
    const { nextCursor } = await call('GET', '/tracks?sort=name&limit=1')
    await call('GET', `/tracks?sort=name&cursor=${nextCursor}`)
    await call('GET', '/tracks?cursor=nope')
    await call('GET', '/tracks?sort=rating&limit=1&offset=1')
    const { nextCursor: firstPlayed } = await call('GET', '/tracks?sort=first_played&limit=1')
    await call('GET', `/tracks?sort=first_played&cursor=${firstPlayed}`)
    const { nextCursor: oldest } = await call('GET', '/tracks?sort=first_played_oldest&limit=1')
    await call('GET', `/tracks?sort=first_played_oldest&cursor=${oldest}`)
    await call('GET', '/tracks/{id}', { id: '4uLU6hMCjMI75M1A2tKUQC' })
    await call('GET', '/tracks/{id}', { id: 'nope' })
    await call('GET', '/tracks/{id}/plays-over-time', { id: '4uLU6hMCjMI75M1A2tKUQC' })
    await call('GET', '/tracks/{id}/plays-over-time?range=all&tz=Nowhere/Land', { id: '4uLU6hMCjMI75M1A2tKUQC' })
    await call('GET', '/playlists')
    await call('GET', '/playlists?contains=episodes')
    await call('GET', '/playlists?contains=albums')
    await call('GET', '/playlists/{id}', { id: 'road' })
    await call('POST', '/playlists/preview', {}, { rule: { kind: 'top', range: 'all', limit: 5 } })
    await call('POST', '/playlists/preview', {}, { rule: { kind: 'top_rated', minRating: 4 } })
    await call('POST', '/playlists/preview', {}, { rule: { kind: 'on_repeat', genre: 1 } })
    await call('POST', '/playlists/preview', {}, { rule: { kind: 'top', range: 'all' }, steps: [{ op: 'add', rule: { kind: 'recent' } }, { op: 'subtract', rule: { kind: 'on_repeat' } }] })
    await call('GET', '/tracks?sort=rating&minRating=4')
    const { id: created } = await call('POST', '/playlists', {}, { name: 'New', trackIds: ['4uLU6hMCjMI75M1A2tKUQC'] })
    await call('POST', '/playlists/{id}/items', { id: created }, { trackIds: ['b'] })
    await call('PUT', '/playlists/{id}/items/move', { id: created }, { from: 1, to: 0 })
    await call('GET', '/playlists/{id}', { id: created }) // with a move not on Spotify yet
    await call('POST', '/playlists/{id}/moves/retry', { id: created })
    await call('DELETE', '/playlists/{id}/moves', { id: created })
    await call('DELETE', '/playlists/{id}/items', { id: created }, { trackIds: ['b'] })
    ctx.library.addEpisodes(episode('5Xt5DXGzch68nYYamXrNxZ', { show: ['pod', 'The Pod'] }))
    await call('POST', '/playlists/{id}/episodes', { id: created }, { episodeIds: ['5Xt5DXGzch68nYYamXrNxZ'] })
    await call('GET', '/playlists/{id}', { id: created })
    await call('DELETE', '/playlists/{id}/episodes', { id: created }, { episodeIds: ['5Xt5DXGzch68nYYamXrNxZ'] })
    await call('POST', '/playlists/episode-preview', {}, { rule: { kind: 'recently_played', range: 'all' } })
    await call('POST', '/playlists/episode-preview', {}, { rule: { kind: 'unfinished', followedOnly: true } })
    await call('POST', '/playlists/episode-preview', {}, { rule: { kind: 'unfinished' }, steps: [{ op: 'only', rule: { kind: 'top_rated' } }] })
    await call('POST', '/playlists/episode-preview', {}, { rule: { kind: 'sideways' } })
    await call('GET', '/stats/overview?range=all')
    await call('GET', '/stats/top?type=tracks')
    await call('GET', '/stats/genres?range=all')
    await call('GET', '/stats/genres?range=7d&period=2026')
    await call('GET', '/stats/top?type=genres&range=all')
    await call('GET', '/stats/top?type=artists&metric=minutes')
    await call('GET', '/stats/top?type=albums')
    await call('GET', '/stats/overview?period=2026&tz=Europe/Berlin')
    await call('GET', '/stats/overview?period=2026-09')
    await call('GET', '/stats/overview?period=2019-03')
    await call('GET', '/stats/overview?range=7d&period=2026')
    await call('GET', '/stats/top?type=artists&period=2026-09&tz=Europe/Berlin')
    await call('GET', '/stats/top?period=2026&range=all')
    await call('GET', '/stats/overview?range=30d&compare=previous')
    await call('GET', '/stats/overview?range=all&compare=year')
    await call('GET', '/stats/top?type=artists&period=2026-09&compare=year')
    await call('GET', '/stats/overview?range=7d&compare=sideways')
    await call('GET', '/stats/calendar?year=2026&tz=Europe/Berlin')
    await call('GET', '/stats/calendar?tz=Mars/Olympus')
    await call('GET', '/stats/spotify-top?type=tracks')
    await call('GET', '/stats/spotify-top?type=artists')
    await call('GET', '/history/plays?limit=0')
    await call('GET', '/player')
    ctx.library.remember([track('b')])
    await call('PUT', '/player/play', {}, { item: 'spotify:track:b' })
    await call('PUT', '/player/play', {}, { uris: ['spotify:track:4uLU6hMCjMI75M1A2tKUQC', 'spotify:track:b'] })
    await call('POST', '/player/queue', {}, { uri: 'spotify:track:b' })
    await call('GET', '/player')
    await call('GET', '/player/queue')
    await call('GET', '/player/devices')
    await call('POST', '/player/queue/play', {}, { uri: 'spotify:track:b', index: 0 })
    await call('POST', '/player/queue/play', {}, { uri: 'spotify:track:gone', index: 0 })
    await call('POST', '/player/queue/move', {}, { uri: 'spotify:track:b', index: 0, toIndex: 1 })
    // A podcast episode, played across two looks at the player so there's a listen.
    ctx.library.addEpisodes(episode('talk', { show: ['pod', 'The Pod'] }))
    await call('PUT', '/player/play', {}, { uris: ['spotify:episode:talk'] })
    ctx.advance(60_000)
    await call('GET', '/player')
    ctx.advance(60_000)
    await call('GET', '/player')
    await call('PUT', '/episodes/{id}/rating', { id: 'talk' }, { rating: 5 })
    await call('PUT', '/episodes/{id}/rating', { id: 'talk' }, { rating: 0 })
    await call('GET', '/history/listens')
    await call('GET', '/history/listens?show=pod&offset=0&limit=1')
    await call('GET', '/history/listens?tz=Europe/Berlin&offset=0&limit=1')
    await call('GET', '/history/listens?tz=Europe/Berlin&limit=1')
    await call('GET', '/history/listens?offset=0&before=2026-01-01T00:00:00.000Z')
    await call('GET', '/history/listens/shows')
    await call('GET', '/episodes')
    await call('GET', '/episodes?sort=rating&unfinished=true&offset=1')
    await call('GET', '/episodes?sort=sideways')
    await call('GET', '/episodes/{id}', { id: 'talk' })
    await call('GET', '/episodes/{id}', { id: 'nope' })
    await call('DELETE', '/episodes/{id}/rating', { id: 'talk' })
    ctx.library.followShow(episode('talk', { show: ['pod', 'The Pod'] }).show)
    await call('POST', '/shows/sync')
    // Heard on another device a day later: an estimated listen.
    ctx.library.setResumePoint('talk', { fully_played: false, resume_position_ms: 30 * 60_000 })
    ctx.advance(24 * 60 * 60_000)
    await call('POST', '/history/listens/sync')
    await call('GET', '/history/listens?limit=1')
    await call('GET', '/shows/new-episodes')
    await call('GET', '/shows/new-episodes?days=0')
    await call('GET', '/shows')
    await call('GET', '/history/listens/timeline?tz=Europe/Berlin')
    await call('GET', '/stats/podcasts/overview?range=all')
    await call('GET', '/stats/podcasts/overview?period=2026-09&tz=Europe/Berlin')
    await call('GET', '/stats/podcasts/overview?range=7d&period=2026')
    await call('GET', '/stats/podcasts/top')
    await call('GET', '/stats/podcasts/top?type=episodes&metric=listens&period=2026')
    await call('GET', '/stats/podcasts/calendar?year=2026')
    await call('GET', '/stats/podcasts/overview?range=30d&compare=previous')
    await call('GET', '/stats/podcasts/top?type=episodes&compare=year')
    await call('GET', '/shows/{id}', { id: 'pod' })
    await call('GET', '/shows/{id}', { id: 'nope' })
    // Search, once the indexer has caught up with everything above.
    await ctx.indexSearch()
    await call('GET', '/search?q=song')
    await call('GET', '/search?q=song rating:>=4 -type:play title:x artist:"unclosed&facets=true')
    await call('GET', '/search?q=genre:rock&facets=true')
    await call('GET', '/search?q=zzzzzz')
    await call('GET', '/search?q=song&types=track&limit=1&offset=1')
    await call('GET', '/search?q=played:>=2026-01 -played:7d&tz=Europe/Berlin')
    await call('GET', '/search?q=song&types=song')
    await call('GET', '/search/spotify?q=song')
    await call('GET', '/search/spotify?q=rating:5')
    await call('GET', '/search/spotify/podcasts?q=pod')
    await call('GET', '/search/spotify/podcasts?q=rating:5')
    await call('GET', '/search?q=pod&types=show,episode')
    await call('POST', '/search/events', {}, { q: 'song', total: 1, source: 'palette', picked: { type: 'track', id: 'b', rank: 1 } })
    await call('POST', '/search/events', {}, { q: 'song', total: -1, source: 'palette' })
    await call('POST', '/player/next', {}, {})
    await call('POST', '/player/previous', {}, {})
    await call('PUT', '/player/seek', {}, { positionMs: 1_000 })
    await call('PUT', '/player/shuffle', {}, { on: true })
    await call('PUT', '/player/repeat', {}, { state: 'track' })
    await call('PUT', '/player/volume', {}, { percent: 40 })
    await call('PUT', '/player/pause', {}, {})
    await call('PUT', '/player/device', {}, { deviceId: 'phone' })
    await call('PUT', '/player/volume', {}, { percent: 40 })
    // No album Spotify can start, and the phone won't start a track on its own.
    await call('PUT', '/player/play', {}, { item: 'spotify:track:nowhere' })
    await call('GET', '/settings')
    await call('PATCH', '/settings', {}, { playTracksFrom: 'playlist' })
    await call('PATCH', '/settings', {}, { playTracksFrom: 'artist' })
    ctx.player.deactivate()
    await call('GET', '/player')
    await call('PUT', '/player/play', {}, { uris: ['spotify:track:b'] })
    // A device played on before, then gone from Spotify's list, then forgotten.
    ctx.player.disconnect('phone')
    const { devices } = await call('GET', '/player/devices')
    const phone = { id: String(devices.find((d: { id: string }) => d.id === 'phone').rememberedId) }
    await call('DELETE', '/player/devices/{id}', phone)
    await call('DELETE', '/player/devices/{id}', phone)
    await call('DELETE', '/tracks/{id}/rating', { id: '4uLU6hMCjMI75M1A2tKUQC' })
    await call('POST', '/system/cron/poll', {}, undefined, { Authorization: `Bearer ${CRON_SECRET}` })
    await call('POST', '/auth/logout')
    await call('GET', '/auth/me')

    expect(mismatches).toEqual([])
    // Every route was exercised (query strings aside).
    const hit = new Set(checked.map((c) => c.split(' ').slice(0, 2).join(' ')))
    expect([...routes.keys()].filter((key) => !hit.has(key))).toEqual([])
  })
})
