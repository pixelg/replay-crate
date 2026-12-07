import { schema } from '@replay-crate/db'
import { pickImage, SpotifyApiError } from '@replay-crate/spotify'
import { and, eq } from 'drizzle-orm'
import type { AppDeps } from '../deps.ts'
import { getAccessToken } from '../spotify/access-token.ts'
import { syncPlaylistItems } from '../sync/playlists.ts'
import { discardMoves, retryMoves, saveMove, sendPendingMoves } from './edits.ts'

const { playlists, userPlaylists } = schema

/** Spotify accepts at most 100 URIs per add/remove call. */
const BATCH = 100
const DEFAULT_DESCRIPTION = 'Made with Replay Crate from your listening history.'

export class PlaylistNotEditableError extends Error {
  constructor(playlistId: string) {
    super(`Playlist ${playlistId} is not in this user's library`)
    this.name = 'PlaylistNotEditableError'
  }
}

/** In the user's library, but neither theirs nor collaborative: Spotify won't take their changes. */
export class PlaylistNotOwnedError extends Error {
  constructor(playlistId: string) {
    super(`Playlist ${playlistId} is neither this user's own nor collaborative`)
    this.name = 'PlaylistNotOwnedError'
  }
}

export const trackUri = (trackId: string) => `spotify:track:${trackId}`
export const episodeUri = (episodeId: string) => `spotify:episode:${episodeId}`

// Adding and removing go to Spotify first, then the playlist is re-read from Spotify so the
// stored copy (positions, snapshot) matches what Spotify actually holds. Moves are saved here
// first and sent after (`edits.ts`); any still unsent go to Spotify before another change.

export async function createPlaylistFor(
  deps: AppDeps,
  userId: string,
  input: { name: string; description?: string; trackIds: string[]; episodeIds?: string[] },
): Promise<{ id: string; unavailable: string[] }> {
  const { db, spotify } = deps
  const accessToken = await getAccessToken(deps, userId)

  const created = await spotify.createPlaylist(accessToken, {
    name: input.name,
    description: input.description ?? DEFAULT_DESCRIPTION,
    // Asked for, but Spotify currently makes app-created playlists public regardless (checked
    // Sep 2026; Change Playlist Details ignores it too). Users can switch it in the Spotify app.
    public: false,
  })
  await db
    .insert(playlists)
    .values({
      id: created.id,
      ownerId: userId,
      ownerName: created.owner.display_name,
      name: created.name,
      description: created.description || null,
      imageUrl: pickImage(created.images, 300),
      thumbUrl: pickImage(created.images, 64),
      isPublic: created.public,
      collaborative: created.collaborative,
      snapshotId: created.snapshot_id,
      createdByApp: true,
    })
    .onConflictDoNothing()
  // Spotify puts new playlists at the top of the library; the next sync sets the real order.
  await db.insert(userPlaylists).values({ userId, playlistId: created.id, position: -1 }).onConflictDoNothing()

  const all = [...input.trackIds.map(trackUri), ...(input.episodeIds ?? []).map(episodeUri)]
  const added = await addInBatches(deps, accessToken, created.id, all)
  await syncPlaylistItems(deps, accessToken, created.id, added.snapshotId ?? created.snapshot_id)
  return { id: created.id, unavailable: added.unavailable }
}

/** Adds tracks or episodes (by Spotify URI), appended or at `position`. */
export async function addItems(
  deps: AppDeps,
  userId: string,
  playlistId: string,
  itemUris: string[],
  position?: number,
): Promise<{ unavailable: string[] }> {
  await requireInLibrary(deps, userId, playlistId)
  const accessToken = await getAccessToken(deps, userId)
  await sendPendingMoves(deps, userId, playlistId, accessToken)

  const added = await addInBatches(deps, accessToken, playlistId, itemUris, position)
  await syncPlaylistItems(deps, accessToken, playlistId, added.snapshotId)
  return { unavailable: added.unavailable }
}

/**
 * Adds `uris` a batch at a time, in order (from `position`, else at the end). Spotify refuses a
 * whole batch, with a 502 rather than a 4xx, when one item in it is gone from its catalog (an
 * episode a show took down, say). So a refused batch is added one item at a time, and an item
 * Spotify refuses alone is left out, and returned in `unavailable`, only when looking it up
 * answers 404; anything else stops the add with Spotify's error.
 */
async function addInBatches(
  deps: AppDeps,
  accessToken: string,
  playlistId: string,
  uris: string[],
  position?: number,
): Promise<{ snapshotId: string | undefined; unavailable: string[] }> {
  const { spotify } = deps
  let snapshotId: string | undefined
  let added = 0
  const unavailable: string[] = []
  // Keep the items contiguous when inserting at a position.
  const add = async (batch: string[]) => {
    const at = position === undefined ? undefined : position + added
    snapshotId = (await spotify.addPlaylistItems(accessToken, playlistId, batch, at)).snapshot_id
    added += batch.length
  }
  for (let i = 0; i < uris.length; i += BATCH) {
    const batch = uris.slice(i, i + BATCH)
    try {
      await add(batch)
    } catch (error) {
      if (!isRefusal(error)) throw error
      for (const uri of batch) {
        try {
          await add([uri])
        } catch (itemError) {
          if (!isRefusal(itemError) || !(await isGone(deps, accessToken, uri))) throw itemError
          unavailable.push(uri)
        }
      }
    }
  }
  return { snapshotId, unavailable }
}

/** A refusal that one bad item can cause: not a rate limit, a lost grant or a missing playlist. */
const isRefusal = (error: unknown) =>
  error instanceof SpotifyApiError && (error.status === 400 || error.status >= 500)

async function isGone(deps: AppDeps, accessToken: string, uri: string): Promise<boolean> {
  const [, type, id = ''] = uri.split(':')
  try {
    if (type === 'episode') await deps.spotify.getEpisode(accessToken, id)
    else await deps.spotify.getTrack(accessToken, id)
    return false
  } catch (error) {
    if (error instanceof SpotifyApiError && error.status === 404) return true
    throw error
  }
}

export const addTracks = (deps: AppDeps, userId: string, playlistId: string, trackIds: string[], position?: number) =>
  addItems(deps, userId, playlistId, trackIds.map(trackUri), position)

/** Removes every occurrence of each track or episode (Spotify's remove works by URI, not position). */
export async function removeItems(deps: AppDeps, userId: string, playlistId: string, itemUris: string[]): Promise<void> {
  await requireInLibrary(deps, userId, playlistId)
  const accessToken = await getAccessToken(deps, userId)
  await sendPendingMoves(deps, userId, playlistId, accessToken)

  let snapshotId = ''
  for (let i = 0; i < itemUris.length; i += BATCH) {
    const uris = itemUris.slice(i, i + BATCH)
    snapshotId = (await deps.spotify.removePlaylistItems(accessToken, playlistId, uris)).snapshot_id
  }
  await syncPlaylistItems(deps, accessToken, playlistId, snapshotId)
}

export const removeTracks = (deps: AppDeps, userId: string, playlistId: string, trackIds: string[]) =>
  removeItems(deps, userId, playlistId, trackIds.map(trackUri))

/** Moves the item at `from` so it ends up at index `to` (both are Spotify positions): saved now, sent to Spotify after. */
export async function moveItem(deps: AppDeps, userId: string, playlistId: string, from: number, to: number): Promise<void> {
  await requireEditable(deps, userId, playlistId)
  await saveMove(deps, userId, playlistId, from, to)
}

/** Sends the moves Spotify refused again. */
export async function retryUnsentMoves(deps: AppDeps, userId: string, playlistId: string): Promise<void> {
  await requireEditable(deps, userId, playlistId)
  await retryMoves(deps, userId, playlistId)
}

/** Drops the moves Spotify doesn't have and takes Spotify's order back. */
export async function discardUnsentMoves(deps: AppDeps, userId: string, playlistId: string): Promise<void> {
  await requireInLibrary(deps, userId, playlistId)
  await discardMoves(deps.db, userId, playlistId)
  await syncPlaylistItems(deps, await getAccessToken(deps, userId), playlistId)
}

async function requireInLibrary(deps: AppDeps, userId: string, playlistId: string) {
  const [row] = await deps.db
    .select({ itemsSnapshotId: playlists.itemsSnapshotId, ownerId: playlists.ownerId, collaborative: playlists.collaborative })
    .from(playlists)
    .innerJoin(userPlaylists, and(eq(userPlaylists.playlistId, playlists.id), eq(userPlaylists.userId, userId)))
    .where(eq(playlists.id, playlistId))
  if (!row) throw new PlaylistNotEditableError(playlistId)
  return row
}

/**
 * Moves change the stored order before Spotify hears of them, so only the owner, or anyone on a
 * collaborative playlist, may make them: a follower's would reorder the owner's copy for a change
 * Spotify then refuses. (Adds and removes go to Spotify first, which refuses them itself.)
 */
async function requireEditable(deps: AppDeps, userId: string, playlistId: string) {
  const row = await requireInLibrary(deps, userId, playlistId)
  if (row.ownerId !== userId && !row.collaborative) throw new PlaylistNotOwnedError(playlistId)
  return row
}
