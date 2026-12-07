import preview from '#storybook/preview'
import { HttpResponse } from 'msw'
import { expect, fn, screen, waitFor, within } from 'storybook/test'
import { genre, manyPlays, pausedPlayback, playlistDetail, plays, playlistsList, queue, rulePreview } from './test/fixtures.ts'
import { defaultHandlers, http } from './test/handlers.ts'
import { App } from './test/app-story.tsx'
import type { createAppRouter } from './router.ts'
import { pick, playerRequests, preloadRoutes, recordPlays, requests, rowsOf } from './test/app-story-helpers.ts'

let router: ReturnType<typeof createAppRouter> | undefined

// Playlists, and making or adding to one from History.
const meta = preview.meta({
  title: 'App/Playlists',
  component: App,
  args: { path: '/history' },
  parameters: { layout: 'fullscreen' },
  // Every endpoint the app reads answers with fixtures; stories override what they need.
  async beforeEach({ msw }) {
    msw.use(...defaultHandlers)
    await preloadRoutes()
  },
})

export const Playlists = meta.story({
  args: { path: '/playlists' },
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole('heading', { level: 1, name: 'Playlists' })).toBeVisible()
    await expect(canvas.getByText('Late Night Crate')).toBeVisible()
    await expect(canvas.getByText('318')).toBeVisible()
    // When each was last played from; the one playing now is marked instead.
    const row = (name: string) => canvas.getByText(name).closest('a')!
    await waitFor(() => expect(row('Late Night Crate')).toHaveAttribute('aria-current', 'true'))
    await expect(row('Late Night Crate')).toHaveTextContent('Playing now')
    await expect(row('Boom Bap Essentials')).not.toHaveAttribute('aria-current')
    await expect(row('Boom Bap Essentials')).toHaveTextContent(/Last played (yesterday|2 days ago)/)
    await expect(row('Road Trip (with Sam)')).toHaveTextContent('Never played')
  },
})

/** The order is named (Spotify's by default), and the list sorts and narrows; the sort is remembered. */
export const PlaylistsSortAndFilter = meta.story({
  args: { path: '/playlists' },
  play: async ({ canvas, userEvent }) => {
    const names = () => canvas.getAllByRole('link', { name: /plays?$/ }).map((row) => within(row).getAllByRole('paragraph')[0]!.textContent)
    await expect(await canvas.findByText(/3 playlists · in the order they have in Spotify/)).toBeVisible()
    await expect(names()).toEqual(['Late Night Crate', 'Boom Bap Essentials', 'Road Trip (with Sam)'])

    await userEvent.click(canvas.getByRole('button', { name: 'Recently added to' }))
    await waitFor(() => expect(names()).toEqual(['Boom Bap Essentials', 'Late Night Crate', 'Road Trip (with Sam)']))
    await expect(canvas.getByText('Boom Bap Essentials').closest('a')!).toHaveTextContent(/Added to \d+ minutes ago/)
    await expect(localStorage.getItem('rc:playlists-sort')).toBe('added')

    await userEvent.click(canvas.getByRole('button', { name: 'A–Z' }))
    await waitFor(() => expect(names()).toEqual(['Boom Bap Essentials', 'Late Night Crate', 'Road Trip (with Sam)']))
    await userEvent.click(canvas.getByRole('button', { name: 'Never played' }))
    await waitFor(() => expect(names()).toEqual(['Road Trip (with Sam)']))
    await expect(canvas.getByText(/1 of 3 playlists · by name/)).toBeVisible()

    await userEvent.type(canvas.getByRole('searchbox', { name: 'Filter playlists by name' }), 'crate')
    await expect(await canvas.findByRole('heading', { name: 'No playlists match' })).toBeVisible()
    await userEvent.click(canvas.getByRole('link', { name: 'Show all playlists' }))
    await waitFor(() => expect(names()).toHaveLength(3))
  },
})

/**
 * On a phone a long playlist name shortens instead of widening the list: nothing reaches past the
 * screen, so the plays stay in view and the fixed tabs stay put (#269).
 */
export const PlaylistsOnPhoneFit = meta.story({
  args: { path: '/playlists' },
  globals: { viewport: { value: 'mobile2', isRotated: false } },
  beforeEach({ msw }) {
    const [first, ...rest] = playlistsList.playlists
    msw.use(
      http.get('/api/v1/playlists', ({ response }) =>
        response(200).json({
          ...playlistsList,
          playlists: [{ ...first!, name: 'What Do You Feel - Jean Tonique Remix (Extended Late Night Version)' }, ...rest],
        }),
      ),
    )
  },
  play: async ({ canvas }) => {
    const name = await canvas.findByText(/^What Do You Feel/)
    const row = name.closest('a')!
    await expect(within(row).getByText('318')).toBeVisible()
    await expect(row.getBoundingClientRect().right).toBeLessThanOrEqual(document.documentElement.clientWidth)
    await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(document.documentElement.clientWidth)
  },
})

/** Paused: nothing is marked, and the playlist shows when it was last played like the rest. */
export const PlaylistsWhilePaused = meta.story({
  args: { path: '/playlists' },
  beforeEach({ msw }) {
    msw.use(http.get('/api/v1/player', () => HttpResponse.json({ playback: pausedPlayback })))
  },
  play: async ({ canvas }) => {
    const row = (await canvas.findByText('Late Night Crate')).closest('a')!
    await waitFor(() => expect(row).toHaveTextContent(/Last played \d+ minutes ago/))
    await expect(row).not.toHaveAttribute('aria-current')
  },
})

export const PlaylistsFirstSync = meta.story({
  args: { path: '/playlists' },
  beforeEach({ msw }) {
    let synced = false
    msw.use(
      http.get('/api/v1/playlists', () =>
        HttpResponse.json(synced ? playlistsList : { playlists: [], syncedAt: null }),
      ),
      http.post('/api/v1/playlists/sync', () => {
        synced = true
        return HttpResponse.json({ total: 3, synced: 3, remaining: 0 })
      }),
    )
  },
  play: async ({ canvas }) => {
    // Never synced, so opening the page starts a sync, then the list fills in.
    await expect(await canvas.findByText('Late Night Crate')).toBeVisible()
  },
})

export const PlaylistSortedByPlays = meta.story({
  args: { path: '/playlists/p1' },
  play: async ({ canvas, userEvent }) => {
    await expect(await canvas.findByRole('heading', { level: 1, name: 'Late Night Crate' })).toBeVisible()
    // Each track's other playlists, all of them, and its genres; the same actions as every track row.
    const firstRow = within(rowsOf(await canvas.findByRole('region', { name: 'Tracks' }))[0]!)
    // Its other three playlists: two, and the third a click away.
    const alsoOn = within(firstRow.getByRole('list', { name: 'Also on' }))
    await expect(alsoOn.getAllByRole('link').map((link) => link.textContent)).toEqual(['Boom Bap Essentials', 'Road Trip (with Sam)'])
    await userEvent.click(alsoOn.getByRole('button', { name: '1 more playlist' }))
    // Opening where this track is.
    await expect(await screen.findByRole('link', { name: 'Gym' })).toHaveAttribute('href', '/playlists/p4?track=t1')
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Gym' })).toBeNull())
    await expect(firstRow.getByRole('link', { name: 'hip hop' })).toBeVisible()
    await expect(firstRow.getByRole('button', { name: /^Add .+ to a playlist$/ })).toBeVisible()
    await expect(firstRow.getByRole('button', { name: /^New playlist with / })).toBeVisible()

    await userEvent.click(canvas.getByRole('button', { name: 'Most played' }))
    const tracks = canvas.getByRole('region', { name: 'Tracks' })
    const firstTrack = rowsOf(tracks)[0]!
    await expect(within(firstTrack).getByText('Searched And Played')).toBeVisible()
  },
})

export const PlaylistPlays = meta.story({
  args: { path: '/playlists/p1' },
  beforeEach({ msw }) {
    msw.use(recordPlays())
  },
  play: async ({ canvas, userEvent }) => {
    // The whole playlist, from the top...
    await userEvent.click(await canvas.findByRole('button', { name: 'Play playlist' }))
    await waitFor(() => expect(playerRequests).toHaveBeenCalledWith('play', { contextUri: 'spotify:playlist:p1' }))
    const toast = await screen.findByText('Playing Late Night Crate')
    await waitFor(() => expect(toast).toBeVisible())
    // ...or from a track, so Up next is the rest of the playlist.
    const tracks = within(canvas.getByRole('region', { name: 'Tracks' }))
    const [first] = tracks.getAllByRole('listitem')
    const play = within(first!).getByRole('button', { name: /^Play .+ from Late Night Crate$/ })
    await userEvent.click(play)
    const trackId = within(first!).getAllByRole('link')[0]!.getAttribute('href')!.split('/').at(-1)
    await waitFor(() =>
      expect(playerRequests).toHaveBeenCalledWith('play', { contextUri: 'spotify:playlist:p1', offset: { uri: `spotify:track:${trackId}` } }),
    )
  },
})

export const PlaylistMobile = meta.story({
  args: { path: '/playlists/p1' },
  globals: { viewport: { value: 'mobile2', isRotated: false } },
  play: async ({ canvas }) => {
    const tracks = within(await canvas.findByRole('region', { name: 'Tracks' }))
    // No room for five stars: each row shows its rating as a number.
    await expect(await tracks.findAllByRole('button', { name: /^Rating for / })).toHaveLength(4)
    await expect(tracks.queryAllByRole('radiogroup')).toEqual([])
  },
})

export const PlaylistRemovesTrack = meta.story({
  args: { path: '/playlists/p1' },
  beforeEach({ msw }) {
    requests.mockClear()
    let removed = false
    msw.use(
      http.get('/api/v1/playlists/{id}', () =>
        HttpResponse.json(
          removed ? { ...playlistDetail, items: playlistDetail.items.filter((item) => item.track.id !== 't2') } : playlistDetail,
        ),
      ),
      http.delete('/api/v1/playlists/{id}/items', async ({ request, params }) => {
        requests(params.id, await request.json())
        removed = true
        return HttpResponse.json({ ok: true })
      }),
    )
  },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole('button', { name: 'Actions for Sunday Morning Static' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Remove from playlist…' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove from playlist?' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))

    await waitFor(() => expect(requests).toHaveBeenCalledWith('p1', { trackIds: ['t2'] }))
    const tracks = canvas.getByRole('region', { name: 'Tracks' })
    await waitFor(() => expect(within(tracks).queryByText('Sunday Morning Static')).toBeNull())
  },
})

/** Late Night Crate with "Sunday Morning Static" (t2) a second time at the end. */
const withDuplicate = {
  ...playlistDetail,
  playlist: { ...playlistDetail.playlist, itemCount: 5 },
  items: [...playlistDetail.items, { ...playlistDetail.items[1]!, position: 4 }],
}

export const PlaylistRemovesEveryCopyOfADuplicate = meta.story({
  args: { path: '/playlists/p1' },
  beforeEach({ msw }) {
    requests.mockClear()
    let removed = false
    msw.use(
      http.get('/api/v1/playlists/{id}', () =>
        HttpResponse.json(
          removed ? { ...withDuplicate, items: withDuplicate.items.filter((item) => item.track.id !== 't2') } : withDuplicate,
        ),
      ),
      http.delete('/api/v1/playlists/{id}/items', async ({ request, params }) => {
        requests(params.id, await request.json())
        removed = true
        return HttpResponse.json({ ok: true })
      }),
    )
  },
  play: async ({ canvas, userEvent }) => {
    const tracks = within(await canvas.findByRole('region', { name: 'Tracks' }))
    await expect(await tracks.findAllByText('Sunday Morning Static')).toHaveLength(2)
    // Spotify removes by track, not by place: the menu and the confirmation both say every copy goes.
    await userEvent.click(tracks.getAllByRole('button', { name: 'Actions for Sunday Morning Static' })[1]!)
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Remove all 2 copies…' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove all 2 copies?' })
    await expect(dialog).toHaveTextContent('holds “Sunday Morning Static” 2 times')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove all 2' }))

    await waitFor(() => expect(requests).toHaveBeenCalledWith('p1', { trackIds: ['t2'] }))
    await waitFor(() => expect(tracks.queryByText('Sunday Morning Static')).toBeNull())
  },
})

export const PlaylistMovesTrackToTop = meta.story({
  args: { path: '/playlists/p1' },
  beforeEach({ msw }) {
    requests.mockClear()
    msw.use(
      http.put('/api/v1/playlists/{id}/items/move', async ({ request }) => {
        requests(await request.json())
        return HttpResponse.json({ ok: true })
      }),
      http.get('/api/v1/player/queue', ({ response }) => {
        requests('queue')
        return response(200).json(queue)
      }),
    )
  },
  play: async ({ canvas, userEvent }) => {
    // Up next shows in the header, for this playlist, which is playing.
    await waitFor(() => expect(requests).toHaveBeenCalledWith('queue'))
    const asked = () => requests.mock.calls.filter(([what]) => what === 'queue').length
    const before = asked()
    await userEvent.click(await canvas.findByRole('button', { name: 'Actions for Searched And Played' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Move to top' }))
    await waitFor(() => expect(requests).toHaveBeenCalledWith({ from: 3, to: 0 }))
    // Up next plays the new order, so it's fetched again.
    await waitFor(() => expect(asked()).toBeGreaterThan(before))
  },
})

/**
 * Rows drag to a new place: here from the keyboard, on the row's grip (Space, arrows, Space). The
 * new order shows at once and is saved to Spotify. Sorted by plays, nothing drags.
 */
export const PlaylistDragsTrack = meta.story({
  args: { path: '/playlists/p1' },
  globals: { viewport: { value: 'desktop', isRotated: false } },
  beforeEach({ msw }) {
    requests.mockClear()
    msw.use(
      http.put('/api/v1/playlists/{id}/items/move', async ({ request }) => {
        requests(await request.json())
        return HttpResponse.json({ ok: true })
      }),
    )
  },
  play: async ({ canvas, userEvent }) => {
    const tracks = await canvas.findByRole('region', { name: 'Tracks' })
    const names = () => rowsOf(tracks).map((row) => within(row).getAllByRole('link')[0]!.textContent)
    await waitFor(() => expect(names()[3]).toBe('Searched And Played'))
    within(tracks).getByRole('button', { name: 'Move Searched And Played' }).focus()
    await userEvent.keyboard(' ')
    await userEvent.keyboard('{ArrowUp}{ArrowUp}{ArrowUp}')
    await userEvent.keyboard(' ')
    await waitFor(() => expect(requests).toHaveBeenCalledWith({ from: 3, to: 0 }))
    await expect(names()[0]).toBe('Searched And Played')

    await userEvent.click(canvas.getByRole('button', { name: 'Most played' }))
    await waitFor(() => expect(within(tracks).queryByRole('button', { name: /^Move / })).toBeNull())
  },
})

/** A move saved here but not yet on Spotify marks the playlist until Spotify has it. */
export const PlaylistMovesOnTheirWay = meta.story({
  args: { path: '/playlists/p1' },
  beforeEach({ msw }) {
    msw.use(
      http.get('/api/v1/playlists/{id}', ({ response }) =>
        response(200).json({ ...playlistDetail, playlist: { ...playlistDetail.playlist, unsentMoves: { moves: 2, failed: false, error: null } } }),
      ),
    )
  },
  play: async ({ canvas }) => {
    await expect(await canvas.findByText(/2 moves not on Spotify yet/)).toHaveAttribute('role', 'status')
  },
})

/** Spotify refused a move: the playlist says so and offers Retry or Spotify's own order. */
export const PlaylistMovesRefused = meta.story({
  args: { path: '/playlists/p1' },
  beforeEach({ msw }) {
    requests.mockClear()
    let unsent: { moves: number; failed: boolean; error: string | null } | null = { moves: 1, failed: true, error: 'Spotify refused the move.' }
    msw.use(
      http.get('/api/v1/playlists/{id}', ({ response }) =>
        response(200).json({ ...playlistDetail, playlist: { ...playlistDetail.playlist, unsentMoves: unsent } }),
      ),
      http.post('/api/v1/playlists/{id}/moves/retry', ({ response }) => {
        requests('retry')
        unsent = null
        return response(200).json({ ok: true })
      }),
    )
  },
  play: async ({ canvas, userEvent }) => {
    const alert = await canvas.findByRole('alert')
    await expect(alert).toHaveTextContent("Spotify doesn't have this order")
    await expect(within(alert).getByRole('button', { name: "Use Spotify's order" })).toBeEnabled()
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(requests).toHaveBeenCalledWith('retry'))
    await waitFor(() => expect(canvas.queryByRole('alert')).toBeNull())
  },
})

/**
 * A playlist chip on a History row opens the playlist where that track is: on its page, scrolled
 * to it and marked. The playlist holds another copy of the recording, which counts.
 */
export const HistoryPlaylistChipOpensAtTheTrack = meta.story({
  args: { onRouter: (created) => (router = created) },
  globals: { viewport: { value: 'desktop', isRotated: false } },
  beforeEach({ msw }) {
    const filler = manyPlays(30).map((play, position) => ({ ...playlistDetail.items[1]!, position, recordingId: play.track.id, track: play.track }))
    // 26th of 30: page 2 at the default 20 a page.
    filler[25] = { ...filler[25]!, recordingId: 't1', track: { ...plays[0]!.track, id: 't1-lp' } }
    msw.use(
      http.get('/api/v1/playlists/{id}', ({ response }) =>
        response(200).json({ ...playlistDetail, playlist: { ...playlistDetail.playlist, id: 'p2', name: 'Boom Bap Essentials', itemCount: 30 }, items: filler }),
      ),
    )
  },
  play: async ({ canvas, userEvent }) => {
    const main = within(await canvas.findByRole('main'))
    const today = within((await main.findByRole('heading', { name: 'Today' })).closest('section')!)
    const row = within(today.getAllByRole('listitem')[0]!)
    await userEvent.click(row.getByRole('link', { name: 'Boom Bap Essentials' }))

    await expect(await canvas.findByRole('heading', { level: 1, name: 'Boom Bap Essentials' })).toBeVisible()
    const marked = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('[data-marked]')
      expect(element).not.toBeNull()
      return element!
    })
    await expect(within(marked).getByRole('link', { name: 'Brass Monkey Business' })).toBeVisible()
    // On its page, and in view; the link's track leaves the URL, so paging on works as usual.
    await waitFor(() => expect(router?.state.location.search).toEqual({ page: 2 }))
    const box = marked.getBoundingClientRect()
    await expect(box.top >= 0 && box.bottom <= window.innerHeight).toBe(true)
    // The mark fades after a moment.
    await waitFor(() => expect(marked).not.toHaveAttribute('data-marked'), { timeout: 5_000 })
  },
})

export const TrackAddsToPlaylist = meta.story({
  args: { path: '/tracks/t1' },
  beforeEach({ msw }) {
    requests.mockClear()
    msw.use(
      http.post('/api/v1/playlists/{id}/items', async ({ request, params }) => {
        requests(params.id, await request.json())
        return HttpResponse.json({ ok: true, unavailable: { trackIds: [], episodeIds: [] } })
      }),
    )
  },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole('button', { name: 'Add to playlist' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add to playlist' })
    // Already on it (from the track's playlists), so it can't be added twice.
    await expect(await within(dialog).findByRole('button', { name: /Late Night Crate/ })).toBeDisabled()

    await userEvent.click(within(dialog).getByRole('button', { name: /Road Trip/ }))
    await waitFor(() => expect(requests).toHaveBeenCalledWith('p3', { trackIds: ['t1'] }))
    await expect(await within(dialog).findByRole('button', { name: /Road Trip.*Added/ })).toBeDisabled()
  },
})

export const HistoryAddsToARecentPlaylist = meta.story({
  globals: { viewport: { value: 'desktop', isRotated: false } },
  beforeEach({ msw }) {
    requests.mockClear()
    msw.use(
      http.post('/api/v1/playlists/{id}/items', async ({ request, params }) => {
        requests('add', params.id, await request.json())
        return HttpResponse.json({ ok: true, unavailable: { trackIds: [], episodeIds: [] } })
      }),
      http.delete('/api/v1/playlists/{id}/items', async ({ request, params }) => {
        requests('remove', params.id, await request.json())
        return HttpResponse.json({ ok: true })
      }),
    )
  },
  play: async ({ canvas, userEvent }) => {
    const main = within(await canvas.findByRole('main'))
    const nowPlaying = within(await main.findByRole('group', { name: 'Now playing' }))
    await userEvent.click(nowPlaying.getByRole('button', { name: 'Add Brass Monkey Business to a playlist' }))
    const popup = within(await screen.findByRole('dialog', { name: 'Add to playlist' }))
    // The playlist added to most recently comes first; ones it's already on can't take it twice.
    const recent = within(await popup.findByRole('list', { name: 'Recently added to' })).getAllByRole('button')
    await expect(recent.map((button) => button.textContent)).toEqual([
      expect.stringMatching(/^Boom Bap Essentials/),
      expect.stringMatching(/^Late Night Crate/),
      expect.stringMatching(/^Road Trip \(with Sam\)/),
    ])
    await waitFor(() => expect(recent[0]).toBeDisabled())

    await userEvent.click(recent[2]!)
    await waitFor(() => expect(requests).toHaveBeenCalledWith('add', 'p3', { trackIds: ['t1'] }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add to playlist' })).toBeNull())
    // Changed your mind: Undo takes it off again.
    await waitFor(() => expect(screen.getByText('Added “Brass Monkey Business” to Road Trip (with Sam)')).toBeVisible())
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(requests).toHaveBeenCalledWith('remove', 'p3', { trackIds: ['t1'] }))
  },
})

export const HistoryStartsAPlaylistAndStays = meta.story({
  globals: { viewport: { value: 'mobile2', isRotated: false } },
  beforeEach({ msw }) {
    requests.mockClear()
    msw.use(
      http.post('/api/v1/playlists', async ({ request }) => {
        requests(await request.json())
        return HttpResponse.json({ id: 'p9', unavailable: { trackIds: [], episodeIds: [] } }, { status: 201 })
      }),
    )
  },
  play: async ({ canvas, userEvent }) => {
    const main = within(await canvas.findByRole('main'))
    // On a phone a row leaves "New playlist" to its ⋯ menu.
    await userEvent.click(await main.findByRole('button', { name: 'Actions for Sunday Morning Static' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'New playlist…' }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Create playlist' }))
    await userEvent.clear(dialog.getByRole('textbox', { name: 'Name' }))
    await userEvent.type(dialog.getByRole('textbox', { name: 'Name' }), 'Sunday finds')
    await userEvent.click(dialog.getByRole('button', { name: 'Create playlist' }))
    await waitFor(() => expect(requests).toHaveBeenCalledWith({ name: 'Sunday finds', trackIds: ['t2'] }))
    // Still on History, listening, with a way to the new playlist.
    await waitFor(() => expect(screen.getByText('Created Sunday finds')).toBeVisible())
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Create playlist' })).toBeNull())
    await expect(canvas.getByRole('heading', { level: 1, name: 'History' })).toBeVisible()
    await expect(screen.getByRole('button', { name: 'Open' })).toBeVisible()
  },
})

export const HistorySelectHidesShortcuts = meta.story({
  play: async ({ canvas, userEvent }) => {
    const main = within(await canvas.findByRole('main'))
    await expect((await main.findAllByRole('button', { name: /to a playlist$/ })).length).toBeGreaterThan(1)
    await userEvent.click(main.getByRole('button', { name: 'Select' }))
    await expect(main.queryAllByRole('button', { name: /to a playlist$|^New playlist with/ })).toEqual([])
  },
})

export const PlaylistMarksThePlayingTrack = meta.story({
  args: { path: '/playlists/p1' },
  play: async ({ canvas }) => {
    const tracks = within(await canvas.findByRole('region', { name: 'Tracks' }))
    const playing = await tracks.findByRole('link', { name: 'Brass Monkey Business' })
    await waitFor(() => expect(playing.closest('[aria-current]')).not.toBeNull())
    await expect(tracks.getByRole('link', { name: 'Sunday Morning Static' }).closest('[aria-current]')).toBeNull()
  },
})

export const NewPlaylistFromHistory = meta.story({
  args: { path: '/playlists/new' },
  beforeEach({ msw }) {
    requests.mockClear()
    msw.use(
      http.post('/api/v1/playlists/preview', () => HttpResponse.json(rulePreview)),
      http.post('/api/v1/playlists', async ({ request }) => {
        requests(await request.json())
        return HttpResponse.json({ id: 'p1', unavailable: { trackIds: [], episodeIds: [] } }, { status: 201 })
      }),
    )
  },
  play: async ({ canvas, userEvent }) => {
    await expect(await canvas.findByText('Searched And Played')).toBeVisible()
    await expect(canvas.getByRole('textbox', { name: 'Name' })).toHaveValue('Top 50 · last 30 days')

    await userEvent.click(canvas.getByRole('button', { name: 'Create with 3 tracks' }))
    await waitFor(() =>
      expect(requests).toHaveBeenCalledWith({
        name: 'Top 50 · last 30 days',
        trackIds: ['t4', 't1', 't2'],
      }),
    )
    // Lands on the new playlist.
    await expect(await canvas.findByRole('heading', { level: 1, name: 'Late Night Crate' })).toBeVisible()
  },
})

export const NewPlaylistMobile = meta.story({
  args: { path: '/playlists/new' },
  globals: { viewport: { value: 'mobile2', isRotated: false } },
  beforeEach({ msw }) {
    msw.use(http.post('/api/v1/playlists/preview', () => HttpResponse.json(rulePreview)))
  },
})

export const PlaylistRowHasTrackActions = meta.story({
  args: { path: '/playlists/p1' },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole('button', { name: 'Actions for Sunday Morning Static' }))
    const menu = await screen.findByRole('menu')
    await waitFor(() => expect(menu).toBeVisible())
    // The shared items first (playing from this playlist or the track's album among them), then the playlist's own.
    const items = within(menu).getAllByRole('menuitem').map((item) => item.textContent?.trim())
    await expect(items.slice(0, 7)).toEqual([
      'Play',
      'Play from Late Night Crate',
      'Play from Sunday Sessions',
      'Add to queue',
      'Add to playlist…',
      'New playlist…',
      'Go to track',
    ])
    await expect(items).toContain('Remove from playlist…')
  },
})

export const HistorySelectCreatesPlaylist = meta.story({
  beforeEach({ msw }) {
    requests.mockClear()
    msw.use(
      http.post('/api/v1/playlists', async ({ request }) => {
        requests(await request.json())
        return HttpResponse.json({ id: 'p1', unavailable: { trackIds: [], episodeIds: [] } }, { status: 201 })
      }),
    )
  },
  play: async ({ canvas, userEvent }) => {
    // Brass Monkey Business twice (today and yesterday) and Sunday Morning Static: two tracks.
    const bar = await pick(canvas, userEvent, [/^Select Brass Monkey Business/, /^Select Sunday Morning Static/])
    await userEvent.click(canvas.getAllByRole('checkbox', { name: /^Select Brass Monkey Business/ })[1]!)
    await expect(bar.getByRole('status')).toHaveTextContent('2 tracks selected')
    // Row menus and actions make way for the checkboxes.
    await expect(canvas.queryByRole('button', { name: /^Actions for/ })).toBeNull()
    await expect(canvas.queryByRole('button', { name: /^Play / })).toBeNull()

    await userEvent.click(bar.getByRole('button', { name: 'Create playlist…' }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Create playlist' }))
    await waitFor(() => expect(dialog.getByText('With 2 tracks')).toBeVisible())
    const name = dialog.getByRole('textbox', { name: 'Name' })
    await userEvent.clear(name)
    await userEvent.type(name, 'Sunday picks')
    await userEvent.click(dialog.getByRole('button', { name: 'Create playlist' }))

    await waitFor(() => expect(requests).toHaveBeenCalledWith({ name: 'Sunday picks', trackIds: ['t1', 't2'] }))
    // Opens the new playlist.
    await expect(await canvas.findByRole('heading', { level: 1, name: 'Late Night Crate' })).toBeVisible()
  },
})

export const HistorySelectQueues = meta.story({
  beforeEach({ msw }) {
    playerRequests.mockClear()
    msw.use(
      http.post('/api/v1/player/queue', async ({ request, response }) => {
        playerRequests('queue', await request.json())
        return response(204).empty()
      }),
    )
  },
  play: async ({ canvas, userEvent }) => {
    const bar = await pick(canvas, userEvent, [/^Select Sunday Morning Static/, /^Select Searched And Played/])
    await userEvent.click(bar.getByRole('button', { name: 'Add to queue' }))
    // One request per track, in the order shown.
    await waitFor(() =>
      expect(playerRequests.mock.calls).toEqual([
        ['queue', { uri: 'spotify:track:t2' }],
        ['queue', { uri: 'spotify:track:t4' }],
      ]),
    )
    const toast = await screen.findByText('Added 2 tracks to the queue')
    await waitFor(() => expect(toast).toBeVisible())
    // Done: back out of select mode.
    await expect(await canvas.findByRole('button', { name: 'Select' })).toBeVisible()
    await expect(canvas.queryByRole('toolbar', { name: 'Selected tracks' })).toBeNull()
  },
})

export const HistorySelectAddsToPlaylist = meta.story({
  beforeEach({ msw }) {
    requests.mockClear()
    msw.use(
      http.post('/api/v1/playlists/{id}/items', async ({ request, params }) => {
        requests(params.id, await request.json())
        return HttpResponse.json({ ok: true, unavailable: { trackIds: [], episodeIds: [] } })
      }),
    )
  },
  play: async ({ canvas, userEvent }) => {
    const bar = await pick(canvas, userEvent, [/^Select Sunday Morning Static/, /^Select Searched And Played/])
    await userEvent.click(bar.getByRole('button', { name: 'Add to playlist…' }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Add to playlist' }))
    await waitFor(() => expect(dialog.getByText('2 tracks')).toBeVisible())
    await userEvent.click(await dialog.findByRole('button', { name: /Road Trip/ }))
    await waitFor(() => expect(requests).toHaveBeenCalledWith('p3', { trackIds: ['t2', 't4'] }))
  },
})

export const HistorySelectOnPhone = meta.story({
  globals: { viewport: { value: 'mobile2', isRotated: false } },
  play: async ({ canvas, userEvent }) => {
    const bar = await pick(canvas, userEvent, [/^Select Sunday Morning Static/])
    await expect(bar.getByRole('status')).toHaveTextContent('1 track selected')
    // Above the player bar and the tabs.
    const player = await canvas.findByRole('region', { name: 'Now playing' })
    const toolbar = canvas.getByRole('toolbar', { name: 'Selected tracks' })
    await expect(toolbar.getBoundingClientRect().bottom).toBeLessThanOrEqual(player.getBoundingClientRect().top)
  },
})

const ruleRequests = fn()

export const NewPlaylistTopRated = meta.story({
  args: { path: '/playlists/new' },
  beforeEach({ msw }) {
    ruleRequests.mockClear()
    msw.use(
      http.post('/api/v1/playlists/preview', async ({ request }) => {
        ruleRequests((await request.json()).rule)
        return HttpResponse.json({ ...rulePreview, suggestedName: 'Rated 4 stars and up' })
      }),
    )
  },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole('button', { name: 'Top rated' }))
    await waitFor(() => expect(ruleRequests).toHaveBeenLastCalledWith({ kind: 'top_rated', minRating: 4, limit: 50 }))
    await expect(await canvas.findByText('Tracks you rated, best first, then the ones you play most.')).toBeVisible()
    await userEvent.click(canvas.getByRole('button', { name: '5★ only' }))
    await waitFor(() => expect(ruleRequests).toHaveBeenLastCalledWith({ kind: 'top_rated', minRating: 5, limit: 50 }))
  },
})

/** Any music rule can keep to one genre; the suggested name says which. */
export const NewPlaylistOfAGenre = meta.story({
  args: { path: '/playlists/new' },
  beforeEach({ msw }) {
    ruleRequests.mockClear()
    msw.use(
      http.post('/api/v1/playlists/preview', async ({ request }) => {
        const { rule } = await request.json()
        ruleRequests(rule)
        return HttpResponse.json({ ...rulePreview, suggestedName: rule.genre ? 'On repeat · hip hop' : 'On repeat' })
      }),
    )
  },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole('button', { name: 'On repeat' }))
    await expect(await canvas.findByRole('combobox', { name: 'Genre' })).toHaveTextContent('All genres')
    await userEvent.click(canvas.getByRole('combobox', { name: 'Genre' }))
    await userEvent.click(await screen.findByRole('option', { name: /^hip hop/ }))
    await waitFor(() => expect(ruleRequests).toHaveBeenLastCalledWith({ kind: 'on_repeat', limit: 50, genre: genre.hipHop.id }))
    await waitFor(() => expect(canvas.getByRole('textbox', { name: 'Name' })).toHaveValue('On repeat · hip hop'))

    // It stays through a change of rule, and goes with All genres.
    await userEvent.click(canvas.getByRole('button', { name: 'Forgotten favourites' }))
    await waitFor(() =>
      expect(ruleRequests).toHaveBeenLastCalledWith({ kind: 'forgotten', minPlays: 5, idleDays: 90, limit: 50, genre: genre.hipHop.id }),
    )
    await userEvent.click(canvas.getByRole('combobox', { name: 'Genre' }))
    await userEvent.click(await screen.findByRole('option', { name: 'All genres' }))
    await waitFor(() => expect(ruleRequests).toHaveBeenLastCalledWith({ kind: 'forgotten', minPlays: 5, idleDays: 90, limit: 50 }))
    // The list closes before the accessibility check runs.
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
  },
})

/** The fixture preview, its last track brought in by an added step when there is one. */
const combinedPreview = (steps: Array<{ op: string }>) => {
  const adds = steps.some((step) => step.op === 'add')
  return {
    ...rulePreview,
    suggestedName: adds ? 'Top 50 · last 30 days + Rated 4 stars and up' : rulePreview.suggestedName,
    tracks: rulePreview.tracks.map((track, index) => ({ ...track, step: adds && index === 2 ? 1 : 0 })),
  }
}

/** Further steps add tracks, leave them out or keep only some; the preview tags what each added step brought. */
export const NewPlaylistCombined = meta.story({
  args: { path: '/playlists/new' },
  beforeEach({ msw }) {
    ruleRequests.mockClear()
    requests.mockClear()
    msw.use(
      http.post('/api/v1/playlists/preview', async ({ request }) => {
        const { rule, steps = [] } = await request.json()
        ruleRequests({ rule, steps })
        return HttpResponse.json(combinedPreview(steps))
      }),
      http.post('/api/v1/playlists', async ({ request }) => {
        requests(await request.json())
        return HttpResponse.json({ id: 'p1', unavailable: { trackIds: [], episodeIds: [] } }, { status: 201 })
      }),
    )
  },
  play: async ({ canvas, userEvent }) => {
    const top = { kind: 'top', range: '30d', limit: 50 }
    await userEvent.click(await canvas.findByRole('button', { name: 'Add' }))
    const added = within(await canvas.findByRole('listitem', { name: 'Step 2: Add' }))
    await expect(added.getByRole('combobox', { name: 'Step 2 type' })).toHaveTextContent('Top rated')
    await waitFor(() =>
      expect(ruleRequests).toHaveBeenLastCalledWith({ rule: top, steps: [{ op: 'add', rule: { kind: 'top_rated', minRating: 4, limit: 25 } }] }),
    )
    await expect(await canvas.findByText('+ Top rated')).toBeVisible()
    await waitFor(() => expect(canvas.getByRole('textbox', { name: 'Name' })).toHaveValue('Top 50 · last 30 days + Rated 4 stars and up'))

    // Subtracting has no size of its own: it takes every match.
    await userEvent.click(canvas.getByRole('button', { name: 'Subtract' }))
    const subtracted = within(await canvas.findByRole('listitem', { name: 'Step 3: Subtract' }))
    await expect(subtracted.getByRole('combobox', { name: 'Step 3 type' })).toHaveTextContent('Recently played')
    await expect(subtracted.queryByRole('group', { name: 'Step 3 number of tracks' })).toBeNull()
    await userEvent.click(subtracted.getByRole('button', { name: '30 days' }))
    await waitFor(() =>
      expect(ruleRequests).toHaveBeenLastCalledWith({
        rule: top,
        steps: [
          { op: 'add', rule: { kind: 'top_rated', minRating: 4, limit: 25 } },
          { op: 'subtract', rule: { kind: 'recent', range: '30d', limit: 25 } },
        ],
      }),
    )

    // The genre narrows every step.
    await userEvent.click(canvas.getByRole('combobox', { name: 'Genre' }))
    await userEvent.click(await screen.findByRole('option', { name: /^hip hop/ }))
    await waitFor(() =>
      expect(ruleRequests).toHaveBeenLastCalledWith({
        rule: { ...top, genre: genre.hipHop.id },
        steps: [
          { op: 'add', rule: { kind: 'top_rated', minRating: 4, limit: 25, genre: genre.hipHop.id } },
          { op: 'subtract', rule: { kind: 'recent', range: '30d', limit: 25, genre: genre.hipHop.id } },
        ],
      }),
    )
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())

    await userEvent.click(canvas.getByRole('button', { name: 'Remove step 2' }))
    await expect(canvas.queryByRole('listitem', { name: 'Step 2: Add' })).toBeNull()
    await expect(await canvas.findByRole('listitem', { name: 'Step 2: Subtract' })).toBeVisible()

    await userEvent.click(canvas.getByRole('button', { name: 'Create with 3 tracks' }))
    await waitFor(() => expect(requests).toHaveBeenCalledWith({ name: 'Top 50 · last 30 days', trackIds: ['t4', 't1', 't2'] }))
  },
})

/** A playlist of three steps on a phone. */
export const NewPlaylistCombinedMobile = meta.story({
  args: { path: '/playlists/new' },
  globals: { viewport: { value: 'mobile2', isRotated: false } },
  beforeEach({ msw }) {
    msw.use(
      http.post('/api/v1/playlists/preview', async ({ request }) => {
        const { steps = [] } = await request.json()
        return HttpResponse.json(combinedPreview(steps))
      }),
    )
  },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole('button', { name: 'Add' }))
    await userEvent.click(canvas.getByRole('button', { name: 'Only if also' }))
    await expect(await canvas.findByRole('listitem', { name: 'Step 3: Only if also' })).toBeVisible()
    await expect(await canvas.findByText('+ Top rated')).toBeVisible()
  },
})

export const NewPlaylistBeforeGenres = meta.story({
  args: { path: '/playlists/new' },
  beforeEach({ msw }) {
    msw.use(
      http.get('/api/v1/genres', ({ response }) => response(200).json({ genres: [] })),
      http.post('/api/v1/playlists/preview', () => HttpResponse.json(rulePreview)),
    )
  },
  play: async ({ canvas }) => {
    await expect(await canvas.findByText('Genres fill in as Replay Crate looks up your artists.')).toBeVisible()
    await expect(canvas.getByRole('combobox', { name: 'Genre' })).toHaveTextContent('All genres')
    await expect(canvas.getByRole('combobox', { name: 'Genre' })).toHaveAttribute('data-disabled')
  },
})

export const PlaylistPages = meta.story({
  args: { path: '/playlists/p1?size=5' },
  globals: { viewport: { value: 'desktop', isRotated: false } },
  play: async ({ canvas, userEvent }) => {
    const tracks = within(await canvas.findByRole('region', { name: 'Tracks' }))
    await tracks.findAllByRole('listitem')
    await expect(rowsOf(await canvas.findByRole('region', { name: 'Tracks' })).length).toBeLessThanOrEqual(5)
    // Sorting lives in the URL now, and starts again from page 1.
    await userEvent.click(tracks.getByRole('button', { name: 'Most played' }))
    await expect(tracks.getByRole('button', { name: 'Most played' })).toHaveAttribute('aria-pressed', 'true')
    await expect(tracks.getByRole('combobox', { name: 'Per page' })).toHaveTextContent('5')
  },
})
