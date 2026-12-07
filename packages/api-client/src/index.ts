import type { AppType, Me, PlaylistRule } from '@replay-crate/api'
import { infiniteQueryOptions, keepPreviousData, queryOptions } from '@tanstack/react-query'
import { hc, type InferResponseType } from 'hono/client'
import { ApiError, expectOk, send } from './errors.ts'

export { ApiError, isApiError } from './errors.ts'
export * from './auto-sync.ts'
export * from './player.ts'
export * from './podcasts.ts'
export * from './system.ts'
export type { Me, PlaylistRule }
/** The typed client, rooted at /api/v1: `api.history.plays.$get()` fetches /api/v1/history/plays. */
export type ApiClient = ReturnType<typeof hc<AppType>>['api']['v1']

export type PlaysPage = InferResponseType<ApiClient['history']['plays']['$get'], 200>
export type PlayItem = PlaysPage['items'][number]
/** A day's totals over all its plays, for the day's heading in History. */
export type PlayDay = NonNullable<PlaysPage['days']>[number]
export type PlayContext = NonNullable<PlayItem['context']>
export type HistoryTimeline = InferResponseType<ApiClient['history']['timeline']['$get'], 200>
export type TimelineMonth = HistoryTimeline['months'][number]
export type TrackDetail = InferResponseType<ApiClient['tracks'][':id']['$get'], 200>
export type GenreRef = PlayItem['track']['genres'][number]
export type GenrePlays = InferResponseType<ApiClient['genres']['$get'], 200>['genres'][number]
export type LibraryPage = InferResponseType<ApiClient['tracks']['$get'], 200>
export type LibraryTrack = LibraryPage['items'][number]
export type PlayedTracksPage = InferResponseType<ApiClient['history']['tracks']['$get'], 200>
export type PlayContextCount = InferResponseType<ApiClient['history']['contexts']['$get'], 200>['contexts'][number]
export type TrackSort = 'plays' | 'last_played' | 'first_played' | 'first_played_oldest' | 'name' | 'rating'
export type SyncResult = InferResponseType<ApiClient['history']['sync']['$post'], 200>
export type PlaylistsList = InferResponseType<ApiClient['playlists']['$get'], 200>
export type PlaylistSummary = PlaylistsList['playlists'][number]
export type PlaylistDetail = InferResponseType<ApiClient['playlists'][':id']['$get'], 200>
export type PlaylistTrack = PlaylistDetail['items'][number]
export type PlaylistEpisode = PlaylistDetail['episodes'][number]
export type EpisodeRulePreview = InferResponseType<ApiClient['playlists']['episode-preview']['$post'], 200>
export type EpisodePlaylistRule = Parameters<ApiClient['playlists']['episode-preview']['$post']>[0]['json']['rule']
export type PlaylistSyncResult = InferResponseType<ApiClient['playlists']['sync']['$post'], 200>
export type RulePreview = InferResponseType<ApiClient['playlists']['preview']['$post'], 200>
/** A further rule combined with a new playlist's first: `add`, `subtract` or `only`. */
export type PlaylistStep = NonNullable<Parameters<ApiClient['playlists']['preview']['$post']>[0]['json']['steps']>[number]
export type EpisodePlaylistStep = NonNullable<Parameters<ApiClient['playlists']['episode-preview']['$post']>[0]['json']['steps']>[number]
export type SearchResponse = InferResponseType<ApiClient['search']['$get'], 200>
export type SearchHit = SearchResponse['groups'][number]['hits'][number]
export type SearchType = SearchHit['type']
export type SpotifyTrackHit = InferResponseType<ApiClient['search']['spotify']['$get'], 200>['tracks'][number]
export type SpotifyPodcastHits = InferResponseType<ApiClient['search']['spotify']['podcasts']['$get'], 200>
export type SpotifyShowHit = SpotifyPodcastHits['shows'][number]
export type SpotifyEpisodeHit = SpotifyPodcastHits['episodes'][number]

// Every call below either returns data or throws an ApiError.

/**
 * Typed client for the Hono API. The web app passes its own origin; a React
 * Native app would pass the deployed API URL and a Bearer token header.
 */
export function createApiClient(baseUrl: string, options?: Parameters<typeof hc>[1]): ApiClient {
  return hc<AppType>(baseUrl, { init: { credentials: 'include' }, ...options }).api.v1
}

export const healthQueryOptions = (api: ApiClient) =>
  queryOptions({
    queryKey: ['health'],
    queryFn: async () => {
      const endpoint = 'GET /api/v1/system/health'
      return expectOk(await send(endpoint, () => api.system.health.$get()), endpoint)
    },
  })

/** The signed-in user, or `null` when there's no valid session. */
export const meQueryOptions = (api: ApiClient) =>
  queryOptions({
    queryKey: ['me'],
    queryFn: async (): Promise<Me | null> => {
      const endpoint = 'GET /api/v1/auth/me'
      const res = await send(endpoint, () => api.auth.me.$get())
      if (res.status === 401) return null
      return expectOk(res, endpoint)
    },
    staleTime: 5 * 60_000,
  })

/** Sends the Spotify authorization code + PKCE verifier to the API, which starts a session. */
export async function completeLogin(
  api: ApiClient,
  body: { code: string; codeVerifier: string; redirectUri: string },
): Promise<Me> {
  const endpoint = 'POST /api/v1/auth/callback'
  return expectOk(await send(endpoint, () => api.auth.callback.$post({ json: body })), endpoint)
}

export type Settings = InferResponseType<ApiClient['settings']['$get'], 200>
export type PlayTracksFrom = Settings['playTracksFrom']

/** The user's settings, the same on every device. */
export const settingsQueryOptions = (api: ApiClient) =>
  queryOptions({
    queryKey: ['settings'],
    queryFn: async (): Promise<Settings> => {
      const endpoint = 'GET /api/v1/settings'
      return expectOk(await send(endpoint, () => api.settings.$get()), endpoint)
    },
    staleTime: 5 * 60_000,
  })

/** Changes the settings given; returns them all. */
export async function updateSettings(api: ApiClient, changes: Partial<Settings>): Promise<Settings> {
  const endpoint = 'PATCH /api/v1/settings'
  return expectOk(await send(endpoint, () => api.settings.$patch({ json: changes })), endpoint)
}

export async function logout(api: ApiClient): Promise<void> {
  const endpoint = 'POST /api/v1/auth/logout'
  const res = await send(endpoint, () => api.auth.logout.$post())
  if (!res.ok) throw await ApiError.fromResponse(res, endpoint)
}

/** Where a page of plays starts: older than a time, newer than one, or (null) from the newest play. */
export type PlaysCursor = { before: string } | { after: string } | null

/**
 * Which plays History lists: in a genre, between `since` (inclusive) and `until` (exclusive), of
 * tracks rated or not, of tracks first played at or after `newSince`, and from one `context` (a URI).
 */
export type PlaysFilter = {
  genre?: number
  since?: string
  until?: string
  rated?: 'yes' | 'no'
  newSince?: string
  context?: string
}

/** The filter as query parameters, leaving out what isn't set. */
const filterQuery = ({ genre, since, until, rated, newSince, context }: PlaysFilter) => ({
  ...(genre && { genre: String(genre) }),
  ...(since && { since }),
  ...(until && { until }),
  ...(rated && { rated }),
  ...(newSince && { newSince }),
  ...(context && { context }),
})

/** The zone History's days are in, so each page comes with its days' totals (`days`). */
const playsTz = () => ({ tz: Intl.DateTimeFormat().resolvedOptions().timeZone })

/** The filter as a query key part: the same filter, the same key. */
const filterKey = ({ genre, since, until, rated, newSince, context }: PlaysFilter) => ({
  genre: genre ?? null,
  since: since ?? null,
  until: until ?? null,
  rated: rated ?? null,
  newSince: newSince ?? null,
  context: context ?? null,
})

/**
 * Newest-first play history; each page's `nextCursor` fetches older plays. The "All" view, and with
 * `from`, the view of the past that a timeline jump opens: plays before `from`, plus newer ones page
 * by page above them (`fetchPreviousPage`), back up to the present. With a `filter`, only the plays in it.
 * Every plays query starts with `['plays']`, so invalidating that refreshes every view.
 */
export const playsInfiniteQueryOptions = (api: ApiClient, from?: string, filter: PlaysFilter = {}) =>
  infiniteQueryOptions({
    queryKey: ['plays', 'infinite', from ?? null, filterKey(filter)],
    queryFn: async ({ pageParam }): Promise<PlaysPage> => {
      const endpoint = 'GET /api/v1/history/plays'
      const res = await send(endpoint, () => api.history.plays.$get({ query: { ...pageParam, ...filterQuery(filter), ...playsTz() } }))
      return expectOk(res, endpoint)
    },
    initialPageParam: (from ? { before: from } : null) as PlaysCursor,
    // The last page always went older: newer pages only ever go in front.
    getNextPageParam: (lastPage): PlaysCursor | undefined => (lastPage.nextCursor ? { before: lastPage.nextCursor } : undefined),
    getPreviousPageParam: (firstPage, _pages, firstPageParam): PlaysCursor | undefined => {
      if (firstPageParam && 'after' in firstPageParam) return firstPage.nextCursor ? { after: firstPage.nextCursor } : undefined
      // The page the jump opened. Nothing is newer than the newest play, or than a time still to come.
      if (!from || Date.parse(from) > Date.now()) return undefined
      const newest = firstPage.items[0]?.playedAt
      // `after` is strict, like `before`: from just before `from` when the page is empty, so a play at `from` shows.
      return { after: newest ?? new Date(Date.parse(from) - 1).toISOString() }
    },
  })

/** Plays per calendar month in `tz`, newest first: the History timeline. */
export const timelineQueryOptions = (api: ApiClient, tz: string) =>
  queryOptions({
    queryKey: ['plays', 'timeline', tz],
    queryFn: async (): Promise<HistoryTimeline> => {
      const endpoint = 'GET /api/v1/history/timeline'
      return expectOk(await send(endpoint, () => api.history.timeline.$get({ query: { tz } })), endpoint)
    },
  })

/**
 * One numbered page of play history (`page` from 1), with `total` and `olderPlayedAt`; with
 * `genre`, of only that genre's plays. Keeps showing the previous page while the next one loads.
 */
export const playsPageQueryOptions = (
  api: ApiClient,
  { page, size, order = 'newest', ...filter }: { page: number; size: number; order?: 'newest' | 'oldest' } & PlaysFilter,
) =>
  queryOptions({
    queryKey: ['plays', 'page', { page, size, order, ...filterKey(filter) }],
    queryFn: async (): Promise<PlaysPage> => {
      const endpoint = 'GET /api/v1/history/plays'
      const query = { limit: String(size), offset: String((page - 1) * size), ...(order === 'oldest' && { order }), ...filterQuery(filter), ...playsTz() }
      return expectOk(await send(endpoint, () => api.history.plays.$get({ query })), endpoint)
    },
    placeholderData: keepPreviousData,
  })

/**
 * One numbered page of the tracks in the plays a filter keeps, most played first, with their plays
 * among them. Under `['plays']`, so a sync refreshes it too.
 */
export const playedTracksPageQueryOptions = (api: ApiClient, { page, size, ...filter }: { page: number; size: number } & PlaysFilter) =>
  queryOptions({
    queryKey: ['plays', 'tracks', { page, size, ...filterKey(filter) }],
    queryFn: async (): Promise<PlayedTracksPage> => {
      const endpoint = 'GET /api/v1/history/tracks'
      const query = { limit: String(size), offset: String((page - 1) * size), ...filterQuery(filter) }
      return expectOk(await send(endpoint, () => api.history.tracks.$get({ query })), endpoint)
    },
    placeholderData: keepPreviousData,
  })

/** Where the plays a filter keeps came from, most plays first (its own `context` aside). */
export const playContextsQueryOptions = (api: ApiClient, filter: PlaysFilter) => {
  const others = { ...filter, context: undefined }
  return queryOptions({
    queryKey: ['plays', 'contexts', filterKey(others)],
    queryFn: async (): Promise<PlayContextCount[]> => {
      const endpoint = 'GET /api/v1/history/contexts'
      return (await expectOk(await send(endpoint, () => api.history.contexts.$get({ query: filterQuery(others) })), endpoint)).contexts
    },
    // The picker keeps its places while another filter's are fetched.
    placeholderData: keepPreviousData,
  })
}

/** Rates a track 1–5 stars, or clears its rating with `null`. */
export async function setTrackRating(api: ApiClient, trackId: string, rating: number | null): Promise<void> {
  if (rating === null) {
    const endpoint = `DELETE /api/v1/tracks/${trackId}/rating`
    const res = await send(endpoint, () => api.tracks[':id'].rating.$delete({ param: { id: trackId } }))
    if (!res.ok) throw await ApiError.fromResponse(res, endpoint)
    return
  }
  const endpoint = `PUT /api/v1/tracks/${trackId}/rating`
  await expectOk(await send(endpoint, () => api.tracks[':id'].rating.$put({ param: { id: trackId }, json: { rating } })), endpoint)
}

/**
 * Every track played (or only those rated at least `minRating`), one page at a time; each
 * page's `nextCursor` fetches the next.
 */
export const tracksInfiniteQueryOptions = (api: ApiClient, sort: TrackSort, minRating?: number) =>
  infiniteQueryOptions({
    queryKey: ['tracks', 'library', 'infinite', sort, minRating ?? null],
    queryFn: async ({ pageParam }): Promise<LibraryPage> => {
      const endpoint = 'GET /api/v1/tracks'
      const query = {
        sort,
        ...(minRating && { minRating: String(minRating) }),
        ...(pageParam && { cursor: pageParam }),
      }
      const res = await send(endpoint, () => api.tracks.$get({ query }))
      return expectOk(res, endpoint)
    },
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
  })

/** One numbered page of the tracks library (`page` from 1). Keeps showing the previous page while the next one loads. */
export const tracksPageQueryOptions = (
  api: ApiClient,
  { sort, minRating, page, size }: { sort: TrackSort; minRating?: number; page: number; size: number },
) =>
  queryOptions({
    queryKey: ['tracks', 'library', 'page', { sort, minRating: minRating ?? null, page, size }],
    queryFn: async (): Promise<LibraryPage> => {
      const endpoint = 'GET /api/v1/tracks'
      const query = {
        sort,
        limit: String(size),
        offset: String((page - 1) * size),
        ...(minRating && { minRating: String(minRating) }),
      }
      return expectOk(await send(endpoint, () => api.tracks.$get({ query })), endpoint)
    },
    placeholderData: keepPreviousData,
  })

export const trackQueryOptions = (api: ApiClient, trackId: string) =>
  queryOptions({
    queryKey: ['tracks', trackId],
    queryFn: async (): Promise<TrackDetail> => {
      const endpoint = `GET /api/v1/tracks/${trackId}`
      return expectOk(await send(endpoint, () => api.tracks[':id'].$get({ param: { id: trackId } })), endpoint)
    },
  })

export type TrackPlaysOverTime = InferResponseType<ApiClient['tracks'][':id']['plays-over-time']['$get'], 200>
export type TrackPlaysRange = TrackPlaysOverTime['range']

/** A track's plays per week, month or year. Under `['tracks', id]`, so it refreshes with the track. */
export const trackPlaysOverTimeQueryOptions = (api: ApiClient, trackId: string, range: TrackPlaysRange, tz: string) =>
  queryOptions({
    queryKey: ['tracks', trackId, 'plays-over-time', range, tz],
    queryFn: async (): Promise<TrackPlaysOverTime> => {
      const endpoint = `GET /api/v1/tracks/${trackId}/plays-over-time`
      return expectOk(
        await send(endpoint, () => api.tracks[':id']['plays-over-time'].$get({ param: { id: trackId }, query: { range, tz } })),
        endpoint,
      )
    },
  })

/**
 * The genres in the user's plays, most played first. Starts with `['plays']`: a sync can bring
 * new ones, and genres fill in as the background lookups get to artists.
 */
export const genresQueryOptions = (api: ApiClient) =>
  queryOptions({
    queryKey: ['plays', 'genres'],
    queryFn: async (): Promise<GenrePlays[]> => {
      const endpoint = 'GET /api/v1/genres'
      return (await expectOk(await send(endpoint, () => api.genres.$get()), endpoint)).genres
    },
  })

/** Pulls the latest plays from Spotify into the user's history. */
export async function syncNow(api: ApiClient): Promise<SyncResult> {
  const endpoint = 'POST /api/v1/history/sync'
  return expectOk(await send(endpoint, () => api.history.sync.$post()), endpoint)
}

/** The user's playlists; with `contains`, only those holding tracks (or episodes). */
export const playlistsQueryOptions = (api: ApiClient, contains?: 'tracks' | 'episodes') =>
  queryOptions({
    queryKey: ['playlists', 'list', contains ?? null],
    queryFn: async (): Promise<PlaylistsList> => {
      const endpoint = 'GET /api/v1/playlists'
      return expectOk(await send(endpoint, () => api.playlists.$get({ query: contains ? { contains } : {} })), endpoint)
    },
  })

export const playlistQueryOptions = (api: ApiClient, playlistId: string) =>
  queryOptions({
    queryKey: ['playlists', playlistId],
    queryFn: async (): Promise<PlaylistDetail> => {
      const endpoint = `GET /api/v1/playlists/${playlistId}`
      const res = await send(endpoint, () => api.playlists[':id'].$get({ param: { id: playlistId } }))
      return expectOk(res, endpoint)
    },
  })

/**
 * Syncs playlists, calling the API again while it reports playlists remaining
 * (each call has a time budget). `onProgress` gets each intermediate result.
 */
export async function syncPlaylists(
  api: ApiClient,
  onProgress?: (result: PlaylistSyncResult) => void,
): Promise<PlaylistSyncResult> {
  const endpoint = 'POST /api/v1/playlists/sync'
  for (let round = 0; ; round++) {
    const result = await expectOk(await send(endpoint, () => api.playlists.sync.$post()), endpoint)
    onProgress?.(result)
    // Stop if a round makes no progress, and after a generous number of rounds.
    if (result.remaining === 0 || result.synced === 0 || round >= 20) return result
  }
}

/** Tracks a history rule would put in a new playlist, plus a suggested name. */
export async function previewRule(api: ApiClient, rule: PlaylistRule, steps: PlaylistStep[] = []): Promise<RulePreview> {
  const endpoint = 'POST /api/v1/playlists/preview'
  return expectOk(await send(endpoint, () => api.playlists.preview.$post({ json: { rule, steps } })), endpoint)
}

export async function createPlaylist(
  api: ApiClient,
  input: { name: string; description?: string; trackIds: string[]; episodeIds?: string[] },
) {
  const endpoint = 'POST /api/v1/playlists'
  return expectOk(await send(endpoint, () => api.playlists.$post({ json: input })), endpoint)
}

export async function addToPlaylist(api: ApiClient, playlistId: string, trackIds: string[], position?: number) {
  const endpoint = `POST /api/v1/playlists/${playlistId}/items`
  const res = await send(endpoint, () =>
    api.playlists[':id'].items.$post({ param: { id: playlistId }, json: { trackIds, position } }),
  )
  return expectOk(res, endpoint)
}

export async function removeFromPlaylist(api: ApiClient, playlistId: string, trackIds: string[]) {
  const endpoint = `DELETE /api/v1/playlists/${playlistId}/items`
  const res = await send(endpoint, () => api.playlists[':id'].items.$delete({ param: { id: playlistId }, json: { trackIds } }))
  await expectOk(res, endpoint)
}

/** Podcast episodes a rule would put in a new playlist, plus a suggested name. */
export async function previewEpisodeRule(
  api: ApiClient,
  rule: EpisodePlaylistRule,
  steps: EpisodePlaylistStep[] = [],
): Promise<EpisodeRulePreview> {
  const endpoint = 'POST /api/v1/playlists/episode-preview'
  return expectOk(await send(endpoint, () => api.playlists['episode-preview'].$post({ json: { rule, steps } })), endpoint)
}

export async function addEpisodesToPlaylist(api: ApiClient, playlistId: string, episodeIds: string[], position?: number) {
  const endpoint = `POST /api/v1/playlists/${playlistId}/episodes`
  const res = await send(endpoint, () => api.playlists[':id'].episodes.$post({ param: { id: playlistId }, json: { episodeIds, position } }))
  return expectOk(res, endpoint)
}

export async function removeEpisodesFromPlaylist(api: ApiClient, playlistId: string, episodeIds: string[]) {
  const endpoint = `DELETE /api/v1/playlists/${playlistId}/episodes`
  const res = await send(endpoint, () => api.playlists[':id'].episodes.$delete({ param: { id: playlistId }, json: { episodeIds } }))
  await expectOk(res, endpoint)
}

/** Moves the track (or episode) at position `from` so it ends up at position `to`. */
export async function moveInPlaylist(api: ApiClient, playlistId: string, from: number, to: number) {
  const endpoint = `PUT /api/v1/playlists/${playlistId}/items/move`
  const res = await send(endpoint, () =>
    api.playlists[':id'].items.move.$put({ param: { id: playlistId }, json: { from, to } }),
  )
  await expectOk(res, endpoint)
}

/** Queues the moves Spotify refused to be sent again. */
export async function retryPlaylistMoves(api: ApiClient, playlistId: string) {
  const endpoint = `POST /api/v1/playlists/${playlistId}/moves/retry`
  const res = await send(endpoint, () => api.playlists[':id'].moves.retry.$post({ param: { id: playlistId } }))
  await expectOk(res, endpoint)
}

/** Forgets the moves Spotify doesn't have and takes its order back. */
export async function discardPlaylistMoves(api: ApiClient, playlistId: string) {
  const endpoint = `DELETE /api/v1/playlists/${playlistId}/moves`
  const res = await send(endpoint, () => api.playlists[':id'].moves.$delete({ param: { id: playlistId } }))
  await expectOk(res, endpoint)
}

export type StatsRange = '7d' | '30d' | '90d' | '1y' | 'all'
export type StatsOverview = InferResponseType<ApiClient['stats']['overview']['$get'], 200>
export type StatsTop = InferResponseType<ApiClient['stats']['top']['$get'], 200>
export type StatsTopItem = StatsTop['items'][number]
export type SpotifyTop = InferResponseType<ApiClient['stats']['spotify-top']['$get'], 200>
export type SpotifyTopItem = SpotifyTop['items'][number]

/** What stats cover: a rolling window ending now, or a calendar year (`2019`) or month (`2019-03`). */
export type StatsScope = { range: StatsRange } | { period: string }
/** What to compare a span with: the span before it, or the same days a year earlier. */
export type StatsCompare = 'previous' | 'year'

/** Totals + the "listening over time" series, bucketed in the viewer's time zone. */
export const statsOverviewQueryOptions = (api: ApiClient, scope: StatsScope, tz: string, compare?: StatsCompare) =>
  queryOptions({
    queryKey: ['stats', 'overview', scope, tz, compare ?? null],
    queryFn: async (): Promise<StatsOverview> => {
      const endpoint = 'GET /api/v1/stats/overview'
      return expectOk(await send(endpoint, () => api.stats.overview.$get({ query: { ...scope, tz, ...(compare && { compare }) } })), endpoint)
    },
  })

export type StatsGenres = InferResponseType<ApiClient['stats']['genres']['$get'], 200>

/** Genres over time and genres new to the span, bucketed in the viewer's time zone. */
export const statsGenresQueryOptions = (api: ApiClient, scope: StatsScope, tz: string) =>
  queryOptions({
    queryKey: ['stats', 'genres', scope, tz],
    queryFn: async (): Promise<StatsGenres> => {
      const endpoint = 'GET /api/v1/stats/genres'
      return expectOk(await send(endpoint, () => api.stats.genres.$get({ query: { ...scope, tz } })), endpoint)
    },
  })

export const statsTopQueryOptions = (
  api: ApiClient,
  query: StatsScope & { type: StatsTop['type']; metric: StatsTop['metric']; tz: string; compare?: StatsCompare },
) =>
  queryOptions({
    queryKey: ['stats', 'top', query],
    queryFn: async (): Promise<StatsTop> => {
      const endpoint = 'GET /api/v1/stats/top'
      return expectOk(await send(endpoint, () => api.stats.top.$get({ query })), endpoint)
    },
  })

export type StatsCalendar = InferResponseType<ApiClient['stats']['calendar']['$get'], 200>

/** Plays per day of `year` in the viewer's time zone, and the years there are plays in. */
export const statsCalendarQueryOptions = (api: ApiClient, year: number, tz: string) =>
  queryOptions({
    queryKey: ['stats', 'calendar', year, tz],
    queryFn: async (): Promise<StatsCalendar> => {
      const endpoint = 'GET /api/v1/stats/calendar'
      return expectOk(await send(endpoint, () => api.stats.calendar.$get({ query: { year: String(year), tz } })), endpoint)
    },
  })

export const spotifyTopQueryOptions = (
  api: ApiClient,
  query: { type: 'tracks' | 'artists'; timeRange: 'short_term' | 'medium_term' | 'long_term' },
) =>
  queryOptions({
    queryKey: ['stats', 'spotify-top', query],
    queryFn: async (): Promise<SpotifyTop> => {
      const endpoint = 'GET /api/v1/stats/spotify-top'
      return expectOk(await send(endpoint, () => api.stats['spotify-top'].$get({ query })), endpoint)
    },
    // Spotify recomputes these about daily; no need to ask again on every visit.
    staleTime: 30 * 60_000,
  })

export type OnThisDay = InferResponseType<ApiClient['history']['on-this-day']['$get'], 200>
export type OnThisDayYear = OnThisDay['years'][number]

/** `date` (the viewer's today, YYYY-MM-DD) in earlier years: plays and top tracks per year. */
export const onThisDayQueryOptions = (api: ApiClient, date: string, tz: string) =>
  queryOptions({
    queryKey: ['history', 'on-this-day', date, tz],
    queryFn: async (): Promise<OnThisDay> => {
      const endpoint = 'GET /api/v1/history/on-this-day'
      return expectOk(await send(endpoint, () => api.history['on-this-day'].$get({ query: { date, tz } })), endpoint)
    },
    // The past doesn't change often (an import can add to it); no need to ask again on every visit.
    staleTime: 30 * 60_000,
  })

export type HistoryGap = InferResponseType<ApiClient['history']['gaps']['$get'], 200>['gaps'][number]

/** Stretches of history where plays may be missing (open gaps only). */
export const gapsQueryOptions = (api: ApiClient) =>
  queryOptions({
    queryKey: ['gaps'],
    queryFn: async (): Promise<HistoryGap[]> => {
      const endpoint = 'GET /api/v1/history/gaps'
      return (await expectOk(await send(endpoint, () => api.history.gaps.$get()), endpoint)).gaps
    },
  })

export type ImportStatus = NonNullable<InferResponseType<ApiClient['imports']['latest']['$get'], 200>['import']>
/** One play from a streaming history export, as the web app sends it: end time, play time, track id. */
export type ImportPlay = { ts: string; ms: number; trackId: string }

/** One podcast listen from the export: end time, time listened, episode id. */
export type ImportListen = { ts: string; ms: number; episodeId: string }

/** Plays (or listens) per upload request; the API accepts up to 5,000. */
export const IMPORT_CHUNK_SIZE = 5_000

/** The most recent import, or `null` if there's never been one. Polls while tracks are still being looked up. */
export const latestImportQueryOptions = (api: ApiClient) =>
  queryOptions({
    queryKey: ['imports', 'latest'],
    queryFn: async (): Promise<ImportStatus | null> => {
      const endpoint = 'GET /api/v1/imports/latest'
      return (await expectOk(await send(endpoint, () => api.imports.latest.$get()), endpoint)).import
    },
    refetchInterval: (query) => (query.state.data && !query.state.data.done ? 5_000 : false),
  })

/**
 * Uploads a parsed export in chunks, then finishes it: plays of tracks already in the
 * catalog land at once, the rest once their tracks have been looked up on Spotify.
 * `onProgress` gets the number of plays sent so far.
 */
export async function uploadImport(
  api: ApiClient,
  plays: ImportPlay[],
  onProgress?: (sent: number) => void,
  listens: ImportListen[] = [],
): Promise<{ id: number; tracksToFetch: number; episodesToFetch: number }> {
  let endpoint = 'POST /api/v1/imports'
  const { id } = await expectOk(await send(endpoint, () => api.imports.$post()), endpoint)
  const param = { id: String(id) }
  endpoint = `POST /api/v1/imports/${id}/plays`
  // Plays first, then listens: `sent` counts both.
  const chunks: Array<{ plays: ImportPlay[] } | { listens: ImportListen[] }> = []
  for (let start = 0; start < plays.length; start += IMPORT_CHUNK_SIZE) chunks.push({ plays: plays.slice(start, start + IMPORT_CHUNK_SIZE) })
  for (let start = 0; start < listens.length; start += IMPORT_CHUNK_SIZE) chunks.push({ listens: listens.slice(start, start + IMPORT_CHUNK_SIZE) })
  let sent = 0
  for (const json of chunks) {
    await expectOk(await send(endpoint, () => api.imports[':id'].plays.$post({ param, json })), endpoint)
    sent += 'plays' in json ? json.plays.length : json.listens.length
    onProgress?.(sent)
  }
  endpoint = `POST /api/v1/imports/${id}/finish`
  const finished = await expectOk(await send(endpoint, () => api.imports[':id'].finish.$post({ param })), endpoint)
  return { id, ...finished }
}

/**
 * Library search, as you type. `q` is the raw box (text and filters; the API parses it), `tz`
 * the zone `played:` days are in. Keeps the previous results on screen while the next ones load,
 * so the list doesn't flash.
 */
export const searchQueryOptions = (
  api: ApiClient,
  {
    q,
    types,
    limit = 5,
    offset = 0,
    facets = false,
    tz,
  }: { q: string; types?: SearchType[]; limit?: number; offset?: number; facets?: boolean; tz?: string },
) =>
  queryOptions({
    queryKey: ['search', { q, types: types ?? null, limit, offset, facets, tz: tz ?? null }],
    queryFn: async ({ signal }): Promise<SearchResponse> => {
      const endpoint = 'GET /api/v1/search'
      const query = {
        q,
        limit: String(limit),
        offset: String(offset),
        facets: facets ? ('true' as const) : ('false' as const),
        ...(types?.length && { types: types.join(',') }),
        ...(tz && { tz }),
      }
      return expectOk(await send(endpoint, () => api.search.$get({ query }, { init: { signal } })), endpoint)
    },
    enabled: q.trim().length > 0,
    placeholderData: keepPreviousData,
    // The index changes behind the scenes; a few seconds of reuse is plenty while typing.
    staleTime: 10_000,
  })

/** At least this much typed before asking Spotify. */
export const SPOTIFY_SEARCH_MIN_LENGTH = 3

/**
 * Tracks from all of Spotify for `q` (its free text; filters are for the library). Asked
 * separately from library search, so Spotify's pace never holds that up.
 */
export const spotifySearchQueryOptions = (api: ApiClient, q: string) =>
  queryOptions({
    queryKey: ['search', 'spotify', q.trim()],
    queryFn: async ({ signal }) => {
      const endpoint = 'GET /api/v1/search/spotify'
      return expectOk(await send(endpoint, () => api.search.spotify.$get({ query: { q } }, { init: { signal } })), endpoint)
    },
    enabled: q.trim().length >= SPOTIFY_SEARCH_MIN_LENGTH,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    // Spotify says no when it's busy (rate_limited); the library results stand on their own.
    retry: false,
  })
/** Shows and episodes from Spotify's catalogue, like `spotifySearchQueryOptions` for tracks. */
export const spotifyPodcastSearchQueryOptions = (api: ApiClient, q: string) =>
  queryOptions({
    queryKey: ['search', 'spotify-podcasts', q.trim()],
    queryFn: async ({ signal }) => {
      const endpoint = 'GET /api/v1/search/spotify/podcasts'
      return expectOk(await send(endpoint, () => api.search.spotify.podcasts.$get({ query: { q } }, { init: { signal } })), endpoint)
    },
    enabled: q.trim().length >= SPOTIFY_SEARCH_MIN_LENGTH,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    retry: false,
  })
export type SearchEvent = { q: string; total: number; source: 'palette' | 'page'; picked?: { type: SearchType; id: string; rank: number } }

/**
 * Records a settled search for the search dashboards (Kibana). Fire and forget: it never throws,
 * and a failure is only logged.
 */
export function recordSearchEvent(api: ApiClient, event: SearchEvent): void {
  api.search.events.$post({ json: event }).catch((error: unknown) => console.warn('Recording the search failed', error))
}
