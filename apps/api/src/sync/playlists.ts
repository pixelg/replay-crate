import { schema } from '@replay-crate/db'
import { pickImage, SpotifyApiError, type Paging, type SpotifyEpisode, type SpotifyPlaylist, type SpotifyTrack } from '@replay-crate/spotify'
import { and, eq, isNull, ne, notInArray, or, sql } from 'drizzle-orm'
import type { AppDeps } from '../deps.ts'
import { getAccessToken } from '../spotify/access-token.ts'
import { upsertEpisodes } from '../podcasts/catalog.ts'
import { upsertCatalog } from './catalog.ts'
import { hasUnsentMoves } from '../playlists/edits.ts'

const { playlists, userPlaylists, users } = schema

export type PlaylistSyncResult = {
  /** Playlists the user owns or collaborates on. */
  total: number
  /** Playlists whose tracks were (re)fetched in this call. */
  synced: number
  /** Playlists still waiting for their tracks; call again to continue. */
  remaining: number
}

/** Stop starting new playlists after this long, so one call fits a serverless timeout. */
const DEFAULT_TIME_BUDGET_MS = 20_000
const CHUNK = 500

/**
 * Syncs the user's playlists: metadata for all of them, then tracks for each playlist whose
 * Spotify snapshot changed since we last looked, until the time budget runs out.
 */
export async function syncPlaylists(
  deps: AppDeps,
  userId: string,
  { timeBudgetMs = DEFAULT_TIME_BUDGET_MS } = {},
): Promise<PlaylistSyncResult> {
  const { db, spotify } = deps
  const startedAt = Date.now()
  const accessToken = await getAccessToken(deps, userId)

  const library = await fetchAll((offset) => spotify.getMyPlaylists(accessToken, offset))
  // Spotify only returns contents for playlists the user owns or collaborates on.
  const mine = library.filter((playlist) => playlist && (playlist.owner.id === userId || playlist.collaborative))

  if (mine.length) {
    await db
      .insert(playlists)
      .values(mine.map(toPlaylistRow))
      .onConflictDoUpdate({
        target: playlists.id,
        set: {
          ownerId: sql`excluded.owner_id`,
          ownerName: sql`excluded.owner_name`,
          name: sql`excluded.name`,
          description: sql`excluded.description`,
          imageUrl: sql`excluded.image_url`,
          thumbUrl: sql`excluded.thumb_url`,
          isPublic: sql`excluded.is_public`,
          collaborative: sql`excluded.collaborative`,
          snapshotId: sql`excluded.snapshot_id`,
          itemCount: sql`excluded.item_count`,
          updatedAt: sql`now()`,
        },
      })
    await db
      .insert(userPlaylists)
      .values(mine.map((playlist, position) => ({ userId, playlistId: playlist.id, position })))
      .onConflictDoUpdate({
        target: [userPlaylists.userId, userPlaylists.playlistId],
        set: { position: sql`excluded.position` },
      })
    // Contexts are described once, when first played from: keep up with renames.
    await db.execute(sql`
      update contexts c set name = p.name, image_url = p.image_url
      from playlists p
      where c.uri = 'spotify:playlist:' || p.id
        and p.id in (${sql.join(
          mine.map((playlist) => sql`${playlist.id}`),
          sql`, `,
        )})
        and (c.name, c.image_url) is distinct from (p.name, p.image_url)`)
  }
  // Forget playlists the user deleted or unfollowed.
  await db
    .delete(userPlaylists)
    .where(
      and(
        eq(userPlaylists.userId, userId),
        mine.length ? notInArray(userPlaylists.playlistId, mine.map((playlist) => playlist.id)) : undefined,
      ),
    )

  const stale = await db
    .select({ id: playlists.id, snapshotId: playlists.snapshotId })
    .from(playlists)
    .innerJoin(userPlaylists, eq(userPlaylists.playlistId, playlists.id))
    .where(
      and(
        eq(userPlaylists.userId, userId),
        or(isNull(playlists.itemsSnapshotId), ne(playlists.itemsSnapshotId, playlists.snapshotId)),
      ),
    )
    .orderBy(userPlaylists.position)

  let synced = 0
  let dropped = 0
  for (const playlist of stale) {
    if (Date.now() - startedAt > timeBudgetMs) break
    try {
      await syncPlaylistItems(deps, accessToken, playlist.id)
      synced++
    } catch (error) {
      // Not (or no longer) a collaborator, or deleted since we listed it.
      if (error instanceof SpotifyApiError && (error.status === 403 || error.status === 404)) {
        await db
          .delete(userPlaylists)
          .where(and(eq(userPlaylists.userId, userId), eq(userPlaylists.playlistId, playlist.id)))
        dropped++
        continue
      }
      throw error
    }
  }

  const remaining = stale.length - synced - dropped
  if (remaining === 0) {
    await db
      .update(users)
      .set({ playlistsSyncedAt: deps.now?.() ?? new Date() })
      .where(eq(users.id, userId))
  }
  return { total: mine.length - dropped, synced, remaining }
}

/**
 * Re-reads a playlist's items from Spotify and records which version they came from.
 * Pass the snapshot a write just returned; otherwise the current one is looked up first.
 * (`GET /me/playlists` can report a version a minute old, so it's never used for this.)
 * Returns how many entries Spotify has (including skipped local files), or null when it was left
 * alone: moves made here are still on their way to Spotify, and its order would undo them.
 */
export async function syncPlaylistItems(
  deps: AppDeps,
  accessToken: string,
  playlistId: string,
  knownSnapshotId?: string,
): Promise<number | null> {
  const { db, spotify } = deps
  if (await hasUnsentMoves(db, playlistId)) return null
  // Read the version before the items: if it changes in between, the items are newer than
  // the recorded version and the next sync simply fetches them again.
  const snapshotId = knownSnapshotId ?? (await spotify.getPlaylistMeta(accessToken, playlistId)).snapshot_id
  const entries = await fetchAll((offset) => spotify.getPlaylistItems(accessToken, playlistId, offset))

  // Keep each entry's index so positions match Spotify's, even with skipped local files. Tracks
  // and episodes go to their own tables, each at its own index.
  const trackEntries = entries.flatMap((entry, position) => {
    const item = entry.item
    if (!item || item.type === 'episode' || entry.is_local) return []
    const track = item as SpotifyTrack
    return track.id ? [{ entry, track, position }] : []
  })
  const episodeEntries = entries.flatMap((entry, position) => {
    const item = entry.item
    return item?.type === 'episode' && item.id && item.show?.id ? [{ entry, episode: item as SpotifyEpisode, position }] : []
  })

  for (let i = 0; i < trackEntries.length; i += CHUNK) {
    await upsertCatalog(
      db,
      trackEntries.slice(i, i + CHUNK).map(({ track }) => track),
    )
  }

  for (let i = 0; i < episodeEntries.length; i += CHUNK) {
    await upsertEpisodes(
      db,
      episodeEntries.slice(i, i + CHUNK).map(({ episode }) => episode),
    )
  }

  // Replace the stored items in one statement: upsert every position, then drop the positions
  // Spotify no longer has. Two syncs of one playlist at once can't trip over each other's rows,
  // readers never see it empty, and a move saved since the check above keeps the order it made.
  const tracksJson = JSON.stringify(
    trackEntries.map(({ entry, track, position }) => ({
      position,
      item_id: track.id,
      added_at: entry.added_at ?? null,
      added_by: entry.added_by?.id ?? null,
    })),
  )
  const episodesJson = JSON.stringify(
    episodeEntries.map(({ entry, episode, position }) => ({
      position,
      item_id: episode.id,
      added_at: entry.added_at ?? null,
      added_by: entry.added_by?.id ?? null,
    })),
  )
  const recordset = (json: string) =>
    sql`jsonb_to_recordset(${json}::jsonb) as x(position int, item_id text, added_at timestamptz, added_by text)`
  const [written] = (
    (await db.execute(sql`
      with go as (select not exists (select 1 from playlist_edits where playlist_id = ${playlistId}) as ok),
      t as (select * from ${recordset(tracksJson)}),
      e as (select * from ${recordset(episodesJson)}),
      put_tracks as (
        insert into playlist_items (playlist_id, position, track_id, added_at, added_by)
        select ${playlistId}, t.position, t.item_id, t.added_at, t.added_by from t where (select ok from go)
        on conflict (playlist_id, position) do update
          set track_id = excluded.track_id, added_at = excluded.added_at, added_by = excluded.added_by
          where (playlist_items.track_id, playlist_items.added_at, playlist_items.added_by)
            is distinct from (excluded.track_id, excluded.added_at, excluded.added_by)
      ),
      put_episodes as (
        insert into playlist_episodes (playlist_id, position, episode_id, added_at, added_by)
        select ${playlistId}, e.position, e.item_id, e.added_at, e.added_by from e where (select ok from go)
        on conflict (playlist_id, position) do update
          set episode_id = excluded.episode_id, added_at = excluded.added_at, added_by = excluded.added_by
          where (playlist_episodes.episode_id, playlist_episodes.added_at, playlist_episodes.added_by)
            is distinct from (excluded.episode_id, excluded.added_at, excluded.added_by)
      ),
      drop_tracks as (
        delete from playlist_items
        where playlist_id = ${playlistId} and (select ok from go) and position not in (select position from t)
      ),
      drop_episodes as (
        delete from playlist_episodes
        where playlist_id = ${playlistId} and (select ok from go) and position not in (select position from e)
      )
      select ok from go`)) as unknown as { rows: { ok: boolean }[] }
  ).rows
  if (!written?.ok) return null
  await db
    .update(playlists)
    .set({ itemsSnapshotId: snapshotId, itemCount: entries.length })
    .where(eq(playlists.id, playlistId))
  return entries.length
}

function toPlaylistRow(playlist: SpotifyPlaylist) {
  return {
    id: playlist.id,
    ownerId: playlist.owner.id,
    ownerName: playlist.owner.display_name,
    name: playlist.name,
    description: playlist.description || null,
    imageUrl: pickImage(playlist.images, 300),
    thumbUrl: pickImage(playlist.images, 64),
    isPublic: playlist.public,
    collaborative: playlist.collaborative,
    snapshotId: playlist.snapshot_id,
    itemCount: playlist.items?.total ?? playlist.tracks?.total ?? 0,
  }
}

/** Follows offset pagination until Spotify says there's no next page. */
async function fetchAll<T>(fetchPage: (offset: number) => Promise<Paging<T>>): Promise<T[]> {
  const all: T[] = []
  for (let offset = 0; ; ) {
    const page = await fetchPage(offset)
    all.push(...page.items)
    offset += page.items.length
    if (!page.next || !page.items.length) return all
  }
}
