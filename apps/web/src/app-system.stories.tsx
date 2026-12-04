import preview from '#storybook/preview'
import { expect, waitFor, within } from 'storybook/test'
import { backgroundStatus, failedJobs } from './test/fixtures.ts'
import { defaultHandlers, http } from './test/handlers.ts'
import { App } from './test/app-story.tsx'
import { preloadRoutes, requests } from './test/app-story-helpers.ts'

// Background work: the job lanes, failed jobs, the search index and playlist moves.
const meta = preview.meta({
  title: 'App/System',
  component: App,
  args: { path: '/system' },
  parameters: { layout: 'fullscreen' },
  async beforeEach({ msw }) {
    msw.use(...defaultHandlers)
    await preloadRoutes()
  },
})

const inFuture = (ms: number) => new Date(Date.now() + ms).toISOString()
const section = async (canvas: { findByRole: (role: string, options: object) => Promise<HTMLElement> }, name: string) =>
  within(await canvas.findByRole('region', { name }))

export const Healthy = meta.story({
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole('heading', { name: 'Background work', level: 1 })).toBeVisible()
    await expect(canvas.getByText('This server runs Spotify jobs, sync.')).toBeVisible()
    const spotify = await section(canvas, 'Spotify')
    await expect(spotify.getByText('Running')).toBeVisible()
    await expect(spotify.getByText('180 calls ready now · 2,500 a day')).toBeVisible()
    await expect(spotify.getByText('3 waiting · 0 due now')).toBeVisible()
    await expect((await section(canvas, 'Failed jobs')).getByText('No failed jobs.')).toBeVisible()
    await expect((await section(canvas, 'Playlist moves')).getByText('Every move is on Spotify.')).toBeVisible()
    const search = await section(canvas, 'Search index')
    await expect(search.getByText('0 changes waiting')).toBeVisible()
    await expect(search.getByText('Checked against Postgres 9 hours ago: everything matched')).toBeVisible()
  },
})

export const PausedAndBreakerOpen = meta.story({
  beforeEach({ msw }) {
    const [spotify, lastfm, musicbrainz] = backgroundStatus.lanes
    msw.use(
      http.get('/api/v1/system/status', ({ response }) =>
        response(200).json({
          ...backgroundStatus,
          lanes: [
            { ...spotify!, state: 'paused', reason: 'retry_after', until: inFuture(2 * 3_600_000) },
            { ...lastfm!, state: 'breaker', reason: 'breaker', until: inFuture(5 * 60_000), failures: 5, failed: 3 },
            { ...musicbrainz!, enabled: false },
          ],
          leases: [{ name: 'jobs', mine: false, expiresAt: inFuture(60_000) }],
        }),
      ),
    )
  },
  play: async ({ canvas }) => {
    await expect(await canvas.findByText(/Another process runs Spotify jobs/)).toBeVisible()
    await expect((await section(canvas, 'Spotify')).getByText(/^Paused until/)).toBeVisible()
    const lastfm = await section(canvas, 'Last.fm')
    await expect(lastfm.getByText(/^Breaker open · [45]:\d\d$/)).toBeVisible()
    await expect(lastfm.getByText('3 failed jobs')).toBeVisible()
    await expect(lastfm.getByText('5 failures in a row')).toBeVisible()
    await expect((await section(canvas, 'MusicBrainz')).getByText('Off')).toBeVisible()
  },
})

export const RetriesFailedJobs = meta.story({
  beforeEach({ msw }) {
    requests.mockClear()
    msw.use(
      http.get('/api/v1/system/jobs/failed', ({ response }) => response(200).json({ jobs: failedJobs })),
      http.post('/api/v1/system/jobs/retry', async ({ request, response }) => {
        requests('retry', await request.json())
        return response(200).json({ retried: 1 })
      }),
    )
  },
  play: async ({ canvas, userEvent }) => {
    const failed = await section(canvas, 'Failed jobs')
    await expect(await failed.findByText('Karma Police — Radiohead')).toBeVisible()
    await expect(failed.getByText('12 tries · 502 Bad gateway')).toBeVisible()

    await userEvent.click(failed.getByRole('button', { name: 'Retry Karma Police — Radiohead' }))
    await waitFor(() => expect(requests).toHaveBeenCalledWith('retry', { ids: [41] }))
    await userEvent.click(failed.getByRole('button', { name: 'Retry all' }))
    await waitFor(() => expect(requests).toHaveBeenCalledWith('retry', { all: true }))
  },
})

export const SearchAndPlaylistTrouble = meta.story({
  beforeEach({ msw }) {
    requests.mockClear()
    msw.use(
      http.get('/api/v1/system/status', ({ response }) =>
        response(200).json({
          ...backgroundStatus,
          search: {
            engine: 'elasticsearch',
            waiting: 12,
            oldestDue: new Date(Date.now() - 10 * 60_000).toISOString(),
            parked: 2,
            lastCheck: { at: new Date(Date.now() - 3 * 3_600_000).toISOString(), missing: 14, extra: 1 },
          },
          playlists: [
            { id: 'road', name: 'Road Trip', unsent: 2, failed: 0, error: null },
            { id: 'gym', name: 'Gym', unsent: 0, failed: 1, error: 'Spotify refused the move' },
          ],
        }),
      ),
      http.post('/api/v1/system/search/retry', ({ response }) => {
        requests('search-retry')
        return response(200).json({ retried: 2 })
      }),
    )
  },
  play: async ({ canvas, userEvent }) => {
    const search = await section(canvas, 'Search index')
    await expect(await search.findByText('Elasticsearch')).toBeVisible()
    await expect(search.getByText(/^12 changes waiting · oldest due/)).toBeVisible()
    await expect(search.getByText('Checked against Postgres 3 hours ago: 14 documents missing, 1 document left over, queued')).toBeVisible()
    await userEvent.click(search.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(requests).toHaveBeenCalledWith('search-retry'))

    const moves = await section(canvas, 'Playlist moves')
    await expect(moves.getByRole('link', { name: 'Road Trip' })).toHaveAttribute('href', '/playlists/road')
    await expect(moves.getByText('2 moves not on Spotify yet')).toBeVisible()
    await expect(moves.getByText('1 move refused: Spotify refused the move')).toBeVisible()
  },
})

export const FromSettings = meta.story({
  args: { path: '/settings' },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole('link', { name: 'Background work' }))
    await expect(await canvas.findByRole('heading', { name: 'Background work', level: 1 })).toBeVisible()
  },
})
